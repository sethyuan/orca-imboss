import { expect, test } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./helpers/app";
import { detailPane, listRows, readApiServerState } from "./helpers/fixtures";

/**
 * The local HTTP API server, end to end: the Settings card that turns it on,
 * and a real client calling the listener the app opened.
 *
 * The requests come from the test process (plain Node `fetch`, no browser
 * origin), which is how a script calls it. CORS — the mini-app path — is covered
 * by the headless `api` suite (`pnpm test:remote --suite api`).
 *
 * The seeded `api-server.json` asks for a free port (`127.0.0.1:0`) so the test
 * can never collide with the installed app's server on the default 47811 — the
 * real bound address comes back from the app's own state.
 */

const API_TOKEN = "e2e-http-api-token-0123456789";

let app: LaunchedApp | undefined;

test.beforeEach(async () => {
  app = await launchApp({
    seedFiles: [
      {
        path: "api-server.json",
        content: `${JSON.stringify(
          { enabled: false, listen: "127.0.0.1:0", token: API_TOKEN },
          null,
          2,
        )}\n`,
      },
    ],
  });
});

test.afterEach(async () => {
  await app?.close();
});

test("enabling it in Settings serves conversations over HTTP", async () => {
  const session = app!;
  const { window } = session;

  await window
    .getByRole("navigation", { name: "Modules" })
    .getByRole("button", { name: "Settings" })
    .click();
  await listRows(window).filter({ hasText: "Integrations" }).first().click();
  const card = detailPane(window).locator(".imb-api-server-card");
  await expect(card.getByText("HTTP API", { exact: true })).toBeVisible();
  await expect(card.getByText("Disabled", { exact: true })).toBeVisible();

  await card.getByRole("switch", { name: "HTTP API" }).click();
  await expect(card.getByText("Listening", { exact: true })).toBeVisible();
  await expect(
    card.getByText(/Listening on http:\/\/127\.0\.0\.1:\d+/),
  ).toBeVisible();

  const state = await readApiServerState(window);
  expect(state.status).toBe("listening");
  expect(state.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  const origin = state.origin as string;

  // A real client: create through the API, then the app's chat list shows it.
  const created = await api(origin, "POST", "/api/v1/chats", {
    title: "E2E HTTP API chat",
  });
  expect(created.status).toBe(201);
  const chatId = (created.body as { id: number }).id;
  expect(chatId).toBeGreaterThan(0);

  await session.reload();
  // A reload restores the module the app was left in (Settings) — switch back
  // to the chat list, which is what the boss would see next opening Chats.
  await window
    .getByRole("navigation", { name: "Modules" })
    .getByRole("button", { name: "Chats" })
    .click();
  await expect(
    listRows(window).filter({ hasText: "E2E HTTP API chat" }),
  ).toHaveCount(1);

  // Event stream: a tag change made over HTTP reaches an SSE subscriber.
  const events = await openEvents(origin, null);
  try {
    const tagged = await api(origin, "PUT", `/api/v1/chats/${chatId}/tags`, {
      tags: ["from-the-api"],
    });
    expect(tagged.status).toBe(200);
    expect((tagged.body as { tags: string[] }).tags).toEqual(["from-the-api"]);

    const frame = await events.next("chat.changed", 5000);
    expect(frame).not.toBeNull();
    expect((frame?.data as { chatId: number }).chatId).toBe(chatId);
    expect(
      (frame?.data as { summary: { tags: string[] } }).summary.tags,
    ).toEqual(["from-the-api"]);
  } finally {
    events.close();
  }

  const removed = await api(origin, "DELETE", `/api/v1/chats/${chatId}`);
  expect(removed.status).toBe(200);

  await session.reload();
  await window
    .getByRole("navigation", { name: "Modules" })
    .getByRole("button", { name: "Chats" })
    .click();
  await expect(
    listRows(window).filter({ hasText: "E2E HTTP API chat" }),
  ).toHaveCount(0);
});

test("the listener is off until it is enabled", async () => {
  const session = app!;
  const state = await readApiServerState(session.window);
  expect(state.status).toBe("disabled");
  expect(state.origin).toBeNull();
  expect(state.error).toBeNull();
});

interface ApiReply {
  status: number;
  body: unknown;
}

async function api(
  origin: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiReply> {
  const res = await fetch(origin + path, {
    method,
    headers: {
      authorization: `Bearer ${API_TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

interface SseFrame {
  event: string;
  data: unknown;
}

interface SseReader {
  next(event: string, timeoutMs: number): Promise<SseFrame | null>;
  close(): void;
}

/** Open an SSE endpoint and expose its frames as a growing queue. */
async function openEvents(
  origin: string,
  chatId: number | null,
): Promise<SseReader> {
  const controller = new AbortController();
  const path =
    chatId === null ? "/api/v1/events" : `/api/v1/chats/${chatId}/events`;
  const res = await fetch(origin + path, {
    headers: { authorization: `Bearer ${API_TOKEN}` },
    signal: controller.signal,
  });
  if (res.status !== 200 || res.body === null) {
    throw new Error(`SSE open failed: ${res.status}`);
  }
  const frames: SseFrame[] = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n\n");
        while (index >= 0) {
          const raw = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          index = buffer.indexOf("\n\n");
          let event = "message";
          let data = "";
          for (const line of raw.split("\n")) {
            if (line.startsWith(":")) continue;
            if (line.startsWith("event:")) event = line.slice(6).trim();
            if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (data.length === 0) continue;
          frames.push({ event, data: JSON.parse(data) });
        }
      }
    } catch {
      // Aborted by close().
    }
  })();
  void pump;

  return {
    async next(event, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const index = frames.findIndex((frame) => frame.event === event);
        if (index >= 0) return frames.splice(index, 1)[0] ?? null;
        if (Date.now() > deadline) return null;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    close() {
      controller.abort();
    },
  };
}
