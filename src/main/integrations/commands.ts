import { ASSISTANT_ID } from "@shared/constants/employees";
import { t } from "@shared/l10n";
import type { IntegrationPlatform } from "@shared/types";
import * as dbChats from "../db/chats";
import * as dbIntegrations from "../db/integrations";
import { getDB } from "../db/index";
import { sendToRenderer } from "../notifications";
import type { InboundMessage } from "./types";
import { errorMessage } from "./util";

/**
 * Inbound IM slash commands (WeChat / QQ / Telegram).
 *
 * Platform text is matched against a small alias table. Commands are consumed
 * as control instructions: they are neither stored as messages nor delivered to
 * the agent. They run inside the manager's per-`(platform, session)` serialized
 * queue, so a command and the next message are always processed in order.
 *
 * Recognized shape: the trimmed text starts with an alias token (case-
 * insensitive for ASCII), separated from an optional argument by whitespace.
 * `/new` takes no argument at all (any extra token makes it an ordinary
 * message). `/chat` (aliases `/chats`, `/对话`) takes either nothing (list the
 * current conversation and the top root conversations) or one positive integer
 * (switch the binding to that list entry's conversation); any other argument
 * gets a usage reply. Full-width slashes (`／new`) and Telegram-style
 * `/new@bot` are not recognized as commands at all, and a full-width digit is
 * not a valid index. A message that carries media attachments is never treated
 * as a command — the caller gates on `media.length === 0` so attached media is
 * never dropped.
 *
 * Command replies go straight to the platform through the `CommandReply`
 * callback: they are never written into any chat's history.
 */

export type InboundCommand =
  | { name: "new" }
  | { name: "chat-list" }
  | { name: "chat-switch"; index: number }
  | { name: "chat-invalid" };

export type CommandName = "new" | "chat";

/** Sends a command reply to the platform (no message row is ever written). */
export type CommandReply = (text: string, context: string | null) => void;

/** Alias → canonical command name (a Map so arbitrary text can never hit an
 * object prototype key such as `constructor`/`toString`). */
const COMMAND_ALIASES = new Map<string, CommandName>([
  ["/new", "new"],
  ["/新对话", "new"],
  ["/chat", "chat"],
  ["/chats", "chat"],
  ["/对话", "chat"],
]);

/** Index tokens are ASCII `[1-9]\d{0,2}` — three digits max (1..999). */
const CHAT_INDEX_PATTERN = /^[1-9]\d{0,2}$/;

/** Longest chat title embedded in a list entry before it is ellipsized. */
const MAX_LISTED_TITLE_CHARS = 40;

/**
 * Parse one inbound message's text as a command, or null when it is an ordinary
 * message. `/new` accepts no argument; `/chat` accepts either none or a single
 * positive integer.
 */
export function parseCommand(text: string): InboundCommand | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const tokens = trimmed.split(/\s+/u);
  const name = COMMAND_ALIASES.get(tokens[0].toLowerCase());
  if (name === undefined) return null;
  if (name === "new") {
    return tokens.length === 1 ? { name: "new" } : null;
  }
  if (tokens.length === 1) return { name: "chat-list" };
  if (tokens.length > 2) return { name: "chat-invalid" };
  const index = parseChatIndex(tokens[1]);
  return index === null
    ? { name: "chat-invalid" }
    : { name: "chat-switch", index };
}

function parseChatIndex(token: string): number | null {
  if (!CHAT_INDEX_PATTERN.test(token)) return null;
  const index = Number(token);
  return Number.isSafeInteger(index) && index > 0 ? index : null;
}

/** Run a parsed command. Failures are contained so they never wedge inbound. */
export function handleCommand(
  platform: IntegrationPlatform,
  message: InboundMessage,
  command: InboundCommand,
  reply: CommandReply,
): void {
  switch (command.name) {
    case "new":
      startNewConversation(platform, message, reply);
      return;
    case "chat-list":
      listConversations(platform, message, reply);
      return;
    case "chat-switch":
      switchConversation(platform, message, command.index, reply);
      return;
    case "chat-invalid":
      replyUsage(platform, message, reply);
      return;
  }
}

/**
 * `/new` · `/新对话`: create a fresh chat for the platform conversation and
 * move the binding onto it.
 *
 * The old chat is detached (its `source*` columns are cleared) and the new chat
 * takes the conversation's `(source, source_session)` binding in one
 * transaction — required because of the partial unique index. The old chat is
 * left as a normal, usable local conversation.
 */
function startNewConversation(
  platform: IntegrationPlatform,
  message: InboundMessage,
  reply: CommandReply,
): void {
  const previousChatId = dbIntegrations.findChatBySession(
    platform,
    message.sessionId,
  );
  // Keep the freshest reply credential even when the command message carries
  // none (e.g. Telegram), so the first reply in the new chat still reaches the
  // platform.
  const previousContext =
    previousChatId === null
      ? null
      : cleanContext(dbIntegrations.getChatSource(previousChatId)?.context);
  const context = cleanContext(message.replyContext) ?? previousContext;

  const db = getDB();
  const createChat = db.transaction((): number => {
    if (previousChatId !== null) {
      dbIntegrations.detachChatSource(previousChatId);
    }
    const chat = dbChats.createChat("", [ASSISTANT_ID], {
      source: platform,
      sourceSession: message.sessionId,
      sourceContext: context,
    });
    return chat.id;
  });

  try {
    createChat();
  } catch (err) {
    console.error(
      `[integrations:${platform}] failed to start a new conversation:`,
      errorMessage(err),
    );
    return;
  }

  // The old chat keeps its history but loses its platform chip in the list and
  // header; refresh its cached summary like a title/tag change does.
  if (previousChatId !== null) {
    sendToRenderer("chats:changed", { chatId: previousChatId });
  }

  reply(t("New conversation started."), context);
}

/**
 * `/chat` · `/chats` · `/对话`: report the bound conversation's title and the
 * top root conversations (number + title, newest activity first), whose numbers
 * the switch command takes.
 *
 * A platform conversation with no bound chat yet gets one created first (the
 * same binding an ordinary first message would establish), so the command is
 * usable straight away. The list is recomputed on every call — numbers always
 * describe the current order.
 */
function listConversations(
  platform: IntegrationPlatform,
  message: InboundMessage,
  reply: CommandReply,
): void {
  const freshContext = cleanContext(message.replyContext);
  let chatId = dbIntegrations.findChatBySession(platform, message.sessionId);
  let context = freshContext;
  if (chatId === null) {
    try {
      chatId = dbChats.createChat("", [ASSISTANT_ID], {
        source: platform,
        sourceSession: message.sessionId,
        sourceContext: freshContext,
      }).id;
    } catch (err) {
      console.error(
        `[integrations:${platform}] failed to bind a conversation for /chat:`,
        errorMessage(err),
      );
      return;
    }
  } else {
    if (freshContext !== null) {
      try {
        dbIntegrations.updateSessionContext(chatId, freshContext);
      } catch (err) {
        console.error(
          `[integrations:${platform}] failed to refresh the reply credential:`,
          errorMessage(err),
        );
      }
    }
    context =
      freshContext ??
      cleanContext(dbIntegrations.getChatSource(chatId)?.context);
  }

  const currentTitle = dbChats.getChat(chatId)?.title ?? "";
  const chats = dbChats.listRootChatsForCommand();
  reply(formatChatList(currentTitle, chats), context);
}

export interface ChatListEntry {
  id: number;
  title: string;
  pinned: boolean;
}

/** Render the `/chat` reply text from the bound title and the root chats. */
export function formatChatList(
  currentTitle: string,
  chats: ChatListEntry[],
): string {
  const lines = [
    t("Current conversation: ${title}", { title: displayTitle(currentTitle) }),
    "",
  ];
  if (chats.length === 0) {
    lines.push(t("No conversations."));
    return lines.join("\n");
  }
  lines.push(t("Conversations:"));
  chats.forEach((chat, position) => {
    lines.push(`${position + 1}. ${truncateTitle(displayTitle(chat.title))}`);
  });
  return lines.join("\n");
}

/**
 * `/chat <n>`: move the conversation's binding onto the n-th root conversation
 * of the current list.
 *
 * Validation and the rebind run in one transaction (see `rebindChatSource`):
 * the old chat is detached, the target is bound in its place, and a target that
 * belongs to another platform/session is refused rather than stolen. The reply
 * is sent straight to the platform; the run already in flight in the old chat
 * is left alone (its later replies simply have no binding to forward through).
 */
function switchConversation(
  platform: IntegrationPlatform,
  message: InboundMessage,
  index: number,
  reply: CommandReply,
): void {
  const previousChatId = dbIntegrations.findChatBySession(
    platform,
    message.sessionId,
  );
  const previousContext =
    previousChatId === null
      ? null
      : cleanContext(dbIntegrations.getChatSource(previousChatId)?.context);
  const context = cleanContext(message.replyContext) ?? previousContext;

  const chats = dbChats.listRootChatsForCommand();
  const target = index <= chats.length ? chats[index - 1] : undefined;
  if (target === undefined) {
    reply(missingConversation(index), context);
    return;
  }

  let outcome: dbIntegrations.RebindOutcome;
  try {
    outcome = dbIntegrations.rebindChatSource(
      platform,
      message.sessionId,
      target.id,
      context,
    );
  } catch (err) {
    console.error(
      `[integrations:${platform}] failed to switch the bound conversation:`,
      errorMessage(err),
    );
    return;
  }

  const title = displayTitle(target.title);
  switch (outcome.status) {
    case "unavailable":
      reply(missingConversation(index), context);
      return;
    case "conflict":
      reply(
        t("That conversation is bound to another IM conversation."),
        context,
      );
      return;
    case "unchanged":
      reply(t("Already in that conversation: ${title}", { title }), context);
      return;
    case "switched":
      if (outcome.previousChatId !== null) {
        sendToRenderer("chats:changed", { chatId: outcome.previousChatId });
      }
      sendToRenderer("chats:changed", { chatId: target.id });
      reply(t("Switched to conversation: ${title}", { title }), context);
      return;
  }
}

function replyUsage(
  platform: IntegrationPlatform,
  message: InboundMessage,
  reply: CommandReply,
): void {
  const chatId = dbIntegrations.findChatBySession(platform, message.sessionId);
  const context =
    cleanContext(message.replyContext) ??
    (chatId === null
      ? null
      : cleanContext(dbIntegrations.getChatSource(chatId)?.context));
  reply(t("Usage: /chat or /chat <number>"), context);
}

function missingConversation(index: number): string {
  return t(
    "Conversation ${index} does not exist. Send /chat to list conversations.",
    {
      index: String(index),
    },
  );
}

/** Empty titles display like the app's chat list does. */
function displayTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : t("New Chat");
}

/** Cut a list entry's title on a code-point boundary so emoji stay intact. */
function truncateTitle(title: string): string {
  const chars = Array.from(title);
  return chars.length > MAX_LISTED_TITLE_CHARS
    ? `${chars.slice(0, MAX_LISTED_TITLE_CHARS).join("")}…`
    : title;
}

function cleanContext(value: string | null | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
