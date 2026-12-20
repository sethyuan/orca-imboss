/** The `@query` token the caret sits in. */
export interface MentionTriggerMatch {
  query: string;
  /** Index of the `@` itself in the text before the caret. */
  start: number;
}

/**
 * Match the `@query` token ending at the caret, or `null` when there is none.
 *
 * The `@` opens the employee picker unless it continues an ASCII word or
 * another `@`: `a@b.com` and `@@` stay prose, while line start, whitespace and
 * non-ASCII text or punctuation before it (`请，@qz`) all count as a boundary —
 * Chinese is written without spaces, so requiring whitespace before `@` would
 * hide the picker in the most common sentences.
 */
export function matchMentionTrigger(
  textBeforeCaret: string,
): MentionTriggerMatch | null {
  const match = /(?<![0-9A-Za-z_@])@([^\s@]*)$/.exec(textBeforeCaret);
  if (match === null) return null;
  return { query: match[1], start: match.index };
}
