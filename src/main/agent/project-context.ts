import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "fs";
import { join, resolve } from "path";
import { getChat, normalizeProjectDir } from "../db/chats";
import { listLatestFolderAttachmentPaths } from "../db/messages";

/**
 * Project-level `AGENTS.md` support.
 *
 * Every agent session runs in the shared workdir, so the Pi SDK's context-file
 * loading (which walks up from `cwd`) never sees the project folder a task is
 * actually about. This module resolves that folder per chat and reads its
 * instruction file, so `session.ts` can append it to the SDK's
 * `<project_context>` section after the agent-root files.
 */

/**
 * Names looked for inside a project folder, in the same priority order as the
 * Pi SDK's `loadContextFileFromDir` (the first regular file wins).
 */
export const PROJECT_INSTRUCTION_FILENAMES = [
  "AGENTS.override.md",
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
] as const;

/** Bytes read from one project instruction file; anything larger is truncated. */
export const MAX_PROJECT_INSTRUCTION_BYTES = 64 * 1024;

/** Most project folders one chat may resolve to. */
export const MAX_PROJECT_DIRS = 5;

/** How far a task group walks `from_chat_id` upward to inherit a project folder. */
const MAX_PROJECT_DIR_ANCESTOR_DEPTH = 10;

export interface ProjectContextFile {
  path: string;
  content: string;
}

/**
 * Canonical form of a path on disk (`realpath`, falling back to `resolve` when
 * it cannot be resolved) — the key used to dedupe files and to recognise a
 * project file that is already loaded as an agent-root context file.
 */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Resolve the project folders that apply to a session in `chatId`:
 *
 * 1. the chat's own `project_dir` (set by the assistant via `imb_create_chat`);
 * 2. otherwise the folder attachments of the chat's newest designation message
 *    (boss or assistant — see `listLatestFolderAttachmentPaths`);
 * 3. otherwise (a task group) whatever its spawning chat resolves to, walking
 *    `from_chat_id` upward with a depth cap and a cycle guard.
 *
 * The nearest chat that *designates* a project folder wins: if its folder(s)
 * no longer exist the result is empty, never an older ancestor's folder.
 * Returns realpath-deduped absolute directories in designation order.
 */
export function resolveProjectDirs(chatId: number): string[] {
  const dirs: string[] = [];
  const visited = new Set<number>();
  let current: number | null = chatId;
  for (
    let depth = 0;
    current !== null && depth <= MAX_PROJECT_DIR_ANCESTOR_DEPTH;
    depth += 1
  ) {
    if (visited.has(current)) break;
    visited.add(current);
    const chat = getChat(current);
    if (!chat) break;
    const designated =
      chat.projectDir !== null
        ? [chat.projectDir]
        : listLatestFolderAttachmentPaths(chat.id);
    if (designated.length === 0) {
      current = chat.fromChatId;
      continue;
    }
    for (const dir of designated) {
      if (dirs.length >= MAX_PROJECT_DIRS) break;
      const normalized = normalizeProjectDir(dir);
      if (normalized !== null && !dirs.includes(normalized)) {
        dirs.push(normalized);
      }
    }
    break;
  }
  return dirs;
}

/**
 * Read the instruction file of every project folder (the first candidate name
 * that is a regular file). Missing, unreadable or non-regular candidates are
 * skipped without throwing; a file larger than `MAX_PROJECT_INSTRUCTION_BYTES`
 * is read up to the cap and gets a trailing truncation note.
 *
 * Files whose canonical path is in `alreadyLoaded` (the agent-root context
 * files) or repeats an earlier project folder's file are omitted.
 */
export function readProjectContextFiles(
  dirs: readonly string[],
  alreadyLoaded: ReadonlySet<string> = new Set(),
): ProjectContextFile[] {
  const files: ProjectContextFile[] = [];
  const seen = new Set<string>(alreadyLoaded);
  for (const dir of dirs.slice(0, MAX_PROJECT_DIRS)) {
    const file = readInstructionFile(dir);
    if (file === null) continue;
    const key = canonicalPath(file.path);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(file);
  }
  return files;
}

function readInstructionFile(dir: string): ProjectContextFile | null {
  for (const name of PROJECT_INSTRUCTION_FILENAMES) {
    const path = join(dir, name);
    let size: number;
    try {
      const stats = statSync(path);
      if (!stats.isFile()) continue;
      size = stats.size;
    } catch {
      continue;
    }
    try {
      const content = readUtf8Capped(path, size);
      return {
        path,
        content:
          size > MAX_PROJECT_INSTRUCTION_BYTES
            ? `${content}\n\n… (truncated: file is ${size} bytes)`
            : content,
      };
    } catch (err) {
      console.error(
        `[project-context] failed to read ${path}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return null;
}

function readUtf8Capped(path: string, size: number): string {
  let content: string;
  if (size <= MAX_PROJECT_INSTRUCTION_BYTES) {
    content = readFileSync(path, "utf8");
  } else {
    const buffer = Buffer.alloc(MAX_PROJECT_INSTRUCTION_BYTES);
    const fd = openSync(path, "r");
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const read = readSync(
          fd,
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );
        if (read <= 0) break;
        offset += read;
      }
      content = buffer
        .subarray(0, trimIncompleteUtf8Tail(buffer, offset))
        .toString("utf8");
    } finally {
      closeSync(fd);
    }
  }
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

/**
 * Index just past the last complete UTF-8 sequence in `buffer[0, end)` — drops
 * a multi-byte character split by the byte cap instead of leaving U+FFFD.
 */
function trimIncompleteUtf8Tail(buffer: Buffer, end: number): number {
  let i = end - 1;
  let continuations = 0;
  while (i >= 0 && (buffer[i] & 0xc0) === 0x80 && continuations < 3) {
    i -= 1;
    continuations += 1;
  }
  if (i < 0) return end;
  const lead = buffer[i];
  const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return expected > continuations + 1 ? i : end;
}
