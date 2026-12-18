import {
  API_SERVER_PREFIX,
  API_TTS_MAX_AUDIO_BYTES,
  API_TTS_MAX_TEXT_CHARS,
  API_TTS_UPSTREAM_ERROR_TYPE,
} from "@shared/constants/api-server";
import { TTS_MAX_VOICE_LENGTH } from "@shared/constants/tts";
import type { TtsAudioFormat, TtsState } from "@shared/types";
import { splitSentences } from "@shared/tts-text";
import type { TtsHttpSynthResult } from "../tts/synthesize";
import type { SseHub } from "./events";
import {
  HttpError,
  type ApiRequest,
  type ApiResponse,
  type BinaryResponse,
  type ChannelInvoker,
  type RouteDefinition,
} from "./types";

/**
 * The HTTP endpoints, expressed as translations between the REST shape and the
 * app's own channel table (`src/main/ipc/**`).
 *
 * Nothing here re-implements business logic: every route calls exactly the
 * channel the renderer calls, so validation, event broadcasts, the agent queue
 * and error messages are shared. The routes only parse the request, pre-check
 * resource existence (so a missing id is a 404, not a channel error) and map a
 * thrown error onto a status code.
 */

export interface RouteContext {
  invoke: ChannelInvoker;
  appVersion: string;
  apiVersion: number;
  sse: SseHub;
}

/** Longest `after` / `limit` values accepted (same range the DB clamps to). */
const MAX_MESSAGES_PAGE = 200;
const DEFAULT_MESSAGES_PAGE = 100;

export function createRoutes(ctx: RouteContext): RouteDefinition[] {
  const { invoke, sse } = ctx;

  function json(status: number, body: unknown): ApiResponse {
    return { status, body };
  }

  async function chatOr404(chatId: number): Promise<unknown> {
    const summary = await invoke("chats:summary", [chatId]);
    if (summary === null || summary === undefined) {
      throw new HttpError(
        404,
        "not_found",
        `Conversation ${chatId} was not found.`,
      );
    }
    return summary;
  }

  return [
    {
      method: "GET",
      pattern: `${API_SERVER_PREFIX}/info`,
      handle: () =>
        json(200, {
          apiVersion: ctx.apiVersion,
          appVersion: ctx.appVersion,
        }),
    },

    {
      method: "GET",
      pattern: `${API_SERVER_PREFIX}/chats`,
      handle: async (request) => {
        const page: Record<string, unknown> = {};
        const cursor = request.query.get("cursor");
        if (cursor !== null && cursor.length > 0) page["cursor"] = cursor;
        const limit = queryInteger(request, "limit");
        if (limit !== undefined) page["limit"] = limit;
        const q = request.query.get("q");
        if (q !== null && q.length > 0) page["query"] = q;
        const tags = request.query.get("tags");
        if (tags !== null && tags.trim().length > 0) {
          page["tags"] = tags
            .split(",")
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0);
        }
        return json(200, await invoke("chats:summariesPage", [page]));
      },
    },

    {
      method: "POST",
      pattern: `${API_SERVER_PREFIX}/chats`,
      handle: async (request) => {
        const body = objectBody(request);
        const title = body["title"] ?? "";
        if (typeof title !== "string") {
          throw invalid("title must be a string.");
        }
        const participants = body["participants"] ?? [];
        if (
          !Array.isArray(participants) ||
          participants.some(
            (id) => typeof id !== "number" || !Number.isSafeInteger(id),
          )
        ) {
          throw invalid("participants must be an array of employee ids.");
        }
        return json(
          201,
          await invoke("chats:create", [title, participants as number[]]),
        );
      },
    },

    {
      method: "GET",
      pattern: `${API_SERVER_PREFIX}/chats/:id`,
      handle: async (request) =>
        json(200, await chatOr404(pathId(request, "id", "chat id"))),
    },

    {
      method: "PATCH",
      pattern: `${API_SERVER_PREFIX}/chats/:id`,
      handle: async (request) => {
        const chatId = pathId(request, "id", "chat id");
        const body = objectBody(request);
        const title = body["title"];
        if (typeof title !== "string") {
          throw invalid("title must be a string.");
        }
        await chatOr404(chatId);
        const updated = await invoke("chats:update", [chatId, title]);
        if (updated === null || updated === undefined) {
          throw new HttpError(
            404,
            "not_found",
            `Conversation ${chatId} was not found.`,
          );
        }
        return json(200, updated);
      },
    },

    {
      method: "DELETE",
      pattern: `${API_SERVER_PREFIX}/chats/:id`,
      handle: async (request) => {
        const chatId = pathId(request, "id", "chat id");
        await chatOr404(chatId);
        const deleted = await invoke("chats:delete", [chatId]);
        return json(200, { deleted: deleted === true });
      },
    },

    {
      method: "PUT",
      pattern: `${API_SERVER_PREFIX}/chats/:id/tags`,
      handle: (request) => setTags(invoke, request, "chats:setTags", chatOr404),
    },

    {
      method: "POST",
      pattern: `${API_SERVER_PREFIX}/chats/:id/tags`,
      handle: (request) => setTags(invoke, request, "chats:addTags", chatOr404),
    },

    {
      method: "GET",
      pattern: `${API_SERVER_PREFIX}/chats/:id/messages`,
      handle: async (request) => {
        const chatId = pathId(request, "id", "chat id");
        const after = queryInteger(request, "after") ?? 0;
        if (after < 0) {
          throw invalid("after must not be negative.");
        }
        const limit = queryInteger(request, "limit") ?? DEFAULT_MESSAGES_PAGE;
        if (limit < 1 || limit > MAX_MESSAGES_PAGE) {
          throw invalid(`limit must be between 1 and ${MAX_MESSAGES_PAGE}.`);
        }
        await chatOr404(chatId);
        const page = (await invoke("messages:listAfter", [
          chatId,
          after,
          limit,
        ])) as { items?: unknown[]; hasMore?: boolean } | null;
        const items = Array.isArray(page?.items) ? page.items : [];
        const hasMore = page?.hasMore === true;
        const lastId =
          items.length > 0
            ? (items[items.length - 1] as { id?: unknown }).id
            : undefined;
        return json(200, {
          items,
          hasMore,
          nextCursor:
            hasMore && typeof lastId === "number" ? String(lastId) : null,
        });
      },
    },

    {
      method: "POST",
      pattern: `${API_SERVER_PREFIX}/chats/:id/messages`,
      handle: async (request) => {
        const chatId = pathId(request, "id", "chat id");
        const body = objectBody(request);
        const content = body["content"];
        if (typeof content !== "string" || content.trim().length === 0) {
          throw invalid("content must be a non-empty string.");
        }
        await chatOr404(chatId);
        // Same pipeline as the composer's send: stored as a user message, then
        // handed to the agent turn (attachment/comment/sendId slots unused here).
        const message = await invoke("chat:send", [
          chatId,
          content,
          null,
          null,
          null,
        ]);
        return json(201, message);
      },
    },

    {
      method: "GET",
      pattern: `${API_SERVER_PREFIX}/tts/status`,
      handle: async () => json(200, await ttsStatus(invoke)),
    },

    {
      method: "POST",
      pattern: `${API_SERVER_PREFIX}/tts/refresh`,
      handle: async () => {
        const catalog = (await invoke("tts:refreshCatalog", [])) as {
          ok?: unknown;
          error?: unknown;
        } | null;
        const status = await ttsStatus(invoke);
        return json(200, {
          ok: catalog?.ok === true,
          error: typeof catalog?.error === "string" ? catalog.error : null,
          models: status.models,
          voices: status.voices,
          ready: status.ready,
          reason: status.reason,
        });
      },
    },

    {
      method: "POST",
      pattern: `${API_SERVER_PREFIX}/tts/speech`,
      // Also takes ?token= (like the SSE routes): some callers cannot set an
      // Authorization header; the header stays the preferred form.
      queryToken: true,
      handle: async (request) => {
        const body = objectBody(request);
        const rawText = body["text"];
        if (typeof rawText !== "string" || rawText.trim().length === 0) {
          throw invalid("text must be a non-empty string.");
        }
        const text = rawText.trim();
        if (text.length > API_TTS_MAX_TEXT_CHARS) {
          throw invalid(
            `text must be at most ${API_TTS_MAX_TEXT_CHARS} characters (got ${text.length}).`,
          );
        }
        const rawFormat = body["format"];
        if (
          rawFormat !== undefined &&
          rawFormat !== "mp3" &&
          rawFormat !== "wav"
        ) {
          throw invalid('format must be "mp3" or "wav".');
        }
        const format = rawFormat as TtsAudioFormat | undefined;
        const rawVoice = body["voice"];
        let voice: string | undefined;
        if (rawVoice !== undefined) {
          if (typeof rawVoice !== "string") {
            throw invalid("voice must be a string.");
          }
          if (rawVoice.trim().length === 0) {
            throw invalid("voice must not be empty.");
          }
          if (rawVoice.trim().length > TTS_MAX_VOICE_LENGTH) {
            throw invalid("Voice name is too long.");
          }
          voice = rawVoice.trim();
        }
        if (splitSentences(text).length === 0) {
          throw invalid("text has nothing to speak.");
        }
        if (voice !== undefined) {
          const state = (await invoke("tts:getState", [])) as TtsState;
          const known = Array.isArray(state?.voices) ? state.voices : null;
          if (known !== null && !known.includes(voice)) {
            throw invalid(
              `voice must be one of the configured model's voices: ${known.join(", ")}.`,
            );
          }
        }
        const options: Record<string, unknown> = {};
        if (format !== undefined) options["format"] = format;
        if (voice !== undefined) options["voice"] = voice;
        const result = (await invoke("tts:synthesize", [
          text,
          options,
        ])) as TtsHttpSynthResult | null;
        if (result === null || typeof result !== "object") {
          throw new HttpError(
            502,
            API_TTS_UPSTREAM_ERROR_TYPE,
            "The speech service failed.",
          );
        }
        if (result.ok) {
          return binary(result.mime, Buffer.from(result.base64, "base64"));
        }
        if (result.reason === "not-ready") {
          throw new HttpError(409, "conflict", result.message);
        }
        if (result.reason === "too-large") {
          throw new HttpError(413, "payload_too_large", result.message);
        }
        if (result.reason === "busy") {
          throw new HttpError(429, "too_many_requests", result.message);
        }
        throw new HttpError(502, API_TTS_UPSTREAM_ERROR_TYPE, result.message);
      },
    },

    {
      method: "GET",
      pattern: `${API_SERVER_PREFIX}/events`,
      queryToken: true,
      handle: () => ({
        stream: (_req, res) => sse.subscribe(null, res),
      }),
    },

    {
      method: "GET",
      pattern: `${API_SERVER_PREFIX}/chats/:id/events`,
      queryToken: true,
      handle: async (request) => {
        const chatId = pathId(request, "id", "chat id");
        await chatOr404(chatId);
        return { stream: (_req, res) => sse.subscribe(chatId, res) };
      },
    },
  ];
}

/**
 * Replace or merge one conversation's tags and answer with its updated summary.
 * Both variants share the shape and the "top-level conversations only" rule
 * (the channel answers `null` for a task group chat).
 */
async function setTags(
  invoke: ChannelInvoker,
  request: ApiRequest,
  channel: "chats:setTags" | "chats:addTags",
  chatOr404: (chatId: number) => Promise<unknown>,
): Promise<ApiResponse> {
  const chatId = pathId(request, "id", "chat id");
  const body = objectBody(request);
  const tags = body["tags"];
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string")) {
    throw invalid("tags must be an array of strings.");
  }
  await chatOr404(chatId);
  const updated = await invoke(channel, [chatId, tags as string[]]);
  if (updated === null || updated === undefined) {
    throw new HttpError(
      409,
      "conflict",
      "Tags can only be set on a top-level conversation.",
    );
  }
  return { status: 200, body: updated };
}

function invalid(message: string): HttpError {
  return new HttpError(400, "invalid_request", message);
}

function binary(contentType: string, body: Buffer): BinaryResponse {
  return { status: 200, contentType, body };
}

/** The TTS status as the API exposes it: no base URL, no key hint, no auto-read switch. */
async function ttsStatus(
  invoke: ChannelInvoker,
): Promise<Record<string, unknown>> {
  const state = (await invoke("tts:getState", [])) as TtsState | null;
  if (state === null || typeof state !== "object" || !state.config) {
    throw new HttpError(
      502,
      API_TTS_UPSTREAM_ERROR_TYPE,
      "Read-aloud state is unavailable.",
    );
  }
  return {
    ready: state.ready === true,
    reason: state.reason,
    model: state.config.model,
    voice: state.config.voice,
    format: state.config.format,
    rate: state.config.rate,
    hasKey: state.hasKey === true,
    models: state.models,
    voices: state.voices,
    limits: {
      maxTextChars: API_TTS_MAX_TEXT_CHARS,
      maxAudioBytes: API_TTS_MAX_AUDIO_BYTES,
    },
    lastError: state.lastError,
  };
}

function objectBody(request: ApiRequest): Record<string, unknown> {
  const body = request.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw invalid("Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

/** One positive integer path parameter (`:id`). */
function pathId(request: ApiRequest, name: string, what: string): number {
  const raw = request.params[name];
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw invalid(`${what} must be a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw invalid(`${what} must be a positive integer.`);
  }
  return value;
}

function queryInteger(request: ApiRequest, name: string): number | undefined {
  const raw = request.query.get(name);
  if (raw === null || raw.length === 0) return undefined;
  if (!/^-?\d+$/.test(raw)) {
    throw invalid(`${name} must be an integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw invalid(`${name} is out of range.`);
  }
  return value;
}
