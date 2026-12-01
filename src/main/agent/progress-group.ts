/**
 * Which task group a progress card reports on — the one field the room board
 * cannot get wrong, because it decides which room's screen shows that card.
 *
 * The model names the group itself (that is the only thing it knows), but
 * spelling out an id it did not have to choose is exactly where it used to slip:
 * the first group of a root chat stayed the answer forever, so a card about a
 * newer group kept landing in the older one's room. Leaving the field out is
 * therefore allowed and means "the group this run is about" — the task group that
 * woke the session (`wakeGroup`). Guessing is never allowed in the other
 * direction: with neither an explicit id nor a wake group there is nothing honest
 * to fall back to, so the call is refused with something the model can act on.
 *
 * Pure on purpose: the resolution rule is asserted without a database or a queue.
 */

export type ProgressGroupResolution =
  { groupChatId: number } | { error: string };

/** `true` for a usable chat reference (a positive safe integer). */
function isChatRef(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function resolveProgressGroup(
  /** `groupChatId` as the model passed it (absent when omitted). */
  explicit: number | undefined | null,
  /** Task group whose wake started this run, or `null` when nothing woke it. */
  wakeGroup: number | null,
): ProgressGroupResolution {
  if (explicit !== undefined && explicit !== null) {
    return isChatRef(explicit)
      ? { groupChatId: explicit }
      : {
          error:
            `Invalid \`groupChatId\`: ${String(explicit)} is not a chat id. ` +
            `Pass the task group this card reports on, or omit it when that group's ` +
            `message is what woke you.`,
        };
  }
  if (isChatRef(wakeGroup)) return { groupChatId: wakeGroup };
  return {
    error:
      `\`groupChatId\` is required here: this run was not woken by a task group, so ` +
      `the card cannot be attached to one. Pass the id of the task group it reports on.`,
  };
}
