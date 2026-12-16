import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { join } from "node:path";

/**
 * Fixtures for scheduled (cron) jobs.
 *
 * **Why this one bypasses the IPC bridge** (the same reason as
 * `work-status-fixtures.ts`): a cron job is only ever created by an agent's
 * `imb_set_cronjob` tool call — there is no `cron:set` channel — and driving
 * that path would need a model that emits tool calls. The row is inserted
 * schema-correctly; `cron:runNow` reads the row itself, so the app picks it up
 * without a restart. Seeded jobs are disabled, so no live timer exists for them
 * and a test drives every tick explicitly.
 */

export interface SeedCronJobInput {
  dataRoot: string;
  chatId: number;
  employeeId: number;
  /** Third id segment; the composite id is `chatId/employeeId/jobId`. */
  jobId: string;
  content: string;
}

/** Insert one cron job row and return its composite id. */
export function seedCronJob(input: SeedCronJobInput): string {
  const id = `${input.chatId}/${input.employeeId}/${input.jobId}`;
  const db = new Database(join(input.dataRoot, "db", "imboss.db"));
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.prepare(
      "INSERT INTO cron_jobs (id, chat_id, employee_id, schedule, content, enabled, created_at, last_run_at, next_run_at) " +
        "VALUES (?, ?, ?, '0 0 1 1 *', ?, 0, ?, NULL, NULL)",
    ).run(id, input.chatId, input.employeeId, input.content, nowSeconds());
    return id;
  } finally {
    db.close();
  }
}

/**
 * Where a cron job's own run session lives:
 * `<dataRoot>/agent/sessions/cron/<job's chatId>/<sha256(jobId)>.jsonl`.
 * Mirrors `agent/cron-session.ts` (kept independent of the app's module graph,
 * which the test process cannot import here).
 */
export function cronSessionFile(
  dataRoot: string,
  jobId: string,
  jobChatId: number,
): string {
  const hash = createHash("sha256").update(jobId).digest("hex");
  return join(
    dataRoot,
    "agent",
    "sessions",
    "cron",
    String(jobChatId),
    `${hash}.jsonl`,
  );
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
