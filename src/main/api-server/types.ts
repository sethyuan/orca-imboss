import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Shapes shared by the HTTP API server's modules. Everything here is pure
 * (`node:http` types only) so the router and routes can be unit-tested without
 * opening a socket.
 */

/**
 * Calls one entry of the app's channel table (the same table Electron IPC and
 * the gRPC transport serve) with its positional arguments.
 *
 * Local mode dispatches to the in-process handlers; the remote desktop shell
 * dispatches to the existing gRPC client, so a route never knows which machine
 * owns the data folder.
 */
export type ChannelInvoker = (
  channel: string,
  args: unknown[],
) => Promise<unknown>;

/** A request as a route handler sees it (body already parsed and size-capped). */
export interface ApiRequest {
  method: string;
  /** Whole request path, e.g. `/api/v1/chats/12`. */
  path: string;
  /** Captured `:name` path segments. */
  params: Record<string, string>;
  query: URLSearchParams;
  /** Parsed JSON body (`{}` when the request carried none). */
  body: unknown;
}

/** A plain JSON answer. */
export interface JsonResponse {
  status: number;
  body: unknown;
}

/** A response the handler writes itself (the SSE stream). */
export interface StreamResponse {
  stream: (req: IncomingMessage, res: ServerResponse) => void;
}

/** A raw-body answer (synthesised audio); `contentType` is the media type as is. */
export interface BinaryResponse {
  status: number;
  contentType: string;
  body: Buffer;
  headers?: Record<string, string>;
}

export type ApiResponse = JsonResponse | StreamResponse | BinaryResponse;

export type RouteHandler = (
  request: ApiRequest,
) => ApiResponse | Promise<ApiResponse>;

export interface RouteDefinition {
  /** Upper-case HTTP method. */
  method: string;
  /** Path pattern with `:name` captures, e.g. `/api/v1/chats/:id/tags`. */
  pattern: string;
  /** Accept `?token=` as the credential (SSE only: EventSource sends no headers). */
  queryToken?: boolean;
  handle: RouteHandler;
}

/**
 * A failure with an HTTP status. Handlers throw these; anything else thrown is
 * reported as a 400 with its message, mirroring the gRPC surface where the
 * channel handlers' readable `Error` messages are what the client shows.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly type: string;

  constructor(status: number, type: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.type = type;
  }
}

export function isStreamResponse(value: ApiResponse): value is StreamResponse {
  return typeof (value as StreamResponse).stream === "function";
}

export function isBinaryResponse(value: ApiResponse): value is BinaryResponse {
  return Buffer.isBuffer((value as BinaryResponse).body);
}
