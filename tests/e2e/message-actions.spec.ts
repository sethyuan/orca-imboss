import { expect, test, type Locator, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { join } from "node:path";
import { launchApp, type LaunchedApp } from "./helpers/app";
import {
  appendMessage,
  createChat,
  createDirectChat,
  createEmployee,
  detailPane,
  listRows,
  thread,
} from "./helpers/fixtures";
import { startMockTts, type MockTts } from "./helpers/mock-tts";
import { seedSessionTranscript } from "./helpers/session-fixture";
import { seedAskMessage, seedTaskGroup } from "./helpers/work-status-fixtures";

/**
 * The shared message meta row (`MessageTime`): Read this message, Copy as
 * Markdown and the exact send time, hover-revealed in every chat view — root
 * chat, task group and the session transcript (direct chat / agent session).
 */

let app: LaunchedApp | undefined;
let mock: MockTts | undefined;

test.beforeEach(async () => {
  app = await launchApp();
  mock = await startMockTts();
});

test.afterEach(async () => {
  await mock?.close();
  await app?.close();
});

/** Point the read-aloud settings at the mock server (automatic reading stays off). */
async function configureTts(window: Page, baseUrl: string): Promise<void> {
  await window.evaluate(async (url: string) => {
    const imb = (
      window as unknown as {
        imb: {
          tts: {
            updateConfig: (patch: unknown) => Promise<unknown>;
            setKey: (key: string) => Promise<unknown>;
          };
        };
      }
    ).imb;
    await imb.tts.updateConfig({
      baseUrl: url,
      model: "mock-tts",
      voice: "serena",
      enabled: false,
      privacyAcknowledged: true,
    });
    await imb.tts.setKey("sk-mock-tts");
  }, baseUrl);
}

/** Re-install the page stubs lost by `reload()`: audio playback + clipboard capture. */
async function stubPage(window: Page): Promise<void> {
  await window.evaluate(() => {
    const win = window as unknown as {
      __ttsPlays?: unknown[];
      __clipboard?: string[];
    };
    win.__ttsPlays = [];
    win.__clipboard = [];
    HTMLMediaElement.prototype.play = function play(this: HTMLMediaElement) {
      win.__ttsPlays!.push(this.src);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function pause() {};
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          win.__clipboard!.push(text);
        },
      },
    });
  });
}

async function clipboardTexts(window: Page): Promise<string[]> {
  return await window.evaluate(() => {
    const win = window as unknown as { __clipboard?: string[] };
    return win.__clipboard ?? [];
  });
}

async function speechInputs(): Promise<string[]> {
  return (mock?.speechRequests() ?? [])
    .map((request) => request.body?.["input"])
    .filter((input): input is string => typeof input === "string");
}

async function metaOpacity(locator: Locator): Promise<string> {
  return await locator.evaluate((el) => getComputedStyle(el).opacity);
}

/** Insert a `chat` link card into a root chat (the route into a task group). */
function seedChatCard(
  dataRoot: string,
  rootChatId: number,
  groupChatId: number,
): void {
  const db = new Database(join(dataRoot, "db", "imboss.db"));
  try {
    db.prepare(
      "INSERT INTO messages (chat_id, sender_employee_id, kind, content, created_at) " +
        "VALUES (?, 0, 'chat', ?, ?)",
    ).run(rootChatId, String(groupChatId), Math.floor(Date.now() / 1000));
  } finally {
    db.close();
  }
}

test("root chat prose row offers copy, reading and the exact time on hover", async () => {
  const session = app!;
  const { window } = session;
  const content = "根对话的正文内容。";
  const chatId = await createChat(window, "E2E root actions");
  await appendMessage(window, chatId, 0, content);
  await configureTts(window, mock!.baseUrl);
  await session.reload();
  await stubPage(window);

  await listRows(window).filter({ hasText: "E2E root actions" }).click();
  const row = thread(window).locator(".imb-msg").filter({ hasText: content });
  await expect(row).toBeVisible();

  const time = row.locator(".imb-msg-time");
  await window.mouse.move(1, 1);
  expect(await metaOpacity(time)).toBe("0");
  await row.hover();
  await expect.poll(() => metaOpacity(time)).toBe("1");
  expect(await time.textContent()).toMatch(/\d{1,2}:\d{2}/);
  await expect(
    row.getByRole("button", { name: "Read this message" }),
  ).toBeVisible();

  await row.getByRole("button", { name: "Copy as Markdown" }).click();
  await expect.poll(() => clipboardTexts(window)).toEqual([content]);
});

test("task group prose and ask rows offer the same hover actions", async () => {
  const session = app!;
  const { window } = session;
  const rootChatId = await createChat(window, "E2E group host");
  const group = seedTaskGroup({
    dataRoot: session.dataRoot,
    rootChatId,
    title: "Actions group",
    participants: [0],
    progressTitle: "Group progress",
    steps: [{ name: "A", task: "do it", status: "done", employeeId: 0 }],
    bubbles: [{ employeeId: 0, content: "任务群里的正文内容。", notify: [] }],
  });
  seedAskMessage(session.dataRoot, {
    chatId: group.chatId,
    groupChatId: group.chatId,
    text: "任务群里的提问？",
  });
  seedChatCard(session.dataRoot, rootChatId, group.chatId);
  await configureTts(window, mock!.baseUrl);
  await session.reload();
  await stubPage(window);

  await listRows(window).filter({ hasText: "E2E group host" }).click();
  const card = thread(window).locator(".imb-chat-card").filter({
    hasText: "Actions group",
  });
  await expect(card).toBeVisible();
  await card.click();
  await expect(window.locator(".imb-gc-heading")).toContainText(
    "Actions group",
  );

  const textRow = thread(window)
    .locator(".imb-msg")
    .filter({ hasText: "任务群里的正文内容。" });
  await expect(textRow).toBeVisible();
  await textRow.hover();
  await expect
    .poll(() => metaOpacity(textRow.locator(".imb-msg-time")))
    .toBe("1");
  expect(await textRow.locator(".imb-msg-time").textContent()).toMatch(
    /\d{1,2}:\d{2}/,
  );
  await expect(
    textRow.getByRole("button", { name: "Read this message" }),
  ).toBeVisible();
  await textRow.getByRole("button", { name: "Copy as Markdown" }).click();
  await expect
    .poll(() => clipboardTexts(window))
    .toEqual(["任务群里的正文内容。"]);

  await textRow.getByRole("button", { name: "Read this message" }).click();
  await expect.poll(() => speechInputs()).toEqual(["任务群里的正文内容。"]);
  await expect(
    textRow.getByRole("button", { name: "Stop speaking" }),
  ).toBeVisible();
  await window.locator(".imb-titlebar-tts").click();
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);

  const askRow = thread(window)
    .locator(".imb-msg")
    .filter({ hasText: "任务群里的提问？" });
  await expect(askRow).toBeVisible();
  await askRow.hover();
  await expect
    .poll(() => metaOpacity(askRow.locator(".imb-msg-time")))
    .toBe("1");
  await expect(
    askRow.getByRole("button", { name: "Read this message" }),
  ).toBeVisible();
  await expect(
    askRow.getByRole("button", { name: "Copy as Markdown" }),
  ).toHaveCount(0);
  await askRow.getByRole("button", { name: "Read this message" }).click();
  await expect
    .poll(() => speechInputs())
    .toEqual(["任务群里的正文内容。", "任务群里的提问？"]);
});

test("session transcript rows offer copy, reading and time; thinking/tool do not", async () => {
  const session = app!;
  const { window } = session;
  const employeeId = await createEmployee(window, "Ada");
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: {
          employees: {
            update: (id: number, input: unknown) => Promise<unknown>;
          };
        };
      }
    ).imb;
    await imb.employees.update(id, { voice: "vivian" });
  }, employeeId);
  const chatId = await createDirectChat(window, employeeId);
  // Gives the conversation list row a title to click.
  await appendMessage(window, chatId, null, "kick off");
  const questions = [{ id: "q1", text: "发布这个版本吗？", type: "free" }];
  const askId = seedAskMessage(session.dataRoot, {
    chatId,
    employeeId,
    questions,
  });
  await seedSessionTranscript(session, employeeId, chatId, [
    { role: "user", text: "老板的问题" },
    { role: "assistant", thinking: "先想一想", text: "助手回答 **加粗**" },
    {
      role: "assistant",
      toolCall: { id: "call_ls", name: "run_shell", arguments: { cmd: "ls" } },
    },
    {
      role: "toolResult",
      toolCallId: "call_ls",
      toolName: "run_shell",
      text: "ok",
    },
    {
      role: "assistant",
      toolCall: {
        id: "call_ask",
        name: "imb_ask",
        arguments: { chatId, questions: { questions } },
      },
    },
    {
      role: "toolResult",
      toolCallId: "call_ask",
      toolName: "imb_ask",
      text: JSON.stringify({ id: askId }),
    },
  ]);
  await configureTts(window, mock!.baseUrl);
  await session.reload();
  await stubPage(window);

  await listRows(window).filter({ hasText: "Question (1 question)" }).click();
  const transcript = detailPane(window).locator(".imb-session-thread");
  await expect(transcript).toBeVisible();

  const userRow = transcript
    .locator(".imb-session-user")
    .filter({ hasText: "老板的问题" });
  const assistantRow = transcript
    .locator(".imb-session-text[data-message-id]")
    .filter({ hasText: "助手回答" });
  const thinkingRow = transcript.locator(".imb-session-thinking").first();
  const toolRow = transcript
    .locator(".imb-session-tool")
    .filter({ hasText: "run_shell" });

  await expect(userRow).toBeVisible();
  await expect(assistantRow).toBeVisible();
  await expect(thinkingRow).toBeVisible();
  await expect(toolRow).toBeVisible();

  // Thinking and tool rows carry no meta row at all.
  await expect(thinkingRow.locator(".imb-msg-meta")).toHaveCount(0);
  await expect(toolRow.locator(".imb-msg-meta")).toHaveCount(0);

  await userRow.hover();
  await expect
    .poll(() => metaOpacity(userRow.locator(".imb-msg-time")))
    .toBe("1");
  expect(await userRow.locator(".imb-msg-time").textContent()).toMatch(
    /\d{1,2}:\d{2}/,
  );
  await expect(
    userRow.getByRole("button", { name: "Read this message" }),
  ).toBeVisible();
  await userRow.getByRole("button", { name: "Copy as Markdown" }).click();
  await expect.poll(() => clipboardTexts(window)).toEqual(["老板的问题"]);
  await userRow.getByRole("button", { name: "Read this message" }).click();
  await expect.poll(() => speechInputs()).toEqual(["老板的问题"]);
  // Session rows read with the voice of the employee the session belongs to.
  await expect
    .poll(() => (mock?.speechRequests() ?? []).map((r) => r.body?.["voice"]))
    .toEqual(["vivian"]);
  await expect(
    userRow.getByRole("button", { name: "Stop speaking" }),
  ).toBeVisible();
  await window.locator(".imb-titlebar-tts").click();
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);

  await assistantRow.hover();
  await expect
    .poll(() => metaOpacity(assistantRow.locator(".imb-msg-time")))
    .toBe("1");
  await expect(
    assistantRow.getByRole("button", { name: "Read this message" }),
  ).toBeVisible();
  await assistantRow.getByRole("button", { name: "Copy as Markdown" }).click();
  await expect
    .poll(() => clipboardTexts(window))
    .toEqual(["老板的问题", "助手回答 **加粗**"]);
  await assistantRow.getByRole("button", { name: "Read this message" }).click();
  await expect
    .poll(() => speechInputs())
    .toEqual(["老板的问题", "助手回答 加粗"]);
  await expect(
    assistantRow.getByRole("button", { name: "Stop speaking" }),
  ).toBeVisible();
  await window.locator(".imb-titlebar-tts").click();
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);

  // The question card in the transcript reads via its stored message row and
  // carries the timestamp, but offers no copy action.
  const askCard = transcript.locator(".imb-ask-card");
  await expect(askCard).toContainText("发布这个版本吗？");
  await askCard.hover();
  await expect
    .poll(() => metaOpacity(askCard.locator(".imb-msg-time")))
    .toBe("1");
  await expect(
    askCard.getByRole("button", { name: "Read this message" }),
  ).toBeVisible();
  await expect(
    askCard.getByRole("button", { name: "Copy as Markdown" }),
  ).toHaveCount(0);
  await askCard.getByRole("button", { name: "Read this message" }).click();
  await expect
    .poll(() => speechInputs())
    .toEqual(["老板的问题", "助手回答 加粗", "发布这个版本吗？"]);
});
