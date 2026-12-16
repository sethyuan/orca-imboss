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
 * The window also remembers **which run** each member was last seen working in
 * here: a cron job's own run session, or the conversation session (`null`). A
 * lingering room is re-read after the run ended, and clicking its (now idle)
 * member must still open the session that did the work — the cron job's run
 * session must not fall back to the empty conversation session the moment the
 * run stops.
 *
 * In-memory and process-local on purpose: this is a presentation window, not data.
 * After a restart nothing is "recently worked" any more, which is what an empty board
 * should say.
 */

/** One member's work seen in a room: a cron job's run, or the conversation (`null`). */
export interface WorkedRun {
  chatId: number;
  employeeId: number;
  /** The cron job whose run session it was; `null` for a conversation run. */
  cronJobId: string | null;
}

interface ChatWindow {
  /** When someone last worked in this chat (that snapshot's `now`). */
  at: number;
  /** employeeId → the run last seen working (cron job id, or `null`). */
  lastRun: Map<number, string | null>;
}

/** Chat id → its window while it is open. */
const windows = new Map<number, ChatWindow>();

/** Record who worked in each chat, in which run, at `now`. */
export function rememberWorkedRuns(
  runs: readonly WorkedRun[],
  now: number,
): void {
  for (const run of runs) {
    if (!Number.isSafeInteger(run.chatId) || run.chatId <= 0) continue;
    let window = windows.get(run.chatId);
    if (!window) {
      window = { at: now, lastRun: new Map() };
      windows.set(run.chatId, window);
    }
    window.at = now;
    window.lastRun.set(run.employeeId, run.cronJobId);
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
  for (const [chatId, window] of windows) {
    if (now - window.at < lingerMs) ids.push(chatId);
    else windows.delete(chatId);
  }
  return ids;
}

/**
 * The run one employee was last seen working in a chat with, while that chat's
 * window is open (`undefined` when the chat has no window or they never worked
 * there). Call it after `recentlyWorkedChatIds(now)` pruned the closed windows —
 * the snapshot does, so only live windows can answer.
 */
export function rememberedCronJobOf(
  chatId: number,
  employeeId: number,
): string | null | undefined {
  return windows.get(chatId)?.lastRun.get(employeeId);
}

/** Forget every window (test isolation; a process restart does the same). */
export function forgetWorkedChats(): void {
  windows.clear();
}
