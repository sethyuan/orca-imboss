/** One message kind that may be read aloud. */
export type TtsSpeakKind = "report" | "ask" | "text";

export type TtsAudioFormat = "mp3" | "wav";

/** Stored in the `app.tts.config` setting as JSON (defaults: see `shared/constants/tts.ts`). */
export interface TtsConfig {
  enabled: boolean;
  /** OpenAI-compatible service root including `/v1` (e.g. `http://127.0.0.1:9212/v1`); empty = not configured. */
  baseUrl: string;
  /** Request `model`; empty = not configured. */
  model: string;
  /**
   * Default voice name used by employees without a voice of their own (and by
   * preview / HTTP API synthesis); empty = the server's default voice.
   */
  voice: string;
  /** Playback rate only (applied in the renderer, never sent to the server). */
  rate: number;
  /** Which kinds are read automatically (default: report, ask, text). */
  kinds: TtsSpeakKind[];
  /** Automatic reading truncates to this many characters (whole sentences). */
  maxChars: number;
  /** Requested `response_format`; falls back to `wav` (and is remembered) when the server rejects it. */
  format: TtsAudioFormat;
  /** The one-time confirmation modal was acknowledged. */
  privacyAcknowledged: boolean;
}

export type TtsConfigPatch = Partial<TtsConfig>;

/**
 * Whether the configuration can synthesise at all — independent of the
 * "read aloud automatically" switch (manual reading works while it is off):
 * - `incomplete`: URL / model missing (a voice that is unusable for a known
 *   list is checked per utterance instead, since voice is per employee).
 * - `auth-failed`: the last request was rejected with 401/403.
 * - `ok`: configured and usable.
 */
export type TtsNotReadyReason = "ok" | "incomplete" | "auth-failed";

export interface TtsModelInfo {
  id: string;
  /** `model_type` when the server reports one (oMLX: `audio_tts`, `vlm`, …). */
  type: string | null;
}

/** Renderer-facing state: never contains the API key, only its mask. */
export interface TtsState {
  config: TtsConfig;
  hasKey: boolean;
  keyHint: string | null;
  ready: boolean;
  reason: TtsNotReadyReason;
  /** Service URL is a valid http(s) URL and the model is non-empty. */
  configured: boolean;
  /** Last sanitized, single-line error, or `null`. */
  lastError: string | null;
  /** Voice names reported for `config.model`; `null` = not fetched (or server has no such endpoint). */
  voices: string[] | null;
  /** Models from `GET {baseUrl}/models`; `null` = not fetched. */
  models: TtsModelInfo[] | null;
}

export interface TtsCatalog {
  ok: boolean;
  error: string | null;
  models: TtsModelInfo[] | null;
  voices: string[] | null;
}

export type TtsUtteranceSource = "auto" | "manual" | "preview";

export interface TtsStartedEvent {
  utteranceId: string;
  source: TtsUtteranceSource;
  messageId: number | null;
  /**
   * Renderer-chosen key of a session text reading (`tts:speakText`); `null`
   * for message-backed / automatic / preview utterances, which are addressed
   * by `messageId`.
   */
  speakKey?: string | null;
  chatId: number | null;
  chatTitle: string | null;
  /** How many sentences are about to be synthesised (≥ 1). */
  sentences: number;
}

export interface TtsChunkEvent {
  utteranceId: string;
  seq: number;
  mime: string;
  base64: string;
}

/**
 * Main has sent every chunk of this utterance. The renderer must only treat the
 * utterance as finished after this arrives AND its queue has drained — a slow
 * next sentence leaves the queue empty between chunks, and that gap is not the
 * end of the reading.
 */
export interface TtsFinishedEvent {
  utteranceId: string;
}

export interface TtsErrorEvent {
  utteranceId: string | null;
  message: string;
}

/**
 * The active utterance was cancelled by the main process without an error
 * (stop, superseded by a newer utterance, or a speech setting/key change).
 * The renderer must drop its queue and stop playback immediately.
 */
export interface TtsCancelledEvent {
  utteranceId: string;
}

export interface TtsSpeakResult {
  ok: boolean;
  error?: string;
}
