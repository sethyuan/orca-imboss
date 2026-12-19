import { MAX_ANSWER_SUPPLEMENT_LENGTH } from "@shared/constants/ask";
import { READ_CHAT_PROMPT } from "@shared/constants/prompts";
import { existsSync } from "fs";
import { isAbsolute } from "path";
import { wakeAgent } from "../agent/session-queue";
import { formatAnswerPrompt } from "../agent/ask-answer-prompt";
import * as dbChats from "../db/chats";
import * as dbMessages from "../db/messages";
import { agentPrompt, validateAttachmentsPayload } from "../attachment-prompt";
import { readAttachmentRecord } from "../attachment-reader";
import { validateCommentsPayload } from "../comment-prompt";
import { getRevealer } from "../platform";
import { assertInteger, assertObject, assertString } from "./helpers";
import type { Binder } from "../rpc/types";

export function registerMessageHandlers(bind: Binder): void {
  bind("messages:list", (_ctx, chatId: unknown) =>
    dbMessages.listMessages(assertInteger(chatId, "chat id")),
  );

  bind("messages:search", (_ctx, query: unknown) =>
    dbMessages.searchMessages(assertString(query, "query")),
  );

  // One stored message by row id, or null. The HTTP API's event stream reads the
  // row a `messages:changed` broadcast announced (`MessageChangedPayload.messageId`)
  // through this instead of rescanning a conversation per event.
  bind("messages:get", (_ctx, messageId: unknown) =>
    dbMessages.getMessageById(assertInteger(messageId, "message id")),
  );

  // Forward pager after a message id: `{ items, hasMore }`. The cursor is the
  // row id the client last saw, which is also what an API client sends after a
  // reconnect (`GET /api/v1/chats/{id}/messages?after=<id>`).
  bind(
    "messages:listAfter",
    (_ctx, chatId: unknown, afterId: unknown, limit: unknown) => {
      const safeAfter =
        afterId === undefined || afterId === null
          ? 0
          : assertInteger(afterId, "after message id");
      if (safeAfter < 0)
        throw new Error("after message id must not be negative.");
      return dbMessages.listMessagesPageAfter(
        assertInteger(chatId, "chat id"),
        safeAfter,
        limit === undefined || limit === null
          ? 100
          : assertInteger(limit, "limit"),
      );
    },
  );

  /**
   * Append a stored message. `comments` is optional (and is what the E2E
   * fixtures use to seed an already-sent annotation); it goes through the same
   * validation `chat:send` applies, including "the target message must belong to
   * this chat".
   */
  bind(
    "messages:append",
    (
      _ctx,
      chatId: unknown,
      senderEmployeeId: unknown,
      content: unknown,
      comments: unknown,
    ) => {
      const safeChatId = assertInteger(chatId, "chat id");
      const safeSender =
        senderEmployeeId === null
          ? null
          : assertInteger(senderEmployeeId, "sender id");
      const safeComments = validateCommentsPayload(comments);
      return dbMessages.appendMessage(
        safeChatId,
        safeSender,
        assertString(content, "content"),
        safeComments === undefined ? {} : { comments: safeComments },
      );
    },
  );

  // Human (or any renderer) answers an ask message: append a kind=`answer`
  // system message and wake the ask's sender agent so it can react.
  //
  // `attachments` are the files the boss attached to this answer. They live on
  // the message row (like every other kind's attachments) and never inside the
  // answers JSON: the JSON is parsed by the card, the preview and the search
  // index, and duplicating binary metadata there would only create a second
  // source of truth. Field-level validation stays in the messages service.
  bind(
    "messages:answer",
    (
      _event,
      chatId: unknown,
      askMessageId: unknown,
      answers: unknown,
      attachments: unknown,
    ) => {
      const safeChatId = assertInteger(chatId, "chat id");
      const safeAskId = assertInteger(askMessageId, "ask message id");
      const safeAttachments = validateAttachmentsPayload(attachments);
      const ask = dbMessages.getMessageById(safeAskId);
      if (!ask || ask.chatId !== safeChatId || ask.kind !== "ask") {
        throw new Error("Ask message does not exist.");
      }
      // Stamp the answer with the ask it replies to so the card can rehydrate
      // its retained options/text after a reload. Set after the spread so a
      // renderer-supplied `askMessageId` can never override it.
      //
      // `supplement` (the card's "additional notes", i.e. instructions beyond
      // the questions) travels inside this same JSON — the agent reads it from
      // the `answer` message content. It is the one field validated here: only
      // our own card writes it, so a blank one is dropped instead of stored, and
      // the length is capped exactly like the draft caps it.
      const rawAnswers = assertObject(answers, "answers");
      const supplement = normalizeAnswerSupplement(rawAnswers["supplement"]);
      const payload = { ...rawAnswers, askMessageId: safeAskId };
      if (supplement === undefined) {
        delete payload["supplement"];
      } else {
        payload["supplement"] = supplement;
      }
      const message = dbMessages.appendMessage(
        safeChatId,
        null,
        JSON.stringify(payload),
        {
          kind: "answer",
          ...(safeAttachments && safeAttachments.length > 0
            ? { attachments: safeAttachments }
            : {}),
        },
      );
      if (ask.senderEmployeeId != null) {
        // `wakeAgent` redirects the assistant (id 0) from a task group chat to
        // its root-chat session. The boss's answer is human-triggered: steer a
        // mid-run session instead of queueing (idle sessions queue as before).
        // The attachment list rides along so the model opens the files instead
        // of replying "got it" without reading them (`imb_read_chat` would also
        // carry them, this just makes it impossible to miss).
        //
        // An answer to a card asked **inside** the conversation the asker runs in
        // (an employee's direct chat) is delivered as the answer itself: the
        // generic "call `imb_read_chat`" prompt is projected as a bare wake
        // separator there, so the boss would never see his own answer. See
        // `formatAnswerPrompt`.
        const prompt = isDirectChat(safeChatId)
          ? formatAnswerPrompt(ask, JSON.stringify(payload))
          : READ_CHAT_PROMPT;
        void wakeAgent(
          ask.senderEmployeeId,
          safeChatId,
          agentPrompt(prompt, safeAttachments),
          { mode: "steer" },
        );
      }
      return message;
    },
  );

  /**
   * The trusted record of one attachment (name/type/path/kind).
   *
   * Read-only and bounded exactly like `messages:revealAttachment`: the renderer
   * supplies a message id + index, never a path. A remote shell needs it because
   * "show me this file" becomes "download it here, then show it": the path is on
   * the backend, and only the backend may resolve it.
   */
  bind(
    "messages:attachmentFile",
    (_ctx, messageId: unknown, index: unknown) => {
      const attachment = resolveAttachment(messageId, index);
      return {
        name: attachment.name,
        type: attachment.type,
        path: attachment.path ?? null,
        kind: attachment.kind ?? "file",
      };
    },
  );

  /**
   * Read one document attachment (Markdown / HTML / PDF / plain text) for the
   * in-app reader. Same trust model as `messages:revealAttachment`: the
   * renderer supplies the message id + index only, and main resolves + reads the
   * stored record itself (`readAttachmentRecord` gates the extension, caps the
   * size and rejects non-regular files).
   */
  bind(
    "messages:attachmentDocument",
    (_ctx, messageId: unknown, index: unknown) =>
      readAttachmentRecord(resolveAttachment(messageId, index)),
  );

  // Reveal a message attachment in the OS file manager. The renderer only
  // passes the message id + index; the path is read from the trusted stored
  // record so a compromised renderer can never reveal arbitrary paths.
  bind(
    "messages:revealAttachment",
    async (_ctx, messageId: unknown, index: unknown) => {
      const attachment = resolveAttachment(messageId, index);
      const path = attachment.path;
      if (!path) throw new Error("Attachment location is unavailable.");
      if (!isAbsolute(path)) {
        throw new Error("Attachment location is invalid.");
      }
      if (!existsSync(path)) {
        throw new Error("Attachment file no longer exists.");
      }
      if (attachment.kind === "folder") {
        // Open the folder itself; `showItemInFolder` would only select it in
        // its parent. `openPath` resolves to an error string ("" on success).
        const error = await getRevealer().openPath(path);
        if (error) throw new Error(error);
        return;
      }
      getRevealer().showItemInFolder(path);
    },
  );
}

/**
 * `true` when `chatId` is the boss's own 1:1 conversation with one employee
 * (`Chat.directEmployeeId`) — the one case where a message the boss writes lives
 * in the same conversation as the employee's agent session.
 */
function isDirectChat(chatId: number): boolean {
  return dbChats.getChat(chatId)?.directEmployeeId != null;
}

/**
 * Normalise the answer payload's card-level notes (`supplement`): absent or
 * blank means "no notes" (`undefined`, so the field is not written at all), a
 * string is trimmed and capped, and anything else is rejected — only our own
 * ask card serializes this field, so a wrong type is a caller bug.
 */
function normalizeAnswerSupplement(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = assertString(value, "answer supplement").trim();
  if (text.length === 0) return undefined;
  return text.slice(0, MAX_ANSWER_SUPPLEMENT_LENGTH);
}

/**
 * Resolve an attachment by message id + index from the trusted stored record.
 * Shared by the reveal and preview handlers so both enforce the same bounds
 * checks; throws when the message/attachment does not exist.
 */
function resolveAttachment(
  messageId: unknown,
  index: unknown,
): {
  name: string;
  type: string;
  path?: string;
  kind?: "file" | "folder" | "chat";
} {
  const safeId = assertInteger(messageId, "message id");
  const safeIndex = assertInteger(index, "attachment index");
  if (safeIndex < 0) {
    throw new Error("Attachment index must be non-negative.");
  }
  const message = dbMessages.getMessageById(safeId);
  if (!message) throw new Error("Message does not exist.");
  const attachments = message.attachments;
  if (!attachments || safeIndex >= attachments.length) {
    throw new Error("Attachment does not exist.");
  }
  return attachments[safeIndex];
}
