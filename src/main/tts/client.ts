import {
  TTS_CHUNK_MAX_BYTES,
  TTS_SENTENCE_TIMEOUT_MS,
} from "@shared/constants/tts";
import type {
  TtsAudioFormat,
  TtsCatalog,
  TtsConfig,
  TtsModelInfo,
} from "@shared/types";

/**
 * OpenAI-compatible speech client (`POST {baseUrl}/audio/speech`,
 * `GET {baseUrl}/models`, `GET {baseUrl}/audio/voices?model=`).
 *
 * Uses the global `fetch`, so the outbound HTTP proxy configured for model
 * traffic applies here too. `speed` is deliberately **not** sent: the speaking
 * rate is applied at playback time in the renderer (oMLX ignores `speed`, and
 * sending both would double-apply on servers that honour it).
 */

export type TtsErrorKind = "auth" | "config" | "transient" | "bad-response";

export class TtsError extends Error {
  readonly kind: TtsErrorKind;
  readonly status: number | null;

  constructor(
    kind: TtsErrorKind,
    message: string,
    status: number | null = null,
  ) {
    super(message);
    this.name = "TtsError";
    this.kind = kind;
    this.status = status;
  }
}

export interface SynthResult {
  bytes: Buffer;
  mime: string;
  /** The format actually accepted by the server (may differ after a wav fallback). */
  format: TtsAudioFormat;
}

export interface SynthOptions {
  signal?: AbortSignal;
  config: TtsConfig;
  key: string | null;
}

interface SpeechEndpoints {
  speech: string;
  models: string;
  voices: (model: string) => string;
}

const MAX_ERROR_DETAIL = 300;
const MODELS_TIMEOUT_MS = 15_000;
const VOICES_TIMEOUT_MS = 15_000;

function endpoints(baseUrl: string): SpeechEndpoints {
  const base = baseUrl.trim().replace(/\/+$/, "");
  return {
    speech: `${base}/audio/speech`,
    models: `${base}/models`,
    voices: (model) =>
      `${base}/audio/voices?model=${encodeURIComponent(model)}`,
  };
}

function authHeaders(key: string | null): Record<string, string> {
  // An empty key is legitimate: unauthenticated local servers/gateways.
  return key !== null && key.length > 0
    ? { authorization: `Bearer ${key}` }
    : {};
}

/**
 * Synthesise one sentence. On a 4xx that looks like a rejected
 * `response_format` (mp3 unsupported), retry once as `wav` and report which
 * format worked so the caller can remember it.
 */
export async function synthesizeSentence(
  text: string,
  options: SynthOptions,
): Promise<SynthResult> {
  const { config, key, signal } = options;
  try {
    return await requestSpeech(text, config, key, config.format, signal);
  } catch (err) {
    if (
      err instanceof TtsError &&
      err.kind === "config" &&
      config.format === "mp3" &&
      /response_format|format/i.test(err.message)
    ) {
      const retried = await requestSpeech(text, config, key, "wav", signal);
      return { ...retried, format: "wav" };
    }
    throw err;
  }
}

async function requestSpeech(
  text: string,
  config: TtsConfig,
  key: string | null,
  format: TtsAudioFormat,
  signal: AbortSignal | undefined,
): Promise<SynthResult> {
  const url = endpoints(config.baseUrl).speech;
  const payload: Record<string, unknown> = {
    model: config.model,
    input: text,
    response_format: format,
  };
  if (config.voice.length > 0) payload["voice"] = config.voice;

  const timeout = AbortSignal.timeout(TTS_SENTENCE_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders(key) },
      body: JSON.stringify(payload),
      signal: combined,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    if (timeout.aborted) {
      throw new TtsError("transient", "The speech service timed out.");
    }
    throw new TtsError("transient", "Could not reach the speech service.");
  }
  if (!res.ok) throw await toHttpError(res, key);

  const mime = normalizeAudioMime(res.headers.get("content-type"), format);
  if (mime === null) {
    throw new TtsError(
      "bad-response",
      "The speech service did not return audio.",
      res.status,
    );
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new TtsError("transient", "The audio response was interrupted.");
  }
  if (bytes.length === 0) {
    throw new TtsError("bad-response", "The speech service returned no audio.");
  }
  if (bytes.length > TTS_CHUNK_MAX_BYTES) {
    throw new TtsError(
      "bad-response",
      "The speech service returned an oversized audio payload.",
    );
  }
  return { bytes, mime, format };
}

export interface ListResult<T> {
  ok: boolean;
  value: T | null;
  error: string | null;
}

/** `GET {baseUrl}/models` → model ids (oMLX also reports `model_type`). */
export async function fetchModels(
  config: TtsConfig,
  key: string | null,
): Promise<ListResult<TtsModelInfo[]>> {
  const timeout = AbortSignal.timeout(MODELS_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(endpoints(config.baseUrl).models, {
      method: "GET",
      headers: { accept: "application/json", ...authHeaders(key) },
      signal: timeout,
    });
  } catch {
    return {
      ok: false,
      value: null,
      error: timeout.aborted
        ? "The speech service timed out."
        : "Could not reach the speech service.",
    };
  }
  if (!res.ok) {
    const error = await toHttpError(res, key);
    return { ok: false, value: null, error: error.message };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return {
      ok: false,
      value: null,
      error: "The speech service returned a non-JSON model list.",
    };
  }
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) {
    return {
      ok: false,
      value: null,
      error: "The speech service returned no model list.",
    };
  }
  const models: TtsModelInfo[] = [];
  for (const item of data) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const id = record["id"];
    if (typeof id !== "string" || id.length === 0) continue;
    const typeRaw = record["model_type"] ?? record["type"];
    models.push({
      id,
      type: typeof typeRaw === "string" && typeRaw.length > 0 ? typeRaw : null,
    });
  }
  return { ok: true, value: models, error: null };
}

/**
 * `GET {baseUrl}/audio/voices?model=<id>`. A server without that endpoint
 * (400/404/405/422) is not an error: `value` is `null`, meaning "no list —
 * type the voice by hand".
 */
export async function fetchVoices(
  config: TtsConfig,
  key: string | null,
): Promise<ListResult<string[] | null>> {
  if (config.model.length === 0) {
    return { ok: true, value: null, error: null };
  }
  const timeout = AbortSignal.timeout(VOICES_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(endpoints(config.baseUrl).voices(config.model), {
      method: "GET",
      headers: { accept: "application/json", ...authHeaders(key) },
      signal: timeout,
    });
  } catch {
    return {
      ok: false,
      value: null,
      error: timeout.aborted
        ? "The speech service timed out."
        : "Could not reach the speech service.",
    };
  }
  if (
    res.status === 400 ||
    res.status === 404 ||
    res.status === 405 ||
    res.status === 422
  ) {
    return { ok: true, value: null, error: null };
  }
  if (!res.ok) {
    const error = await toHttpError(res, key);
    return { ok: false, value: null, error: error.message };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: true, value: null, error: null };
  }
  const raw = (body as { voices?: unknown } | null)?.voices;
  if (!Array.isArray(raw)) return { ok: true, value: null, error: null };
  const voices = raw.filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  return { ok: true, value: voices.length > 0 ? voices : null, error: null };
}

/** Both catalog probes in one call (`refreshCatalog`). */
export async function probeCatalog(
  config: TtsConfig,
  key: string | null,
): Promise<TtsCatalog> {
  const models = await fetchModels(config, key);
  const voices = models.ok
    ? await fetchVoices(config, key)
    : { ok: false, value: null, error: null };
  return {
    ok: models.ok && voices.ok,
    error: models.error ?? voices.error,
    models: models.ok ? models.value : null,
    voices: voices.ok ? voices.value : null,
  };
}

const AUDIO_MIMES: Record<string, string> = {
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/ogg": "audio/ogg",
  "audio/opus": "audio/ogg",
  "audio/flac": "audio/flac",
  "audio/mp4": "audio/mp4",
};

/** Whitelist the response's media type; `null` when it is not audio we can play. */
export function normalizeAudioMime(
  contentType: string | null,
  requested: TtsAudioFormat,
): string | null {
  const raw = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (raw.length === 0 || raw === "application/octet-stream") {
    return requested === "wav" ? "audio/wav" : "audio/mpeg";
  }
  return AUDIO_MIMES[raw] ?? null;
}

async function toHttpError(
  res: Response,
  key: string | null,
): Promise<TtsError> {
  const raw = await res
    .text()
    .then((text) => text.slice(0, 2000))
    .catch(() => "");
  const detail = sanitizeDetail(extractErrorMessage(raw), key);
  const message = `Request failed (HTTP ${res.status})${detail.length > 0 ? `: ${detail}` : ""}`;
  if (res.status === 401 || res.status === 403) {
    return new TtsError("auth", message, res.status);
  }
  if (res.status === 429 || res.status >= 500) {
    // oMLX reports an unsupported voice as 500; that is a configuration
    // mistake, not a transient outage, so it must not trigger the cooldown.
    if (/speaker|voice|not supported|requires/i.test(detail)) {
      return new TtsError("config", message, res.status);
    }
    return new TtsError("transient", message, res.status);
  }
  return new TtsError("config", message, res.status);
}

function extractErrorMessage(raw: string): string {
  if (raw.trim().length === 0) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const error = record["error"];
      if (typeof error === "object" && error !== null) {
        const message = (error as Record<string, unknown>)["message"];
        if (typeof message === "string") return message;
      }
      if (typeof error === "string") return error;
      const message = record["message"] ?? record["detail"];
      if (typeof message === "string") return message;
    }
  } catch {
    // Not JSON — fall through to the raw body.
  }
  return raw;
}

/** Single-line, capped and key-free detail text safe to show the boss. */
export function sanitizeDetail(text: string, key: string | null): string {
  let cleaned = text.replace(/\s+/g, " ").trim();
  if (key !== null && key.length > 0) {
    cleaned = cleaned.split(key).join("***");
  }
  return cleaned.slice(0, MAX_ERROR_DETAIL);
}
