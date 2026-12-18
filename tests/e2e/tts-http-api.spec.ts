import { expect, test } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./helpers/app";
import { readApiServerState } from "./helpers/fixtures";
import { startMockTts, type MockTts } from "./helpers/mock-tts";

/**
 * Text-to-speech over the local HTTP API: a real client posts text to
 * `/api/v1/tts/speech` and gets playable audio back, synthesised with the
 * read-aloud configuration stored in the app — without the app itself starting
 * a reading.
 *
 * The speech upstream is the same `mock-tts` server the read-aloud suite uses
 * (it answers valid WAV bytes); no real audio device is involved.
 */

const API_TOKEN = "e2e-tts-http-token-0123456789";

let app: LaunchedApp | undefined;
let mock: MockTts | undefined;

test.beforeEach(async () => {
  mock = await startMockTts();
  app = await launchApp({
    seedFiles: [
      {
        path: "api-server.json",
        content: `${JSON.stringify(
          { enabled: true, listen: "127.0.0.1:0", token: API_TOKEN },
          null,
          2,
        )}\n`,
      },
    ],
  });
});

test.afterEach(async () => {
  await mock?.close();
  await app?.close();
});

test("the HTTP API synthesises speech with the configured voice", async () => {
  const { window } = app!;

  await expect
    .poll(async () => (await readApiServerState(window)).status)
    .toBe("listening");
  const server = await readApiServerState(window);
  const origin = server.origin as string;
  expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

  await window.evaluate(async (baseUrl: string) => {
    const imb = (
      window as unknown as {
        imb: {
          tts: {
            updateConfig: (patch: unknown) => Promise<unknown>;
            getState: () => Promise<{
              config: { format: string };
              reason: string;
            }>;
          };
        };
      }
    ).imb;
    await imb.tts.updateConfig({
      baseUrl,
      model: "mock-tts",
      voice: "serena",
      format: "mp3",
    });
  }, mock!.baseUrl);

  const res = await fetch(`${origin}/api/v1/tts/speech`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ text: "你好。世界！" }),
  });
  expect(res.status).toBe(200);
  // The mock answers WAV whatever format was asked: the response reports what
  // actually came back and the two sentences are merged into one RIFF file.
  expect(res.headers.get("content-type")).toBe("audio/wav");
  const audio = Buffer.from(await res.arrayBuffer());
  expect(audio.toString("ascii", 0, 4)).toBe("RIFF");
  expect(audio.length).toBe(44 + 2 * 8000);
  const requests = mock!.speechRequests();
  expect(requests.map((r) => r.body?.["input"])).toEqual(["你好。", "世界！"]);
  for (const request of requests) {
    expect(request.body?.["model"]).toBe("mock-tts");
    expect(request.body).not.toHaveProperty("speed");
  }

  // ?token= is accepted on this route too (callers that cannot set headers).
  const queryRes = await fetch(
    `${origin}/api/v1/tts/speech?token=${encodeURIComponent(API_TOKEN)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "再见。" }),
    },
  );
  expect(queryRes.status).toBe(200);
  await queryRes.arrayBuffer();

  // The app itself never started a reading, and the HTTP fallback did not
  // rewrite the stored format.
  await expect(window.locator(".imb-titlebar-tts")).toHaveCount(0);
  const ttsState = await window.evaluate(async () => {
    const imb = (
      window as unknown as {
        imb: {
          tts: {
            getState: () => Promise<{
              config: { format: string };
              reason: string;
              lastError: string | null;
            }>;
          };
        };
      }
    ).imb;
    return await imb.tts.getState();
  });
  expect(ttsState.reason).toBe("ok");
  expect(ttsState.lastError).toBeNull();
  expect(ttsState.config.format).toBe("mp3");
});
