import { chatRetentionDays } from "@shared/constants/chat-retention";
import { SettingKeys } from "@shared/constants/settings";
import { deleteChatTree } from "./chat-delete";
import * as dbChats from "./db/chats";
import { getSetting } from "./db/settings";

/**
 * Scheduled deletion of old conversations (Settings › General › "delete old
 * conversations automatically").
 *
 * Runs in-process in whichever process owns the data folder — the desktop main
 * process in local mode, the headless backend in remote mode — because that is
 * where the database and the warm agent sessions live. Same limitation as
 * `cron.ts`: nothing runs while that process is not alive, which is why the
 * first sweep happens shortly after every launch instead of at a fixed hour.
 */

/** Let the launch settle before the first sweep. */
const FIRST_SWEEP_DELAY_MS = 60_000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ChatRetentionTiming {
  firstDelayMs?: number;
  intervalMs?: number;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;
let sweeping = false;
let intervalMs = SWEEP_INTERVAL_MS;

/**
 * One cleanup pass: delete every root conversation (with the chats spawned
 * from it) whose newest message is older than the configured retention window,
 * then log the outcome. Nothing to do when the setting is off or unrecognised.
 * Returns the number of root conversations removed.
 *
 * Pinned conversations are the only exemption. A conversation with a live run
 * is torn down exactly like a manual delete does (`deleteChatTree` disposes the
 * warm sessions first), and one failing conversation is logged without
 * aborting the pass. Never throws.
 */
export async function sweepOldChats(now: number = Date.now()): Promise<number> {
  if (sweeping) return 0;
  sweeping = true;
  try {
    const days = chatRetentionDays(getSetting(SettingKeys.OldChatRetention));
    if (days === null) return 0;
    const cutoffSeconds = Math.floor((now - days * DAY_MS) / 1000);
    const candidates = dbChats.listInactiveRootChatIds(cutoffSeconds);
    let removed = 0;
    for (const chatId of candidates) {
      try {
        if ((await deleteChatTree(chatId)).length > 0) removed += 1;
      } catch (err) {
        console.error(
          `[chat-retention] failed to delete conversation ${chatId}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
    if (removed > 0) {
      console.log(
        `[chat-retention] deleted ${removed} old conversation(s) (inactive for more than ${days} day(s))`,
      );
    }
    return removed;
  } catch (err) {
    console.error(
      "[chat-retention] sweep failed:",
      err instanceof Error ? err.message : err,
    );
    return 0;
  } finally {
    sweeping = false;
  }
}

/**
 * Start the scheduled cleanup: one sweep about a minute after startup, then
 * one per hour while the process stays alive. Call after `initDatabase()`;
 * idempotent (a second call is a no-op while the schedule is running).
 * `timing` overrides the cadence — the E2E suite sweeps every half second so a
 * run does not have to wait out the real one.
 */
export function initChatRetention(timing?: ChatRetentionTiming): void {
  if (started) return;
  started = true;
  intervalMs = timing?.intervalMs ?? SWEEP_INTERVAL_MS;
  schedule(timing?.firstDelayMs ?? FIRST_SWEEP_DELAY_MS);
}

/** Stop the schedule (app quit / backend shutdown). */
export function stopChatRetention(): void {
  started = false;
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

function schedule(delayMs: number): void {
  timer = setTimeout(() => {
    timer = null;
    if (!started) return;
    void sweepOldChats().finally(() => {
      if (started) schedule(intervalMs);
    });
  }, delayMs);
  // A cleanup must never keep the process alive on its own.
  timer.unref();
}
