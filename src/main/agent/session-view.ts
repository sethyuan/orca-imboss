import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isBlankText } from "@shared/blank";
import type {
  AgentSessionLiveBlock,
  AgentSessionLiveBlockEntry,
  AgentSessionViewEntry,
  Message,
} from "@shared/types";
import { resolve } from "path";
import { splitAttachmentPrompt } from "../attachment-prompt";
import {
  promptCommentToMessageComment,
  splitCommentPrompt,
} from "../comment-prompt";
import { splitBossDirectHint } from "./boss-direct-prompt";
import { isAnswerPrompt } from "./ask-answer-prompt";
import { getAgentSessionsDir } from "../data-dir";
import * as dbCron from "../db/cron";
import * as dbMessages from "../db/messages";
import { getSession } from "../db/sessions";
import { cronSessionPathFor } from "./cron-session";
import { cronRunChatId } from "./cron-run";
import { INTERRUPT_MARKER } from "./interrupt-marker";
import { loadPiSdk } from "./pi-sdk";
import { formatToolArgsDetail, summarizeToolArgs } from "./tool-args";

/**
 * Project a persisted `(employee, chat)` Pi session into the slim, serializable
 * block list the read-only session view renders.
 *
 * Deliberately lossy: system messages, tool results, images and usage data
 * never leave the main process. User prompts, assistant text and thinking, tool
 * names with a compact argument summary/detail, and compaction summaries are
 * returned **in full** (no length truncation of text/thinking/summary blocks —
 * the boss's explicit requirement; only tool-argument formatting caps its own
 * one-line summary/expandable detail, see `tool-args.ts`). Internal wake
 * prompts are reduced to a bare `wake` separator (no text) so the view can draw
 * one batch boundary per wake. Runs are linear in this app, so raw append order
 * is the transcript order (`getEntries()`).
 *
 * `cronJobId` projects a cron job's own run session instead of the
 * `(employee, chat)` conversation session (`cron-session.ts`): the transcript of
 * the job's latest tick (the view omits the carried `usage` ledger entries,
 * which are not messages).
 */

/**
 * Upper bound for the number of blocks one live seed may carry (defensive): a
 * runaway single message must not turn a `bind` into a multi-megabyte push.
 * This bounds the block **count** only; each block's text is sent in full.
 */
const MAX_LIVE_BLOCKS = 200;

/** Read + project the session for `(employeeId, chatId)`. Never throws. */
export async function readSessionView(
  employeeId: number,
  chatId: number,
  cronJobId?: string,
): Promise<AgentSessionViewEntry[]> {
  return projectEntries(
    await readSessionEntries(employeeId, chatId, cronJobId),
    resolveAskCard,
  );
}

/**
 * The stored card (and its answer, if any) behind one `imb_ask` tool result.
 *
 * `null` — a missing/deleted row, or an id that is not a question card — keeps
 * the plain tool row instead: a projection that pretends a card exists is worse
 * than showing the call it came from.
 */
function resolveAskCard(
  messageId: number,
): { ask: Message; answer: Message | null } | null {
  const ask = dbMessages.getMessageById(messageId);
  if (ask === null || ask.kind !== "ask") return null;
  return { ask, answer: dbMessages.findAnswerForAsk(messageId) };
}

/** Resolves one `imb_ask` tool result's stored card (see `resolveAskCard`). */
type AskCardResolver = (
  messageId: number,
) => { ask: Message; answer: Message | null } | null;

/**
 * Read the raw entries of the persisted `(employee, chat)` Pi session — the
 * shared front half of every session reader (this projection and
 * `readLastAssistantMessage` in `session-stat.ts`).
 *
 * `cronJobId` reads the job's own run session file instead (`cron-session.ts`);
 * it must name a job that belongs to this `(employee, chat)` (the job's chat,
 * or the root chat for an assistant job on a task group — see `cronRunChatId`),
 * so a renderer-supplied id can never read another session's file.
 *
 * Returns an empty list instead of throwing: a missing/corrupt/zero-byte
 * session file, an unknown pair and a path outside the session store all
 * degrade to "nothing persisted". Callers never need their own guard.
 */
export async function readSessionEntries(
  employeeId: number,
  chatId: number,
  cronJobId?: string,
): Promise<SessionEntry[]> {
  const file = sessionFileOf(employeeId, chatId, cronJobId);
  if (file === null || !isInsideSessionsDir(file)) return [];

  try {
    const pi = await loadPiSdk();
    const manager = pi.SessionManager.open(file, getAgentSessionsDir());
    return manager.getEntries();
  } catch (err) {
    // A missing/corrupt/zero-byte session file must degrade to an empty read,
    // never break the renderer request or a status probe.
    console.error(
      `[session-view] failed to read session for ${employeeId} in chat ${chatId}:`,
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}

/**
 * The file behind one session identity: the recorded conversation file, or the
 * run session of a cron job that belongs to this `(employee, chat)`.
 */
function sessionFileOf(
  employeeId: number,
  chatId: number,
  cronJobId?: string,
): string | null {
  if (cronJobId === undefined) {
    return getSession(employeeId, chatId)?.session ?? null;
  }
  const job = dbCron.getJob(cronJobId);
  if (!job || job.employeeId !== employeeId || cronRunChatId(job) !== chatId) {
    return null;
  }
  return cronSessionPathFor(job.id);
}

/** Map raw session entries to the renderer DTO list. */
function projectEntries(
  entries: SessionEntry[],
  resolveAsk?: AskCardResolver,
): AgentSessionViewEntry[] {
  const out: AgentSessionViewEntry[] = [];
  // toolCallId -> index in `out`, so a later toolResult can resolve its status.
  const toolIndex = new Map<string, number>();

  for (const entry of entries) {
    const createdAt = parseEntryCreatedAt(entry.timestamp);
    if (entry.type === "compaction") {
      if (!isBlankText(entry.summary)) {
        out.push({ kind: "compaction", id: entry.id, summary: entry.summary });
      }
      continue;
    }
    if (entry.type === "custom" && entry.customType === INTERRUPT_MARKER) {
      // The app's own "turn interrupted here" marker: a durable custom entry that
      // never reaches the model. Projected as a separator, positioned exactly
      // where the aborted turn was cut (entries are appended in run order).
      out.push({ kind: "interrupted", id: entry.id });
      continue;
    }
    if (entry.type !== "message") continue;

    const message = entry.message as {
      role?: unknown;
      content?: unknown;
      toolCallId?: unknown;
      toolName?: unknown;
      isError?: unknown;
    };
    switch (message.role) {
      case "user": {
        const raw = extractTextContent(message.content);
        if (raw.length === 0) break;
        const wake = classifyWakePrompt(raw);
        if (wake !== null) {
          // One separator per batch boundary: two adjacent wakes (nothing
          // rendered between them) collapse into a single marker.
          if (out.length === 0 || out[out.length - 1].kind !== "wake") {
            const separator: Extract<AgentSessionViewEntry, { kind: "wake" }> =
              {
                kind: "wake",
                id: entry.id,
              };
            if (wake.chatId !== undefined) separator.targetChatId = wake.chatId;
            out.push(separator);
          }
          break;
        }
        // The prompt the agent received carries its attachments as a trailing
        // `[Attachments]` block (see `agentPrompt()`). That block is the model's
        // addressing scheme, not something the boss wrote, so it is split off
        // and projected as chips. `splitAttachmentPrompt()` only reports
        // attachments when it could rebuild the block byte for byte; anything it
        // cannot fully understand stays in `text`, exactly as persisted.
        const { text: withoutAttachments, attachments } =
          splitAttachmentPrompt(raw);
        // A turn the boss typed himself in this session also carries the
        // per-turn "answer me directly" hint (see `boss-direct-prompt.ts`). It
        // is chrome added before the attachment block, so it is peeled off
        // after it — and only when it rebuilds the text byte for byte.
        const { text: withoutHint } = splitBossDirectHint(withoutAttachments);
        // Comments the prompt carried sit right before that hint, so they come
        // off last (`splitCommentPrompt` is the byte-exact inverse of
        // `withComments`). This is the **only** way a session prompt's comments
        // survive: the prompt text itself is their storage.
        const { text, comments } = splitCommentPrompt(withoutHint);
        // A file-only send has no words at all: it is still a turn, and dropping
        // it here would make the boss's message disappear from the view. A prompt
        // with only whitespace as its words is not a turn at all.
        if (
          isBlankText(text) &&
          attachments.length === 0 &&
          comments.length === 0
        )
          break;
        out.push({
          kind: "user",
          id: entry.id,
          ...(createdAt !== undefined ? { createdAt } : {}),
          text,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(comments.length > 0
            ? { comments: comments.map(promptCommentToMessageComment) }
            : {}),
        });
        break;
      }
      case "assistant":
        projectAssistant(entry.id, createdAt, message.content, out, toolIndex);
        break;
      case "toolResult":
        applyToolResult(
          out,
          toolIndex,
          message.toolCallId,
          message.toolName,
          message.content,
          message.isError,
          resolveAsk,
        );
        break;
      default:
        // System messages (prompt + tool declarations) are intentionally hidden.
        break;
    }
  }
  return out;
}

/** Pi entry timestamp (ISO string) → UNIX seconds, or `undefined` when unreadable. */
function parseEntryCreatedAt(timestamp: unknown): number | undefined {
  if (typeof timestamp !== "string") return undefined;
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return undefined;
  const secs = Math.floor(ms / 1000);
  return Number.isSafeInteger(secs) && secs > 0 ? secs : undefined;
}

/** Append one block per assistant content block, preserving order. */
function projectAssistant(
  entryId: string,
  createdAt: number | undefined,
  content: unknown,
  out: AgentSessionViewEntry[],
  toolIndex: Map<string, number>,
): void {
  if (typeof content === "string") {
    if (!isBlankText(content)) {
      out.push({
        kind: "text",
        id: entryId,
        ...(createdAt !== undefined ? { createdAt } : {}),
        text: content,
      });
    }
    return;
  }
  if (!Array.isArray(content)) return;

  content.forEach((raw, index) => {
    const block = projectAssistantBlock(entryId, raw, index, createdAt);
    if (block === null) return;
    if (block.kind === "tool") {
      // Resolved later by the matching toolResult (see `applyToolResult`).
      toolIndex.set(block.toolCallId ?? `${entryId}:c${index}`, out.length);
    }
    out.push(block);
  });
}

/**
 * Project the **in-flight** assistant message of a streaming session into the
 * block shapes the persisted history uses, each tagged with its content index
 * (the same index the token-level `message_update` stream reports).
 *
 * Same whitelist as the history projection: text, thinking and tool-call
 * identity plus a capped argument summary — tool results never leave the main
 * process. A tool call still in `pendingToolCalls` is reported as `running`;
 * any other call in the message already has its result (`ok`).
 */
export function projectLiveAssistant(
  content: unknown,
  pendingToolCalls?: ReadonlySet<string>,
): AgentSessionLiveBlock[] {
  const blocks: AgentSessionLiveBlock[] = [];
  if (typeof content === "string") {
    if (!isBlankText(content)) {
      blocks.push({
        index: 0,
        block: { kind: "text", id: "live", text: content },
      });
    }
    return blocks;
  }
  if (!Array.isArray(content)) return blocks;

  const bounded = Math.min(content.length, MAX_LIVE_BLOCKS);
  for (let index = 0; index < bounded; index += 1) {
    const block = projectAssistantBlock("live", content[index], index);
    if (block === null) continue;
    if (block.kind === "tool") {
      block.status = isToolCallPending(block.toolCallId, pendingToolCalls)
        ? "running"
        : "ok";
    }
    blocks.push({ index, block });
  }
  return blocks;
}

/** Whether a seeded tool call is still executing (defaults to "settled"). */
function isToolCallPending(
  toolCallId: string | undefined,
  pendingToolCalls: ReadonlySet<string> | undefined,
): boolean {
  if (toolCallId === undefined || !pendingToolCalls) return false;
  return pendingToolCalls.has(toolCallId);
}

/**
 * Project one assistant content block, or `null` when the app deliberately does
 * not expose it (images, unknown types, blank text). A blank thinking block is
 * kept: the transcript still draws its collapsible header (the renderer hides
 * the blank body).
 *
 * `index` is the block's position in the assistant message's content array; it
 * is only used to build stable ids.
 */
function projectAssistantBlock(
  entryId: string,
  block: unknown,
  index: number,
  createdAt?: number,
): AgentSessionLiveBlockEntry | null {
  if (block === null || typeof block !== "object") return null;
  const b = block as {
    type?: unknown;
    text?: unknown;
    thinking?: unknown;
    id?: unknown;
    name?: unknown;
    arguments?: unknown;
  };
  if (b.type === "text" && typeof b.text === "string" && !isBlankText(b.text)) {
    return {
      kind: "text",
      id: `${entryId}:t${index}`,
      ...(createdAt !== undefined ? { createdAt } : {}),
      text: b.text,
    };
  }
  if (
    b.type === "thinking" &&
    typeof b.thinking === "string" &&
    b.thinking.length > 0
  ) {
    return {
      kind: "thinking",
      id: `${entryId}:k${index}`,
      text: b.thinking,
    };
  }
  if (b.type === "toolCall" && typeof b.name === "string") {
    const toolCallId = typeof b.id === "string" ? b.id : undefined;
    const tool: AgentSessionLiveBlockEntry = {
      kind: "tool",
      id: `${entryId}:c${index}`,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      name: b.name,
      argsSummary: summarizeToolArgs(b.name, b.arguments),
      // Flipped to ok/error when the matching toolResult is reached; a
      // session read mid-run legitimately leaves it "running".
      status: "running",
    };
    const detail = formatToolArgsDetail(b.arguments);
    if (detail !== undefined) tool.argsDetail = detail;
    return tool;
  }
  return null;
}

/**
 * Resolve a persisted toolResult against its tool block.
 *
 * Besides flipping the status, a successful `imb_ask` result **replaces** the
 * tool row with the question card it stored: the card's body and its answer are
 * the stored message rows, addressed by the id the tool returned (see
 * `resolveAskCard`). An errored or unreadable result keeps the plain row, which
 * is exactly what makes a failed ask debuggable in the transcript.
 */
function applyToolResult(
  out: AgentSessionViewEntry[],
  toolIndex: Map<string, number>,
  toolCallId: unknown,
  toolName: unknown,
  content: unknown,
  isError: unknown,
  resolveAsk: AskCardResolver | undefined,
): void {
  if (typeof toolCallId !== "string") return;
  const index = toolIndex.get(toolCallId);
  if (index === undefined) return;
  const tool = out[index];
  if (tool.kind !== "tool") return;
  tool.status = isError === true ? "error" : "ok";
  if (isError === true || resolveAsk === undefined) return;
  if (toolName !== "imb_ask") return;
  const messageId = parseAskResultId(content);
  if (messageId === null) return;
  const card = resolveAsk(messageId);
  if (card === null) return;
  out[index] = {
    kind: "ask",
    id: tool.id,
    ask: card.ask,
    ...(card.answer === null ? {} : { answer: card.answer }),
  };
}

/** `{ id }` out of an `imb_ask` tool result's text payload, or null. */
function parseAskResultId(content: unknown): number | null {
  const text = extractTextContent(content);
  if (text.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const id = (parsed as { id?: unknown }).id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0
    ? id
    : null;
}

/**
 * Flatten a message's `content` to its text blocks joined with a newline — the
 * app's one text extractor (user messages, assistant stats). String content is
 * returned verbatim; anything else contributes only `type: "text"` blocks.
 */
export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block === null || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

/**
 * Recognise an internal synthetic prompt, injected by the app rather than typed by
 * the boss. These are background dispatcher triggers, never user-authored
 * messages, so they are projected as a batch separator instead of a user turn:
 *
 * - `READ_CHAT_PROMPT` / `readChatPrompt(chatId)` wakes an agent to read a chat;
 * - the answer prompt (`formatAnswerPrompt`) hands the boss's answer to an
 *   employee's direct chat, where the question card **above it** already shows
 *   those answers in its answered state. Drawing the prompt as well would say
 *   everything twice — one card is the boss's rule.
 *
 * Returns `null` for anything else. `chatId` is set only for the
 * `… in chat <id>` variant; `Number.isSafeInteger` guards a malformed prompt
 * (only reachable if a stored session were tampered with).
 */
function classifyWakePrompt(text: string): { chatId?: number } | null {
  if (isAnswerPrompt(text)) return {};
  const match = /^You have new messages in (?:chat (\d+)|this chat)\./i.exec(
    text.trim(),
  );
  if (!match) return null;
  if (match[1] === undefined) return {};
  const chatId = Number(match[1]);
  return Number.isSafeInteger(chatId) ? { chatId } : {};
}

/**
 * Security: only read files recorded inside `~/.imboss/agent/sessions`.
 * Mirrors the guard used by `db/sessions.ts` for unlinking.
 */
function isInsideSessionsDir(filePath: string): boolean {
  const norm = (p: string): string =>
    process.platform === "win32" ? p.toLowerCase() : p;
  const root = norm(resolve(getAgentSessionsDir()));
  const target = norm(resolve(filePath));
  return (
    target === root ||
    target.startsWith(root + "/") ||
    target.startsWith(root + "\\")
  );
}
