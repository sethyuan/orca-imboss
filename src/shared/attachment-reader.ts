/**
 * Attachment-document helpers shared by the renderer (which decides which
 * attachment chips open the reader) and the main process (which gates the
 * read channels and the `imb-reader:` protocol by path extension). Keeping the
 * classifier in one place is the same rule as `image-attachments.ts`: a
 * document the renderer offers must be one main is willing to serve.
 *
 * Classification is **extension-only**, on purpose: main has only the on-disk
 * path and the two sides must agree on what is readable. HTML is served with
 * full browser capability in an opaque-origin sandbox (see
 * `src/main/attachment-reader.ts`), the other three are rendered in-app by the
 * reader.
 */

export type ReaderKind = "markdown" | "html" | "pdf" | "text";

const EXT_TO_KIND: Record<string, ReaderKind> = {
  md: "markdown",
  markdown: "markdown",
  mdown: "markdown",
  html: "html",
  htm: "html",
  pdf: "pdf",
  txt: "text",
};

/** Scheme the HTML reader frame loads from (`src/main/reader-protocol.ts`). */
export const READER_SCHEME = "imb-reader";

function kindForExtension(ext: string): ReaderKind | null {
  return EXT_TO_KIND[ext.trim().toLowerCase()] ?? null;
}

/** ReaderKind for an attachment display name, or `null` when not readable. */
export function readerKindForAttachment(name: string): ReaderKind | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name ?? "")?.[1];
  return ext === undefined ? null : kindForExtension(ext);
}

/** ReaderKind for an on-disk path (the authoritative check on main). */
export function readerKindForPath(path: string): ReaderKind | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path ?? "")?.[1];
  return ext === undefined ? null : kindForExtension(ext);
}

/** Why an attachment document could not be read. */
export type AttachmentDocumentUnavailableReason =
  "not-a-document" | "missing" | "too-large" | "unreadable";

/**
 * Result of reading one attachment document.
 *
 * - `markdown` / `text`: UTF-8 `text` (capped by `MAX_READER_TEXT_BYTES`).
 * - `html`: an `imb-reader:` URL for the sandboxed iframe; the document and
 *   its sibling resources are served by the protocol handler.
 * - `pdf`: bytes as base64 (capped by `MAX_READER_PDF_BYTES`; the renderer
 *   turns them into a `blob:` URL for Chromium's PDF viewer).
 * - `unavailable`: an expected failure the reader shows as a state block.
 */
export type AttachmentDocumentResult =
  | { status: "ok"; kind: "markdown" | "text"; text: string; size: number }
  | { status: "ok"; kind: "html"; url: string; size: number }
  | { status: "ok"; kind: "pdf"; base64: string; size: number }
  | {
      status: "unavailable";
      reason: AttachmentDocumentUnavailableReason;
      /** Actual size in bytes when known (e.g. `too-large`). */
      size?: number;
    };

/** Result of serving one resource of an `imb-reader:` HTML view. */
export type ReaderResourceResult =
  | {
      status: "ok";
      contentType: string;
      /** Present for HTML documents; restricts scripts/network to safe schemes. */
      csp?: string;
      base64: string;
    }
  | { status: "missing" | "forbidden" | "too-large" };
