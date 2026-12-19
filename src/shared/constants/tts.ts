/**
 * Assistant read-aloud (TTS) limits and defaults.
 *
 * The engine is a single OpenAI-compatible API (`POST {baseUrl}/audio/speech`);
 * every other knob (voice list, model list) is discovered from the server, so
 * the constants here only pin the ranges the settings UI and the main process
 * both enforce.
 */

/** Message kinds that may be read aloud (whitelist: anything else stays silent). */
export const TTS_SPEAKABLE_KINDS = ["report", "ask", "text"] as const;

export const TTS_RATE_MIN = 0.8;
export const TTS_RATE_MAX = 1.6;
export const TTS_RATE_STEP = 0.05;
export const TTS_RATE_DEFAULT = 1.0;
/** Quick-pick labels on the speaking-rate slider (slow / standard / fast). */
export const TTS_RATE_PRESETS = [0.85, 1.0, 1.2] as const;

/**
 * Playback gain for read-aloud audio. The local TTS model peaks around
 * -4.7 dBFS, so 1.4x (~ +2.9 dB) raises loudness noticeably while staying
 * below clipping; the renderer limiter catches hotter sources from other TTS
 * services.
 */
export const TTS_VOLUME_GAIN = 1.4;

export const TTS_MAX_CHARS_MIN = 100;
export const TTS_MAX_CHARS_MAX = 4000;
export const TTS_MAX_CHARS_DEFAULT = 800;
/** Manual "Read this message" ignores `maxChars`; this is its hard cap. */
export const TTS_MANUAL_MAX_CHARS = 20_000;

/**
 * Longest raw text accepted by `tts:speakText` before Markdown is stripped.
 * The renderer may send a whole session message, so the cap protects the main
 * process from doing regex work over an unbounded payload; the spoken text is
 * still capped at `TTS_MANUAL_MAX_CHARS`.
 */
export const TTS_SPEAK_TEXT_MAX_CHARS = 200_000;

/** Longest renderer-chosen key identifying one session text row. */
export const TTS_SPEAK_KEY_MAX_LENGTH = 512;

/**
 * Longest sentence sent in one synthesis request. Local oMLX has a memory wall
 * on long single-shot input (2100 chars peaked at 29GB and halved throughput),
 * so text is always split and sent sentence by sentence.
 */
export const TTS_SENTENCE_MAX_CHARS = 120;

export const TTS_SENTENCE_TIMEOUT_MS = 30_000;
/** Base of the utterance budget; the real cap grows with the sentence count. */
export const TTS_UTTERANCE_TIMEOUT_BASE_MS = 120_000;
/** No new sentence within this window means the reading has stalled. */
export const TTS_UTTERANCE_IDLE_TIMEOUT_MS = 60_000;
/** Automatic reading pauses this long after a transient failure. */
export const TTS_COOLDOWN_MS = 60_000;

/** Largest audio payload accepted for one sentence (a hang/broken server must not swamp IPC). */
export const TTS_CHUNK_MAX_BYTES = 5 * 1024 * 1024;

export const TTS_MAX_BASE_URL_LENGTH = 2048;
export const TTS_MAX_MODEL_LENGTH = 128;
export const TTS_MAX_VOICE_LENGTH = 128;
export const TTS_MAX_API_KEY_LENGTH = 4096;

export const TTS_DEFAULT_CONFIG = {
  enabled: false,
  baseUrl: "",
  model: "",
  voice: "",
  rate: TTS_RATE_DEFAULT,
  kinds: [...TTS_SPEAKABLE_KINDS],
  maxChars: TTS_MAX_CHARS_DEFAULT,
  format: "mp3",
  privacyAcknowledged: false,
} as const;

/** The fixed phrase the settings page previews; never names the assistant. */
export function ttsPreviewText(locale: string): string {
  return locale.toLowerCase().startsWith("zh")
    ? "你好，新消息会用这个声音读给你听。"
    : "Hi — this is how your new messages will be read aloud.";
}
