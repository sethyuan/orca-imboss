/**
 * Cadence of the automatic "check this task group's progress" reminder the app
 * sends to the assistant (`main/task-progress-reminder.ts`).
 *
 * A reminder is model-facing work — it costs a run of the assistant's root-chat
 * session — so the window is generous: a group whose progress card was just
 * updated (work is moving) or that was reminded inside the window is left alone.
 * Deliberately a constant, not a setting: this is internal app behaviour.
 *
 * Not to be confused with `ROOM_LINGER_MS` (`work-status.ts`), which happens to
 * be the same 30 minutes but means how long a finished room stays on the board.
 */
export const TASK_PROGRESS_REMINDER_INTERVAL_MS = 30 * 60 * 1000;

/** Wait before the first scan, so a launch is never busy with reminders. */
export const TASK_PROGRESS_REMINDER_FIRST_DELAY_MS = 60 * 1000;

/** Gap between two scans; a due reminder fires within this precision. */
export const TASK_PROGRESS_REMINDER_TICK_MS = 60 * 1000;

/** The interval as stated to the model (whole minutes). */
export const TASK_PROGRESS_REMINDER_INTERVAL_MINUTES =
  TASK_PROGRESS_REMINDER_INTERVAL_MS / 60_000;
