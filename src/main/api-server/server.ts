import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  API_SERVER_API_VERSION,
  API_SERVER_MAX_BODY_BYTES,
  API_SERVER_MAX_CONCURRENT_CALLS,
} from "@shared/constants/api-server";
import { bearerToken, tokenMatches } from "./auth";
import { splitApiListen } from "./config";
import { createSseHub } from "./events";
import { isKnownMethod, matchRoute } from "./router";
import { createRoutes } from "./routes";
import {
  HttpError,
  isBinaryResponse,
  isStreamResponse,
  type ApiRequest,
  type ChannelInvoker,
} from "./types";

/**
 * The local HTTP API listener: authentication, CORS, the body cap, the request
 * log, and the dispatch into `routes.ts`.
 *
 * Plain `node:http` on purpose — the surface is a dozen JSON endpoints and one
 * SSE stream, and a framework dependency would have to be reviewed for the
 * packaged backend (`scripts/build-remote-backend.ts`) to gain nothing.
 */

export interface ApiServerOptions {
  /** `host:port` to bind (the caller already validated it). */
  listen: string;
  /** Bearer token every request must present (never empty). */
  token: string;
  invoke: ChannelInvoker;
  appVersion: string;
  apiVersion?: number;
}

export interface ApiServerHandle {
  /** Address actually bound (`host:port`, with the real port for `:0`). */
  address: string;
  port: number;
  close(): Promise<void>;
}

type HeaderValue = string | string[] | undefined;

/** Methods whose request may carry a JSON body. */
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

export async function startApiServer(
  options: ApiServerOptions,
): Promise<ApiServerHandle> {
  const apiVersion = options.apiVersion ?? API_SERVER_API_VERSION;
  const sse = createSseHub({ invoke: options.invoke, apiVersion });
  const routes = createRoutes({
    invoke: options.invoke,
    appVersion: options.appVersion,
    apiVersion,
    sse,
  });

  const boundHost = options.listen.slice(0, options.listen.lastIndexOf(":"));
  // A tunnel/browser page on another machine needs its own origin echoed; a
  // loopback listener only ever answers loopback pages (the token is the guard
  // either way — CORS is not what protects the API).
  const echoAnyOrigin = !isLoopbackHost(boundHost);
  let inFlight = 0;

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      // `handle` already reports everything it can; this is the last resort so a
      // socket is never left hanging on an unexpected throw.
      logRequest(req.method ?? "?", req.url ?? "", 500, Date.now());
      console.error(
        "[api] unhandled request failure:",
        error instanceof Error ? error.message : error,
      );
      fail(res, 500, "internal", "Internal error.");
    });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 30_000;

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const startedAt = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    let pathname = "/";
    let status = 500;
    try {
      const url = parseUrl(req.url);
      pathname = url.pathname;
      const origin = headerValue(req.headers.origin);
      const cors = corsHeaders(origin, echoAnyOrigin);

      if (method === "OPTIONS") {
        // Preflight carries no credentials by design; answer before auth.
        res.writeHead(204, cors);
        res.end();
        status = 204;
        return;
      }
      if (!isKnownMethod(method)) {
        throw new HttpError(
          405,
          "method_not_allowed",
          `Method ${method} is not supported.`,
        );
      }

      const match = matchRoute(routes, method, pathname);
      if (match === null) {
        throw new HttpError(404, "not_found", `No route for ${pathname}.`);
      }
      const route = match.route;

      const presented =
        bearerToken(req.headers.authorization) ??
        (route.queryToken ? url.searchParams.get("token") : null);
      if (!tokenMatches(presented, options.token)) {
        res.setHeader("www-authenticate", "Bearer");
        throw new HttpError(
          401,
          "unauthorized",
          "Invalid or missing bearer token.",
        );
      }

      if (inFlight >= API_SERVER_MAX_CONCURRENT_CALLS) {
        throw new HttpError(
          429,
          "too_many_requests",
          "Too many concurrent requests.",
        );
      }

      const body = BODY_METHODS.has(method)
        ? await readJsonBody(req)
        : undefined;
      const request: ApiRequest = {
        method,
        path: pathname,
        params: match.params,
        query: url.searchParams,
        body: body ?? {},
      };

      inFlight += 1;
      let response;
      try {
        response = await route.handle(request);
      } finally {
        inFlight = Math.max(0, inFlight - 1);
      }

      if (isStreamResponse(response)) {
        // The handler owns the socket from here (the SSE hub writes headers).
        if (!res.headersSent) {
          for (const [name, value] of Object.entries(cors)) {
            res.setHeader(name, value);
          }
        }
        response.stream(req, res);
        status = 200;
        logRequest(method, pathname, status, startedAt);
        return;
      }

      status = response.status;
      if (isBinaryResponse(response)) {
        res.writeHead(status, {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...cors,
          "content-type": response.contentType,
          "content-length": String(response.body.length),
          ...(response.headers ?? {}),
        });
        res.end(response.body);
      } else {
        sendJson(res, status, response.body, cors);
      }
      logRequest(method, pathname, status, startedAt);
    } catch (error) {
      const failure = toHttpError(error);
      status = failure.status;
      if (!res.headersSent) {
        const origin = headerValue(req.headers.origin);
        // No `Connection: close` on a rejected oversized body: the peer is
        // usually still writing, and closing the socket under it turns a clean
        // 413 into a network error on the client. The request keeps draining
        // (discarded, see `readJsonBody`) and `server.requestTimeout` reaps a
        // client that never stops.
        sendJson(
          res,
          failure.status,
          { error: { type: failure.type, message: failure.message } },
          corsHeaders(origin, echoAnyOrigin),
        );
      } else {
        res.end();
      }
      logRequest(method, pathname, status, startedAt);
    }
  }

  const port = await listen(server, splitApiListen(options.listen));
  const address = formatAddress(server, options.listen, port);
  console.log(`[api] HTTP API listening on ${address} (api v${apiVersion})`);

  return {
    address,
    port,
    async close(): Promise<void> {
      sse.dispose();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    },
  };
}

/** `server.listen` as a promise that resolves with the real port. */
function listen(
  server: Server,
  target: { host: string; port: number },
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.removeListener("error", onError);
      const bound = server.address();
      resolve(typeof bound === "object" && bound !== null ? bound.port : 0);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    // An options object, never the string: Node reads a string target as a
    // pipe/socket path rather than `host:port`.
    server.listen({ host: target.host, port: target.port });
  });
}

/** `host:port` for the real bound socket (`:0` resolves to the chosen port). */
function formatAddress(
  server: Server,
  configured: string,
  port: number,
): string {
  const bound = server.address();
  const host =
    typeof bound === "object" && bound !== null
      ? bound.address
      : splitApiListen(configured).host;
  const realPort =
    typeof bound === "object" && bound !== null ? bound.port : port;
  const shown = host.startsWith("::ffff:")
    ? host.slice("::ffff:".length)
    : host;
  return shown.includes(":")
    ? `[${shown}]:${realPort}`
    : `${shown}:${realPort}`;
}

function parseUrl(raw: string | undefined): URL {
  const target = typeof raw === "string" && raw.length > 0 ? raw : "/";
  try {
    return new URL(target, "http://127.0.0.1");
  } catch {
    throw new HttpError(400, "invalid_request", "Malformed request target.");
  }
}

function headerValue(value: HeaderValue): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first : undefined;
}

function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return bare === "localhost" || bare === "127.0.0.1" || bare === "::1";
}

/**
 * True for an `Origin` whose host is this machine's loopback on any port — the
 * mini-app iframe's origin (`http://127.0.0.1:5173`) and a local script's page.
 */
function isLoopbackOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return isLoopbackHost(url.hostname);
}

function corsHeaders(
  origin: string | undefined,
  echoAnyOrigin: boolean,
): Record<string, string> {
  const vary = { vary: "Origin" };
  if (origin === undefined || origin.length === 0) return vary;
  if (!echoAnyOrigin && !isLoopbackOrigin(origin)) return vary;
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type",
    "access-control-max-age": "600",
    ...vary,
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string>,
): void {
  let payload: string;
  try {
    payload = JSON.stringify(body ?? null);
  } catch {
    status = 500;
    payload = JSON.stringify({
      error: { type: "internal", message: "Response is not serializable." },
    });
  }
  const text = Buffer.from(payload, "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(text.length),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

function fail(
  res: ServerResponse,
  status: number,
  type: string,
  message: string,
): void {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      // Socket already gone.
    }
    return;
  }
  try {
    sendJson(res, status, { error: { type, message } }, {});
  } catch {
    // Nothing left to answer on.
  }
}

function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  // A channel handler reports user-facing problems by throwing an Error with a
  // readable message (the gRPC surface shows it verbatim too). The status is
  // deliberately uniform: 400 for anything a caller supplied wrong.
  return new HttpError(400, "invalid_request", message);
}

/** Collect a JSON body with a hard size cap; `undefined` for an empty body. */
function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const encoding = headerValue(req.headers["content-encoding"]);
    if (encoding !== undefined && encoding.toLowerCase() !== "identity") {
      reject(
        new HttpError(
          415,
          "unsupported_media_type",
          "Send the body uncompressed (no Content-Encoding).",
        ),
      );
      req.resume();
      return;
    }
    const declared = Number(headerValue(req.headers["content-length"]) ?? "");
    if (Number.isFinite(declared) && declared > API_SERVER_MAX_BODY_BYTES) {
      reject(new HttpError(413, "payload_too_large", TOO_LARGE));
      req.resume();
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > API_SERVER_MAX_BODY_BYTES) {
        cleanup();
        reject(new HttpError(413, "payload_too_large", TOO_LARGE));
        req.resume();
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      cleanup();
      if (total === 0) {
        resolve(undefined);
        return;
      }
      const contentType = (
        headerValue(req.headers["content-type"]) ?? ""
      ).toLowerCase();
      if (!contentType.startsWith("application/json")) {
        reject(
          new HttpError(
            415,
            "unsupported_media_type",
            `Content-Type must be application/json (got ${JSON.stringify(
              headerValue(req.headers["content-type"]) ?? "",
            )}).`,
          ),
        );
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(
          new HttpError(400, "invalid_request", "Body is not valid JSON."),
        );
      }
    };
    const cleanup = (): void => {
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onAborted = (): void => {
      cleanup();
      reject(new HttpError(400, "invalid_request", "Request was aborted."));
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

const TOO_LARGE = `Request body is larger than ${API_SERVER_MAX_BODY_BYTES} bytes.`;

function logRequest(
  method: string,
  path: string,
  status: number,
  startedAt: number,
): void {
  console.log(
    `[api] ${method} ${path} status=${status} ${Date.now() - startedAt}ms`,
  );
}
