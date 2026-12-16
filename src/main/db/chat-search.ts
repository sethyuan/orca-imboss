import { chatPreviewBodyText } from "@shared/chat-preview";
import { createChatTitleResolver } from "./chats";
import { getDB } from "./index";
import { parseNumberArray } from "./json";
import {
  parseAttachmentTotal,
  parseAttachments,
  parseImageStatus,
  parseSteps,
} from "./message-payload";
import { escapeLike, excerpt, toFtsPhrase } from "./text-search";

export const CHAT_SEARCH_DEFAULT_LIMIT = 20;
export const CHAT_SEARCH_MAX_LIMIT = 50;
export const CHAT_SEARCH_MAX_KEYWORD_LENGTH = 200;

export type ChatSearchKind = "all" | "chat" | "group" | "direct";
export type ChatSearchHitKind = Exclude<ChatSearchKind, "all">;

export interface ChatSearchFilter {
  /** Only conversations this employee participates in (or owns as a direct chat). */
  employeeId?: number;
  /** Only task group chats directly spawned by this root conversation. */
  rootChatId?: number;
  /** Matches the chat title or any message content (phrase/substring). */
  keyword?: string;
  kind?: ChatSearchKind;
  /** Inclusive UNIX-second bounds on message activity. */
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
}

export interface ChatSearchParticipant {
  id: number;
  /** `null` when the id no longer resolves to an employee record. */
  name: string | null;
}

/** One message matching `keyword`, projected to what the caller needs to locate it. */
export interface ChatSearchMatch {
  messageId: number;
  createdAt: number;
  senderEmployeeId: number | null;
  snippet: string;
}

export interface ChatSearchHit {
  chatId: number;
  title: string;
  kind: ChatSearchHitKind;
  source: string | null;
  fromChatId: number | null;
  participants: ChatSearchParticipant[];
  createdAt: number;
  lastMessageAt: number;
  /** Non-`ack` messages in the conversation. */
  messageCount: number;
  /** Latest content match inside the requested window; omitted for title-only hits. */
  match?: ChatSearchMatch;
}

export interface ChatSearchResult {
  chats: ChatSearchHit[];
  hasMore: boolean;
}

interface SearchChatRow {
  id: number;
  title: string | null;
  participants: string | null;
  from_chat_id: number | null;
  direct_employee_id: number | null;
  source: string | null;
  created_at: number;
  last_message_at: number;
}

interface MatchMessageRow {
  id: number;
  sender_employee_id: number | null;
  kind: string | null;
  content: string;
  steps: string | null;
  attachments: string | null;
  image_status: string | null;
  created_at: number;
}

/**
 * Search conversations (root chats, task groups, employee direct chats) by
 * participant, keyword and message-time window. Read-only: no cursor or chat
 * state is touched.
 *
 * Semantics:
 * - `keyword` matches the title OR a message content (3+ chars via the FTS
 *   trigram index, shorter via `LIKE` so 1-2 char Chinese queries still work);
 *   `ack` rows are never matched.
 * - `from`/`to` (inclusive, UNIX seconds) require at least one non-`ack`
 *   message inside the window; when `keyword` hits message content, the matched
 *   message must also fall inside it.
 * - `kind` is derived from the row: a spawned chat is `group`, a root chat with
 *   `direct_employee_id` is `direct`, every other root chat is `chat`.
 * - `rootChatId` narrows to the task group chats **directly** spawned by that
 *   conversation (`from_chat_id = rootChatId`, i.e. kind `group`); the root
 *   itself and deeper descendants are not returned.
 * - Results are ordered newest-active first (`last_message_at DESC, id DESC`).
 */
export function searchChats(filter: ChatSearchFilter = {}): ChatSearchResult {
  const db = getDB();
  const limit = clampInteger(
    filter.limit,
    CHAT_SEARCH_DEFAULT_LIMIT,
    1,
    CHAT_SEARCH_MAX_LIMIT,
  );
  const offset = clampInteger(filter.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const keyword = (filter.keyword ?? "")
    .trim()
    .slice(0, CHAT_SEARCH_MAX_KEYWORD_LENGTH);
  const from = normalizeBound(filter.from);
  const to = normalizeBound(filter.to);
  const kind = normalizeKind(filter.kind);
  const employeeId =
    typeof filter.employeeId === "number" &&
    Number.isSafeInteger(filter.employeeId) &&
    filter.employeeId >= 0
      ? filter.employeeId
      : undefined;
  const rootChatId =
    typeof filter.rootChatId === "number" &&
    Number.isSafeInteger(filter.rootChatId) &&
    filter.rootChatId >= 1
      ? filter.rootChatId
      : undefined;

  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (employeeId !== undefined) {
    // `participants` is a hand-editable JSON column, not an FK: guard
    // `json_each` against malformed or non-array values instead of letting one
    // bad row abort the whole search.
    conditions.push(
      "(c.direct_employee_id = ? OR EXISTS (SELECT 1 FROM json_each(" +
        "CASE WHEN json_valid(c.participants) = 0 THEN '[]' " +
        "WHEN json_type(c.participants) <> 'array' THEN '[]' " +
        "ELSE c.participants END) p WHERE p.value = ?))",
    );
    params.push(employeeId, employeeId);
  }

  if (rootChatId !== undefined) {
    conditions.push("c.from_chat_id = ?");
    params.push(rootChatId);
  }

  if (kind === "group") {
    conditions.push("c.from_chat_id IS NOT NULL");
  } else if (kind === "direct") {
    conditions.push(
      "c.from_chat_id IS NULL AND c.direct_employee_id IS NOT NULL",
    );
  } else if (kind === "chat") {
    conditions.push("c.from_chat_id IS NULL AND c.direct_employee_id IS NULL");
  }

  const window = buildWindow("a", from, to);
  if (window.sql.length > 0) {
    conditions.push(
      `EXISTS (SELECT 1 FROM messages a WHERE a.chat_id = c.id AND a.kind <> 'ack' AND ${window.sql})`,
    );
    params.push(...window.params);
  }

  if (keyword.length > 0) {
    const pattern = `%${escapeLike(keyword)}%`;
    const messageWindow = buildWindow("m", from, to);
    const timeSql =
      messageWindow.sql.length > 0 ? ` AND ${messageWindow.sql}` : "";
    let contentCondition: string;
    let contentParam: string;
    if (keyword.length >= 3) {
      contentCondition =
        "c.id IN (SELECT m.chat_id FROM messages_fts " +
        "JOIN messages m ON m.id = messages_fts.rowid " +
        `WHERE messages_fts MATCH ? AND m.kind <> 'ack'${timeSql})`;
      contentParam = toFtsPhrase(keyword);
    } else {
      contentCondition =
        "c.id IN (SELECT m.chat_id FROM messages m " +
        `WHERE m.content LIKE ? ESCAPE '\\' AND m.kind <> 'ack'${timeSql})`;
      contentParam = pattern;
    }
    conditions.push(`(c.title LIKE ? ESCAPE '\\' OR ${contentCondition})`);
    params.push(pattern, contentParam, ...messageWindow.params);
  }

  const where =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const rows = db
    .prepare(
      "SELECT c.id, c.title, c.participants, c.from_chat_id, c.direct_employee_id, " +
        "c.source, c.created_at, c.last_message_at " +
        `FROM chats c ${where} ` +
        "ORDER BY c.last_message_at DESC, c.id DESC LIMIT ? OFFSET ?",
    )
    .all(...params, limit + 1, offset) as SearchChatRow[];

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const names = loadEmployeeNames(
    page.flatMap((row) => parseNumberArray(row.participants)),
  );
  const resolveChatTitle = createChatTitleResolver();

  const chats = page.map((row): ChatSearchHit => {
    const hit: ChatSearchHit = {
      chatId: row.id,
      title: row.title ?? "",
      kind: chatKind(row),
      source: normalizeSource(row.source),
      fromChatId: row.from_chat_id ?? null,
      participants: dedupe(parseNumberArray(row.participants)).map((id) => ({
        id,
        name: names.get(id) ?? null,
      })),
      createdAt: row.created_at,
      lastMessageAt: row.last_message_at,
      messageCount: countMessages(row.id),
    };
    if (keyword.length > 0) {
      const match = findLatestMatch(
        row.id,
        keyword,
        from,
        to,
        resolveChatTitle,
      );
      if (match !== null) hit.match = match;
    }
    return hit;
  });

  return { chats, hasMore };
}

function normalizeKind(value: unknown): ChatSearchKind {
  return value === "chat" || value === "group" || value === "direct"
    ? value
    : "all";
}

function normalizeBound(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.floor(value)
    : undefined;
}

function normalizeSource(value: string | null): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function chatKind(row: SearchChatRow): ChatSearchHitKind {
  if (row.from_chat_id !== null) return "group";
  if (row.direct_employee_id !== null) return "direct";
  return "chat";
}

function clampInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const numeric =
    typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : fallback;
  return Math.min(Math.max(numeric, min), max);
}

function buildWindow(
  alias: string,
  from: number | undefined,
  to: number | undefined,
): { sql: string; params: number[] } {
  const parts: string[] = [];
  const params: number[] = [];
  if (from !== undefined) {
    parts.push(`${alias}.created_at >= ?`);
    params.push(from);
  }
  if (to !== undefined) {
    parts.push(`${alias}.created_at <= ?`);
    params.push(to);
  }
  return { sql: parts.join(" AND "), params };
}

function dedupe(values: number[]): number[] {
  return [...new Set(values)];
}

function countMessages(chatId: number): number {
  const row = getDB()
    .prepare(
      "SELECT COUNT(*) AS count FROM messages WHERE chat_id = ? AND kind <> 'ack'",
    )
    .get(chatId) as { count: number } | undefined;
  return row?.count ?? 0;
}

function loadEmployeeNames(ids: number[]): Map<number, string | null> {
  const unique = dedupe(ids).filter(
    (id) => Number.isSafeInteger(id) && id >= 0,
  );
  const names = new Map<number, string | null>();
  if (unique.length === 0) return names;
  const placeholders = unique.map(() => "?").join(", ");
  const rows = getDB()
    .prepare(`SELECT id, name FROM employees WHERE id IN (${placeholders})`)
    .all(...unique) as Array<{ id: number; name: string | null }>;
  for (const row of rows) {
    const name = typeof row.name === "string" ? row.name.trim() : "";
    names.set(row.id, name.length > 0 ? name : null);
  }
  return names;
}

function findLatestMatch(
  chatId: number,
  keyword: string,
  from: number | undefined,
  to: number | undefined,
  resolveChatTitle: (chatId: number) => string | null,
): ChatSearchMatch | null {
  const db = getDB();
  const window = buildWindow("m", from, to);
  const timeSql = window.sql.length > 0 ? ` AND ${window.sql}` : "";
  const columns =
    "m.id AS id, m.sender_employee_id AS sender_employee_id, m.kind AS kind, " +
    "m.content AS content, m.steps AS steps, m.attachments AS attachments, " +
    "m.image_status AS image_status, m.created_at AS created_at";
  let row: MatchMessageRow | undefined;
  if (keyword.length >= 3) {
    row = db
      .prepare(
        `SELECT ${columns} FROM messages_fts ` +
          "JOIN messages m ON m.id = messages_fts.rowid " +
          `WHERE messages_fts MATCH ? AND m.chat_id = ? AND m.kind <> 'ack'${timeSql} ` +
          "ORDER BY m.created_at DESC, m.id DESC LIMIT 1",
      )
      .get(toFtsPhrase(keyword), chatId, ...window.params) as
      MatchMessageRow | undefined;
  } else {
    row = db
      .prepare(
        `SELECT ${columns} FROM messages m ` +
          `WHERE m.chat_id = ? AND m.content LIKE ? ESCAPE '\\' AND m.kind <> 'ack'${timeSql} ` +
          "ORDER BY m.created_at DESC, m.id DESC LIMIT 1",
      )
      .get(chatId, `%${escapeLike(keyword)}%`, ...window.params) as
      MatchMessageRow | undefined;
  }
  if (!row) return null;
  const kind = row.kind || "text";
  const body = chatPreviewBodyText({
    kind,
    content: row.content,
    steps: parseSteps(row.steps),
    attachments: parseAttachments(row.attachments),
    attachmentsTotal: parseAttachmentTotal(row.attachments),
    imageStatus: parseImageStatus(row.image_status),
    resolveChatTitle,
  });
  return {
    messageId: row.id,
    createdAt: row.created_at,
    senderEmployeeId: row.sender_employee_id ?? null,
    snippet: excerpt(body.length > 0 ? body : row.content, keyword),
  };
}
