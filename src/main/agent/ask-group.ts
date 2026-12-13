/**
 * Which task group a question card is about — the link the work-status board needs
 * to show "waiting for the boss" on the right room.
 *
 * A card is posted into the boss's chat, but the room it belongs to is a task
 * group, so the link has to be written down with the card (the room is picked by
 * `steps.chatId`, exactly like a progress card, see `db/work-status.ts`). The rule
 * is the one the assistant's turn already knows:
 *
 * - posted **inside** a task group → that group (the card is about the work there);
 * - posted in a root chat → the group whose wake started this run ("the group I am
 *   working for"), and only when it really belongs to that root — a wake from
 *   another conversation must not attach this card to a foreign group;
 * - neither → no link. A question about the conversation itself has no room, and
 *   guessing one would put the wait on the wrong door.
 *
 * Pure on purpose: the rule is asserted without a database or a queue.
 */

export interface AskGroupFacts {
  /** Chat the card is posted into. */
  postedChatId: number;
  /** `true` when that chat is a task group (`from_chat_id IS NOT NULL`). */
  postedChatIsGroup: boolean;
  /** Root chat of the posted chat (`postedChatId` itself for a root chat). */
  postedChatRootId: number;
  /** Task group whose wake started this run, or `null` when nothing group-shaped did. */
  wakeGroupChatId: number | null;
  /** Root chat of that wake group, or `null` when it does not resolve. */
  wakeGroupRootId: number | null;
}

/** The task group the card reports on, or `null` for "this card belongs to no room". */
export function resolveAskGroup(facts: AskGroupFacts): number | null {
  if (facts.postedChatIsGroup) {
    return isChatRef(facts.postedChatId) ? facts.postedChatId : null;
  }
  const wakeGroup = facts.wakeGroupChatId;
  if (!isChatRef(wakeGroup)) return null;
  if (facts.wakeGroupRootId !== facts.postedChatRootId) return null;
  return wakeGroup;
}

function isChatRef(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
