import {
  READER_SCHEME,
  type ReaderResourceResult,
} from "@shared/attachment-reader";
import { protocol } from "electron";
import { parseReaderRequest, resolveReaderResource } from "./attachment-reader";

/**
 * `imb-reader:` scheme: serves one HTML document view and its sibling
 * resources to the reader's sandboxed iframe.
 *
 * Trust model (mirrors the `imb-file:` handler):
 * - The URL carries a random token, never a filesystem path. A token is minted
 *   only by `readAttachmentDocument` for a document main already resolved from
 *   a stored record / draft, and names one directory.
 * - Not granted: `bypassCSP` (documents carry their own CSP header),
 *   `allowServiceWorkers`, `corsEnabled` without CORS headers (we answer
 *   `access-control-allow-origin: *` so a sandboxed opaque-origin document can
 *   `fetch()` its own sibling JSON/modules), `standard`/`secure` so relative
 *   URLs resolve and the frame is a secure context. The scheme is a distinct
 *   origin from the app's `file://` page, so it can never reach
 *   `window.imb` or the app DOM — and the iframe additionally runs with
 *   `sandbox` (no `allow-same-origin`), giving it an opaque origin.
 */
export function registerReaderScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: READER_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        stream: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
}

/** Local mode: resolve tokens in this process. */
export function registerReaderProtocolHandler(): void {
  protocol.handle(READER_SCHEME, (request) => {
    const parsed = parseReaderRequest(request.url);
    if (parsed === null) return new Response(null, { status: 400 });
    return readerResourceResponse(
      resolveReaderResource(parsed.token, parsed.relPath),
    );
  });
}

/** Pulls one resource of a document view from the remote backend. */
export type RemoteReaderResourceFetcher = (
  token: string,
  relPath: string,
) => Promise<unknown>;

/**
 * Remote shell: the document lives on the backend, so each resource request is
 * forwarded over the gRPC channel table (`files:readerResource`) and rebuilt as
 * a `Response` here in the shell process. The URL shape, the sandbox and the
 * page CSP are identical to local mode.
 */
export function registerRemoteReaderProtocolHandler(
  fetchResource: RemoteReaderResourceFetcher,
): void {
  protocol.handle(READER_SCHEME, async (request) => {
    const parsed = parseReaderRequest(request.url);
    if (parsed === null) return new Response(null, { status: 400 });
    try {
      const result = await fetchResource(parsed.token, parsed.relPath);
      if (!isReaderResourceResult(result)) {
        return new Response(null, { status: 502 });
      }
      return readerResourceResponse(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[imb-reader] remote resource failed: ${message}`);
      return new Response(null, { status: 502 });
    }
  });
}

function isReaderResourceResult(value: unknown): value is ReaderResourceResult {
  if (typeof value !== "object" || value === null) return false;
  const record = value as {
    status?: unknown;
    contentType?: unknown;
    base64?: unknown;
  };
  if (
    record.status === "missing" ||
    record.status === "forbidden" ||
    record.status === "too-large"
  ) {
    return true;
  }
  return (
    record.status === "ok" &&
    typeof record.contentType === "string" &&
    typeof record.base64 === "string"
  );
}

function readerResourceResponse(result: ReaderResourceResult): Response {
  if (result.status !== "ok") {
    const status =
      result.status === "missing"
        ? 404
        : result.status === "forbidden"
          ? 403
          : 413;
    return new Response(null, { status });
  }
  const headers: Record<string, string> = {
    "content-type": result.contentType,
    "access-control-allow-origin": "*",
  };
  if (result.csp !== undefined) {
    headers["content-security-policy"] = result.csp;
  }
  return new Response(new Uint8Array(Buffer.from(result.base64, "base64")), {
    headers,
  });
}
