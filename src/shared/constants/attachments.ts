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
 * Max byte size of a single attachment. Enforced by the main-process DB
 * validation, the built-in team tools and the composer's pasted-file store so
 * the limit can never drift between producers.
 */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/**
 * Max file paths a single agent tool call may attach. Same per-message cap as
 * the composer: a longer list is rejected outright, never truncated, so the
 * agent has to pick the relevant paths or spread them over several messages.
 */
export const MAX_TOOL_ATTACHMENTS = MAX_USER_ATTACHMENTS;
