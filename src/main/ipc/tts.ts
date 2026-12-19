import { API_TTS_MAX_TEXT_CHARS } from "@shared/constants/api-server";
import {
  TTS_MAX_API_KEY_LENGTH,
  TTS_MAX_VOICE_LENGTH,
  TTS_SPEAK_KEY_MAX_LENGTH,
  TTS_SPEAK_TEXT_MAX_CHARS,
} from "@shared/constants/tts";
import type { TtsAudioFormat } from "@shared/types";
import { parseTtsConfigPatch } from "../tts/config";
import * as tts from "../tts/speaker";
import { synthesizeSpeech, type TtsHttpSynthOptions } from "../tts/synthesize";
import { assertInteger, assertObject, assertString } from "./helpers";
import type { Binder } from "../rpc/types";

/**
 * Read-aloud channels. Every argument is validated here; the API key is only
 * ever accepted inbound (never returned — `tts:getState` carries a mask).
 */
export function registerTtsHandlers(bind: Binder): void {
  bind("tts:getState", () => tts.getState());

  bind("tts:updateConfig", (_ctx, patch: unknown) =>
    tts.updateConfig(parseTtsConfigPatch(patch)),
  );

  bind("tts:setKey", (_ctx, apiKey: unknown) => {
    const key = assertString(apiKey, "API key");
    if (key.length > TTS_MAX_API_KEY_LENGTH) {
      throw new Error("API key is too long.");
    }
    return tts.setKey(key);
  });

  bind("tts:clearKey", () => tts.clearKey());

  bind("tts:refreshCatalog", () => tts.refreshCatalog());

  bind("tts:preview", (_ctx, voice: unknown) => {
    if (voice === undefined || voice === null) return tts.preview();
    const value = assertString(voice, "voice").trim();
    if (value.length === 0) {
      throw new Error("voice must not be empty.");
    }
    if (value.length > TTS_MAX_VOICE_LENGTH) {
      throw new Error("Voice name is too long.");
    }
    return tts.preview(value);
  });

  bind("tts:speakMessage", (_ctx, messageId: unknown) =>
    tts.speakMessage(assertInteger(messageId, "message id")),
  );

  bind(
    "tts:speakText",
    (_ctx, text: unknown, speakKey: unknown, employeeId: unknown) => {
      const value = assertString(text, "text");
      if (value.length > TTS_SPEAK_TEXT_MAX_CHARS) {
        throw new Error(
          `text must be at most ${TTS_SPEAK_TEXT_MAX_CHARS} characters.`,
        );
      }
      const key = assertString(speakKey, "speak key");
      if (key.length === 0 || key.length > TTS_SPEAK_KEY_MAX_LENGTH) {
        throw new Error(
          `speak key must be 1-${TTS_SPEAK_KEY_MAX_LENGTH} characters.`,
        );
      }
      let speaker: number | null = null;
      if (employeeId !== undefined && employeeId !== null) {
        speaker = assertInteger(employeeId, "employee id");
        if (speaker < 0) throw new Error("employee id must be non-negative.");
      }
      return tts.speakText(value, key, speaker);
    },
  );

  bind("tts:stop", () => {
    tts.stop();
  });

  bind("tts:synthesize", (_ctx, text: unknown, options: unknown) => {
    const value = assertString(text, "text").trim();
    if (value.length === 0) {
      throw new Error("text must be a non-empty string.");
    }
    if (value.length > API_TTS_MAX_TEXT_CHARS) {
      throw new Error(
        `text must be at most ${API_TTS_MAX_TEXT_CHARS} characters.`,
      );
    }
    return synthesizeSpeech({ text: value, ...parseSynthOptions(options) });
  });
}

function parseSynthOptions(value: unknown): Omit<TtsHttpSynthOptions, "text"> {
  if (value === undefined || value === null) return {};
  const record = assertObject(value, "options");
  const options: Omit<TtsHttpSynthOptions, "text"> = {};
  if (record["format"] !== undefined) {
    if (record["format"] !== "mp3" && record["format"] !== "wav") {
      throw new Error('format must be "mp3" or "wav".');
    }
    options.format = record["format"] as TtsAudioFormat;
  }
  if (record["voice"] !== undefined) {
    const voice = assertString(record["voice"], "voice").trim();
    if (voice.length === 0) {
      throw new Error("voice must not be empty.");
    }
    if (voice.length > TTS_MAX_VOICE_LENGTH) {
      throw new Error("Voice name is too long.");
    }
    options.voice = voice;
  }
  return options;
}
