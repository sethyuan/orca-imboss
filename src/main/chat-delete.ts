import { disposeForChat } from "./agent/session-queue";
import { removeChatSessionDir } from "./agent/session-files";
import { deletePastedFilesForChat } from "./attachments";
import * as cron from "./cron";
import * as dbChats from "./db/chats";
import { listByChat, unlinkSessionFile } from "./db/sessions";
import { integrationManager } from "./integrations";
import { sendToRenderer } from "./notifications";
import { notifyWorkStatusChanged } from "./work-status-events";

/**
 * Delete one conversation and everything that only exists because of it: the
 * chat plus every chat spawned from it (`from_chat_id`), their messages /
 * sessions / tags / cron jobs / recovery rows via FK cascade, and the files on
 * disk (session files, per-chat session folders, downloaded IM media, files
 * pasted into the composer).
 *
 * The single delete pipeline, shared by the manual `chats:delete` channel and
 * the scheduled old-chat cleanup (`chat-retention.ts`). Returns the ids of the
 * chats actually removed — empty when `chatId` does not exist (or was already
 * deleted).
 */
export async function deleteChatTree(chatId: number): Promise<number[]> {
  const chatIds = dbChats.listChatTreeIds(chatId);
  if (chatIds.length === 0) return [];
  // Stop the live timers and tear down the cron jobs' own run sessions (and
  // their files) first: the FK cascade removes the `cron_jobs` rows when the
  // chats are deleted, and with the rows the job ids that name those files.
  await cron.disposeJobsForChats(chatIds);
  // Capture disk session file paths BEFORE the FK cascade wipes the rows.
  const records = chatIds.flatMap((id) => listByChat(id));
  // Tear down any warm agent sessions for these chats before files go away.
  await Promise.all(chatIds.map((id) => disposeForChat(id)));
  const removed = dbChats.deleteChats(chatIds) > 0;
  if (!removed) return [];
  await Promise.all(records.map((r) => unlinkSessionFile(r.session)));
  // The session files are gone, so a now-empty per-chat folder must not be
  // left behind (it would otherwise only disappear on the next launch).
  await Promise.all(chatIds.map(removeChatSessionDir));
  // Drop platform media downloaded for these bridged chats and files pasted
  // into their composers.
  await Promise.all(
    chatIds.flatMap((id) => [
      integrationManager.deleteChatMedia(id),
      deletePastedFilesForChat(id),
    ]),
  );
  // Keep every window in sync: chat caches + opened group-chat entries.
  sendToRenderer("chats:deleted", { chatIds });
  notifyWorkStatusChanged("chat");
  return chatIds;
}
