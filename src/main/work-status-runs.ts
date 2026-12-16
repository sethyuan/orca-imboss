import { ASSISTANT_ID } from "../shared/constants/employees";

/**
 * Which task group each live run is working for, as far as the board is concerned.
 *
 * A group's room means "somebody is working in this group right now". For an
 * employee that is its own run in the group. The assistant never runs inside a
 * group: it runs in the root chat that spawned it, so its run only says which
 * group it *is about* — the group whose message woke it (`wakeGroupChatId`, see
 * `session-queue`). One assistant run must never stand for every group of its
 * root: a wake from group A puts A on the board, not A, B and C. Boards full of
 * sibling rooms with nothing in them are what made a card on the wrong wall look
 * like a jump between rooms.
 *
 * Pure so the rule can be asserted without a queue or a database.
 */

/** One live agent run, as the session queue reports it. */
export interface RunningSessionRef {
  employeeId: number;
  chatId: number;
  /**
   * Task group whose wake started this run. Only an assistant run carries one
   * (employees already run *inside* the group they work for).
   */
  wakeGroupChatId?: number | null;
  /**
   * Cron job whose own run session this run is (`wakeCronJob`), or `null` /
   * absent for a conversation run. The room's click opens that job's run
   * session instead of the `(employee, chat)` conversation session.
   */
  cronJobId?: string | null;
}

/**
 * Root chat id → the task group its assistant run is working for.
 *
 * Roots whose run is not about a group (the boss typing in the root chat, a cron
 * tick, a redirect) are absent: they put no group on the board.
 */
export function assistantGroupByRoot(
  running: readonly RunningSessionRef[],
): Map<number, number> {
  const byRoot = new Map<number, number>();
  for (const run of running) {
    if (run.employeeId !== ASSISTANT_ID) continue;
    const group = run.wakeGroupChatId;
    if (
      typeof group !== "number" ||
      !Number.isSafeInteger(group) ||
      group <= 0
    ) {
      continue;
    }
    byRoot.set(run.chatId, group);
  }
  return byRoot;
}

/**
 * Root chat id → the cron job an assistant run there is a tick of, or `null`
 * for a run that is not a cron tick.
 *
 * Only runs about a task group (a valid `wakeGroupChatId`) are listed — the
 * same set `assistantGroupByRoot` maps — because those are the only assistant
 * runs a room shows, and the room's orchestrator member opens that job's own
 * run session (see `.pi/facts/cron-run-session-isolation.md`).
 */
export function assistantCronJobByRoot(
  running: readonly RunningSessionRef[],
): Map<number, string | null> {
  const byRoot = new Map<number, string | null>();
  for (const run of running) {
    if (run.employeeId !== ASSISTANT_ID) continue;
    const group = run.wakeGroupChatId;
    if (
      typeof group !== "number" ||
      !Number.isSafeInteger(group) ||
      group <= 0
    ) {
      continue;
    }
    byRoot.set(
      run.chatId,
      typeof run.cronJobId === "string" && run.cronJobId.length > 0
        ? run.cronJobId
        : null,
    );
  }
  return byRoot;
}
