import type { ReaderKind } from "./attachment-reader";

/**
 * File-system paths written in message text, and what one of them resolves to.
 *
 * Pure string logic shared by the renderer (splitting a text node into text +
 * path links) and the main process (`files:pathTarget`, which classifies a path
 * the renderer asks to open). Recognised: POSIX absolute (`/Users/x/a.md`),
 * Windows drive (`C:\Users\x\a.md`) and the POSIX home form (`~/a.md`, expanded
 * by main on the host that owns the file — never on Windows). Relative
 * fragments like `data/x.csv`, `frames/` or `~user/x` have no knowable base and
 * stay plain text.
 */

/** Longest path string accepted from message text / IPC. */
export const MAX_PATH_TEXT_LENGTH = 4096;

/** What one path from a message resolves to on the host that owns it. */
export interface PathTargetInfo {
  status: "missing" | "file" | "folder";
  /** Last segment of the path (the label the reader / viewer shows). */
  name: string;
  /** Byte size when the path is a file; `null` otherwise. */
  size: number | null;
  /** Which in-app reader can show it, if any (md / txt / html / pdf). */
  readerKind: ReaderKind | null;
  /** True when the image viewer can show it (previewable raster image). */
  image: boolean;
}

export type TextPathPart =
  | { type: "text"; value: string }
  | { type: "path"; value: string; path: string };

/**
 * A path only starts after these characters (or at the start of the text):
 * whitespace, opening brackets/quotes, sentence punctuation, or `=` / a dash /
 * an ellipsis (the `cwd=/Users/x` and `—/Users/x` shapes). In particular
 * **not** after a letter, digit, `.`, `_`, `-`, `/`, `\`, `@`, `%`, `~` or `:`
 * — so `https://x/a/b`, `1/2/3`, `and/or`, `foo/Users/x` and `path:/...` never
 * produce a match.
 */
const BOUNDARY_PUNCTUATION = new Set([
  "(",
  "[",
  "{",
  "<",
  '"',
  "'",
  "=",
  "\u2013",
  "\u2014",
  "\u2018",
  "\u201c",
  "\u2026",
  "\u2192",
  "\u300c",
  "\u300e",
  "\u300a",
  "\uff08",
  "\u3010",
  ",",
  ";",
  "!",
  "?",
  "\u3001",
  "\uff0c",
  "\uff1b",
  "\uff01",
  "\uff1f",
  "\u3002",
  "\uff1a",
]);

/**
 * Characters that end a path inside running text: quotes/backticks, the
 * POSIX-illegal ones and the CJK punctuation/closers (so Chinese prose glued to
 * a path needs no space). A Chinese character itself is a normal path character,
 * and ASCII brackets stay allowed inside the path (`/tmp/shot (1).png`).
 */
const STOP_CHARACTERS = new Set([
  '"',
  "'",
  "`",
  "<",
  ">",
  "|",
  "\\",
  ",",
  ";",
  "!",
  "?",
  ":",
  "\u2018",
  "\u2019",
  "\u201c",
  "\u201d",
  "\u300c",
  "\u300d",
  "\u300e",
  "\u300f",
  "\u300a",
  "\u300b",
  "\uff08",
  "\uff09",
  "\u3010",
  "\u3011",
  "\u3001",
  "\uff0c",
  "\uff1b",
  "\uff01",
  "\uff1f",
  "\u3002",
  "\uff1a",
]);

/** Sentence punctuation stripped from the end of a scanned path. */
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?"]);

/** Closing brackets are only stripped when they are unbalanced (see below). */
const BRACKET_PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Window drive paths also stop at the characters Windows forbids in names. */
const WINDOWS_STOP_CHARACTERS = new Set(["<", '"', ":", "?", "*"]);

function isBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1];
  if (/\s/.test(prev)) return true;
  if (BOUNDARY_PUNCTUATION.has(prev)) return true;
  // CJK text has no word spacing: `在/Users/x` is a path right after a Chinese
  // character. ASCII letters/digits/underscore stay glued to the path (so
  // `foo/Users/x` is not one).
  return /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/.test(prev);
}

function isDriveStart(text: string, index: number): boolean {
  const letter = text[index];
  if (letter === undefined || !/[A-Za-z]/.test(letter)) return false;
  if (text[index + 1] !== ":") return false;
  const slash = text[index + 2];
  return slash === "\\" || slash === "/";
}

function isControlChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

function isPosixBodyChar(ch: string): boolean {
  return !isControlChar(ch) && !/\s/.test(ch) && !STOP_CHARACTERS.has(ch);
}

function isWindowsBodyChar(ch: string): boolean {
  if (isControlChar(ch) || /\s/.test(ch)) return false;
  // Windows separators never end the path (the POSIX stop set lists `\`).
  if (ch === "\\" || ch === "/") return true;
  if (STOP_CHARACTERS.has(ch) || WINDOWS_STOP_CHARACTERS.has(ch)) return false;
  return true;
}

/**
 * Trim sentence punctuation and unbalanced trailing brackets off a scanned
 * candidate. Balanced brackets stay: they are part of the file name
 * (`/tmp/a(1).png`).
 */
function trimTrailing(text: string, start: number, end: number): number {
  let trimmed = end;
  while (trimmed > start) {
    const ch = text[trimmed - 1];
    if (TRAILING_PUNCTUATION.has(ch)) {
      trimmed -= 1;
      continue;
    }
    const opening = BRACKET_PAIRS[ch];
    if (opening !== undefined) {
      let balance = 0;
      for (let i = start; i < trimmed; i += 1) {
        if (text[i] === ch) balance += 1;
        else if (text[i] === opening) balance -= 1;
      }
      if (balance > 0) {
        trimmed -= 1;
        continue;
      }
    }
    break;
  }
  return trimmed;
}

function isTildeStart(text: string, index: number): boolean {
  return text[index] === "~" && text[index + 1] === "/";
}

/** `~/…` — home-relative POSIX path; needs a real first segment after `~/`. */
function scanTildePathAt(
  text: string,
  start: number,
): { path: string; end: number } | null {
  const next = text[start + 2];
  if (next === undefined || next === "/" || !isPosixBodyChar(next)) {
    return null;
  }
  let scanEnd = start + 2;
  while (scanEnd < text.length && isPosixBodyChar(text[scanEnd])) {
    scanEnd += 1;
  }
  const end = trimTrailing(text, start, scanEnd);
  const path = text.slice(start, end);
  if (path.length > MAX_PATH_TEXT_LENGTH) return null;
  if (!/^~\/[^/]+/.test(path)) return null;
  return { path, end };
}

function scanPathAt(
  text: string,
  start: number,
): { path: string; end: number } | null {
  let scanEnd: number;
  if (text[start] === "/") {
    // `//host/share`-style fragments are not POSIX absolute paths we offer.
    if (text[start + 1] === undefined || text[start + 1] === "/") return null;
    scanEnd = start + 1;
    while (scanEnd < text.length && isPosixBodyChar(text[scanEnd])) {
      scanEnd += 1;
    }
  } else if (isDriveStart(text, start)) {
    scanEnd = start + 3;
    while (scanEnd < text.length && isWindowsBodyChar(text[scanEnd])) {
      scanEnd += 1;
    }
  } else {
    return null;
  }
  const end = trimTrailing(text, start, scanEnd);
  const path = text.slice(start, end);
  if (path.length > MAX_PATH_TEXT_LENGTH) return null;
  if (path.length < 2) return null;
  if (text[start] === "/") {
    if (!/^\/[^/]+/.test(path)) return null;
  } else if (!/^[A-Za-z]:[\\/][^\\/]+/.test(path)) {
    return null;
  }
  return { path, end };
}

/** Split one text node into plain text and path segments. */
export function splitTextPaths(text: string): TextPathPart[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const parts: TextPathPart[] = [];
  let plainStart = 0;
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (
      (ch === "/" || isDriveStart(text, index) || isTildeStart(text, index)) &&
      isBoundary(text, index)
    ) {
      const match =
        ch === "~" ? scanTildePathAt(text, index) : scanPathAt(text, index);
      if (match !== null) {
        if (index > plainStart) {
          parts.push({
            type: "text",
            value: text.slice(plainStart, index),
          });
        }
        parts.push({ type: "path", value: match.path, path: match.path });
        index = match.end;
        plainStart = match.end;
        continue;
      }
    }
    index += 1;
  }
  if (plainStart < text.length) {
    parts.push({ type: "text", value: text.slice(plainStart) });
  }
  return parts;
}

/** True when `value` is one whole absolute POSIX path. */
export function isAbsolutePosixPathText(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length < 2 || value.length > MAX_PATH_TEXT_LENGTH) return false;
  if (value[0] !== "/" || value[1] === "/") return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return true;
}

/**
 * True when `value` is one whole `~/…` home-relative path. Only the bare `~/`
 * form: no `~user/…`, no lone `~`, no `~//…`.
 */
export function isTildePosixPathText(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length < 3 || value.length > MAX_PATH_TEXT_LENGTH) return false;
  if (value[0] !== "~" || value[1] !== "/" || value[2] === "/") return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return true;
}

/**
 * Expand a `~/…` path against the home directory of the host that owns it.
 * Returns `null` when `value` is not a `~/…` path or `homeDir` is not an
 * absolute POSIX directory, so callers keep the path unresolved.
 */
export function expandHomePath(value: string, homeDir: string): string | null {
  if (!isTildePosixPathText(value)) return null;
  if (typeof homeDir !== "string" || !homeDir.startsWith("/")) return null;
  let home = homeDir;
  if (home.length > 1) home = home.replace(/\/+$/, "");
  if (home === "/") home = "";
  return home + value.slice(1);
}

/** True when `value` is one whole absolute Windows drive path. */
export function isAbsoluteWindowsPathText(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.length < 4 || value.length > MAX_PATH_TEXT_LENGTH) return false;
  if (!/^[A-Za-z]:[\\/]/.test(value)) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return !/[<>"|?*]/.test(value.slice(2));
}

/**
 * The path of an inline code span, when the **whole** span is one path
 * (`/…`, `C:\…` or `~/…`). Unlike running text a code span is an exact token,
 * so spaces inside it are allowed (`/Users/x/My Doc/report.md`).
 */
export function pathInCodeSpan(text: string): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  if (
    isAbsolutePosixPathText(trimmed) ||
    isAbsoluteWindowsPathText(trimmed) ||
    isTildePosixPathText(trimmed)
  ) {
    return trimmed;
  }
  return null;
}

/** Last segment of a path, for labels; handles both `/` and `\`. */
export function displayNameForPath(path: string): string {
  if (typeof path !== "string" || path.length === 0) return "";
  const trimmed = path.replace(/[\\/]+$/, "");
  if (trimmed.length === 0) return path;
  const segments = trimmed.split(/[\\/]/);
  return segments[segments.length - 1] ?? path;
}
