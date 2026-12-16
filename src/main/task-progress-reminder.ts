import { ASSISTANT_ID } from "@shared/constants/employees";
import { taskProgressReminderPrompt } from "@shared/constants/prompts";
import {
  TASK_PROGRESS_REMINDER_FIRST_DELAY_MS,
  TASK_PROGRESS_REMINDER_INTERVAL_MINUTES,
  TASK_PROGRESS_REMINDER_INTERVAL_MS,
  TASK_PROGRESS_REMINDER_TICK_MS,
} from "@shared/constants/task-progress-reminder";
import { hasUsableModel } from "./agent/model-availability";
import { readSessionActivity, wakeAgent } from "./agent/session-queue";
import {
  listLatestInterruptedByGroup,
  listTaskGroups,
  type TaskGroupRef,
} from "./db/task-groups";
import {
  listLatestProgressByGroup,
  listPendingAsks,
  type RoomProgressRow,
} from "./db/work-status";

/**
 * Automatic "check this task group's progress" reminder for the assistant.
 *
 * A task group that is still unfinished (its latest progress card has a `busy`
 * or `pending` step) gets the assistant woken in its root-chat session with a
 * prompt naming that group, at most once every 30 minutes. Nothing is written
 * to `messages`: the prompt only enters the session, exactly like a cron tick,
 * so the boss never sees it in the chat thread, list preview, search, backup,
 * IM bridge or notifications (he can still find it in the assistant's raw
 * session transcript, which is where the model's input lives).
 *
 * ## The states the scan derives (no persisted state)
 *
 * The completion state is **read from the data on every scan**, never stored,
 * so it cannot drift from the transcript:
 *
 * - `unknown` — no progress card of its own yet → nothing to judge, no reminder;
 * - `complete` — the latest card has every step `done` → done, reminders stop;
 * - `waiting_boss` — an unanswered `imb_ask` card names the group → the
 *   assistant can do nothing until the boss answers, so it is left alone; the
 *   answer wakes the assistant and resumes the reminders by itself;
 * - `interrupted` — the boss halted the group after its latest card → whether
 *   the work goes on is the assistant's call (the notice is in its own chat),
 *   so it is left alone until the assistant posts a new card;
 * - `unfinished` — anything else: a reminder candidate.
 *
 * ## Cadence (anchored, in memory)
 *
 * A group is reminded when **30 minutes have passed since both its last
 * reminder and its latest progress card**. A card that keeps moving means work
 * is progressing, so an actively updated group is never reminded; one that has
 * gone quiet while unfinished is. The anchor timestamps live in process memory
 * only (like `work-status-linger.ts`): a restart resets them, and the process
 * start time stands in for "last reminded" so a launch is never immediately
 * busy with reminders. Nothing is ever made up for time the process was not
 * alive — the same limitation as `cron.ts`.
 *
 * ## Why the wake is addressed to the root chat
 *
 * `wakeAgent(0, groupId, …)` would redirect to the root chat but replace the
 * text with `readChatPrompt`; the reminder must carry its own text, so the wake
 * names the root chat explicitly and passes `wakeGroupChatId` instead — which
 * also makes `imb_progress` default to the group when the assistant omits the
 * field and puts this run on that group's work-status room.
 *
 * ## Guards
 *
 * - **No usable model**: skip the whole pass. A wake without a model fails
 *   immediately and `run-failure.ts` records a *visible* `error` notice in the
 *   boss's chat — a reminder must never do that.
 * - **Assistant busy or queued in that root chat**: skip the group this scan;
 *   the next scan retries. Reminders would otherwise pile up in the queue.
 * - A reminder that was already queued cannot be recalled when the card turns
 *   complete a moment later — harmless: the assistant reads the finished card
 *   and, as the prompt says, posts nothing.
 */

/** Everything the scan reads and does, injected so it can run without a model. */
export interface TaskProgressReminderDeps {
  /** Every task group, with the root chat it belongs to. */
  listTaskGroups(): TaskGroupRef[];
  /** Latest progress card per task group (the card is the only completion signal). */
  latestProgressByGroup(): Map<number, RoomProgressRow>;
  /** Task groups with an unanswered boss question (`imb_ask`) naming them. */
  pendingAskGroups(): Set<number>;
  /** Task group → `messages.id` of its newest `interrupted` notice. */
  latestInterruptedByGroup(): Map<number, number>;
  /** Whether the assistant is streaming, or has work queued, in that root chat. */
  isAssistantBusy(rootChatId: number): boolean;
  /** Whether the assistant has a model to run with. */
  hasModel(): Promise<boolean>;
  /** Queue one reminder for a group into the assistant's root-chat session. */
  wake(rootChatId: number, groupChatId: number, text: string): Promise<void>;
}

export interface TaskProgressReminderResult {
  /** Task groups examined. */
  scanned: number;
  /** Reminders queued. */
  nudged: number;
  /** Due groups whose reminder was held back (assistant busy). */
  skipped: number;
}

/** groupId → wall-clock ms of the last reminder sent for it (process memory). */
const lastNudgedAt = new Map<number, number>();

/** Wall-clock ms the current process started reminding (the anchor fallback). */
let processAnchorMs = Date.now();

let timer: NodeJS.Timeout | null = null;
let started = false;

/** Whether the "no model" skip was already logged (it repeats every scan). */
let noModelLogged = false;

/**
 * Run one scan: classify every task group and queue the due reminders.
 * Never throws — a failure is logged and the scan ends.
 *
 * `deps` and `now` are parameters (defaulting to the real queries, the session
 * queue and the clock) so the rules can be exercised without a model provider,
 * like `readWorkRooms`.
 */
export async function runTaskProgressReminderPass(
  deps: TaskProgressReminderDeps = defaultDeps(),
  now: number = Date.now(),
): Promise<TaskProgressReminderResult> {
  const result: TaskProgressReminderResult = {
    scanned: 0,
    nudged: 0,
    skipped: 0,
  };
  try {
    if (!(await deps.hasModel())) {
      if (!noModelLogged) {
        console.log(
          "[task-reminder] skipped: no model is configured, so a reminder run could not succeed.",
        );
        noModelLogged = true;
      }
      return result;
    }
    noModelLogged = false;

    const groups = deps.listTaskGroups();
    result.scanned = groups.length;
    if (groups.length === 0) {
      lastNudgedAt.clear();
      return result;
    }

    const cards = deps.latestProgressByGroup();
    const waitingOnBoss = deps.pendingAskGroups();
    const interrupted = deps.latestInterruptedByGroup();

    const unfinished = new Set<number>();
    const due: Array<{ group: TaskGroupRef; card: RoomProgressRow }> = [];
    for (const group of groups) {
      const card = cards.get(group.id);
      // No card of its own: there is no progress to judge (and no step list to
      // check), so the group is not this reminder's business.
      if (!card) continue;
      // Every step `done` = the group is finished; this is what ends reminders.
      if (card.steps.every((step) => step.status === "done")) continue;
      unfinished.add(group.id);
      // The boss still owes an answer: there is nothing the assistant could do
      // yet, so a reminder would only burn a run.
      if (waitingOnBoss.has(group.id)) continue;
      // The boss halted the group after its latest card: whether the work goes
      // on is the assistant's decision and it already has the notice in its own
      // chat. A new card from the assistant resumes the reminders.
      const interruptedId = interrupted.get(group.id);
      if (interruptedId !== undefined && interruptedId > card.messageId) {
        continue;
      }
      due.push({ group, card });
    }

    // Forget timestamps of groups that are no longer unfinished, so the map
    // never grows past the groups that are.
    for (const id of [...lastNudgedAt.keys()]) {
      if (!unfinished.has(id)) lastNudgedAt.delete(id);
    }

    // The stalest first: the group whose card has not moved for the longest.
    due.sort(
      (a, b) => a.card.at - b.card.at || a.card.messageId - b.card.messageId,
    );
    for (const { group, card } of due) {
      // `card.at` is UNIX seconds; both anchors are wall-clock ms.
      const anchorMs = Math.max(
        lastNudgedAt.get(group.id) ?? processAnchorMs,
        card.at * 1000,
      );
      if (now - anchorMs < TASK_PROGRESS_REMINDER_INTERVAL_MS) continue;
      if (deps.isAssistantBusy(group.rootChatId)) {
        result.skipped += 1;
        continue;
      }
      const text = taskProgressReminderPrompt({
        rootChatId: group.rootChatId,
        groupChatId: group.id,
        groupTitle: group.title,
        cardMessageId: card.messageId,
        cardTitle: card.title,
        steps: card.steps,
        intervalMinutes: TASK_PROGRESS_REMINDER_INTERVAL_MINUTES,
      });
      try {
        await deps.wake(group.rootChatId, group.id, text);
        lastNudgedAt.set(group.id, now);
        result.nudged += 1;
      } catch (err) {
        // No timestamp recorded: the next scan retries rather than silently
        // skipping a whole interval.
        console.error(
          `[task-reminder] failed to wake the assistant for task group ${group.id}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (result.nudged > 0) {
      console.log(
        `[task-reminder] reminded the assistant about ${result.nudged} unfinished task group(s).`,
      );
    }
  } catch (err) {
    console.error(
      "[task-reminder] scan failed:",
      err instanceof Error ? err.message : err,
    );
  }
  return result;
}

/**
 * Start the scan loop: one scan `firstDelayMs` after startup, then one per
 * `intervalMs`. Call after `initDatabase()`; idempotent while running.
 * `timing` overrides the cadence (E2E keeps the defaults: each test's app
 * instance is gone long before the first delayed scan, so its fixture task
 * groups never trigger a reminder mid-test).
 */
export function initTaskProgressReminder(timing?: {
  firstDelayMs?: number;
  intervalMs?: number;
}): void {
  if (started) return;
  started = true;
  processAnchorMs = Date.now();
  schedule(
    timing?.firstDelayMs ?? TASK_PROGRESS_REMINDER_FIRST_DELAY_MS,
    timing?.intervalMs ?? TASK_PROGRESS_REMINDER_TICK_MS,
  );
}

/** Stop the scan loop (app quit / backend shutdown). */
export function stopTaskProgressReminder(): void {
  started = false;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

/** Forget the in-memory reminder state (tests; a process restart does the same). */
export function forgetTaskProgressReminders(at: number = Date.now()): void {
  lastNudgedAt.clear();
  processAnchorMs = at;
  noModelLogged = false;
}

function schedule(delayMs: number, intervalMs: number): void {
  timer = setTimeout(() => {
    timer = null;
    if (!started) return;
    // Rescheduled only after the scan settles, so two scans never overlap.
    void runTaskProgressReminderPass().finally(() => {
      if (started) schedule(intervalMs, intervalMs);
    });
  }, delayMs);
  // Reminding must never keep the process alive on its own.
  timer.unref();
}

function defaultDeps(): TaskProgressReminderDeps {
  return {
    listTaskGroups,
    latestProgressByGroup: listLatestProgressByGroup,
    pendingAskGroups: () =>
      new Set(listPendingAsks().map((ask) => ask.groupChatId)),
    latestInterruptedByGroup: listLatestInterruptedByGroup,
    isAssistantBusy: (rootChatId) => {
      const activity = readSessionActivity(ASSISTANT_ID, rootChatId);
      return activity.streaming || activity.queued > 0;
    },
    hasModel: hasUsableModel,
    wake: (rootChatId, groupChatId, text) =>
      wakeAgent(ASSISTANT_ID, rootChatId, text, {
        wakeGroupChatId: groupChatId,
      }),
  };
}
