import type {
  CronJob,
  CronJobInfo,
  CronJobInput,
  ParsedCronJobId,
} from "@shared/types";
import { Cron } from "croner";
import { removeCronSessionFile } from "./agent/cron-session";
import { disposeCronJob, wakeCronJob } from "./agent/session-queue";
import * as dbCron from "./db/cron";

/**
 * In-process cron scheduler.
 *
 * Holds a live `Cron` handle per job id and drives startup re-registration of
 * persisted jobs plus set/remove operations. Jobs only run while the Electron
 * app is alive — this is NOT an OS-level background schedule (documented
 * limitation).
 *
 * Each trigger runs in the job's own run session, not in the `(employee, chat)`
 * conversation session (see `agent/cron-session.ts`).
 */

const jobs = new Map<string, Cron>();

/** Re-register persisted enabled jobs at startup (best-effort). */
export function initCron(): void {
  try {
    for (const job of dbCron.listEnabledJobs()) {
      registerJob(job);
    }
  } catch (err) {
    console.error(
      "[cron] init failed:",
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Create or update a job: validate + persist, then (re)register the Cron
 * handle. Validation (bad schedule, unknown chat/employee) throws.
 */
export function setJob(input: CronJobInput): CronJob {
  const job = dbCron.upsertJob(input); // validates schedule + id.
  registerJob(job);
  return job;
}

/**
 * Delete a job (DB + Cron handle + its own run session and file). Returns
 * false when the job does not exist.
 */
export async function removeJob(id: string): Promise<boolean> {
  stopJob(id);
  const removed = dbCron.deleteJob(id);
  if (!removed) return false;
  await disposeCronJob(id);
  await removeCronSessionFile(id);
  return true;
}

/**
 * Enable or disable a job: persist the flag and start/stop the live handle.
 * Enabling (re)registers the handle and recomputes `next_run_at`; disabling
 * stops the handle and clears the (now meaningless) next run time. Returns the
 * updated row, or `null` when the job is gone.
 */
export function setEnabled(id: string, enabled: boolean): CronJobInfo | null {
  const job = dbCron.setEnabled(id, enabled);
  if (!job) return null;
  if (enabled) {
    registerJob(job);
  } else {
    stopJob(id);
    dbCron.setNextRun(id, null);
  }
  return dbCron.getJobInfo(id);
}

/**
 * Update a job's editable fields (`schedule`, `content`). Re-registers the live
 * handle only when the job is **enabled**, so editing a disabled job never
 * silently re-activates it. Schedule validation + normalization happen in
 * `dbCron.updateJob` (throws on bad input); returns `null` when the job is gone.
 */
export function updateJob(
  id: string,
  schedule: string,
  content: string,
): CronJobInfo | null {
  const job = dbCron.updateJob(id, schedule, content);
  if (!job) return null;
  if (job.enabled) registerJob(job);
  return job;
}

/**
 * Fire a job immediately (manual "Run now"), bypassing its schedule. Uses the
 * same wake path as a real tick, so the content is queued onto the job's own
 * run session. Deliberately does NOT touch `last_run_at` /
 * `next_run_at`, and is allowed whether the job is enabled or disabled.
 * Returns `false` when the job no longer exists.
 */
export async function runNow(id: string): Promise<boolean> {
  const job = dbCron.getJob(id);
  if (!job) return false;
  await wakeCronJob(job);
  return true;
}

/**
 * Tear down every cron job of the given chats **before those chats are
 * deleted**: stop the live timers, dispose the jobs' own run sessions and
 * remove their session files.
 *
 * The `cron_jobs.chat_id` FK cascade removes the rows but touches neither the
 * in-process handles nor the files. Must run while the rows still exist (the
 * job list — and with it the session file paths — is read from them).
 */
export async function disposeJobsForChats(chatIds: number[]): Promise<void> {
  const targets = new Set(chatIds);
  if (targets.size === 0) return;
  stopJobsMatching((parsed) => targets.has(parsed.chatId));
  await disposeJobSessions(dbCron.listByChats(chatIds).map((job) => job.id));
}

/**
 * Stop every live Cron handle owned by an employee (rows are cascaded by the
 * employee delete). Returns the number stopped.
 */
export function stopJobsForEmployee(employeeId: number): number {
  return stopJobsMatching((parsed) => parsed.employeeId === employeeId);
}

/**
 * Remove the run sessions and session files of jobs that are being deleted.
 *
 * The job ids must be captured before the delete: after the FK cascade removed
 * the rows nothing would name their files anymore (the paths are derived from
 * the job id). Best-effort, like the rest of the delete paths.
 */
export async function disposeJobSessions(
  jobIds: readonly string[],
): Promise<void> {
  await Promise.all(
    jobIds.map(async (jobId) => {
      await disposeCronJob(jobId);
      await removeCronSessionFile(jobId);
    }),
  );
}

/** Stop and forget every live handle matching the predicate (best-effort). */
function stopJobsMatching(
  predicate: (parsed: ParsedCronJobId) => boolean,
): number {
  let stopped = 0;
  // Snapshot the keys: `stopJob` mutates the Map during iteration.
  for (const id of [...jobs.keys()]) {
    let parsed: ParsedCronJobId;
    try {
      parsed = dbCron.parseCronJobId(id);
    } catch {
      continue; // Defensive: an unparseable key has no manageable handle.
    }
    if (!predicate(parsed)) continue;
    stopJob(id);
    stopped += 1;
  }
  return stopped;
}

/** Stop every live Cron handle (best-effort on app quit). */
export function stopAll(): void {
  for (const [, cron] of jobs) {
    try {
      cron.stop();
    } catch {
      // Best-effort.
    }
  }
  jobs.clear();
}

function registerJob(job: CronJob): void {
  stopJob(job.id);
  const cron = new Cron(job.schedule, {}, () => {
    try {
      dbCron.markRun(job.id, Math.floor(Date.now() / 1000));
    } catch (err) {
      console.error(
        `[cron] markRun for ${job.id} failed:`,
        err instanceof Error ? err.message : err,
      );
    }
    // Serialized via the job's own run session. The agent posts its own output
    // via `imb_send_message` (no reply is auto-persisted).
    void wakeCronJob(job);
  });
  // Keep the stored `next_run_at` fresh (valuable after an app restart when
  // the persisted value may be stale).
  try {
    const next = cron.nextRun();
    dbCron.setNextRun(job.id, next ? Math.floor(next.getTime() / 1000) : null);
  } catch {
    // next_run_at is informational; never block re-registration on it.
  }
  jobs.set(job.id, cron);
}

function stopJob(id: string): void {
  const existing = jobs.get(id);
  if (existing) {
    try {
      existing.stop();
    } catch {
      // Best-effort.
    }
    jobs.delete(id);
  }
}
