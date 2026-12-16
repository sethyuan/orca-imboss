import { getDB } from "./index";
import { parseGroupChatId } from "./message-payload";

/** A task group chat, with the root (boss ↔ assistant) chat it belongs to. */
export interface TaskGroupRef {
  id: number;
  title: string;
  rootChatId: number;
}

/**
 * Every task group (`from_chat_id IS NOT NULL`) and the root chat it belongs to,
 * resolved through the whole `from_chat_id` chain. `UNION` (not `UNION ALL`)
 * dedupes rows, so a malformed self/circular chain still terminates — the same
 * rule `listChatTreeIds` / `listInactiveRootChatIds` follow.
 *
 * A direct chat is a root chat too, but it is an employee conversation, not the
 * assistant's: groups under one are left out (`direct_employee_id IS NULL`).
 */
export function listTaskGroups(): TaskGroupRef[] {
  const rows = getDB()
    .prepare(
      `WITH RECURSIVE tree(root_id, id) AS (
         SELECT id, id FROM chats WHERE from_chat_id IS NULL
         UNION
         SELECT t.root_id, c.id FROM chats c JOIN tree t ON c.from_chat_id = t.id
       )
       SELECT c.id AS id, c.title AS title, t.root_id AS rootChatId
         FROM tree t
         JOIN chats c ON c.id = t.id
         JOIN chats r ON r.id = t.root_id
        WHERE c.from_chat_id IS NOT NULL
          AND r.direct_employee_id IS NULL
        ORDER BY c.id ASC`,
    )
    .all() as TaskGroupRef[];
  return rows;
}

/**
 * The newest `interrupted` notice of every task group, keyed by the group it
 * reports on: `groupId → messages.id` of that notice.
 *
 * Walks the notices newest-first keeping the first hit per group, bounded by
 * the partial index `idx_messages_interrupted` (only `interrupted` rows are
 * scanned). Callers compare the returned id with a progress card's message id
 * — both are `messages.id`, which is monotonic, so rows written in the same
 * second still order correctly.
 */
export function listLatestInterruptedByGroup(): Map<number, number> {
  const rows = getDB()
    .prepare(
      "SELECT id, steps FROM messages WHERE kind = 'interrupted' ORDER BY id DESC",
    )
    .all() as Array<{ id: number; steps: string | null }>;
  const result = new Map<number, number>();
  for (const row of rows) {
    const groupChatId = parseGroupChatId(row.steps);
    if (groupChatId === null || result.has(groupChatId)) continue;
    result.set(groupChatId, row.id);
  }
  return result;
}
