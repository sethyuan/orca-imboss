import { ROOM_LINGER_MS } from "../shared/constants/work-status";

/**
 * When each room's work last ended — the "a room stays for a while after the work
 * ended" window, kept on the side that re-reads a room's content.
 *
 * The window used to be a renderer-only rule (`renderer/.../linger.ts`): the snapshot
 * carried running rooms only and the board held the last copy it had seen. A frozen
 * copy cannot show what a run produced **on its way out**, and one kind of room
 * produces everything exactly there — a direct chat's answer is stored when its run
 * settles (`session-queue.recordDirectChatReply`), which is the same moment the chat
 * stops being worked in, so the board kept showing the boss's own request forever.
 * Keeping the window here means the snapshot keeps re-reading the room while it is
 * still on the board, and a finished room's screen shows the reply it just produced.
 *
 * In-memory and process-local on purpose: this is a presentation window, not data.
 * After a restart nothing is "recently worked" any more, which is what an empty board
 * should say.
 */

/** Chat id → when it last had someone working in it. */
const workedAt = new Map<number, number>();

/** Record that someone was working in each of these chats at `now`. */
export function rememberWorkedChats(
  chatIds: readonly number[],
  now: number,
): void {
  for (const chatId of chatIds) {
    if (Number.isSafeInteger(chatId) && chatId > 0) workedAt.set(chatId, now);
  }
}

/**
 * The chats still inside their window (`lingerMs` after they last had someone
 * working in them). Chats whose window has closed are forgotten here, so the map
 * never grows past the rooms a board can show.
 */
export function recentlyWorkedChatIds(
  now: number,
  lingerMs: number = ROOM_LINGER_MS,
): number[] {
  const ids: number[] = [];
  for (const [chatId, at] of workedAt) {
    if (now - at < lingerMs) ids.push(chatId);
    else workedAt.delete(chatId);
  }
  return ids;
}

/** Forget every window (test isolation; a process restart does the same). */
export function forgetWorkedChats(): void {
  workedAt.clear();
}
