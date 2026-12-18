/**
 * Limits and defaults of the local HTTP API server (`src/main/api-server`).
 *
 * Shared because the Settings card shows the defaults and the renderer's
 * mini-app bridge parses the fragment the API hands to a mini app.
 */

/** Default bind address: loopback only, next to the gRPC backend's 47810. */
export const API_SERVER_DEFAULT_LISTEN = "127.0.0.1:47811";

/** Path prefix of every endpoint. */
export const API_SERVER_PREFIX = "/api/v1";

/** Version reported by `GET /api/v1/info` (the shape, not the app version). */
export const API_SERVER_API_VERSION = 1;

/** Minimum accepted token length (mirrors the headless backend's rule). */
export const API_SERVER_MIN_TOKEN_LENGTH = 16;

/** Request body cap: a chat message is text only here. */
export const API_SERVER_MAX_BODY_BYTES = 1024 * 1024;

/** Channel calls in flight at once; a runaway client cannot starve the app. */
export const API_SERVER_MAX_CONCURRENT_CALLS = 8;

/** Long-lived SSE responses accepted at once. */
export const API_SERVER_MAX_SSE_CONNECTIONS = 8;

/** Frames queued per SSE connection before the client is told to resync. */
export const API_SERVER_SSE_QUEUE_LIMIT = 200;

/** Comment-frame interval that keeps idle SSE connections from timing out. */
export const API_SERVER_SSE_HEARTBEAT_MS = 15_000;

/**
 * Keys the host injects into a mini app's entry URL **fragment** (`location.hash`):
 * the API origin and the bearer token. A fragment never reaches the mini app's own
 * server, so this is how a mini app learns where to call the API from.
 */
export const API_SERVER_FRAGMENT_ORIGIN_KEY = "imb-api";
export const API_SERVER_FRAGMENT_TOKEN_KEY = "imb-token";

/** Longest `text` the HTTP TTS endpoint synthesises (400 above; never truncated silently). */
export const API_TTS_MAX_TEXT_CHARS = 4000;

/** Largest audio payload one HTTP TTS response may carry (413 above). */
export const API_TTS_MAX_AUDIO_BYTES = 8 * 1024 * 1024;

/** Concurrent HTTP TTS syntheses; extra requests are told to retry (429). */
export const API_TTS_MAX_CONCURRENT_SYNTHESIS = 2;

/** Remote deadline for the `tts:synthesize` channel (covers a 4000-character request). */
export const API_TTS_CHANNEL_TIMEOUT_MS = 600_000;

/** Error `type` for a failed upstream speech service. */
export const API_TTS_UPSTREAM_ERROR_TYPE = "tts_upstream_error";
