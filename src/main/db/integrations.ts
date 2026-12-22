import type { IntegrationPlatform } from "@shared/types";
import { getDB } from "./index";

const PLATFORMS: readonly IntegrationPlatform[] = ["wechat", "qq", "telegram"];

function isPlatform(value: unknown): value is IntegrationPlatform {
  return (
    typeof value === "string" &&
    (PLATFORMS as readonly string[]).includes(value)
  );
}

/** Platform binding of one chat (see the `chats.source*` columns). */
export interface ChatSource {
  chatId: number;
  platform: IntegrationPlatform;
  /** Platform conversation id (stable per platform). */
  session: string;
  /** Per-conversation reply credential (e.g. iLink `context_token`). */
  context: string | null;
}

/** Chat id bridged to a `(platform, session)` conversation, or null. */
export function findChatBySession(
  platform: IntegrationPlatform,
  session: string,
): number | null {
  if (!isPlatform(platform) || session.length === 0) return null;
  const row = getDB()
    .prepare(
      "SELECT id FROM chats WHERE source = ? AND source_session = ? LIMIT 1",
    )
    .get(platform, session) as { id: number } | undefined;
  return row?.id ?? null;
}

/** Platform binding of a chat, or null when the chat is local-only. */
export function getChatSource(chatId: number): ChatSource | null {
  const row = getDB()
    .prepare(
      "SELECT id, source, source_session, source_context FROM chats WHERE id = ?",
    )
    .get(chatId) as
    | {
        id: number;
        source: string | null;
        source_session: string | null;
        source_context: string | null;
      }
    | undefined;
  if (!row || !isPlatform(row.source) || !row.source_session) return null;
  return {
    chatId: row.id,
    platform: row.source,
    session: row.source_session,
    context: row.source_context ?? null,
  };
}

/** Attach (or replace) a chat's platform binding. */
export function setChatSource(
  chatId: number,
  platform: IntegrationPlatform,
  session: string,
  context: string | null,
): void {
  if (!isPlatform(platform) || session.length === 0) return;
  getDB()
    .prepare(
      "UPDATE chats SET source = ?, source_session = ?, source_context = ? WHERE id = ?",
    )
    .run(platform, session, context, chatId);
}

/**
 * Remove a chat's platform binding entirely (`source`, `source_session` and
 * `source_context`). Used when an inbound `/new` switches a conversation to a
 * new chat: the old chat keeps its history but becomes a plain local
 * conversation that is no longer labelled or forwarded to the platform.
 *
 * The caller detaches the old chat **before** binding the new one so the
 * partial unique index on `(source, source_session)` is never violated.
 */
export function detachChatSource(chatId: number): void {
  getDB()
    .prepare(
      "UPDATE chats SET source = NULL, source_session = NULL, source_context = NULL WHERE id = ?",
    )
    .run(chatId);
}

export type RebindOutcome =
  | { status: "switched"; previousChatId: number | null }
  | { status: "unchanged" }
  /** Target chat is missing, a task group, or an employee direct chat. */
  | { status: "unavailable" }
  /** Target chat already belongs to another (platform, session). */
  | { status: "conflict" };

/**
 * Move a conversation's IM binding onto another root chat in one transaction:
 * the old chat is detached first so the partial unique index on
 * `(source, source_session)` is never violated, and the validations run inside
 * the same transaction so nothing can slip in between.
 *
 * `context` is the reply credential for the target (`null` when unknown); an
 * empty string is stored as `null` rather than as a useless token.
 */
export function rebindChatSource(
  platform: IntegrationPlatform,
  session: string,
  targetChatId: number,
  context: string | null,
): RebindOutcome {
  if (!isPlatform(platform) || session.length === 0) {
    return { status: "unavailable" };
  }
  if (!Number.isSafeInteger(targetChatId) || targetChatId <= 0) {
    return { status: "unavailable" };
  }
  const safeContext =
    typeof context === "string" && context.length > 0 ? context : null;
  const db = getDB();
  return db.transaction((): RebindOutcome => {
    const target = db
      .prepare(
        "SELECT from_chat_id AS fromChatId, direct_employee_id AS directEmployeeId, " +
          "source, source_session AS sourceSession FROM chats WHERE id = ?",
      )
      .get(targetChatId) as
      | {
          fromChatId: number | null;
          directEmployeeId: number | null;
          source: string | null;
          sourceSession: string | null;
        }
      | undefined;
    if (!target) return { status: "unavailable" };
    if (target.fromChatId !== null || target.directEmployeeId !== null) {
      return { status: "unavailable" };
    }
    if (
      target.source !== null &&
      (target.source !== platform || target.sourceSession !== session)
    ) {
      return { status: "conflict" };
    }
    const previousChatId = findChatBySession(platform, session);
    if (previousChatId === targetChatId) return { status: "unchanged" };
    if (previousChatId !== null) detachChatSource(previousChatId);
    setChatSource(targetChatId, platform, session, safeContext);
    return { status: "switched", previousChatId };
  })();
}

/**
 * Refresh the stored per-conversation reply credential. `context === null`
 * clears it; an empty string is ignored (never overwrite a good token with a
 * missing one).
 */
export function updateSessionContext(
  chatId: number,
  context: string | null,
): void {
  if (context === null) {
    getDB()
      .prepare("UPDATE chats SET source_context = NULL WHERE id = ?")
      .run(chatId);
    return;
  }
  if (context.length === 0) return;
  getDB()
    .prepare("UPDATE chats SET source_context = ? WHERE id = ?")
    .run(context, chatId);
}
