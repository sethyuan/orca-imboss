import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { LaunchedApp } from "./app";

/**
 * Write a persisted Pi session transcript for one `(employee, chat)` pair.
 *
 * This is the only way to exercise the **session view's projection** of things
 * the app can only produce while a model runs (a boss prompt carrying the
 * per-turn hint, a prompt with its `[Attachments]` block, tool calls…): the file
 * is written straight into the throw-away data root in the Pi session format,
 * and `sessions:set` records it so the app reads it back like any other
 * transcript.
 *
 * Format (a `session` header line, then one line per entry, chained by
 * `parentId` — the leaf is the session's current branch):
 *
 * ```
 * {"type":"session","version":3,"id":…,"timestamp":…,"cwd":…}
 * {"type":"message","id":…,"parentId":…,"timestamp":…,"message":{"role":…,"content":[…],"timestamp":…}}
 * ```
 */
export type SessionMessageSpec =
  | {
      role: "user" | "assistant";
      /** Concatenated `text` blocks of the message (what the projection reads). */
      text?: string;
      /** Optional reasoning block, projected as a thinking block. */
      thinking?: string;
      /**
       * One tool call the assistant message carries (projected as a tool row,
       * or — for `imb_ask` — as the question card, once its result names the
       * stored card).
       */
      toolCall?: { id: string; name: string; arguments: unknown };
    }
  | {
      /** A tool result for a previous call. */
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      /**
       * The payload the tool returned (`imb_ask` returns the stored message id,
       * which is how the card is resolved).
       */
      text: string;
      isError?: boolean;
    };

/** The `message` object of one spec line, in Pi's persisted shape. */
function messageOf(spec: SessionMessageSpec, at: number): unknown {
  if (spec.role === "toolResult") {
    return {
      role: "toolResult",
      toolCallId: spec.toolCallId,
      toolName: spec.toolName,
      content: [{ type: "text", text: spec.text }],
      details: {},
      isError: spec.isError === true,
      timestamp: at,
    };
  }
  const content: unknown[] = [];
  if (spec.thinking !== undefined && spec.thinking.length > 0) {
    content.push({ type: "thinking", thinking: spec.thinking });
  }
  if (spec.text !== undefined && spec.text.length > 0) {
    content.push({ type: "text", text: spec.text });
  }
  if (spec.toolCall !== undefined) {
    content.push({
      type: "toolCall",
      id: spec.toolCall.id,
      name: spec.toolCall.name,
      arguments: spec.toolCall.arguments,
    });
  }
  if (spec.role === "user") return { role: "user", content, timestamp: at };
  // An assistant message must carry Pi's usage bookkeeping: a seeded transcript
  // without it fails its first real turn (the app crashes merging usage).
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "mock",
    model: "mock-model",
    usage: {
      input: 1,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: spec.toolCall === undefined ? "stop" : "toolUse",
    timestamp: at,
  };
}

export async function seedSessionTranscript(
  app: LaunchedApp,
  employeeId: number,
  chatId: number,
  messages: readonly SessionMessageSpec[],
): Promise<void> {
  const dir = join(app.dataRoot, "agent", "sessions", "chats", String(chatId));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${employeeId}.jsonl`);

  const now = new Date().toISOString();
  const lines: string[] = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: randomUUID(),
      timestamp: now,
      cwd: app.dataRoot,
    }),
  ];
  let parentId: string | null = null;
  for (const [index, message] of messages.entries()) {
    const id = `e2e${index.toString(16).padStart(6, "0")}`;
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId,
        timestamp: now,
        message: messageOf(message, Date.parse(now) + index),
      }),
    );
    parentId = id;
  }
  await writeFile(file, `${lines.join("\n")}\n`, "utf8");

  await app.window.evaluate(
    async (input: { employeeId: number; chatId: number; file: string }) => {
      const imb = (
        window as unknown as {
          imb: {
            sessions: {
              set(
                employeeId: number,
                chatId: number,
                file: string,
              ): Promise<void>;
            };
          };
        }
      ).imb;
      await imb.sessions.set(input.employeeId, input.chatId, input.file);
    },
    { employeeId, chatId, file },
  );
}
