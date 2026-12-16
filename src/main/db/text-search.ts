/**
 * Text-search helpers shared by the message FTS search and the chat list
 * page query (title OR message-content matching). Kept in a leaf module so
 * `chats.ts` (which also owns the paged chat query) never has to import
 * `messages.ts` — that file already imports `chats.ts` for `bumpUnread`.
 * `chat-search.ts` reuses the same helpers.
 */

/** Escape `LIKE` wildcards so user input matches literally. */
export function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Wrap user input as a literal FTS5 phrase query: quote it and escape inner
 * quotes (`"` → `""`) so punctuation is treated as plain text.
 */
export function toFtsPhrase(needle: string): string {
  return `"${needle.replace(/"/g, '""')}"`;
}

/**
 * Excerpt of `content` around the first (case-insensitive) match, with the
 * match wrapped in the markers the search surfaces highlight (`«`/`»`).
 * Without a match (the needle only appeared in a payload part that is not
 * part of the readable text) it degrades to a plain head of the text.
 */
export function excerpt(content: string, needle: string): string {
  const lower = content.toLowerCase();
  const at = lower.indexOf(needle.toLowerCase());
  if (at < 0) {
    return content.length > 80 ? `${content.slice(0, 80)}…` : content;
  }
  const start = Math.max(0, at - 24);
  const end = Math.min(content.length, at + needle.length + 40);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < content.length ? "…" : "";
  return `${prefix}${content.slice(start, at)}«${content.slice(at, at + needle.length)}»${content.slice(at + needle.length, end)}${suffix}`;
}
