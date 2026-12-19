import {
  API_TTS_MAX_AUDIO_BYTES,
  API_TTS_MAX_CONCURRENT_SYNTHESIS,
} from "@shared/constants/api-server";
import {
  TTS_SENTENCE_TIMEOUT_MS,
  TTS_UTTERANCE_IDLE_TIMEOUT_MS,
  TTS_UTTERANCE_TIMEOUT_BASE_MS,
} from "@shared/constants/tts";
import type { TtsAudioFormat, TtsConfig } from "@shared/types";
import { splitSentences } from "@shared/tts-text";
import { concatAudio, type AudioSegment } from "./audio-merge";
import { TtsError, synthesizeSentence } from "./client";
import { getTtsConfig, ttsReadyReason, voiceMismatch } from "./config";
import { readTtsKey } from "./credentials";
import { getCatalogSnapshot } from "./speaker";

/**
 * Stateless synthesis for the local HTTP API.
 *
 * Deliberately separate from `speaker`: an HTTP request never queues, cancels
 * or announces an utterance, never writes `state` (lastError / authFailed /
 * cooldown) and never saves a discovered format. The only coupling is reading
 * the stored config/key and the cached voice list.
 */

export type TtsHttpSynthFailure =
  "not-ready" | "too-large" | "busy" | "upstream";

export type TtsHttpSynthResult =
  | { ok: true; mime: string; format: TtsAudioFormat; base64: string }
  | { ok: false; reason: TtsHttpSynthFailure; message: string };

export interface TtsHttpSynthOptions {
  text: string;
  format?: TtsAudioFormat;
  voice?: string;
}

const NOT_CONFIGURED_MESSAGE =
  "Read-aloud is not configured in imboss. Set it up in Settings › Voice first.";
const VOICE_NOT_USABLE_MESSAGE =
  "The default read-aloud voice is not offered by the configured model. Pick one in Settings › Voice or pass a voice.";

let activeSyntheses = 0;

export async function synthesizeSpeech(
  options: TtsHttpSynthOptions,
): Promise<TtsHttpSynthResult> {
  const config = getTtsConfig();
  const catalog = getCatalogSnapshot();
  const voices = catalog.voicesModel === config.model ? catalog.voices : null;
  const effective: TtsConfig = {
    ...config,
    format: options.format ?? config.format,
    voice: options.voice ?? config.voice,
  };
  // Only `incomplete` blocks (same rule as manual reading in the app): a stale
  // `authFailed` from automatic reading must not hide a working service.
  const reason = ttsReadyReason(effective, { authFailed: false });
  if (reason === "incomplete") {
    return { ok: false, reason: "not-ready", message: NOT_CONFIGURED_MESSAGE };
  }
  if (voiceMismatch(effective.voice, voices)) {
    return {
      ok: false,
      reason: "not-ready",
      message: VOICE_NOT_USABLE_MESSAGE,
    };
  }
  const sentences = splitSentences(options.text);
  if (sentences.length === 0) {
    throw new Error("text has nothing to speak.");
  }
  if (activeSyntheses >= API_TTS_MAX_CONCURRENT_SYNTHESIS) {
    return {
      ok: false,
      reason: "busy",
      message: "Too many speech requests in flight.",
    };
  }
  activeSyntheses += 1;
  try {
    return await runSynthesis(effective, sentences);
  } finally {
    activeSyntheses -= 1;
  }
}

/** Same test seam as the speaker's utterance budgets (see `speaker.ts`). */
function timeoutOverride(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

async function runSynthesis(
  config: TtsConfig,
  sentences: string[],
): Promise<TtsHttpSynthResult> {
  const controller = new AbortController();
  const idleMs = timeoutOverride(
    "IMBOSS_TTS_IDLE_TIMEOUT_MS",
    TTS_UTTERANCE_IDLE_TIMEOUT_MS,
  );
  const totalMs = timeoutOverride(
    "IMBOSS_TTS_TOTAL_TIMEOUT_MS",
    TTS_UTTERANCE_TIMEOUT_BASE_MS + sentences.length * TTS_SENTENCE_TIMEOUT_MS,
  );
  let timeoutMessage: string | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const failOnTimeout = (message: string): void => {
    if (timeoutMessage !== null || controller.signal.aborted) return;
    timeoutMessage = message;
    controller.abort();
  };
  const armIdleTimer = (): void => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => failOnTimeout("The speech service stopped responding."),
      idleMs,
    );
  };
  const totalTimer = setTimeout(
    () => failOnTimeout("Speech synthesis took too long and was stopped."),
    totalMs,
  );
  armIdleTimer();
  const effective: TtsConfig = { ...config };
  const segments: AudioSegment[] = [];
  let totalBytes = 0;
  try {
    for (const sentence of sentences) {
      let result: Awaited<ReturnType<typeof synthesizeSentence>>;
      try {
        result = await synthesizeSentence(sentence, {
          signal: controller.signal,
          config: effective,
          key: readTtsKey(),
        });
      } catch (err) {
        if (timeoutMessage !== null) {
          throw new TtsError("transient", timeoutMessage);
        }
        throw err;
      }
      // The service may reject mp3 (fallback) or simply ignore `response_format`
      // and answer wav: follow the audio it actually returned for the rest of
      // this request only (the HTTP path never persists a discovered format).
      const actualFormat: TtsAudioFormat =
        result.mime === "audio/wav" ? "wav" : result.format;
      if (actualFormat !== effective.format) {
        effective.format = actualFormat;
      }
      totalBytes += result.bytes.length;
      if (totalBytes > API_TTS_MAX_AUDIO_BYTES) {
        return {
          ok: false,
          reason: "too-large",
          message: `The synthesized audio is larger than ${Math.floor(
            API_TTS_MAX_AUDIO_BYTES / (1024 * 1024),
          )} MiB; send shorter text or request format "mp3".`,
        };
      }
      segments.push({ bytes: result.bytes, mime: result.mime });
      armIdleTimer();
    }
    const merged = concatAudio(segments, effective.format);
    if (merged === null) {
      return {
        ok: false,
        reason: "upstream",
        message:
          "The speech service returned audio segments that could not be combined.",
      };
    }
    return {
      ok: true,
      mime: merged.mime,
      format: effective.format,
      base64: merged.bytes.toString("base64"),
    };
  } catch (err) {
    const error =
      err instanceof TtsError
        ? err
        : new TtsError("transient", "Could not reach the speech service.");
    return { ok: false, reason: "upstream", message: error.message };
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer !== null) clearTimeout(idleTimer);
  }
}
