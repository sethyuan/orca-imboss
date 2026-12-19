import {
  MAX_READER_PDF_BYTES,
  MAX_READER_RESOURCE_BYTES,
  MAX_READER_TEXT_BYTES,
} from "@shared/constants/attachments";
import {
  READER_SCHEME,
  readerKindForPath,
  type AttachmentDocumentResult,
  type ReaderResourceResult,
} from "@shared/attachment-reader";
import { randomUUID } from "crypto";
import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  type Stats,
} from "fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "path";

/**
 * Reading the four in-app document kinds (Markdown / HTML / PDF / plain text)
 * and serving an HTML document view's sibling resources.
 *
 * Trust model:
 * - `readAttachmentDocument` takes an absolute path that main itself resolved
 *   from a stored record (message / session entry) or a composer draft (the
 *   only place the renderer supplies a path, mirroring `files:readImageBytes`).
 *   The path is still re-checked: only the four document extensions, a regular
 *   file (never a symlink), real path re-gated, size capped before any bytes
 *   are read.
 * - HTML is served to an opaque-origin sandboxed iframe through `imb-reader:`.
 *   A random token per open names one directory; requests resolve strictly
 *   inside it (no `..`, no backslashes, symlinks must stay inside the real
 *   directory too). The scheme is not granted `bypassCSP`, `file:` access or
 *   the app's own origin, so a document's scripts can reach the network (full
 *   browser capability) and its sibling assets, but never `window.imb`, the
 *   app DOM or arbitrary local files.
 */

/** CSP sent with every HTML document the `imb-reader:` scheme serves. */
export const READER_DOCUMENT_CSP = [
  "default-src imb-reader: https: http: ws: wss: data: blob: 'unsafe-inline' 'unsafe-eval'",
  "script-src imb-reader: https: http: data: blob: 'unsafe-inline' 'unsafe-eval'",
  "style-src imb-reader: https: http: data: blob: 'unsafe-inline'",
  "img-src imb-reader: https: http: data: blob:",
  "font-src imb-reader: https: http: data: blob:",
  "media-src imb-reader: https: http: data: blob:",
  "connect-src imb-reader: https: http: ws: wss: data: blob:",
  "frame-src imb-reader: https: http: data: blob:",
].join("; ");

/**
 * Injected at the start of every HTML document served to the reader.
 *
 * Links inside the sandboxed reader frame always go through script: a real
 * click on an `<a>` to another `imb-reader:` page is treated as an external
 * protocol navigation (a user-gesture navigation to a non-http scheme), so the
 * bridge assigns `location.href` itself; every other http/https/mailto link is
 * handed to `window.open` — the existing `setWindowOpenHandler` then opens
 * safe schemes in the OS browser and denies the popup, while unsupported
 * schemes are simply suppressed.
 */
const READER_LINK_BRIDGE =
  '<script>(function(){function open(e){var t=e.target;if(!(t instanceof Element))return;var a=t.closest("a[href]");if(!a)return;var href=a.getAttribute("href");if(!href||href.charAt(0)==="#")return;var abs;try{abs=new URL(href,document.baseURI)}catch(_){return}if(abs.protocol==="imb-reader:"){e.preventDefault();window.location.href=abs.href;return}e.preventDefault();if(abs.protocol==="http:"||abs.protocol==="https:"||abs.protocol==="mailto:"){window.open(abs.href,"_blank","noopener")}}document.addEventListener("click",open,true);document.addEventListener("auxclick",open,true)})();</script>';

const RESOURCE_MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
  wasm: "application/wasm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  pdf: "application/pdf",
};

/** One served HTML document's directory + entry file. */
interface HtmlDocumentView {
  /** Real absolute directory the token may serve from. */
  root: string;
  /** Entry file name inside `root`; also the answer for `/`. */
  entry: string;
}

/** Newest token wins; older views fall out so the map stays bounded. */
const MAX_HTML_DOCUMENT_VIEWS = 64;
const htmlDocumentViews = new Map<string, HtmlDocumentView>();

/**
 * Mint an `imb-reader:` URL for an HTML document. Each open gets its own token
 * (and therefore its own opaque origin), and the URL names only the token —
 * never a filesystem path.
 */
export function createHtmlDocumentView(realPath: string): string {
  const token = randomUUID();
  htmlDocumentViews.set(token, {
    root: dirname(realPath),
    entry: basename(realPath),
  });
  for (const key of htmlDocumentViews.keys()) {
    if (htmlDocumentViews.size <= MAX_HTML_DOCUMENT_VIEWS) break;
    htmlDocumentViews.delete(key);
  }
  return `${READER_SCHEME}://${token}/`;
}

/** Parse an `imb-reader:` request URL into its token and decoded path. */
export function parseReaderRequest(
  rawUrl: string,
): { token: string; relPath: string } | null {
  if (!rawUrl.startsWith(`${READER_SCHEME}://`)) return null;
  try {
    const url = new URL(rawUrl);
    const token = url.hostname;
    if (token.length === 0) return null;
    let relPath: string;
    try {
      relPath = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    return { token, relPath };
  } catch {
    return null;
  }
}

/**
 * Read one resource for an HTML document view.
 *
 * Resolution is directory-scoped: the requested relative path may not climb
 * (`..`), carry a backslash or NUL, and after `realpath` the file must still
 * lie strictly inside the view's real root — so a symlink inside the folder
 * cannot serve a file outside it.
 */
export function resolveReaderResource(
  token: string,
  relPath: string,
): ReaderResourceResult {
  const view = htmlDocumentViews.get(token);
  if (view === undefined) return { status: "missing" };
  if (relPath.includes("\0") || relPath.includes("\\")) {
    return { status: "forbidden" };
  }
  const segments = relPath
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.some((segment) => segment === "..")) {
    return { status: "forbidden" };
  }
  const target =
    segments.length === 0
      ? join(view.root, view.entry)
      : resolve(view.root, ...segments);
  if (!isContained(view.root, target)) return { status: "forbidden" };
  let real: string;
  try {
    real = realpathSync(target);
  } catch {
    return { status: "missing" };
  }
  if (!isContained(view.root, real)) return { status: "forbidden" };
  let stats: Stats;
  try {
    stats = statSync(real);
  } catch {
    return { status: "missing" };
  }
  if (!stats.isFile()) return { status: "missing" };
  if (stats.size > MAX_READER_RESOURCE_BYTES) return { status: "too-large" };
  let bytes: Buffer;
  try {
    bytes = readFileSync(real);
  } catch {
    return { status: "missing" };
  }
  if (bytes.length > MAX_READER_RESOURCE_BYTES) {
    return { status: "too-large" };
  }
  const ext = extensionOf(target);
  const isDocument = ext === "html" || ext === "htm";
  if (isDocument) bytes = injectExternalLinkBridge(bytes);
  return {
    status: "ok",
    contentType: RESOURCE_MIME[ext] ?? "application/octet-stream",
    ...(isDocument ? { csp: READER_DOCUMENT_CSP } : {}),
    base64: bytes.toString("base64"),
  };
}

function isContained(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function extensionOf(path: string): string {
  return /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "";
}

function injectExternalLinkBridge(html: Buffer): Buffer {
  const source = html.toString("latin1");
  const script = Buffer.from(READER_LINK_BRIDGE, "latin1");
  const at = bridgeInsertOffset(source);
  return Buffer.concat([html.subarray(0, at), script, html.subarray(at)]);
}

/** Insert before `</head>` / `<body>` (keeping any `<meta charset>` first). */
function bridgeInsertOffset(source: string): number {
  const headClose = /<\/head\s*>/i.exec(source);
  if (headClose !== null) return headClose.index;
  const body = /<body\b[^>]*>/i.exec(source);
  if (body !== null) return body.index;
  const html = /<html\b[^>]*>/i.exec(source);
  if (html !== null) return html.index + html[0].length;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(source);
  if (doctype !== null) return doctype[0].length;
  return 0;
}

/**
 * Read one stored/draft attachment as a document.
 *
 * - `not-a-document`: not a file attachment, or its extension is not one of
 *   the four readable kinds.
 * - `missing`: the path no longer exists (or cannot be stat'ed).
 * - `unreadable`: not a regular file (a symlink, directory, …) or a read error.
 * - `too-large`: over the text (1 MiB) or PDF (10 MiB) cap.
 */
export function readAttachmentDocument(path: string): AttachmentDocumentResult {
  const kind = readerKindForPath(path);
  if (kind === null) {
    return { status: "unavailable", reason: "not-a-document" };
  }
  let stats: Stats;
  try {
    // `lstat`, not `stat`: a symlink is not accepted as the attachment itself
    // (same rule as `files:readImageBytes`).
    stats = lstatSync(path);
  } catch {
    return { status: "unavailable", reason: "missing" };
  }
  if (!stats.isFile()) {
    return { status: "unavailable", reason: "unreadable" };
  }
  const limit = kind === "pdf" ? MAX_READER_PDF_BYTES : MAX_READER_TEXT_BYTES;
  if (stats.size > limit) {
    return { status: "unavailable", reason: "too-large", size: stats.size };
  }
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return { status: "unavailable", reason: "missing" };
  }
  // Re-gate the real path: a link or alias must not turn an allowed name into
  // an arbitrary file (and an HTML view's directory is derived from it).
  if (readerKindForPath(real) === null) {
    return { status: "unavailable", reason: "not-a-document" };
  }
  try {
    const realStats = statSync(real);
    if (!realStats.isFile()) {
      return { status: "unavailable", reason: "unreadable" };
    }
    if (realStats.size > limit) {
      return {
        status: "unavailable",
        reason: "too-large",
        size: realStats.size,
      };
    }
    if (kind === "html") {
      return {
        status: "ok",
        kind,
        url: createHtmlDocumentView(real),
        size: realStats.size,
      };
    }
    const bytes = readFileSync(real);
    if (bytes.length > limit) {
      return { status: "unavailable", reason: "too-large", size: bytes.length };
    }
    if (kind === "pdf") {
      return {
        status: "ok",
        kind,
        base64: bytes.toString("base64"),
        size: bytes.length,
      };
    }
    return {
      status: "ok",
      kind,
      text: bytes.toString("utf8"),
      size: bytes.length,
    };
  } catch {
    return { status: "unavailable", reason: "unreadable" };
  }
}

/** Anything a stored record or a draft attachment hands the reader. */
export interface AttachmentRecordLike {
  path?: string;
  kind?: "file" | "folder" | "chat";
}

/**
 * Read a stored/draft attachment record. Main resolves the record from the
 * message/session itself; a draft attachment is the one path the renderer
 * supplies (extension- and size-gated exactly like `readAttachmentDocument`).
 */
export function readAttachmentRecord(
  attachment: AttachmentRecordLike,
): AttachmentDocumentResult {
  if (attachment.kind !== undefined && attachment.kind !== "file") {
    return { status: "unavailable", reason: "not-a-document" };
  }
  const path = attachment.path;
  if (typeof path !== "string" || path.length === 0) {
    return { status: "unavailable", reason: "not-a-document" };
  }
  if (!isAbsolute(path)) {
    return { status: "unavailable", reason: "unreadable" };
  }
  return readAttachmentDocument(path);
}
