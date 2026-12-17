import type { ServerResponse } from "node:http";
import {
  API_SERVER_MAX_SSE_CONNECTIONS,
  API_SERVER_SSE_HEARTBEAT_MS,
  API_SERVER_SSE_QUEUE_LIMIT,
} from "@shared/constants/api-server";
import { addEventSink } from "../rpc/broadcast";
import { HttpError, type ChannelInvoker } from "./types";

/**
 * Server-Sent Events for the HTTP API: the streaming half of the surface.
 *
 * Events are the same ones the app's own renderer receives (`sendToRenderer`),
 * re-labelled for an API client:
 *
 * | broadcast channel      | SSE event         | payload                           |
 * | ---------------------- | ----------------- | --------------------------------- |
 * | `messages:changed`     | `message`         | the stored `Message`              |
 * | `messages:changed` (deleted) | `message.deleted` | `{ chatId, messageId }`      |
 * | `chats:changed`        | `chat.changed`    | `{ chatId, summary }`             |
 * | `chats:deleted`        | `chat.deleted`    | `{ chatIds }`                     |
 * | `chats:unreadChanged`  | `chat.unread`     | `{ chatId, unread }`              |
 *
 * The broadcast payloads carry ids only (`MessageChangedPayload.messageId`), so
 * the hub reads the row back through `messages:get` (and `chats:summary` for a
 * chat change) — both only while at least one SSE client is connected.
 *
 * There is no replay: a reconnecting client refetches with
 * `GET /api/v1/chats/{id}/messages?after=<last id>`. The one exception is a
 * client that could not keep up with its own socket — it is told to resync
 * explicitly rather than silently handed an incomplete stream.
 */

interface SseClient {
  /** `null` = every conversation. */
  readonly chatId: number | null;
  readonly res: ServerResponse;
  readonly queue: string[];
  flushing: boolean;
  closed: boolean;
}

export interface SseHub {
  /** Take over `res` as an SSE stream; throws 429 when at the connection cap. */
  subscribe(chatId: number | null, res: ServerResponse): void;
  /** Number of open streams (tests / logging). */
  readonly count: number;
  /** Detach from the event broadcast; the hub must not be used afterwards. */
  dispose(): void;
}

export interface SseHubOptions {
  invoke: ChannelInvoker;
  apiVersion: number;
}

/** Ceiling on events waiting for their DB round-trip; beyond it clients resync. */
const MAX_PENDING_EVENTS = 256;

export function createSseHub(options: SseHubOptions): SseHub {
  const clients = new Set<SseClient>();
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  /** Serializes the async re-reads so `message` events stay in append order. */
  let chain: Promise<void> = Promise.resolve();
  let pending = 0;

  function frame(event: string, data: unknown): string {
    try {
      return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    } catch {
      // An unserializable payload is a bug upstream, not a reason to kill the
      // stream: skip the frame (the client can always refetch).
      return "";
    }
  }

  function enqueue(client: SseClient, text: string): void {
    if (client.closed || text.length === 0) return;
    if (client.queue.length >= API_SERVER_SSE_QUEUE_LIMIT) {
      // A stalled client: an incomplete stream would be worse than asking it to
      // refetch, so the backlog is dropped and replaced by a resync marker.
      client.queue.length = 0;
      client.queue.push(frame("resync", { reason: "overflow" }));
      return;
    }
    client.queue.push(text);
    flush(client);
  }

  function flush(client: SseClient): void {
    if (client.flushing || client.closed) return;
    client.flushing = true;
    while (client.queue.length > 0) {
      const text = client.queue.shift() as string;
      let ok = true;
      try {
        ok = client.res.write(text);
      } catch {
        closeClient(client);
        return;
      }
      if (!ok) {
        // Wait for the socket, then continue where we left off.
        client.res.once("drain", () => {
          client.flushing = false;
          flush(client);
        });
        return;
      }
    }
    client.flushing = false;
  }

  function closeClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    if (clients.size === 0) stopHeartbeat();
    try {
      if (!client.res.writableEnded) client.res.end();
    } catch {
      // The socket was already gone.
    }
  }

  function startHeartbeat(): void {
    if (heartbeat !== null) return;
    heartbeat = setInterval(() => {
      for (const client of clients) enqueue(client, ": ping\n\n");
    }, API_SERVER_SSE_HEARTBEAT_MS);
    // The heartbeat must never hold the process open on its own.
    heartbeat.unref?.();
  }

  function stopHeartbeat(): void {
    if (heartbeat === null) return;
    clearInterval(heartbeat);
    heartbeat = null;
  }

  /** Send `data` to every client watching one of `chatIds` (`null` = all). */
  function deliver(
    event: string,
    data: unknown,
    chatIds: number[] | null,
  ): void {
    if (clients.size === 0) return;
    const text = frame(event, data);
    for (const client of clients) {
      if (
        chatIds !== null &&
        client.chatId !== null &&
        !chatIds.includes(client.chatId)
      ) {
        continue;
      }
      enqueue(client, text);
    }
  }

  function tellEveryoneToResync(reason: string): void {
    const text = frame("resync", { reason });
    for (const client of clients) {
      client.queue.length = 0;
      client.queue.push(text);
      flush(client);
    }
  }

  function readNumber(payload: unknown, key: string): number | null {
    if (typeof payload !== "object" || payload === null) return null;
    const value = (payload as Record<string, unknown>)[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function schedule(work: () => Promise<void>): void {
    if (pending >= MAX_PENDING_EVENTS) {
      // The read-back fell behind a flood: everyone refetches instead.
      tellEveryoneToResync("overflow");
      return;
    }
    pending += 1;
    chain = chain
      .then(work)
      .catch((error: unknown) => {
        console.error(
          "[api] event read-back failed:",
          error instanceof Error ? error.message : error,
        );
      })
      .finally(() => {
        pending -= 1;
      });
  }

  async function emitMessage(messageId: number, chatId: number): Promise<void> {
    const message = await options.invoke("messages:get", [messageId]);
    if (message === null || message === undefined) return;
    deliver("message", message, [chatId]);
  }

  async function emitChatChanged(chatId: number): Promise<void> {
    const summary = await options.invoke("chats:summary", [chatId]);
    deliver("chat.changed", { chatId, summary: summary ?? null }, [chatId]);
  }

  function onBroadcast(channel: string, payload: unknown): void {
    if (disposed) return;
    switch (channel) {
      case "messages:changed": {
        const chatId = readNumber(payload, "chatId");
        if (chatId === null) return;
        const messageId = readNumber(payload, "messageId");
        const deleted =
          typeof payload === "object" &&
          payload !== null &&
          (payload as Record<string, unknown>)["deleted"] === true;
        if (deleted) {
          deliver("message.deleted", { chatId, messageId }, [chatId]);
          return;
        }
        if (messageId === null || clients.size === 0) return;
        schedule(() => emitMessage(messageId, chatId));
        return;
      }
      case "chats:changed": {
        const chatId = readNumber(payload, "chatId");
        if (chatId === null || clients.size === 0) return;
        schedule(() => emitChatChanged(chatId));
        return;
      }
      case "chats:deleted": {
        const raw =
          typeof payload === "object" && payload !== null
            ? (payload as Record<string, unknown>)["chatIds"]
            : undefined;
        const chatIds = Array.isArray(raw)
          ? raw.filter((id): id is number => typeof id === "number")
          : [];
        if (chatIds.length === 0) return;
        deliver("chat.deleted", { chatIds }, chatIds);
        return;
      }
      case "chats:unreadChanged": {
        const chatId = readNumber(payload, "chatId");
        const unread = readNumber(payload, "unread");
        if (chatId === null || unread === null) return;
        deliver("chat.unread", { chatId, unread }, [chatId]);
        return;
      }
      default:
        return;
    }
  }

  const detachSink = addEventSink(onBroadcast);

  return {
    subscribe(chatId, res) {
      if (disposed) {
        throw new HttpError(503, "unavailable", "The API server is stopping.");
      }
      if (clients.size >= API_SERVER_MAX_SSE_CONNECTIONS) {
        throw new HttpError(
          429,
          "too_many_requests",
          `At most ${API_SERVER_MAX_SSE_CONNECTIONS} event streams may be open at once.`,
        );
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        // Tells a reverse proxy not to buffer the stream (harmless locally).
        "x-accel-buffering": "no",
      });

      const client: SseClient = {
        chatId,
        res,
        queue: [],
        flushing: false,
        closed: false,
      };
      clients.add(client);
      startHeartbeat();

      // Only the *response* events: an `IncomingMessage` reports `close` as soon
      // as the request itself was read, which for a GET is right now.
      res.on("close", () => closeClient(client));
      res.on("error", () => closeClient(client));

      enqueue(
        client,
        frame("ready", {
          serverTime: Date.now(),
          apiVersion: options.apiVersion,
        }),
      );
    },

    get count(): number {
      return clients.size;
    },

    dispose() {
      disposed = true;
      detachSink();
      for (const client of [...clients]) closeClient(client);
      stopHeartbeat();
    },
  };
}
