import type { MessageStep } from "@shared/types";
import { getDB } from "./index";
import { parseNumberArray } from "./json";
import { parseGroupChatId, parseSteps } from "./message-payload";

/**
 * Reads behind the work-status view (one room = one task group or one employee
 * direct chat).
 *
 * Only the queries live here — the room snapshot also needs employee rows and
 * live run state, which belong to other layers; `main/work-status.ts` composes
 * the three.
 *
 * The candidate query is the one that keeps the board's promise ("every chat
 * someone is working in right now"): the caller passes the chat ids that *can* be
 * a room (a live run), plus the root chats of those runs, so a busy history can
 * never crowd a still-running chat out of the snapshot. The limits below only
 * bound the transient payload, and whatever they drop is reported as
 * `truncated`.
 */

/** SQLite's default limit on host parameters per statement is well above this. */
const CHUNK = 400;

/** Rows fetched per chunk; far more than one board can show, so ordering is safe. */
const ROW_LIMIT = 200;

/** Bare chat row of a room: a task group or an employee direct chat. */
export interface RoomChatRow {
  chatId: number;
  title: string;
  participants: number[];
  /** UNIX seconds of the chat's last message (or its creation, if none). */
  lastMessageAt: number;
  /** The conversation that spawned this task group (its orchestration chat). */
  fromChatId: number | null;
  /** The employee a direct chat belongs to; `null` for a task group. */
  directEmployeeId: number | null;
}

/** Latest progress card observed for one task group. */
export interface RoomProgressRow {
  chatId: number;
  messageId: number;
  title: string;
  steps: MessageStep[];
  at: number;
}

/** Latest message one employee posted in a room while waking someone. */
export interface RoomBubbleRow {
  chatId: number;
  employeeId: number;
  messageId: number;
  kind: string;
  content: string;
  at: number;
}

/**
 * The newest unanswered question card of one room.
 *
 * `chatId` is the chat the card is posted in (the assistant's card lives in the
 * boss's chat, a direct chat's card in that direct chat), `groupChatId` the room
 * the wait belongs to — a task group, or the direct chat itself.
 */
export interface RoomAskRow {
  chatId: number;
  groupChatId: number;
  messageId: number;
  at: number;
}

interface RoomChatRaw {
  id: number;
  title: string;
  participants: string;
  last_message_at: number;
  created_at: number;
  from_chat_id: number | null;
  direct_employee_id: number | null;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function toRoomChatRow(row: RoomChatRaw): RoomChatRow {
  return {
    chatId: row.id,
    title: row.title,
    participants: parseNumberArray(row.participants),
    lastMessageAt: row.last_message_at || row.created_at,
    fromChatId: row.from_chat_id,
    directEmployeeId: row.direct_employee_id,
  };
}

/**
 * Chats that may be a room, newest-created first: task groups and employee direct
 * chats.
 *
 * - `candidateIds`: every chat with a live employee run in it;
 * - `parentIds`: root chats with a live run — their groups are candidates too,
 *   because the assistant's own run happens in the root chat, not in the group.
 *
 * A direct chat is a root chat (`from_chat_id IS NULL`), so it can only arrive
 * through `candidateIds`: it has no parent to fan out from, and the boss's
 * conversation with the assistant is deliberately not a room.
 *
 * Newest first because the row limit must drop the *oldest* chats (the board keeps
 * its rooms in first-appearance order and the snapshot is that order's baseline, see
 * `main/work-status.ts`); `id` is the creation order — `chats.id` is AUTOINCREMENT, so
 * it is monotonic, while `created_at` only has second precision.
 */
export function listRoomChatCandidates(
  candidateIds: readonly number[],
  parentIds: readonly number[],
): RoomChatRow[] {
  const ids = [
    ...new Set(candidateIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
  ];
  const parents = [
    ...new Set(parentIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
  ];
  if (ids.length === 0 && parents.length === 0) return [];

  const idChunks = chunk(ids, CHUNK);
  const parentChunks = chunk(parents, CHUNK);
  const batches = Math.max(idChunks.length, parentChunks.length);
  const rows = new Map<number, RoomChatRaw>();

  for (let index = 0; index < batches; index += 1) {
    const idPart = idChunks[index] ?? [];
    const parentPart = parentChunks[index] ?? [];
    const conditions: string[] = [];
    const params: number[] = [];
    if (idPart.length > 0) {
      conditions.push(`id IN (${idPart.map(() => "?").join(",")})`);
      params.push(...idPart);
    }
    if (parentPart.length > 0) {
      conditions.push(
        `from_chat_id IN (${parentPart.map(() => "?").join(",")})`,
      );
      params.push(...parentPart);
    }
    const fetched = getDB()
      .prepare(
        "SELECT id, title, participants, last_message_at, created_at, from_chat_id, " +
          "direct_employee_id " +
          "FROM chats WHERE (from_chat_id IS NOT NULL OR direct_employee_id IS NOT NULL) " +
          `AND (${conditions.join(" OR ")}) ` +
          "ORDER BY id DESC LIMIT ?",
      )
      .all(...params, ROW_LIMIT) as RoomChatRaw[];
    for (const row of fetched) rows.set(row.id, row);
  }

  return [...rows.values()]
    .sort((a, b) => b.id - a.id)
    .slice(0, ROW_LIMIT)
    .map(toRoomChatRow);
}

/**
 * The newest progress card of every task group, keyed by the group it reports
 * on, walking the cards newest-first and keeping the first hit.
 *
 * Bounded by `idx_messages_progress` (partial index over `kind = 'progress'`) so
 * this scans cards, never the whole message table. It is also what decides which
 * groups can be in progress at all, so it must not be limited.
 */
export function listLatestProgressByGroup(): Map<number, RoomProgressRow> {
  const rows = getDB()
    .prepare(
      "SELECT id, content, steps, created_at FROM messages " +
        "WHERE kind = 'progress' ORDER BY id DESC",
    )
    .all() as Array<{
    id: number;
    content: string;
    steps: string | null;
    created_at: number;
  }>;
  const result = new Map<number, RoomProgressRow>();
  for (const row of rows) {
    const chatId = parseGroupChatId(row.steps);
    if (chatId === null || result.has(chatId)) continue;
    const steps = parseSteps(row.steps);
    if (steps === null || steps.length === 0) continue;
    result.set(chatId, {
      chatId,
      messageId: row.id,
      title: row.content,
      steps,
      at: row.created_at,
    });
  }
  return result;
}

/**
 * The newest notifying message of every sender, for the given task groups.
 *
 * "Notifying" = the message woke at least one participant, which is what the
 * room's message bubble is about. One grouped query rather than a newest-first
 * scan: a long-lived database accumulates notifying messages forever, and the
 * board only ever wants the last one per `(chat, sender)`. Bounded by
 * `idx_messages_notify` (partial index over `notify IS NOT NULL`).
 */
export function listLatestNotifyBySender(
  chatIds: readonly number[],
): RoomBubbleRow[] {
  const result: RoomBubbleRow[] = [];
  const ids = chatIds.filter((id) => Number.isSafeInteger(id) && id > 0);
  for (const part of chunk(ids, CHUNK)) {
    if (part.length === 0) continue;
    const rows = getDB()
      .prepare(
        `SELECT m.id, m.chat_id, m.sender_employee_id, m.kind, m.content, m.notify, m.created_at
           FROM messages m
           JOIN (
             SELECT chat_id, sender_employee_id, MAX(id) AS max_id
               FROM messages
              WHERE notify IS NOT NULL AND sender_employee_id IS NOT NULL
                AND chat_id IN (${part.map(() => "?").join(",")})
              GROUP BY chat_id, sender_employee_id
           ) latest ON latest.max_id = m.id`,
      )
      .all(...part) as Array<{
      id: number;
      chat_id: number;
      sender_employee_id: number | null;
      kind: string;
      content: string;
      notify: string | null;
      created_at: number;
    }>;
    for (const row of rows) {
      if (row.sender_employee_id === null) continue;
      if ((row.notify ?? "") === "") continue;
      result.push({
        chatId: row.chat_id,
        employeeId: row.sender_employee_id,
        messageId: row.id,
        kind: row.kind || "text",
        content: row.content,
        at: row.created_at,
      });
    }
  }
  return result;
}

/** Latest message of one chat — a direct room's screen, and its bubble. */
export interface RoomLatestRow {
  chatId: number;
  messageId: number;
  /** Author, or `null` when the boss wrote it. */
  employeeId: number | null;
  kind: string;
  content: string;
  at: number;
}

/** Message kinds a direct room can show as its latest message. */
const DISPLAYABLE_LATEST_KINDS = ["text", "image", "ask"] as const;

/**
 * The newest message of every given chat.
 *
 * Direct rooms need it twice: their screen shows what the conversation is on right
 * now (a direct chat has no progress card), and that message becomes the
 * employee's bubble when the employee wrote it. One grouped query rather than a
 * newest-first scan, bounded by `idx_messages_chat_created`.
 *
 * Only kinds that read as a message count (`DISPLAYABLE_LATEST_KINDS`): an
 * `answer`'s body is the answers JSON and an app notice (`error`,
 * `interrupted`, `ack`) is not conversation, so neither may stand in for the
 * conversation's content — the newest readable message is the honest one.
 */
export function listLatestMessageByChat(
  chatIds: readonly number[],
): RoomLatestRow[] {
  const result: RoomLatestRow[] = [];
  const ids = chatIds.filter((id) => Number.isSafeInteger(id) && id > 0);
  const kinds = DISPLAYABLE_LATEST_KINDS.map(() => "?").join(", ");
  for (const part of chunk(ids, CHUNK)) {
    if (part.length === 0) continue;
    const rows = getDB()
      .prepare(
        `SELECT m.id, m.chat_id, m.sender_employee_id, m.kind, m.content, m.created_at
           FROM messages m
           JOIN (
             SELECT chat_id, MAX(id) AS max_id
               FROM messages
              WHERE chat_id IN (${part.map(() => "?").join(",")})
                AND kind IN (${kinds})
              GROUP BY chat_id
           ) latest ON latest.max_id = m.id`,
      )
      .all(...part, ...DISPLAYABLE_LATEST_KINDS) as Array<{
      id: number;
      chat_id: number;
      sender_employee_id: number | null;
      kind: string;
      content: string;
      created_at: number;
    }>;
    for (const row of rows) {
      result.push({
        chatId: row.chat_id,
        messageId: row.id,
        employeeId: row.sender_employee_id,
        kind: row.kind || "text",
        content: row.content,
        at: row.created_at,
      });
    }
  }
  return result;
}

/** Answers read per card when deciding whether it was replied to (a few at most). */
const ANSWER_LOOKAHEAD = 50;

/** Newest cards examined before giving up (the index bounds this; a safety cap). */
const ASK_SCAN_LIMIT = 500;

/**
 * Does one `answer` row reply to the card `askId`?
 *
 * Same rule as the thread's pairing (`renderer/.../chat/ask-answer.ts`,
 * `pairAskAnswers`): an explicit `askMessageId` is authoritative, and an `answer`
 * written before that link existed claims the most recent card still unanswered —
 * which, for the newest card of a chat, is that card. Unparsable payloads are not
 * answers at all (the thread's parser drops them too).
 */
function answersAsk(content: string, askId: number): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const payload = parsed as Record<string, unknown>;
  if (!Array.isArray(payload["answers"])) return false;
  const linked = payload["askMessageId"];
  if (typeof linked === "number") return linked === askId;
  return true;
}

/**
 * The question cards nobody answered yet, one per room (its newest card — an
 * older card of the same room never outlives it on the board).
 *
 * A **task group's** card counts only when it names the group it reports on
 * (written by `imb_ask` as the `steps` blob's `chatId`, the same link progress
 * cards use): a card with no group — a question about the boss's chat itself —
 * belongs to no room, and guessing one would put the wait on the wrong door. The
 * group must still exist as a task group, so a card left behind by a deleted
 * group never surfaces.
 *
 * A card posted in a **direct chat** (`chats.direct_employee_id`) needs no link:
 * the conversation is its own room, and the wait belongs to the employee the boss
 * is talking to there.
 *
 * A full walk of the `ask` rows is affordable (cards are rare — a handful in a
 * chat's life) and bounded by `idx_messages_ask`.
 */
export function listPendingAsks(): RoomAskRow[] {
  const db = getDB();
  const cards = db
    .prepare(
      "SELECT id, chat_id, steps, content, created_at FROM messages " +
        "WHERE kind = 'ask' ORDER BY id DESC LIMIT ?",
    )
    .all(ASK_SCAN_LIMIT) as Array<{
    id: number;
    chat_id: number;
    steps: string | null;
    content: string;
    created_at: number;
  }>;
  const answers = db.prepare(
    "SELECT content FROM messages " +
      "WHERE chat_id = ? AND kind = 'answer' AND id > ? ORDER BY id LIMIT ?",
  );
  const groupExists = db.prepare(
    "SELECT 1 FROM chats WHERE id = ? AND from_chat_id IS NOT NULL",
  );
  const directChatExists = db.prepare(
    "SELECT 1 FROM chats WHERE id = ? AND direct_employee_id IS NOT NULL",
  );

  const result: RoomAskRow[] = [];
  const claimed = new Set<number>();
  for (const card of cards) {
    const linked = parseGroupChatId(card.steps);
    let roomChatId = linked;
    if (roomChatId === null) {
      // No link: only a direct chat can claim the card, and as its own room.
      if (directChatExists.get(card.chat_id) === undefined) continue;
      roomChatId = card.chat_id;
    }
    if (claimed.has(roomChatId)) continue;
    claimed.add(roomChatId);
    if (linked !== null && groupExists.get(linked) === undefined) continue;
    const replies = answers.all(
      card.chat_id,
      card.id,
      ANSWER_LOOKAHEAD,
    ) as Array<{ content: string }>;
    if (replies.some((reply) => answersAsk(reply.content, card.id))) continue;
    result.push({
      chatId: card.chat_id,
      groupChatId: roomChatId,
      messageId: card.id,
      at: card.created_at,
    });
  }
  return result;
}
