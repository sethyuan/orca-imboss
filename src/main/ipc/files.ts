import { MAX_ATTACHMENT_BYTES } from "@shared/constants/attachments";
import { MAX_ANNOTATION_SOURCE_BYTES } from "@shared/constants/image-annotation";
import {
  imageMimeForPath,
  isPreviewableImagePath,
} from "@shared/image-attachments";
import { readerKindForPath } from "@shared/attachment-reader";
import { t } from "@shared/l10n";
import { displayNameForPath, type PathTargetInfo } from "@shared/path-links";
import { basename, isAbsolute } from "path";
import { randomUUID } from "crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
  type Stats,
} from "fs";
import { getRevealer } from "../platform";
import { resolveMessagePath } from "../message-paths";
import {
  deletePastedFile,
  savePastedFile,
  saveUploadedFile,
} from "../attachments";
import {
  readAttachmentDocument,
  resolveReaderResource,
} from "../attachment-reader";
import {
  createDirectory,
  createTransferTempPath,
  listDirectories,
} from "../file-browser";
import { showOpenDialog } from "./dialog";
import { assertInteger, assertString } from "./helpers";
import type { Binder } from "../rpc/types";

/** Most path candidates one `files:existingPaths` probe may carry. */
const MAX_EXISTENCE_QUERY = 256;

/**
 * Directory extensions the OS treats as a *package* (one item, e.g. an app) rather
 * than a folder: `openPath` on one launches/opens it as an application. A path
 * link can come from message content (external text), so such a target is only
 * revealed in its parent folder instead of being opened.
 */
const BUNDLE_DIRECTORY_EXTENSIONS = new Set([
  ".app",
  ".appex",
  ".bundle",
  ".framework",
  ".kext",
  ".plugin",
  ".prefpane",
  ".qlgenerator",
  ".rtfd",
  ".scptd",
  ".service",
  ".workflow",
  ".xcodeproj",
  ".xcworkspace",
  ".xpc",
]);

/** True for a package directory (`.app`, `.bundle`, …), following symlinks. */
function isBundleDirectory(path: string): boolean {
  let real = path;
  try {
    real = realpathSync(path);
  } catch {
    // Not resolvable: judge by the given name only.
  }
  for (const candidate of [path, real]) {
    const trimmed = candidate.replace(/[\\/]+$/, "");
    const ext = /\.[^./\\]+$/.exec(basename(trimmed))?.[0]?.toLowerCase();
    if (ext !== undefined && BUNDLE_DIRECTORY_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

export function registerFileHandlers(bind: Binder): void {
  // Persist bytes pasted into the composer that have no backing file on disk
  // (screenshots / copied image data). The renderer must send a generated,
  // non-authoritative `name`/`type`; main sanitizes both and owns the path.
  bind(
    "files:savePastedFile",
    (_ctx, chatId: unknown, name: unknown, type: unknown, data: unknown) => {
      const safeChatId = assertInteger(chatId, "chat id");
      const safeName = assertString(name, "file name");
      const safeType = assertString(type, "file type");
      return savePastedFile(safeChatId, safeName, safeType, toBuffer(data));
    },
  );

  /**
   * Store a file the *remote client* uploaded (a file picked on the user's
   * machine, which the backend cannot read by path). Reached through the
   * transport's `Upload` stream, which appends the bytes as the last argument —
   * so the signature is the same shape as `files:savePastedFile`.
   *
   * The reply carries the backend path, which is what the agent will read and
   * what an `imb-file:` preview URL is built from.
   */
  bind(
    "files:uploadAttachment",
    (_ctx, chatId: unknown, name: unknown, type: unknown, data: unknown) => {
      const safeChatId = assertInteger(chatId, "chat id");
      const safeName = assertString(name, "file name");
      const safeType = assertString(type, "file type");
      return saveUploadedFile(safeChatId, safeName, safeType, toBuffer(data));
    },
  );

  /**
   * The bytes of one picture, as a `data:` URL.
   *
   * Needed because `imb-file:` deliberately withholds them from the renderer
   * (no `corsEnabled`, no `supportFetchAPI`: an `<img>` may *show* it, a canvas
   * may not read it). Baking an annotated copy therefore has to be handed the
   * pixels by main.
   *
   * Trust model is the one the `imb-file:` handler already enforces, plus a
   * tighter size cap: absolute path, previewable-image extension, regular file,
   * and at most `MAX_ANNOTATION_SOURCE_BYTES`. A `data:` URL (rather than a
   * Buffer) keeps the reply JSON-shaped, so the remote transport can carry it
   * without a second framing protocol.
   */
  bind("files:readImageBytes", (_ctx, path: unknown) => {
    const safePath = assertString(path, "image path");
    if (!isAbsolute(safePath)) {
      throw new Error("The image path must be absolute.");
    }
    if (!isPreviewableImagePath(safePath)) {
      throw new Error("Only image files can be read for annotation.");
    }
    // Ownership checks, in order of cost. `lstat` (not `stat`) on purpose: it does
    // **not** follow a symlink, so a link named `linked.png` cannot be used to read
    // the bytes of whatever it points at (the extension gate would otherwise only
    // see the link's own name — the hole QA found with `linked.png -> /etc/hosts`).
    let size = 0;
    try {
      const stats = lstatSync(safePath);
      if (!stats.isFile()) throw new Error("not a regular file");
      size = stats.size;
    } catch {
      throw new Error("The image does not exist.");
    }
    if (size === 0 || size > MAX_ANNOTATION_SOURCE_BYTES) {
      throw new Error("The image is too large to annotate.");
    }
    // Belt and braces: resolve the real path and re-apply the image gate to *it*, so
    // a link planted inside an allowed folder cannot smuggle a non-image through
    // either (a no-op for a plain file, which is the only case that reaches here).
    let realPath = safePath;
    try {
      realPath = realpathSync(safePath);
    } catch {
      throw new Error("The image does not exist.");
    }
    if (!isPreviewableImagePath(realPath)) {
      throw new Error("Only image files can be read for annotation.");
    }
    const bytes = readFileSync(realPath);
    const mime = imageMimeForPath(realPath);
    return { mime, dataUrl: `data:${mime};base64,${bytes.toString("base64")}` };
  });

  // Remove the on-disk copy of a pasted attachment when its chip is discarded.
  // Main verifies the path belongs to the pasted store before deleting, so a
  // disk-backed user file (original path) is never removed.
  bind("files:deletePastedFile", (_ctx, path: unknown) => {
    deletePastedFile(assertString(path, "attachment path"));
  });

  /**
   * Read one composer-draft attachment as a document (Markdown / HTML / PDF /
   * plain text) for the reader.
   *
   * A draft has no stored id or messageId, so the renderer supplies the path it
   * already holds in draft state — the same trust model as
   * `files:readImageBytes`: main still gates the extension, caps the size and
   * refuses anything but a regular file, and the renderer can only ever ask for
   * one of those four readable kinds.
   */
  bind("files:readDraftDocument", (_ctx, path: unknown) => {
    const safePath = resolveMessagePath(assertString(path, "attachment path"));
    if (safePath === null) {
      throw new Error("The attachment path must be absolute.");
    }
    return readAttachmentDocument(safePath);
  });

  /**
   * One resource of an `imb-reader:` HTML document view (the document itself +
   * sibling CSS / JS / images / fonts). The renderer never names files: the
   * token was minted by main for one document's directory and the resolver
   * enforces containment. Served over the channel table so a remote shell can
   * proxy it with the same contract.
   */
  bind("files:readerResource", (_ctx, token: unknown, relPath: unknown) => {
    const safeToken = assertString(token, "reader token");
    if (
      relPath !== undefined &&
      relPath !== null &&
      typeof relPath !== "string"
    ) {
      throw new Error("The resource path must be a string.");
    }
    return resolveReaderResource(
      safeToken,
      typeof relPath === "string" ? relPath : "",
    );
  });

  // Choose one or more folders from the native directory dialog. The path
  // always originates in main (never a renderer-supplied string), matching the
  // workdir picker and the reveal IPC's trust model. A folder is attached by
  // path only — no bytes are copied; the model reads the directory in place.
  bind("files:chooseDirectories", async () => {
    const paths = await showOpenDialog({
      title: t("Select folder"),
      properties: ["openDirectory", "multiSelections"],
    });
    if (!paths) return null;
    return paths
      .filter((path) => isAbsolute(path))
      .map((path) => ({ name: basename(path), path }));
  });

  /**
   * Remote path picking (see `src/main/file-browser.ts`): the client has no
   * access to the backend's filesystem, so "choose a folder" becomes "browse it".
   * Directories only — every flow that needs a path needs a folder.
   */
  bind("files:listDir", (_ctx, path: unknown) => {
    if (path !== undefined && path !== null && typeof path !== "string") {
      throw new Error("path must be a string.");
    }
    return listDirectories(path as string | undefined);
  });

  bind("files:createDirectory", (_ctx, parent: unknown, name: unknown) =>
    createDirectory(
      assertString(parent, "parent path"),
      assertString(name, "folder name"),
    ),
  );

  /**
   * Answer which of a batch of candidate paths from message text exist on disk.
   * A path only becomes a link once it is in the answer, so nothing fabricated
   * in prose gets link styling. Each candidate is answered with the string the
   * renderer sent (so `~/…` keeps its original spelling) after resolving it
   * through `resolveMessagePath`. Bounded in count and length; only `exists` is
   * checked (no reads, no type inspection).
   */
  bind("files:existingPaths", (_ctx, paths: unknown): string[] => {
    if (!Array.isArray(paths)) return [];
    const existing: string[] = [];
    const seen = new Set<string>();
    for (const value of paths.slice(0, MAX_EXISTENCE_QUERY)) {
      if (typeof value !== "string" || seen.has(value)) continue;
      seen.add(value);
      const target = resolveMessagePath(value);
      if (target === null) continue;
      try {
        if (existsSync(target)) existing.push(value);
      } catch {
        // Unreadable path: treated as missing.
      }
    }
    return existing;
  });

  /**
   * Classify one path that a message rendered as a path link (see
   * `shared/path-links.ts`): does it exist, is it a folder, and which reader or
   * image viewer can show it. Read-only — no bytes are read.
   */
  bind("files:pathTarget", (_ctx, path: unknown): PathTargetInfo => {
    const label = typeof path === "string" ? path : "";
    const empty: PathTargetInfo = {
      status: "missing",
      name: displayNameForPath(label),
      size: null,
      readerKind: null,
      image: false,
    };
    const target = resolveMessagePath(path);
    if (target === null) return empty;
    let stats: Stats;
    try {
      stats = statSync(target);
    } catch {
      return empty;
    }
    if (stats.isDirectory()) return { ...empty, status: "folder" };
    if (!stats.isFile()) return empty;
    return {
      status: "file",
      name: empty.name,
      size: stats.size,
      readerKind: readerKindForPath(target),
      image: isPreviewableImagePath(target),
    };
  });

  /**
   * Open a folder in the OS file manager (a path link whose target is a
   * directory). Only an existing absolute directory is accepted: this handler
   * never hands an arbitrary file to `openPath`. A package directory (`.app`,
   * `.bundle`, …) would be *launched* by `openPath`, so it is revealed in its
   * parent folder instead — the path may come from message content.
   */
  bind("files:openFolderPath", async (_ctx, path: unknown) => {
    const target = resolveMessagePath(assertString(path, "folder path"));
    if (target === null) {
      throw new Error("The folder path must be absolute.");
    }
    let stats: Stats;
    try {
      stats = statSync(target);
    } catch {
      throw new Error("The folder does not exist.");
    }
    if (!stats.isDirectory()) {
      throw new Error("The path is not a folder.");
    }
    if (isBundleDirectory(target)) {
      getRevealer().showItemInFolder(target);
      return;
    }
    const error = await getRevealer().openPath(target);
    if (error) throw new Error(error);
  });

  /**
   * Reveal a file in its folder (a path link whose target has no reader).
   * `showItemInFolder` only selects the item — it never runs the file.
   */
  bind("files:revealPath", (_ctx, path: unknown) => {
    const target = resolveMessagePath(assertString(path, "path"));
    if (target === null) {
      throw new Error("The path must be absolute.");
    }
    if (!existsSync(target)) {
      throw new Error("The path does not exist.");
    }
    getRevealer().showItemInFolder(target);
  });

  /**
   * Put arbitrary local bytes on the backend for a one-shot flow (importing a
   * backup or an employee package the user picked on their machine). Writes into
   * the transfer temp folder and returns the path, which the caller then hands
   * to the channel that reads archives.
   */
  bind("files:stageUpload", (_ctx, name: unknown, data: unknown) => {
    const safeName = assertString(name, "file name");
    if (safeName.length > 200) throw new Error("The file name is too long.");
    // Streamed uploads (large imports) arrive as a path the transport already
    // wrote to disk; small ones as bytes. Both end up as a path the caller can
    // hand to the archive-reading channel.
    if (typeof data === "string") {
      if (!isAbsolute(data)) {
        throw new Error("The uploaded file path must be absolute.");
      }
      return { name: safeName, path: data, size: statSync(data).size };
    }
    const bytes = toBuffer(data);
    const path = createTransferTempPath(safeName, randomUUID());
    writeFileSync(path, bytes, { mode: 0o600 });
    return { name: safeName, path, size: bytes.length };
  });

  /**
   * Mint a backend path an export can be written to, for the client to download.
   * The token keeps concurrent exports (and retries) apart; the client never
   * chooses the directory, only the file name.
   */
  bind("files:tempPath", (_ctx, name: unknown) => {
    const safeName = assertString(name, "file name");
    if (safeName.length > 200) throw new Error("The file name is too long.");
    return createTransferTempPath(safeName, randomUUID());
  });
}

/** Coerce renderer bytes to a `Buffer`, rejecting oversized payloads early. */
function toBuffer(value: unknown): Buffer {
  if (value instanceof ArrayBuffer) {
    if (value.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error("Attachment is too large.");
    }
    return Buffer.from(value);
  }
  if (ArrayBuffer.isView(value)) {
    if (value.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new Error("Attachment is too large.");
    }
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error("file data must be a Uint8Array or ArrayBuffer.");
}
