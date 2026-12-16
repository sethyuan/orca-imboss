import { ASSISTANT_ID } from "@shared/constants/employees";
import type { CronJob } from "@shared/types/cron";
import { getRootChatId } from "../db/chats";

/**
 * The chat a cron job's run session is addressed to: the job's own chat, except
 * for an assistant job on a task group — the assistant has no session inside a
 * group, so its tick runs in the root-chat session (see `wakeCronJob`).
 *
 * One definition for every place that must agree on a run session's identity:
 * the session queue (state key, event routing), the session view (which file to
 * read) and the work-status room (where clicking the employee goes).
 */
export function cronRunChatId(
  job: Pick<CronJob, "employeeId" | "chatId">,
): number {
  return job.employeeId === ASSISTANT_ID
    ? getRootChatId(job.chatId)
    : job.chatId;
}
