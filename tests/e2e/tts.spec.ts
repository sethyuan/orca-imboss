import { expect, test, type Locator, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { join } from "node:path";
import { launchApp, type LaunchedApp } from "./helpers/app";
import {
  appendMessage,
  createChat,
  createEmployee,
  detailPane,
  listRows,
  thread,
} from "./helpers/fixtures";
import {
  configureMockProvider,
  startAssistantRun,
  startMockModel,
  type MockModel,
} from "./helpers/mock-provider";
import { startMockTts, type MockTts } from "./helpers/mock-tts";

/**
 * Read-aloud (TTS) end to end: settings page, readiness, manual reading,
 * playback, rate, failures, key handling, format fallback and the automatic
 * path through a genuine `imb_send_message` → `appendMessage`.
 *
 * Playback itself is stubbed (like `notification-beep.spec.ts`): the audio
 * element's `play()` is replaced by a recorder, so nothing makes noise and no
 * audio device is needed, while the real player queue still runs.
 */

interface PlayRecord {
  src: string;
  rate: number;
  pitch: boolean;
}

let app: LaunchedApp | undefined;
let mock: MockTts | undefined;

test.beforeEach(async () => {
  app = await launchApp();
  mock = await startMockTts();
  await stubAudio(app.window);
});

test.afterEach(async () => {
  await mock?.close();
  await app?.close();
});

interface TtsStateLike {
  config: {
    enabled: boolean;
    baseUrl: string;
    model: string;
    voice: string;
    rate: number;
    kinds: string[];
    maxChars: number;
    format: string;
    privacyAcknowledged: boolean;
  };
  hasKey: boolean;
  keyHint: string | null;
  ready: boolean;
  configured: boolean;
  reason: string;
  lastError: string | null;
  voices: string[] | null;
}

async function readState(window: Page): Promise<TtsStateLike> {
  return await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: { tts: { getState: () => Promise<TtsStateLike> } };
      }
    ).imb;
    return await imb.tts.getState();
  });
}

async function updateConfig(
  window: Page,
  patch: Record<string, unknown>,
): Promise<TtsStateLike> {
  return await window.evaluate(async (value: Record<string, unknown>) => {
    const imb = (
      window as unknown as {
        imb: { tts: { updateConfig: (p: unknown) => Promise<TtsStateLike> } };
      }
    ).imb;
    return await imb.tts.updateConfig(value);
  }, patch);
}

async function configureTts(
  window: Page,
  baseUrl: string,
  patch: Record<string, unknown> = {},
): Promise<TtsStateLike> {
  return await window.evaluate(
    async (input: { baseUrl: string; patch: Record<string, unknown> }) => {
      const imb = (
        window as unknown as {
          imb: {
            tts: {
              updateConfig: (p: unknown) => Promise<TtsStateLike>;
              setKey: (k: string) => Promise<TtsStateLike>;
            };
          };
        }
      ).imb;
      await imb.tts.updateConfig({
        baseUrl: input.baseUrl,
        model: "mock-tts",
        voice: "serena",
        enabled: true,
        privacyAcknowledged: true,
        ...input.patch,
      });
      return await imb.tts.setKey("sk-mock-tts");
    },
    { baseUrl, patch },
  );
}

async function stubAudio(window: Page): Promise<void> {
  await window.evaluate(() => {
    const win = window as unknown as { __ttsPlays?: PlayRecord[] };
    win.__ttsPlays = [];
    HTMLMediaElement.prototype.play = function play(this: HTMLMediaElement) {
      win.__ttsPlays!.push({
        src: this.src,
        rate: this.playbackRate,
        pitch: this.preservesPitch,
      });
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function pause() {
      // Stubbed: nothing is actually playing.
    };
  });
}

async function ttsPlays(window: Page): Promise<PlayRecord[]> {
  return await window.evaluate(() => {
    const win = window as unknown as { __ttsPlays?: PlayRecord[] };
    return (win.__ttsPlays ?? []).filter((p) => p.src.startsWith("data:"));
  });
}

interface GraphRecord {
  gains: number[];
  limiters: Array<{ threshold: number; ratio: number }>;
}

async function trackAudioGraph(window: Page): Promise<void> {
  await window.evaluate(() => {
    const win = window as unknown as {
      AudioContext: typeof AudioContext;
      __ttsGraph?: { gains: GainNode[]; limiters: DynamicsCompressorNode[] };
    };
    const record: { gains: GainNode[]; limiters: DynamicsCompressorNode[] } =
      (win.__ttsGraph = { gains: [], limiters: [] });
    const Original = win.AudioContext;
    class TrackingAudioContext extends Original {
      createGain(): GainNode {
        const node = super.createGain();
        record.gains.push(node);
        return node;
      }
      createDynamicsCompressor(): DynamicsCompressorNode {
        const node = super.createDynamicsCompressor();
        record.limiters.push(node);
        return node;
      }
    }
    win.AudioContext = TrackingAudioContext as unknown as typeof AudioContext;
  });
}

async function readAudioGraph(window: Page): Promise<GraphRecord> {
  return await window.evaluate(() => {
    const win = window as unknown as {
      __ttsGraph?: { gains: GainNode[]; limiters: DynamicsCompressorNode[] };
    };
    const graph = win.__ttsGraph;
    return {
      gains: (graph?.gains ?? []).map((node) => node.gain.value),
      limiters: (graph?.limiters ?? []).map((node) => ({
        threshold: node.threshold.value,
        ratio: node.ratio.value,
      })),
    };
  });
}

function seedMessage(
  dataRoot: string,
  input: {
    chatId: number;
    kind: string;
    content: string;
    senderEmployeeId?: number | null;
  },
): number {
  const db = new Database(join(dataRoot, "db", "imboss.db"));
  try {
    const now = Math.floor(Date.now() / 1000);
    const result = db
      .prepare(
        "INSERT INTO messages (chat_id, sender_employee_id, kind, content, created_at) " +
          "VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        input.chatId,
        input.senderEmployeeId === undefined ? 0 : input.senderEmployeeId,
        input.kind,
        input.content,
        now,
      );
    db.prepare("UPDATE chats SET last_message_at = ? WHERE id = ?").run(
      now,
      input.chatId,
    );
    return Number(result.lastInsertRowid);
  } finally {
    db.close();
  }
}

function settingsNav(window: Page) {
  return window.getByRole("navigation", { name: "Modules" });
}

async function openVoiceSettings(window: Page): Promise<void> {
  await settingsNav(window).getByRole("button", { name: "Settings" }).click();
  await listRows(window).filter({ hasText: "Voice" }).first().click();
}

test("read aloud is off by default and reports an incomplete configuration", async () => {
  const session = app!;
  const state = await readState(session.window);
  expect(state.config.enabled).toBe(false);
  expect(state.config.baseUrl).toBe("");
  // No URL/model yet: the configuration itself is incomplete (the auto switch
  // is separate — see the settings page / meta-row tests).
  expect(state.reason).toBe("incomplete");
  expect(state.hasKey).toBe(false);

  // Turning automatic reading on without a service URL changes nothing about
  // readiness — it stays incomplete and silent.
  const enabled = await updateConfig(session.window, { enabled: true });
  expect(enabled.reason).toBe("incomplete");
  expect(enabled.ready).toBe(false);

  const preview = await session.window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: {
          tts: { preview: () => Promise<{ ok: boolean; error?: string }> };
        };
      }
    ).imb;
    return await imb.tts.preview();
  });
  expect(preview.ok).toBe(false);
  expect(mock!.speechRequests()).toHaveLength(0);
});

test("the settings page asks once before turning read aloud on", async () => {
  const session = app!;
  const { window } = session;
  await openVoiceSettings(window);
  await expect(
    window.getByText(
      "The configuration is incomplete — reading will stay silent",
    ),
  ).toBeVisible();
  // The privacy sentence is always visible, not hidden behind the modal.
  await expect(
    window.getByText(/Reading aloud sends the plain text/),
  ).toBeVisible();

  const toggle = window.getByRole("switch", {
    name: "Read aloud automatically",
  });
  await toggle.click();
  await expect(window.getByText("Turn on automatic reading?")).toBeVisible();
  // The dialog carries the privacy sentence only; the behaviour bullets are gone.
  await expect(window.getByText(/^Privacy: reading aloud/)).toBeVisible();
  for (const removed of [
    "Reads: reports",
    "Never reads:",
    "A new message interrupts",
  ]) {
    await expect(window.getByText(removed)).toHaveCount(0);
  }
  await window.getByRole("button", { name: "Cancel" }).click();
  expect((await readState(window)).config.enabled).toBe(false);

  await toggle.click();
  await window.getByRole("button", { name: "Turn on" }).click();
  await expect
    .poll(async () => (await readState(window)).config.enabled)
    .toBe(true);
  const after = await readState(window);
  expect(after.config.privacyAcknowledged).toBe(true);

  // Off then on again: no modal the second time.
  await toggle.click();
  await expect
    .poll(async () => (await readState(window)).config.enabled)
    .toBe(false);
  await toggle.click();
  await expect
    .poll(async () => (await readState(window)).config.enabled)
    .toBe(true);
  await expect(window.getByText("Turn on automatic reading?")).toHaveCount(0);
});

test("a new report posted by the assistant is read aloud through the real message path", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS auto");
  const content =
    "老板，自动朗读的端到端报告已经生成，这次走的是真实的 imb_send_message 工具调用，然后落库、再合成。";
  const model: MockModel = await startMockModel({
    toolCall: {
      name: "imb_send_message",
      arguments: {
        senderEmployeeId: 0,
        chatId,
        kind: "report",
        content,
        notify: null,
      },
    },
  });
  try {
    await configureMockProvider(window, model.port);
    await session.reload();
    await stubAudio(window);
    await configureTts(window, mock!.baseUrl);

    await startAssistantRun(window, chatId);

    await expect
      .poll(() => mock!.speechRequests().length, { timeout: 15_000 })
      .toBeGreaterThan(0);
    const first = mock!.speechRequests()[0]!;
    expect(first.authorization).toBe("Bearer sk-mock-tts");
    expect(String(first.body?.["input"] ?? "")).toContain(
      "自动朗读的端到端报告",
    );
    expect(first.body?.["model"]).toBe("mock-tts");
    expect(first.body?.["voice"]).toBe("serena");
    expect(first.body).not.toHaveProperty("speed");

    await expect
      .poll(async () => (await ttsPlays(window)).length)
      .toBeGreaterThan(0);
    await expect(window.locator(".imb-titlebar-tts")).toBeVisible();
  } finally {
    await model.close();
  }
});

test("fetching models and voices populates the pickers", async () => {
  const session = app!;
  const { window } = session;
  await configureTts(window, mock!.baseUrl);
  const catalog = await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: {
          tts: {
            refreshCatalog: () => Promise<{
              ok: boolean;
              models: Array<{ id: string; type: string | null }> | null;
              voices: string[] | null;
              error: string | null;
            }>;
          };
        };
      }
    ).imb;
    return await imb.tts.refreshCatalog();
  });
  expect(catalog.ok).toBe(true);
  expect(catalog.models?.map((m) => m.id)).toContain("mock-tts");
  expect(catalog.models?.find((m) => m.id === "mock-tts")?.type).toBe(
    "audio_tts",
  );
  expect(catalog.voices).toEqual(["serena", "vivian"]);

  // A server without the voices endpoint is not an error — just no list.
  mock!.voices = null;
  const noVoices = await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: {
          tts: {
            refreshCatalog: () => Promise<{
              ok: boolean;
              voices: string[] | null;
            }>;
          };
        };
      }
    ).imb;
    return await imb.tts.refreshCatalog();
  });
  expect(noVoices.ok).toBe(true);
  expect(noVoices.voices).toBeNull();
});

test("a known voice list without a usable voice stays ready and blocks only that employee", async () => {
  const session = app!;
  const { window } = session;
  await configureTts(window, mock!.baseUrl, { voice: "" });
  await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: { tts: { refreshCatalog: () => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.refreshCatalog();
  });
  const state = await readState(window);
  expect(state.voices).toEqual(["serena", "vivian"]);
  // Voice is per employee now: an empty default voice no longer makes the
  // global configuration incomplete.
  expect(state.reason).toBe("ok");
  expect(state.configured).toBe(true);

  const chatId = await createChat(window, "TTS voice");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: "这条消息的发送者还没有自己的音色。",
  });
  const refused = await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: {
          tts: {
            speakMessage: (
              m: number,
            ) => Promise<{ ok: boolean; error?: string }>;
          };
        };
      }
    ).imb;
    return await imb.tts.speakMessage(id);
  }, reportId);
  expect(refused.ok).toBe(false);
  expect(refused.error).toContain("Pick a voice");
  expect(mock!.speechRequests()).toHaveLength(0);

  // Giving the assistant (the sender, id 0) its own voice makes the very same
  // message readable, synthesised with that voice.
  await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: {
          employees: {
            update: (id: number, input: unknown) => Promise<unknown>;
          };
        };
      }
    ).imb;
    await imb.employees.update(0, { voice: "vivian" });
  });
  const allowed = await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: {
          tts: {
            speakMessage: (
              m: number,
            ) => Promise<{ ok: boolean; error?: string }>;
          };
        };
      }
    ).imb;
    return await imb.tts.speakMessage(id);
  }, reportId);
  expect(allowed.ok).toBe(true);
  await expect.poll(() => mock!.speechRequests().length).toBe(1);
  expect(mock!.speechRequests()[0]!.body?.["voice"]).toBe("vivian");
});

test("the key stays masked over IPC and may be omitted from requests", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS key");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: "这是一条用来检查密钥的测试消息，内容足够长以便合成。",
  });
  const state = await configureTts(window, mock!.baseUrl);
  expect(state.hasKey).toBe(true);
  expect(state.keyHint).toBe("…-tts");
  expect(JSON.stringify(state)).not.toContain("sk-mock-tts");

  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect.poll(() => mock!.speechRequests().length).toBe(1);
  expect(mock!.speechRequests()[0]!.authorization).toBe("Bearer sk-mock-tts");
  expect(JSON.stringify(mock!.speechRequests()[0]!.body)).not.toContain(
    "sk-mock-tts",
  );

  // Clearing the key drops the Authorization header entirely (AC-25).
  await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: { tts: { clearKey: () => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.clearKey();
  });
  const cleared = await readState(window);
  expect(cleared.hasKey).toBe(false);
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect.poll(() => mock!.speechRequests().length).toBe(2);
  expect(mock!.speechRequests()[1]!.authorization).toBeNull();
});

test("manual reading plays the full text at the configured rate and stops on demand", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS manual");
  const longText = `${"第一段内容。".repeat(60)}最后补一句。`;
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: longText,
  });
  await configureTts(window, mock!.baseUrl, { rate: 1.3, maxChars: 100 });

  const result = await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: {
          tts: {
            speakMessage: (
              m: number,
            ) => Promise<{ ok: boolean; error?: string }>;
          };
        };
      }
    ).imb;
    return await imb.tts.speakMessage(id);
  }, reportId);
  expect(result.ok).toBe(true);

  await expect
    .poll(async () => (await ttsPlays(window)).length)
    .toBeGreaterThan(0);
  const plays = await ttsPlays(window);
  expect(plays[0]!.rate).toBeCloseTo(1.3, 5);
  expect(plays[0]!.pitch).toBe(true);
  // Manual reading ignores maxChars: the whole report (over 100 chars) is sent,
  // one sentence per request.
  const inputs = mock!
    .speechRequests()
    .map((r) => String(r.body?.["input"] ?? ""));
  expect(inputs.join("")).toContain("第一段内容。");
  expect(inputs.length).toBeGreaterThan(1);
  for (const request of mock!.speechRequests()) {
    expect(request.body).not.toHaveProperty("speed");
  }

  // The title-bar control shows while speaking and stops playback when clicked.
  const stopButton = window.locator(".imb-titlebar-tts");
  await expect(stopButton).toBeVisible();
  await stopButton.click();
  await expect(stopButton).toHaveCount(0);
});

test("reading routes each chunk through the channel gain and limiter", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS gain");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: "这一条朗读应该经过增益与限幅器。",
  });
  await configureTts(window, mock!.baseUrl);
  await trackAudioGraph(window);

  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect
    .poll(async () => (await ttsPlays(window)).length)
    .toBeGreaterThan(0);

  const graph = await readAudioGraph(window);
  expect(graph.gains.length).toBeGreaterThan(0);
  expect(graph.gains[0]).toBeCloseTo(1.4, 5);
  expect(graph.limiters.length).toBeGreaterThan(0);
  expect(graph.limiters[0]!.threshold).toBeCloseTo(-3, 5);
  expect(graph.limiters[0]!.ratio).toBeCloseTo(20, 5);
});

test("reading still plays when the audio graph cannot be created", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS gain fallback");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: "音频图创建失败时也应该照常朗读。",
  });
  await configureTts(window, mock!.baseUrl);
  await window.evaluate(() => {
    const win = window as unknown as { AudioContext: unknown };
    win.AudioContext = class {
      constructor() {
        throw new Error("no audio context");
      }
    };
  });

  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect
    .poll(async () => (await ttsPlays(window)).length)
    .toBeGreaterThan(0);
  await expect(window.locator(".imb-titlebar-tts")).toBeVisible();
});

test("boss sending a message stops the current reading", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS barge in");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: "这条报告正在被朗读，然后老板会发一条消息把它打断。",
  });
  await configureTts(window, mock!.baseUrl);
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect.poll(() => mock!.speechRequests().length).toBeGreaterThan(0);
  await expect(window.locator(".imb-titlebar-tts")).toBeVisible();

  await appendMessage(window, chatId, null, "stop that");
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);
});

test("an auth failure stops automatic attempts and a new key clears it", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS auth");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: "收费接口返回 401 的时候应该停止自动朗读。",
  });
  await configureTts(window, mock!.baseUrl);
  mock!.failStatus = 401;
  mock!.failBody = "Invalid API key";

  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect
    .poll(async () => (await readState(window)).reason)
    .toBe("auth-failed");
  const failed = await readState(window);
  expect(failed.lastError).toContain("401");
  await expect(window.getByText(/Invalid API key/)).toBeVisible();

  mock!.failStatus = 0;
  const recovered = await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: { tts: { setKey: (k: string) => Promise<TtsStateLike> } };
      }
    ).imb;
    return await imb.tts.setKey("sk-mock-tts-2");
  });
  expect(recovered.reason).toBe("ok");
  expect(recovered.lastError).toBeNull();
});

test("a server rejecting mp3 falls back to wav and remembers it", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS format");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: "服务端不接受 mp3 的时候要自动改用 wav 并记住。",
  });
  await configureTts(window, mock!.baseUrl, { format: "mp3" });
  mock!.rejectMp3 = true;

  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect
    .poll(() => mock!.speechRequests().length, { timeout: 10_000 })
    .toBe(2);
  const requests = mock!.speechRequests();
  expect(requests[0]!.body?.["response_format"]).toBe("mp3");
  expect(requests[1]!.body?.["response_format"]).toBe("wav");
  await expect
    .poll(async () => (await readState(window)).config.format)
    .toBe("wav");
});

test("the message meta row offers Read this message only where it can speak", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS meta");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: "这条报告可以从消息上手动朗读。",
  });
  seedMessage(session.dataRoot, {
    chatId,
    kind: "image",
    content: "a picture prompt",
  });
  await configureTts(window, mock!.baseUrl, { enabled: false });
  await session.reload();
  await stubAudio(window);
  await listRows(window).filter({ hasText: "TTS meta" }).click();

  const bubble = thread(window).locator(`[data-message-id="${reportId}"]`);
  await expect(bubble).toBeVisible();
  await bubble.hover();
  const readButton = bubble.getByRole("button", { name: "Read this message" });

  // Configuration incomplete (model cleared) → the row offers no reading entry.
  await updateConfig(window, { model: "" });
  await bubble.hover();
  expect(await readButton.count()).toBe(0);

  // A usable configuration offers reading even while automatic reading is off.
  await updateConfig(window, { model: "mock-tts" });
  await bubble.hover();
  await expect(readButton).toBeVisible();
  expect((await readState(window)).config.enabled).toBe(false);
  await readButton.click();

  await expect.poll(() => mock!.speechRequests().length).toBe(1);
  expect(mock!.speechRequests()[0]!.body?.["input"]).toBe(
    "这条报告可以从消息上手动朗读。",
  );
  // While this message is being read the button flips to a stop control.
  await expect(
    bubble.getByRole("button", { name: "Stop speaking" }),
  ).toBeVisible();

  // Non-speakable rows carry no such button.
  const imageRow = thread(window).locator(".imb-msg").filter({
    hasText: "a picture prompt",
  });
  await expect(
    imageRow.getByRole("button", { name: "Read this message" }),
  ).toHaveCount(0);
});

test("preview reads the fixed phrase even while automatic reading is off", async () => {
  const session = app!;
  const { window } = session;
  await configureTts(window, mock!.baseUrl, { enabled: false });
  const result = await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: { tts: { preview: () => Promise<{ ok: boolean }> } };
      }
    ).imb;
    return await imb.tts.preview();
  });
  expect(result.ok).toBe(true);
  await expect.poll(() => mock!.speechRequests().length).toBe(1);
  expect(mock!.speechRequests()[0]!.body?.["input"]).toBe(
    "Hi — this is how your new messages will be read aloud.",
  );
  // The detail pane's status still reads as off — preview does not enable it.
  expect((await readState(window)).config.enabled).toBe(false);
});

test("the Voice section is listed in Settings and shows its status line", async () => {
  const session = app!;
  const { window } = session;
  await settingsNav(window).getByRole("button", { name: "Settings" }).click();
  // Found by name, not position: the section order is a layout choice.
  const voiceRow = listRows(window).filter({ hasText: "Voice" }).first();
  await expect(voiceRow).toContainText("Give assistant a voice");
  await voiceRow.click();
  await expect(
    detailPane(window).getByText("Give assistant a voice"),
  ).toBeVisible();
});

/** Like `stubAudio`, but each playback "ends" shortly after starting, so the queue advances on its own. */
async function stubAudioAutoEnd(window: Page, delayMs = 25): Promise<void> {
  await window.evaluate((delay: number) => {
    const win = window as unknown as { __ttsPlays?: PlayRecord[] };
    win.__ttsPlays = [];
    HTMLMediaElement.prototype.play = function play(this: HTMLMediaElement) {
      const element = this;
      win.__ttsPlays!.push({
        src: this.src,
        rate: this.playbackRate,
        pitch: this.preservesPitch,
      });
      setTimeout(() => element.dispatchEvent(new Event("ended")), delay);
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function pause() {};
  }, delayMs);
}

function manySentences(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `这是第 ${index + 1} 句测试内容。`,
  ).join("");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Start a manual reading and wait until at least `atLeast` chunks began playing. */
async function startReading(
  window: Page,
  reportId: number,
  atLeast: number,
): Promise<void> {
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect
    .poll(async () => (await ttsPlays(window)).length)
    .toBeGreaterThanOrEqual(atLeast);
}

/**
 * Assert the reading was silenced for good right after a settings change.
 *
 * The title-bar check is a one-shot `count()` assertion (no auto-retry): an
 * `expect(...).toHaveCount(0)` would happily wait for a naturally finished
 * reading and pass even when the change did nothing. The play count then has
 * to stay flat while a chunk plays for 250 ms, so a still-running queue is
 * caught within two chunks.
 */
async function expectSilenced(window: Page): Promise<void> {
  await sleep(120);
  expect(await window.locator(".imb-titlebar-tts").count()).toBe(0);
  const stoppedAt = (await ttsPlays(window)).length;
  await sleep(600);
  expect((await ttsPlays(window)).length).toBe(stoppedAt);
}

test("changing the speaking rate stops an already-queued reading and applies to the next", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS rate change");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: manySentences(12),
  });
  await configureTts(window, mock!.baseUrl, { rate: 1.0 });
  // Fast server (`speechDelayMs = 0`): every sentence is synthesised within
  // milliseconds, so the renderer holds the whole queue — the common case on a
  // local oMLX (RTF ≈ 0.3) and the case where main has nothing left to abort.
  await stubAudioAutoEnd(window, 250);
  await startReading(window, reportId, 2);
  expect(mock!.speechRequests().length).toBe(12);
  await expect(window.locator(".imb-titlebar-tts")).toBeVisible();

  await updateConfig(window, { rate: 1.3 });
  await expectSilenced(window);

  // The next utterance uses the new rate.
  const before = (await ttsPlays(window)).length;
  await startReading(window, reportId, before + 1);
  const plays = await ttsPlays(window);
  expect(plays[plays.length - 1]!.rate).toBeCloseTo(1.3, 5);
});

test("changing a setting stops a reading that is still being synthesised", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS slow synth stop");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: manySentences(12),
  });
  await configureTts(window, mock!.baseUrl, { rate: 1.0 });
  mock!.speechDelayMs = 200;
  await stubAudioAutoEnd(window, 250);
  await startReading(window, reportId, 1);
  await expect(window.locator(".imb-titlebar-tts")).toBeVisible();

  await updateConfig(window, { rate: 1.3 });
  await expectSilenced(window);
  // Synthesis stopped too: no further requests arrive after the change.
  const requests = mock!.speechRequests().length;
  expect(requests).toBeLessThan(12);
  await sleep(500);
  expect(mock!.speechRequests().length).toBe(requests);
});

test("turning read aloud off stops the current reading", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS off stops");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: manySentences(12),
  });
  await configureTts(window, mock!.baseUrl);
  await stubAudioAutoEnd(window, 250);
  await startReading(window, reportId, 2);
  await expect(window.locator(".imb-titlebar-tts")).toBeVisible();

  await updateConfig(window, { enabled: false });
  await expectSilenced(window);
});

test("re-submitting unchanged settings (catalog refresh) does not interrupt reading", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS refresh keeps reading");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: manySentences(12),
  });
  await configureTts(window, mock!.baseUrl);
  // Long enough per chunk that the utterance is still playing after the 200 ms
  // observation window below, even when the first chunk takes a moment to start.
  await stubAudioAutoEnd(window, 250);
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect
    .poll(async () => (await ttsPlays(window)).length)
    .toBeGreaterThan(1);

  // The settings page re-submits the same drafts before probing the catalog;
  // an identical config must leave the utterance playing.
  const before = (await ttsPlays(window)).length;
  await updateConfig(window, {
    baseUrl: mock!.baseUrl,
    model: "mock-tts",
    voice: "serena",
  });
  await sleep(200);
  expect(await window.locator(".imb-titlebar-tts").count()).toBe(1);
  await expect
    .poll(async () => (await ttsPlays(window)).length)
    .toBeGreaterThan(before);
});

test("an out-of-range max characters value is clamped and shown back", async () => {
  const session = app!;
  const { window } = session;
  await openVoiceSettings(window);
  const input = window.locator("#settings-tts-max");
  await input.fill("50");
  await input.blur();
  await expect(input).toHaveValue("100");
  expect((await readState(window)).config.maxChars).toBe(100);
});

test("the model field has one Select-style caret and its own suggestion list", async () => {
  const session = app!;
  const { window } = session;
  await configureTts(window, mock!.baseUrl);
  await openVoiceSettings(window);

  const modelWrap = window.locator(".imb-voice-model-wrap");
  const toggle = modelWrap.locator(".imb-voice-model-toggle");
  const modelInput = window.locator("#settings-tts-model");

  // No datalist is attached at all, so Chromium cannot draw its own arrow; the
  // suggestions arrive from the automatic catalog probe on entering the page
  // (no button click), and the field draws its own single caret.
  expect(await window.locator("datalist").count()).toBe(0);
  expect(await modelInput.getAttribute("list")).toBeNull();
  await expect(toggle).toBeVisible();
  // Exactly one arrow glyph in the field — the Select-style caret.
  await expect(modelWrap.locator("svg")).toHaveCount(1);
  await expect(modelWrap.locator(".imb-voice-model-caret")).toHaveCount(1);

  const voiceTrigger = window.locator("#settings-tts-voice");
  await expect(voiceTrigger).toHaveAttribute("role", "combobox");
  expect(await window.locator("select").count()).toBe(0);

  // Same box metrics as the shared Select trigger.
  const parity = await window.evaluate(() => {
    const model = document.querySelector<HTMLInputElement>(
      "#settings-tts-model",
    )!;
    const voice = document.querySelector<HTMLButtonElement>(
      "#settings-tts-voice",
    )!;
    const modelStyle = getComputedStyle(model);
    const voiceStyle = getComputedStyle(voice);
    return {
      height: [modelStyle.height, voiceStyle.height],
      radius: [modelStyle.borderRadius, voiceStyle.borderRadius],
      border: [modelStyle.borderColor, voiceStyle.borderColor],
      paddingRight: [modelStyle.paddingRight, voiceStyle.paddingRight],
    };
  });
  expect(parity.height[0]).toBe(parity.height[1]);
  expect(parity.radius[0]).toBe(parity.radius[1]);
  expect(parity.border[0]).toBe(parity.border[1]);
  expect(parity.paddingRight[0]).toBe(parity.paddingRight[1]);

  // The voice picker (shared Select) works while the model is still mock-tts
  // (changing the model below clears the fetched voice list).
  await voiceTrigger.click();
  await window.getByRole("option", { name: "vivian" }).click();
  await expect
    .poll(async () => (await readState(window)).config.voice)
    .toBe("vivian");

  // Clicking the caret opens the suggestion list; speech models come first.
  await toggle.click();
  const listbox = window.getByRole("listbox");
  await expect(listbox).toBeVisible();
  const options = listbox.getByRole("option");
  await expect(options.first()).toContainText("mock-tts");
  const labels = await options.allInnerTexts();
  expect(labels.findIndex((t) => t.includes("mock-tts"))).toBeLessThan(
    labels.findIndex((t) => t.includes("mock-asr")),
  );

  // Typing narrows the suggestions and picking one commits it.
  await modelInput.fill("mock-c");
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText("mock-chat");
  await options.first().click();
  await expect
    .poll(async () => (await readState(window)).config.model)
    .toBe("mock-chat");
  await expect(listbox).toHaveCount(0);

  // A value outside the list stays typeable and commits on blur.
  await modelInput.fill("my-custom-model");
  await modelInput.blur();
  await expect
    .poll(async () => (await readState(window)).config.model)
    .toBe("my-custom-model");
});

test("read-aloud message types are the three checkboxes and persist", async () => {
  const session = app!;
  const { window } = session;
  await configureTts(window, mock!.baseUrl, {
    kinds: ["report", "ask", "text"],
  });
  await openVoiceSettings(window);
  const checkboxes = detailPane(window).locator(
    ".imb-voice-kinds input[type=checkbox]",
  );
  await expect(checkboxes).toHaveCount(3);
  for (const box of await checkboxes.all()) {
    await expect(box).toBeChecked();
  }

  // Click rather than `uncheck()`: the boxes are controlled and only flip after
  // the config round-trips through main.
  await checkboxes.nth(2).click();
  await expect
    .poll(async () => (await readState(window)).config.kinds)
    .toEqual(["report", "ask"]);
  await expect(checkboxes.nth(2)).not.toBeChecked();

  await checkboxes.nth(0).click();
  await checkboxes.nth(1).click();
  await expect
    .poll(async () => (await readState(window)).config.kinds)
    .toEqual([]);
  await expect(
    window.getByText(
      "No message types are selected, so nothing is read aloud.",
    ),
  ).toBeVisible();
});

test("the mp3-to-wav fallback reads the whole message instead of cutting it short", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS format fallback");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: manySentences(12),
  });
  await configureTts(window, mock!.baseUrl, { format: "mp3" });
  mock!.rejectMp3 = true;
  await stubAudioAutoEnd(window, 100);
  await startReading(window, reportId, 1);
  // Still reading while the remaining sentences play.
  expect(await window.locator(".imb-titlebar-tts").count()).toBe(1);

  // Every sentence is played: the recorded format change (mp3→wav) must not
  // be mistaken for a settings change that silences the reading.
  await expect
    .poll(async () => (await ttsPlays(window)).length, { timeout: 10_000 })
    .toBe(12);
  await expect
    .poll(async () => (await readState(window)).config.format)
    .toBe("wav");
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);
  expect((await readState(window)).lastError).toBeNull();

  const requests = mock!.speechRequests();
  expect(requests[0]!.body?.["response_format"]).toBe("mp3");
  expect(requests[1]!.body?.["response_format"]).toBe("wav");
  for (const request of requests.slice(1)) {
    expect(request.body?.["response_format"]).toBe("wav");
  }
});

test("reading keeps going when synthesis lags behind playback between chunks", async () => {
  const session = app!;
  const { window } = session;
  const chatId = await createChat(window, "TTS gap");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: manySentences(6),
  });
  await configureTts(window, mock!.baseUrl, { enabled: false });
  // Each chunk's playback ends in 30 ms while the server needs 150 ms per
  // sentence: the queue empties between chunks. That gap must not be mistaken
  // for "the utterance finished" — the remaining chunks still have to play.
  mock!.speechDelayMs = 150;
  await stubAudioAutoEnd(window, 30);
  await startReading(window, reportId, 1);

  await expect
    .poll(async () => (await ttsPlays(window)).length, { timeout: 15_000 })
    .toBe(6);
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);
});

test("a stalled reading times out with a notice, clears the stop button and can be restarted", async () => {
  // A short injected idle budget: the server never answers within it, so the
  // reading must end through the normal failure path instead of leaving the
  // renderer stuck on "speaking".
  await app!.close();
  app = await launchApp({ env: { IMBOSS_TTS_IDLE_TIMEOUT_MS: "600" } });
  const session = app;
  const { window } = session;
  await stubAudioAutoEnd(window, 20);
  const chatId = await createChat(window, "TTS timeout");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: manySentences(4),
  });
  await configureTts(window, mock!.baseUrl, { enabled: false });
  mock!.speechDelayMs = 5000;
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(1);
  await expect(window.locator(".imb-module-notice")).toContainText(
    "The speech service stopped responding.",
    { timeout: 5000 },
  );
  expect(await window.locator(".imb-titlebar-tts").count()).toBe(0);
  expect((await ttsPlays(window)).length).toBe(0);

  mock!.speechDelayMs = 0;
  await startReading(window, reportId, 1);
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);
});

test("the per-employee voice field appears only once the speech URL and model are configured", async () => {
  const session = app!;
  const { window } = session;
  const name = "Voice Ada";
  const employeeId = await createEmployee(window, name);
  await session.reload();

  const nav = window.getByRole("navigation", { name: "Modules" });
  await nav.getByRole("button", { name: "Employees" }).click();
  await listRows(window).filter({ hasText: name }).first().click();
  const pane = detailPane(window);
  const voiceLabel = pane.getByText("Speaking voice", { exact: true });
  await expect(voiceLabel).toHaveCount(0);

  // The service URL alone is not enough: the model is still missing.
  await updateConfig(window, { baseUrl: mock!.baseUrl, model: "", voice: "" });
  await expect(voiceLabel).toHaveCount(0);

  // URL + model: the field shows and the background probe fills the list.
  await updateConfig(window, {
    baseUrl: mock!.baseUrl,
    model: "mock-tts",
    voice: "",
  });
  await expect(voiceLabel).toBeVisible();
  const voiceSelect = pane.locator(`#emp-voice-${employeeId}`);
  await expect(voiceSelect).toHaveAttribute("role", "combobox");
  await voiceSelect.click();
  await window.getByRole("option", { name: "vivian", exact: true }).click();
  await expect
    .poll(
      async () =>
        await window.evaluate(async (id: number) => {
          const imb = (
            window as unknown as {
              imb: {
                employees: {
                  list: () => Promise<Array<{ id: number; voice: string }>>;
                };
              };
            }
          ).imb;
          return (await imb.employees.list()).find(
            (employee) => employee.id === id,
          )?.voice;
        }, employeeId),
    )
    .toBe("vivian");
});

test("the recruit dialog offers the per-employee voice field once the speech service is configured", async () => {
  const session = app!;
  const { window } = session;
  const nav = window.getByRole("navigation", { name: "Modules" });
  await nav.getByRole("button", { name: "Employees" }).click();
  const openRecruit = async (): Promise<Locator> => {
    await window.getByRole("button", { name: "Recruit", exact: true }).click();
    await window.getByRole("menuitem", { name: "New employee…" }).click();
    const dialog = window.getByRole("dialog");
    await expect(dialog).toBeVisible();
    return dialog;
  };

  // Unconfigured: the dialog has no voice field.
  const firstDialog = await openRecruit();
  await expect(
    firstDialog.getByText("Speaking voice", { exact: true }),
  ).toHaveCount(0);
  await firstDialog.getByRole("button", { name: "Cancel" }).click();
  await expect(firstDialog).toHaveCount(0);

  await configureTts(window, mock!.baseUrl);
  const dialog = await openRecruit();
  await expect(
    dialog.getByText("Speaking voice", { exact: true }),
  ).toBeVisible();
  const voiceSelect = dialog.locator("#emp-voice-new-0");
  await expect(voiceSelect).toHaveAttribute("role", "combobox");
  await dialog.getByRole("textbox").first().fill("Voice Recruit");
  await voiceSelect.click();
  await window.getByRole("option", { name: "vivian", exact: true }).click();
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(
      async () =>
        await window.evaluate(async () => {
          const imb = (
            window as unknown as {
              imb: {
                employees: {
                  list: () => Promise<Array<{ name: string; voice: string }>>;
                };
              };
            }
          ).imb;
          return (
            (await imb.employees.list()).find(
              (employee) => employee.name === "Voice Recruit",
            )?.voice ?? null
          );
        }),
    )
    .toBe("vivian");
});

test("a reading that overruns its total budget stops with its own notice", async () => {
  await app!.close();
  app = await launchApp({
    env: {
      IMBOSS_TTS_IDLE_TIMEOUT_MS: "60000",
      IMBOSS_TTS_TOTAL_TIMEOUT_MS: "700",
    },
  });
  const session = app;
  const { window } = session;
  await stubAudioAutoEnd(window, 20);
  const chatId = await createChat(window, "TTS total timeout");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    content: manySentences(5),
  });
  await configureTts(window, mock!.baseUrl, { enabled: false });
  mock!.speechDelayMs = 400;
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: { tts: { speakMessage: (m: number) => Promise<unknown> } };
      }
    ).imb;
    await imb.tts.speakMessage(id);
  }, reportId);
  await expect(window.locator(".imb-module-notice")).toContainText(
    "Reading took too long and was stopped.",
    { timeout: 5000 },
  );
  expect(await window.locator(".imb-titlebar-tts").count()).toBe(0);
  expect((await ttsPlays(window)).length).toBeGreaterThanOrEqual(1);
});

test("changing the voice of the employee being read stops that reading, other edits do not", async () => {
  const session = app!;
  const { window } = session;
  const employeeId = await createEmployee(window, "Voice Reader");
  const chatId = await createChat(window, "TTS voice change");
  const reportId = seedMessage(session.dataRoot, {
    chatId,
    kind: "report",
    senderEmployeeId: employeeId,
    content: "这条消息正在使用该员工的音色朗读。",
  });
  await configureTts(window, mock!.baseUrl, { enabled: false });
  await window.evaluate(
    async (input: { employeeId: number; messageId: number }) => {
      const imb = (
        window as unknown as {
          imb: {
            employees: {
              update: (id: number, patch: unknown) => Promise<unknown>;
            };
            tts: { speakMessage: (messageId: number) => Promise<unknown> };
          };
        }
      ).imb;
      await imb.employees.update(input.employeeId, { voice: "vivian" });
      await imb.tts.speakMessage(input.messageId);
    },
    { employeeId, messageId: reportId },
  );
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(1);
  await expect.poll(() => mock!.speechRequests().length).toBe(1);
  expect(mock!.speechRequests()[0]!.body?.["voice"]).toBe("vivian");

  // Another field on the same employee must not cut the reading short.
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: {
          employees: {
            update: (id: number, patch: unknown) => Promise<unknown>;
          };
        };
      }
    ).imb;
    await imb.employees.update(id, { role: "Researcher II" });
  }, employeeId);
  await sleep(200);
  expect(await window.locator(".imb-titlebar-tts").count()).toBe(1);

  // Changing that employee's voice stops the current reading at once.
  await window.evaluate(async (id: number) => {
    const imb = (
      window as unknown as {
        imb: {
          employees: {
            update: (id: number, patch: unknown) => Promise<unknown>;
          };
        };
      }
    ).imb;
    await imb.employees.update(id, { voice: "serena" });
  }, employeeId);
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);
  await sleep(150);
  expect(mock!.speechRequests().length).toBe(1);
});
