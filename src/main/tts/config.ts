import { SettingKeys } from "@shared/constants/settings";
import {
  TTS_DEFAULT_CONFIG,
  TTS_MAX_BASE_URL_LENGTH,
  TTS_MAX_CHARS_MAX,
  TTS_MAX_CHARS_MIN,
  TTS_MAX_MODEL_LENGTH,
  TTS_MAX_VOICE_LENGTH,
  TTS_RATE_MAX,
  TTS_RATE_MIN,
  TTS_SPEAKABLE_KINDS,
} from "@shared/constants/tts";
import type {
  TtsAudioFormat,
  TtsConfig,
  TtsConfigPatch,
  TtsNotReadyReason,
  TtsSpeakKind,
} from "@shared/types";
import { getSetting, setSetting } from "../db/settings";

/**
 * The read-aloud configuration (persisted as JSON in `app.tts.config`).
 *
 * Reads are tolerant — a field that no longer parses falls back to its default
 * rather than discarding the whole configuration. Writes coming from IPC are
 * strict: a wrong type or an unusable URL is refused so the settings page can
 * show the error instead of silently storing garbage.
 */

export function isValidTtsBaseUrl(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.length > TTS_MAX_BASE_URL_LENGTH) return false;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Tolerant projection of any stored/unknown value onto a complete config. */
export function sanitizeTtsConfig(raw: unknown): TtsConfig {
  const record =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const defaults = TTS_DEFAULT_CONFIG;
  const baseUrl =
    typeof record["baseUrl"] === "string"
      ? record["baseUrl"].trim().replace(/\/+$/, "")
      : defaults.baseUrl;
  const model =
    typeof record["model"] === "string"
      ? record["model"].trim().slice(0, TTS_MAX_MODEL_LENGTH)
      : defaults.model;
  const voice =
    typeof record["voice"] === "string"
      ? record["voice"].trim().slice(0, TTS_MAX_VOICE_LENGTH)
      : defaults.voice;
  const rateRaw = record["rate"];
  const rate =
    typeof rateRaw === "number" && Number.isFinite(rateRaw)
      ? clamp(rateRaw, TTS_RATE_MIN, TTS_RATE_MAX)
      : defaults.rate;
  const maxCharsRaw = record["maxChars"];
  const maxChars =
    typeof maxCharsRaw === "number" && Number.isFinite(maxCharsRaw)
      ? clamp(Math.round(maxCharsRaw), TTS_MAX_CHARS_MIN, TTS_MAX_CHARS_MAX)
      : defaults.maxChars;
  const format: TtsAudioFormat = record["format"] === "wav" ? "wav" : "mp3";
  return {
    enabled: record["enabled"] === true,
    baseUrl: isValidTtsBaseUrl(baseUrl) || baseUrl.length === 0 ? baseUrl : "",
    model,
    voice,
    rate,
    kinds: sanitizeKinds(record["kinds"]),
    maxChars,
    format,
    privacyAcknowledged: record["privacyAcknowledged"] === true,
  };
}

export function getTtsConfig(): TtsConfig {
  const stored = getSetting(SettingKeys.TtsConfig);
  if (stored === null || stored.length === 0) return sanitizeTtsConfig(null);
  try {
    return sanitizeTtsConfig(JSON.parse(stored));
  } catch {
    return sanitizeTtsConfig(null);
  }
}

/** Strict validation of an IPC patch; throws a readable error on bad input. */
export function parseTtsConfigPatch(value: unknown): TtsConfigPatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("TTS configuration patch must be an object.");
  }
  const record = value as Record<string, unknown>;
  const patch: TtsConfigPatch = {};

  if ("enabled" in record) {
    if (typeof record["enabled"] !== "boolean") {
      throw new Error("enabled must be a boolean.");
    }
    patch.enabled = record["enabled"];
  }
  if ("privacyAcknowledged" in record) {
    if (typeof record["privacyAcknowledged"] !== "boolean") {
      throw new Error("privacyAcknowledged must be a boolean.");
    }
    patch.privacyAcknowledged = record["privacyAcknowledged"];
  }
  if ("baseUrl" in record) {
    if (typeof record["baseUrl"] !== "string") {
      throw new Error("Service URL must be a string.");
    }
    const trimmed = record["baseUrl"].trim().replace(/\/+$/, "");
    if (trimmed.length > 0 && !isValidTtsBaseUrl(trimmed)) {
      throw new Error("Service URL must be a valid http(s) URL.");
    }
    patch.baseUrl = trimmed;
  }
  if ("model" in record) {
    if (typeof record["model"] !== "string") {
      throw new Error("Model must be a string.");
    }
    const trimmed = record["model"].trim();
    if (trimmed.length > TTS_MAX_MODEL_LENGTH) {
      throw new Error("Model name is too long.");
    }
    patch.model = trimmed;
  }
  if ("voice" in record) {
    if (typeof record["voice"] !== "string") {
      throw new Error("Voice must be a string.");
    }
    const trimmed = record["voice"].trim();
    if (trimmed.length > TTS_MAX_VOICE_LENGTH) {
      throw new Error("Voice name is too long.");
    }
    patch.voice = trimmed;
  }
  if ("rate" in record) {
    const rate = record["rate"];
    if (typeof rate !== "number" || !Number.isFinite(rate)) {
      throw new Error("Speaking rate must be a number.");
    }
    patch.rate = clamp(rate, TTS_RATE_MIN, TTS_RATE_MAX);
  }
  if ("maxChars" in record) {
    const maxChars = record["maxChars"];
    if (typeof maxChars !== "number" || !Number.isFinite(maxChars)) {
      throw new Error("Max characters must be a number.");
    }
    patch.maxChars = clamp(
      Math.round(maxChars),
      TTS_MAX_CHARS_MIN,
      TTS_MAX_CHARS_MAX,
    );
  }
  if ("format" in record) {
    if (record["format"] !== "mp3" && record["format"] !== "wav") {
      throw new Error("Unsupported audio format.");
    }
    patch.format = record["format"];
  }
  if ("kinds" in record) {
    const kinds = record["kinds"];
    if (!Array.isArray(kinds)) {
      throw new Error("Read-aloud kinds must be an array.");
    }
    patch.kinds = sanitizeKinds(kinds);
  }
  return patch;
}

export function updateTtsConfig(patch: TtsConfigPatch): TtsConfig {
  // Merge over the sanitized stored value so a read-then-write never loses
  // fields the patch did not mention.
  const next = sanitizeTtsConfig({ ...getTtsConfig(), ...patch });
  setSetting(SettingKeys.TtsConfig, JSON.stringify(next));
  return next;
}

export interface TtsReadinessRuntime {
  authFailed: boolean;
}

/** Service URL and model are present, i.e. the settings that gate the employee voice field. */
export function ttsConfigured(config: TtsConfig): boolean {
  return isValidTtsBaseUrl(config.baseUrl) && config.model.trim().length > 0;
}

/**
 * Configuration readiness: can this config synthesise at all? Independent of
 * `config.enabled` (the "read aloud automatically" switch), which the caller
 * checks separately — manual reading keeps working while it is off. Voice is
 * checked per utterance against the speaking employee (`voiceMismatch`).
 */
export function ttsReadyReason(
  config: TtsConfig,
  runtime: TtsReadinessRuntime,
): TtsNotReadyReason {
  if (!isValidTtsBaseUrl(config.baseUrl) || config.model.length === 0) {
    return "incomplete";
  }
  if (runtime.authFailed) return "auth-failed";
  return "ok";
}

/** True when the voice cannot be used against a known voice list. */
export function voiceMismatch(voice: string, voices: string[] | null): boolean {
  if (voices === null || voices.length === 0) return false;
  if (voice.length === 0) return true;
  return !voices.includes(voice);
}

function sanitizeKinds(raw: unknown): TtsSpeakKind[] {
  if (!Array.isArray(raw)) return [...TTS_SPEAKABLE_KINDS];
  const allowed = new Set<string>(TTS_SPEAKABLE_KINDS);
  const kinds: TtsSpeakKind[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !allowed.has(value)) continue;
    const kind = value as TtsSpeakKind;
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  return kinds;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
