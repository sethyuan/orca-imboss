/**
 * Attachment limits, shared by the main-process validation layer, the built-in
 * team tools and the renderer UI so the numbers can never drift apart.
 */

/**
 * Max attachments one message may carry. The chat input bar, the DB validation
 * and the agent-session prompt's `[Attachments]` block all enforce this same
 * number, and every attachment a message carries is rendered (nothing folds).
 */
export const MAX_USER_ATTACHMENTS = 16;

/**
 * Max byte size of one attachment **whose bytes this app carries**: a
 * clipboard-synthesized paste persisted to disk, a file uploaded to a remote
 * backend, an inbound integration download, and the copies written by image
 * generation / annotation.
 *
 * Attachments referenced by an on-disk path (picked or dropped files, tool
 * attachments, folders, conversation references) travel as metadata only — the
 * model reads them in place — so no byte limit applies to them.
 */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/**
 * Max file paths a single agent tool call may attach. Same per-message cap as
 * the composer: a longer list is rejected outright, never truncated, so the
 * agent has to pick the relevant paths or spread them over several messages.
 */
export const MAX_TOOL_ATTACHMENTS = MAX_USER_ATTACHMENTS;

/**
 * Largest text document (Markdown / HTML / plain text) the attachment reader
 * loads. Generous for the documents the app produces (the largest stored
 * markdown is ~100 KB) while keeping the parse/render bounded; bigger files
 * get the reader's "too large" state with "Show in folder".
 */
export const MAX_READER_TEXT_BYTES = 1024 * 1024;

/**
 * Largest PDF the attachment reader loads. Bounded by the remote transport: a
 * channel result travels as JSON over gRPC (16 MiB envelope) and base64 costs
 * 4/3, so 10 MiB is ~13.3 MiB of JSON — the largest round size that fits with
 * envelope headroom.
 */
export const MAX_READER_PDF_BYTES = 10 * 1024 * 1024;

/**
 * Largest single subresource (CSS / JS / image / font) served to a reader HTML
 * frame. Same remote-envelope budget as a PDF.
 */
export const MAX_READER_RESOURCE_BYTES = 10 * 1024 * 1024;
