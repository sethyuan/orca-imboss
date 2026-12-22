import { buildChatPreview } from "@shared/chat-preview";
import { PREVIEW_SKIP_KINDS } from "@shared/constants/messages";
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "@shared/constants/paged";
import { MAX_PROJECT_FOLDER_PATH_LENGTH } from "@shared/constants/projects";
import type {
  Chat,
  ChatParticipantUpdate,
  ChatPreview,
  ChatRow,
  ChatSummary,
  ChatSummaryRow,
  PageQuery,
  PageResult,
} from "@shared/types";
import { realpathSync, statSync } from "fs";
import { isAbsolute } from "path";
import { getDB } from "./index";
import { parseNumberArray, stringifyArray } from "./json";
import {
  parseAttachmentTotal,
  parseAttachments,
  parseComments,
  parseImageStatus,
  parseSteps,
} from "./message-payload";
import { tagsForChats } from "./tags";
import { escapeLike, toFtsPhrase } from "./text-search";

const MAX_QUERY_LENGTH = 200;

/** One chat-list ordering for every list query (and the IM `/chat` command). */
function chatListOrder(alias?: string): string {
  const prefix = alias ? `${alias}.` : "";
  return `${prefix}pinned DESC, ${prefix}last_message_at DESC, ${prefix}id DESC`;
}

export function listChats(): Chat[] {
  return (
    getDB()
      .prepare(
        `SELECT * FROM chats WHERE from_chat_id IS NULL ORDER BY ${chatListOrder()}`,
      )
      .all() as ChatRow[]
  ).map(toChat);
}

/** Pin or unpin a conversation; returns the updated chat. */
export function setPinned(id: number, pinned: boolean): Chat | null {
  const changes = getDB()
    .prepare("UPDATE chats SET pinned = ? WHERE id = ?")
    .run(pinned ? 1 : 0, id).changes;
  return changes > 0 ? getChat(id) : null;
}

/**
 * Mute or unmute a conversation; returns the updated chat. A muted chat still
 * records unread, but its messages raise no OS notification or sound.
 */
export function setMuted(id: number, muted: boolean): Chat | null {
  const changes = getDB()
    .prepare("UPDATE chats SET muted = ? WHERE id = ?")
    .run(muted ? 1 : 0, id).changes;
  return changes > 0 ? getChat(id) : null;
}

export function getChat(id: number): Chat | null {
  const row = getDB().prepare("SELECT * FROM chats WHERE id = ?").get(id) as
    ChatRow | undefined;
  return row ? toChat(row) : null;
}

/** Chats offered by an IM `/chat` command reply. */
export const MAX_IM_CHAT_COMMAND_LIST = 20;

/** Upper bound for `listRootChatsForCommand` (defensive against callers). */
const MAX_ROOT_CHAT_QUERY_LIMIT = 50;

export interface RootChatListItem {
  id: number;
  title: string;
  pinned: boolean;
}

/**
 * Root conversations an IM `/chat` command lists (and may switch its binding
 * to): assistant ↔ boss root chats, in the app's chat-list order, capped.
 *
 * Task groups are excluded by `from_chat_id`; employee direct chats are
 * excluded too — an inbound IM message always runs the assistant, while a
 * direct chat is staffed by its `direct_employee_id` session, so binding one
 * would run the wrong agent in the wrong chat.
 */
export function listRootChatsForCommand(
  limit: number = MAX_IM_CHAT_COMMAND_LIST,
): RootChatListItem[] {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.trunc(limit), 1), MAX_ROOT_CHAT_QUERY_LIMIT)
    : MAX_IM_CHAT_COMMAND_LIST;
  const rows = getDB()
    .prepare(
      "SELECT id, title, pinned FROM chats " +
        "WHERE from_chat_id IS NULL AND direct_employee_id IS NULL " +
        `ORDER BY ${chatListOrder()} LIMIT ?`,
    )
    .all(safeLimit) as Array<{
    id: number;
    title: string | null;
    pinned: number | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    title: row.title ?? "",
    pinned: (row.pinned ?? 0) === 1,
  }));
}

/**
 * Resolve the root (user) chat of a chat by walking `from_chat_id` upward.
 * Cycle-safe: a malformed self/circular chain returns the last id visited. A
 * root chat returns itself; an unknown chat returns the input id.
 */
export function getRootChatId(chatId: number): number {
  let current = chatId;
  const seen = new Set<number>();
  while (!seen.has(current)) {
    seen.add(current);
    const chat = getChat(current);
    if (!chat || chat.fromChatId === null) return current;
    current = chat.fromChatId;
  }
  return current;
}

/**
 * `SELECT` + `JOIN` shared by every chat-summary query: the chat row plus the
 * payload columns of its **latest real message** (app notices are skipped, see
 * `PREVIEW_SKIP_KINDS`). One correlated subquery selects that message's id —
 * the previous shape ran the same lookup twice (once for the preview, once for
 * its timestamp).
 *
 * The join carries `?` placeholders (one per skipped kind), so every caller
 * must pass `PREVIEW_SKIP_KINDS` **first** in its parameter list.
 */
const CHAT_SUMMARY_SELECT = `SELECT c.id, c.title, c.participants, c.unread, c.created_at, c.from_chat_id,
        c.direct_employee_id, c.pinned, c.muted, c.project_dir, c.source, c.last_message_at,
        m.kind AS last_kind, m.content AS last_content, m.steps AS last_steps,
        m.attachments AS last_attachments, m.comments AS last_comments,
        m.image_status AS last_image_status, m.created_at AS last_at
 FROM chats c
 LEFT JOIN messages m ON m.id = (
   SELECT lm.id FROM messages lm
   WHERE lm.chat_id = c.id
     AND lm.kind NOT IN (${PREVIEW_SKIP_KINDS.map(() => "?").join(", ")})
   ORDER BY lm.created_at DESC, lm.id DESC
   LIMIT 1
 )`;

/**
 * Chat list with the latest-message preview (chat module). Root-only
 * (assistant ↔ user); ordered by last-message time — newest first. A chat
 * that has never received a message falls back to its creation time (set on
 * insert, so a fresh chat tops the list).
 *
 * The preview skips app-generated notices (`ack` receipt, `interrupted` halt,
 * `error` failed-run record): they are not conversation, and the raw provider
 * text behind an `error` belongs to the notice's own expandable detail, not to
 * a one-line list teaser.
 */
export function listChatSummaries(): ChatSummary[] {
  const rows = getDB()
    .prepare(
      `${CHAT_SUMMARY_SELECT}
       WHERE c.from_chat_id IS NULL
       ORDER BY ${chatListOrder("c")}`,
    )
    .all(...PREVIEW_SKIP_KINDS) as ChatSummaryRow[];
  return toChatSummaries(rows);
}

/**
 * Cap for the composer's `#` reference candidates. A conversation cannot
 * plausibly have spawned more than a handful of task groups, and the popup is a
 * picker, not a list view.
 */
export const MAX_TASK_GROUP_CANDIDATES = 200;

/**
 * Task groups **spawned by one conversation** (`from_chat_id = parentChatId`),
 * most recently active first. Backs the composer's `#` reference popup, which
 * offers only the groups the boss is currently working in (a group of another
 * conversation would be noise, and the boss can still attach any root
 * conversation through the attach menu's "Conversation" row).
 *
 * `listChatSummaries` / `listChatSummariesPage` are deliberately root-only (the
 * Chat module's list), so they cannot be reused here: this is the one query
 * that reads groups by their spawning chat.
 */
export function listTaskGroupsOf(parentChatId: number): ChatSummary[] {
  if (!Number.isSafeInteger(parentChatId) || parentChatId <= 0) return [];
  const rows = getDB()
    .prepare(
      `${CHAT_SUMMARY_SELECT}
       WHERE c.from_chat_id = ?
       ORDER BY c.last_message_at DESC, c.id DESC
       LIMIT ?`,
    )
    .all(
      ...PREVIEW_SKIP_KINDS,
      parentChatId,
      MAX_TASK_GROUP_CANDIDATES,
    ) as ChatSummaryRow[];
  return toChatSummaries(rows);
}

/**
 * Single chat summary (any chat — root or group). The caller decides whether
 * to ignore non-root chats; used by the renderer's live per-chat refresh.
 */
export function getChatSummary(id: number): ChatSummary | null {
  const row = getDB()
    .prepare(`${CHAT_SUMMARY_SELECT} WHERE c.id = ?`)
    .get(...PREVIEW_SKIP_KINDS, id) as ChatSummaryRow | undefined;
  if (!row) return null;
  return toChatSummaries([row])[0] ?? null;
}

/**
 * One page of chat summaries, root-only, ordered `pinned DESC,
 * last_message_at DESC, id DESC` (same as the full list). Search semantics
 * (pushes the module's server-side FTS/LIKE filter):
 * - `query.length >= 3` → title LIKE  **OR** FTS5 trigram match over any
 *   message content (phrase-quoted, same as `searchMessages`);
 * - shorter queries → title LIKE **OR** plain `content LIKE` scan (no
 *   trigram index; keeps 1–2 char / Chinese queries working).
 *
 * Cursor stability: seeks with the row-value comparison `(pinned,
 * last_message_at, id) <` so inserts/deletes during scrolling never skip or
 * duplicate rows.
 */
export function listChatSummariesPage(
  page: PageQuery = {},
): PageResult<ChatSummary> {
  const limit = Math.min(
    Math.max(Math.trunc(page.limit ?? DEFAULT_PAGE_SIZE), 1),
    MAX_PAGE_SIZE,
  );
  const needle = (page.query ?? "").trim().slice(0, MAX_QUERY_LENGTH);
  const db = getDB();
  const params: Array<string | number> = [];
  const conditions: string[] = ["c.from_chat_id IS NULL"];

  // Keyset seek — always the first predicate so the index is usable.
  if (page.cursor) {
    const cursor = decodeChatCursor(page.cursor);
    if (cursor) {
      conditions.push("(c.pinned, c.last_message_at, c.id) < (?, ?, ?)");
      params.push(cursor.pinned ? 1 : 0, cursor.lastMessageAt, cursor.id);
    }
  }

  if (needle.length > 0) {
    const pattern = `%${escapeLike(needle)}%`;
    if (needle.length >= 3) {
      conditions.push(
        "(c.title LIKE ? ESCAPE '\\' OR c.id IN " +
          "(SELECT DISTINCT m.chat_id FROM messages_fts " +
          " JOIN messages m ON m.id = messages_fts.rowid " +
          " WHERE messages_fts MATCH ? AND m.kind <> 'ack'))",
      );
      params.push(pattern, toFtsPhrase(needle));
    } else {
      conditions.push(
        "(c.title LIKE ? ESCAPE '\\' OR c.id IN " +
          "(SELECT DISTINCT chat_id FROM messages WHERE content LIKE ? ESCAPE '\\' AND kind <> 'ack'))",
      );
      params.push(pattern, pattern);
    }
  }

  // Tag filter (AND): the chat must carry every requested tag. Appended after
  // the cursor/query predicates; the keyset seek stays first.
  const tagFilter = page.tags ?? [];
  if (tagFilter.length > 0) {
    const placeholders = tagFilter.map(() => "?").join(", ");
    conditions.push(
      `c.id IN (SELECT chat_id FROM chat_tags WHERE tag IN (${placeholders}) ` +
        "GROUP BY chat_id HAVING COUNT(DISTINCT tag) = ?)",
    );
    params.push(...tagFilter, tagFilter.length);
  }

  // "No tags" filter: chats with no row in chat_tags at all. A fixed
  // predicate like the tag AND above — appended last, never part of the
  // keyset cursor, so pagination stays stable.
  if (page.noTags) {
    conditions.push(
      "NOT EXISTS (SELECT 1 FROM chat_tags nt WHERE nt.chat_id = c.id)",
    );
  }

  const rows = db
    .prepare(
      `${CHAT_SUMMARY_SELECT}
       WHERE ${conditions.join(" AND ")}
       ORDER BY ${chatListOrder("c")}
       LIMIT ?`,
    )
    .all(...PREVIEW_SKIP_KINDS, ...params, limit + 1) as ChatSummaryRow[];

  const hasMore = rows.length > limit;
  const items = toChatSummaries(rows.slice(0, limit));
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      hasMore && last
        ? encodeChatCursor(last.pinned, last.lastMessageAt, last.id)
        : null,
    hasMore,
  };
}

/** Clear a chat's unread counter (opening the chat). */
export function markRead(id: number): void {
  getDB().prepare("UPDATE chats SET unread = 0 WHERE id = ?").run(id);
}

/**
 * Increment the unread counter (messages from employees).
 * Root chats only — callers must not bump task group chats; the guard lives at
 * the call site in `appendMessage`, which already knows the chat's root/group
 * nature. This is the **only** unread bump path: one appended message = one
 * unread, and the OS notification raised next to it (`notifyAlert`) never
 * touches the counter.
 */
export function bumpUnread(id: number): void {
  getDB().prepare("UPDATE chats SET unread = unread + 1 WHERE id = ?").run(id);
}

export interface CreateChatOptions {
  /** Id of the chat that spawned this one; `null`/omitted = root chat. */
  fromChatId?: number | null;
  /**
   * Employee this root chat is a direct conversation with. Ignored for a
   * spawned (task group) chat — a direct chat is always a root chat — and
   * dropped when the employee does not exist, so a stale id can never make a
   * chat claim a conversation partner it cannot reach.
   */
  directEmployeeId?: number | null;
  /** Platform this conversation is bridged to (IM integrations). */
  source?: string | null;
  /** Platform conversation id, stable per (source, session). */
  sourceSession?: string | null;
  /** Per-conversation reply credential (e.g. iLink `context_token`). */
  sourceContext?: string | null;
  /**
   * Absolute project folder this conversation works on. Normalized via
   * `normalizeProjectDir`; anything invalid is stored as null rather than
   * blocking conversation creation.
   */
  projectDir?: string | null;
}

/**
 * Create a conversation. Participants referencing unknown employees are
 * dropped defensively (participants is a JSON column, not FK-enforced).
 *
 * A root chat (no `fromChatId`) with `directEmployeeId` is an **employee direct
 * chat**: the boss talks to that one employee, the UI renders that employee's
 * agent session in it and `chat:send` delivers to that employee instead of the
 * assistant. Its `participants` may be just the employee — the assistant is
 * deliberately not forced in (it has no role in a direct conversation).
 */
export function createChat(
  title: string,
  participants: number[],
  options: CreateChatOptions = {},
): Chat {
  const { fromChatId } = options;
  const db = getDB();
  const safeTitle = title.trim();
  if (safeTitle.length > 200) throw new Error("Chat title is too long.");

  const knownIds = new Set(
    (db.prepare("SELECT id FROM employees").all() as Array<{ id: number }>).map(
      (row) => row.id,
    ),
  );
  const unique = [...new Set(participants)].filter((id) => knownIds.has(id));

  // Only a valid chat id is stored as `from`; otherwise the chat is a root.
  const safeFrom =
    fromChatId != null && Number.isSafeInteger(fromChatId) && fromChatId > 0
      ? fromChatId
      : null;
  // A direct chat is a root chat with exactly one employee to talk to. Both
  // halves are enforced here so a caller cannot create a half-defined row.
  const directEmployeeId =
    safeFrom === null &&
    options.directEmployeeId != null &&
    Number.isSafeInteger(options.directEmployeeId) &&
    knownIds.has(options.directEmployeeId)
      ? options.directEmployeeId
      : null;
  const safeSource =
    typeof options.source === "string" && options.source.length > 0
      ? options.source
      : null;
  const safeSession =
    safeSource !== null &&
    typeof options.sourceSession === "string" &&
    options.sourceSession.length > 0
      ? options.sourceSession
      : null;
  const safeContext =
    safeSource !== null && typeof options.sourceContext === "string"
      ? options.sourceContext
      : null;
  const safeProjectDir = normalizeProjectDir(options.projectDir);

  // Guard against `lastInsertRowid` ever handing out our reserved-ish
  // sequence unexpectedly: chats start at 1 (assistant id 0 lives elsewhere).
  const createdAt = Math.floor(Date.now() / 1000);
  // A fresh chat's `last_message_at` is its creation time, so an empty chat
  // sorts to the top of the recency-ordered list.
  const result = db
    .prepare(
      "INSERT INTO chats (title, participants, from_chat_id, direct_employee_id, project_dir, source, source_session, source_context, created_at, last_message_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      safeTitle,
      stringifyArray(unique),
      safeFrom,
      directEmployeeId,
      safeProjectDir,
      safeSource,
      safeSession,
      safeContext,
      createdAt,
      createdAt,
    );
  return getChat(Number(result.lastInsertRowid)) as Chat;
}

export function updateChatTitle(id: number, title: string): Chat | null {
  const safeTitle = title.trim();
  if (safeTitle.length > 200) throw new Error("Chat title is too long.");
  getDB().prepare("UPDATE chats SET title = ? WHERE id = ?").run(safeTitle, id);
  return getChat(id);
}

/**
 * Collect a chat id together with every chat spawned from it (transitively),
 * via a cycle-safe recursive CTE. `UNION` (not `UNION ALL`) dedupes rows so a
 * malformed self/circular `from_chat_id` chain still terminates. Returns `[]`
 * when the root chat does not exist.
 */
export function listChatTreeIds(rootId: number): number[] {
  const rows = getDB()
    .prepare(
      `WITH RECURSIVE tree(id) AS (
         SELECT id FROM chats WHERE id = ?
         UNION
         SELECT c.id FROM chats c JOIN tree t ON c.from_chat_id = t.id
       )
       SELECT id FROM tree`,
    )
    .all(rootId) as Array<{ id: number }>;
  return rows.map((row) => row.id);
}

/**
 * Root chats whose whole tree (the chat plus every chat spawned from it) has
 * had no activity since `cutoffSeconds`, i.e. the candidates for the automatic
 * old-chat cleanup. Pinned root chats are never returned.
 *
 * "Activity" is the newest `last_message_at` in the tree (falling back to
 * `created_at` — a chat that never got a message ages from its creation), so a
 * task group still talking keeps its root chat alive. `UNION` (not
 * `UNION ALL`) in the CTE so a malformed self/circular `from_chat_id` chain
 * still terminates.
 */
export function listInactiveRootChatIds(cutoffSeconds: number): number[] {
  const rows = getDB()
    .prepare(
      `WITH RECURSIVE tree(root_id, id) AS (
         SELECT id, id FROM chats WHERE from_chat_id IS NULL
         UNION
         SELECT t.root_id, c.id FROM chats c JOIN tree t ON c.from_chat_id = t.id
       )
       SELECT t.root_id AS id
       FROM tree t
       JOIN chats c ON c.id = t.id
       GROUP BY t.root_id
       HAVING MAX(COALESCE(NULLIF(c.last_message_at, 0), c.created_at)) < ?
          AND MAX(CASE WHEN c.id = t.root_id AND c.pinned = 1 THEN 1 ELSE 0 END) = 0`,
    )
    .all(cutoffSeconds) as Array<{ id: number }>;
  return rows.map((row) => row.id);
}

/**
 * Delete several chats atomically. Messages and session rows cascade via
 * foreign keys; callers are responsible for tearing down warm agent sessions
 * and cleaning up the corresponding disk session files.
 */
export function deleteChats(ids: number[]): number {
  const unique = [...new Set(ids)].filter(
    (id) => Number.isSafeInteger(id) && id > 0,
  );
  if (unique.length === 0) return 0;
  const db = getDB();
  const remove = db.prepare("DELETE FROM chats WHERE id = ?");
  return db.transaction(() => {
    let changes = 0;
    for (const id of unique) {
      changes += remove.run(id).changes;
    }
    return changes;
  })();
}

/**
 * Delete a chat. Messages and session rows cascade via foreign keys; callers
 * are responsible for cleaning up the corresponding disk session files.
 */
export function deleteChat(id: number): boolean {
  return deleteChats([id]) > 0;
}

/** Apply additive/removal participant edits with duplicate-tolerant merging. */
export function updateChatParticipants(
  id: number,
  changes: ChatParticipantUpdate,
): Chat | null {
  const chat = getChat(id);
  if (!chat) return null;
  const knownIds = new Set(
    (
      getDB().prepare("SELECT id FROM employees").all() as Array<{
        id: number;
      }>
    ).map((row) => row.id),
  );
  let participants = new Set(chat.participants);
  for (const pid of changes.add ?? []) {
    if (knownIds.has(pid)) participants.add(pid);
  }
  for (const pid of changes.remove ?? []) {
    participants.delete(pid);
  }
  getDB()
    .prepare("UPDATE chats SET participants = ? WHERE id = ?")
    .run(stringifyArray([...participants]), id);
  return getChat(id);
}

function toChat(row: ChatRow): Chat {
  return {
    id: row.id,
    title: row.title ?? "",
    participants: parseNumberArray(row.participants),
    unread: row.unread ?? 0,
    createdAt: row.created_at,
    fromChatId: row.from_chat_id ?? null,
    directEmployeeId: row.direct_employee_id ?? null,
    source: normalizeSource(row.source),
    pinned: (row.pinned ?? 0) === 1,
    muted: (row.muted ?? 0) === 1,
    projectDir: row.project_dir ?? null,
  };
}

/**
 * Normalize a project-folder path: an absolute path to an existing directory,
 * resolved through `realpath` so dedupe and context-file exclusion compare the
 * same canonical string. Anything else (non-string, relative, missing, a file,
 * too long) yields null.
 */
export function normalizeProjectDir(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_PROJECT_FOLDER_PATH_LENGTH ||
    !isAbsolute(trimmed)
  ) {
    return null;
  }
  try {
    const resolved = realpathSync(trimmed);
    return statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

/** Coerce a stored `source` string to a known platform, else null. */
function normalizeSource(value: string | null): Chat["source"] {
  return value === "wechat" || value === "qq" || value === "telegram"
    ? value
    : null;
}

/**
 * Describe a batch of chat-summary rows: fetch their tags in one query, then
 * derive each preview from the joined last-message payload.
 *
 * The link-card title lookup is created once per batch and memoized, so a page
 * of summaries costs one extra query per distinct linked conversation (and
 * none at all unless a chat's last message is a `chat` card).
 */
function toChatSummaries(rows: ChatSummaryRow[]): ChatSummary[] {
  const tags = tagsForChats(rows.map((row) => row.id));
  const resolveChatTitle = createChatTitleResolver();
  return rows.map((row) =>
    toChatSummary(row, tags.get(row.id) ?? [], resolveChatTitle),
  );
}

function toChatSummary(
  row: ChatSummaryRow,
  tags: string[],
  resolveChatTitle: (chatId: number) => string | null,
): ChatSummary {
  return {
    ...toChat(row),
    preview: describeLastMessage(row, resolveChatTitle),
    lastAt: row.last_at,
    lastMessageAt: row.last_message_at,
    tags,
  };
}

/**
 * Preview of the row's joined last message, or `null` when the chat has no
 * (real) message yet. All payload columns come from the same joined row, so the
 * description always matches the message it describes.
 */
function describeLastMessage(
  row: ChatSummaryRow,
  resolveChatTitle: (chatId: number) => string | null,
): ChatPreview | null {
  if (row.last_kind === null) return null;
  return buildChatPreview({
    kind: row.last_kind,
    content: row.last_content ?? "",
    steps: parseSteps(row.last_steps),
    attachments: parseAttachments(row.last_attachments),
    attachmentsTotal: parseAttachmentTotal(row.last_attachments),
    comments: parseComments(row.last_comments),
    imageStatus: parseImageStatus(row.last_image_status),
    resolveChatTitle,
  });
}

/**
 * Cached `chat id → title` lookup for previews that describe a link card
 * (`kind = "chat"`). Returns `null` for a conversation that no longer exists and
 * `""` for one that exists without a title, so the renderer can tell "deleted"
 * from "untitled". Callers create one per batch of summaries.
 */
export function createChatTitleResolver(): (chatId: number) => string | null {
  const cache = new Map<number, string | null>();
  const read = getDB().prepare("SELECT title FROM chats WHERE id = ?");
  return (chatId: number): string | null => {
    const cached = cache.get(chatId);
    if (cached !== undefined) return cached;
    const row = read.get(chatId) as { title: string | null } | undefined;
    const title = row ? (row.title ?? "") : null;
    cache.set(chatId, title);
    return title;
  };
}

/**
 * Cursor payload: `"<pinned>:<lastMessageAt>:<id>"` of the last row of the
 * previous page. The legacy 2-field form (pre-pin) is still accepted so a
 * cursor minted before an in-session reload keeps working.
 */
function encodeChatCursor(
  pinned: boolean,
  lastMessageAt: number,
  id: number,
): string {
  return `${pinned ? 1 : 0}:${lastMessageAt}:${id}`;
}

function decodeChatCursor(cursor: string): {
  pinned: boolean;
  lastMessageAt: number;
  id: number;
} | null {
  const parts = cursor.split(":");
  // Legacy `<lastMessageAt>:<id>` (no leading pinned flag) → treat as unpinned.
  if (parts.length === 2) {
    const lastMessageAt = Number(parts[0]);
    const id = Number(parts[1]);
    if (!Number.isFinite(lastMessageAt) || !Number.isSafeInteger(id)) {
      return null;
    }
    return { pinned: false, lastMessageAt, id };
  }
  if (parts.length !== 3) return null;
  const pinned = parts[0] === "1" ? true : parts[0] === "0" ? false : null;
  const lastMessageAt = Number(parts[1]);
  const id = Number(parts[2]);
  if (
    pinned === null ||
    !Number.isFinite(lastMessageAt) ||
    !Number.isSafeInteger(id)
  ) {
    return null;
  }
  return { pinned, lastMessageAt, id };
}
