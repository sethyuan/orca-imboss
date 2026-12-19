import { TTS_VOLUME_GAIN } from "@shared/constants/tts";
import type {
  TtsCancelledEvent,
  TtsChunkEvent,
  TtsConfig,
  TtsErrorEvent,
  TtsFinishedEvent,
  TtsStartedEvent,
  TtsState,
  TtsUtteranceSource,
} from "@shared/types";
import { appStore } from "./app-store";

/**
 * Read-aloud playback (renderer side).
 *
 * The main process synthesises sentence by sentence and pushes `tts:chunk`
 * events; this player owns the audio queue, the playback rate (the only place
 * "speaking rate" is applied — it is never sent to the server) and the global
 * `appStore.tts` state the title bar and message meta row render from.
 */

interface QueuedAudio {
  url: string;
}

interface ActiveAudio {
  element: HTMLAudioElement;
  nodes: AudioNode[];
}

const ERROR_NOTICE_MS = 5000;
// Limiter after the channel gain: only engages on peaks that would otherwise
// clip (hotter sources from other TTS services or a high gain).
const LIMITER_THRESHOLD_DB = -3;
const LIMITER_RATIO = 20;
const LIMITER_RELEASE_S = 0.05;

let queue: QueuedAudio[] = [];
let audio: ActiveAudio | null = null;
let audioContext: AudioContext | null = null;
let audioContextUnavailable = false;
let currentUtterance: string | null = null;
/** The main process has sent every chunk for the current utterance. */
let streamFinished = false;
let errorTimer: ReturnType<typeof setTimeout> | null = null;
let initialized = false;
/** Speech-relevant settings last announced by main; a change silences playback. */
let lastSpeechSettings: string | null = null;

export function initTtsPlayer(): void {
  if (initialized) return;
  initialized = true;
  void imb.tts
    .getState()
    .then(applyState)
    .catch(() => {
      // A failed initial read only leaves the default rate in place.
    });
  imb.tts.onStarted(handleStarted);
  imb.tts.onChunk(handleChunk);
  imb.tts.onError(handleError);
  imb.tts.onCancelled(handleCancelled);
  imb.tts.onFinished(handleFinished);
  imb.tts.onStateChanged(applyState);
}

/** Stop playback locally and cancel whatever main is still synthesising. */
export function stopTts(): void {
  stopLocal();
  clearSpeaking();
  void imb.tts.stop().catch(() => {});
}

export async function speakMessage(messageId: number): Promise<void> {
  try {
    const result = await imb.tts.speakMessage(messageId);
    if (!result.ok) {
      showError(result.error ?? "Could not read this message aloud.");
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function speakText(
  key: string,
  text: string,
  employeeId: number | null,
): Promise<void> {
  try {
    const result = await imb.tts.speakText(text, key, employeeId);
    if (!result.ok) {
      showError(result.error ?? "Could not read this message aloud.");
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

export async function previewTts(voice?: string | null): Promise<void> {
  try {
    const result = await imb.tts.preview(voice);
    if (!result.ok) showError(result.error ?? "Preview failed.");
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

/** What the meta-row button reads: a stored message or a session text row. */
export type SpeakTarget =
  | { messageId: number }
  | { key: string; text: string; employeeId?: number | null };

interface SpeakingState {
  readonly speaking: boolean;
  readonly source: TtsUtteranceSource | null;
  readonly messageId: number | null;
  readonly speakKey: string | null;
}

export function isSpeakingTarget(
  target: SpeakTarget,
  state: SpeakingState,
): boolean {
  if (!state.speaking || state.source !== "manual") return false;
  if ("messageId" in target) {
    return state.speakKey === null && state.messageId === target.messageId;
  }
  return state.speakKey === target.key;
}

/** The meta-row button: stop when this very target is being read, else read it. */
export function toggleSpeak(target: SpeakTarget): void {
  if (isSpeakingTarget(target, appStore.tts)) {
    stopTts();
    return;
  }
  if ("messageId" in target) {
    void speakMessage(target.messageId);
  } else {
    void speakText(target.key, target.text, target.employeeId ?? null);
  }
}

export function clearTtsError(): void {
  if (errorTimer !== null) {
    clearTimeout(errorTimer);
    errorTimer = null;
  }
  appStore.tts.error = null;
}

/**
 * Any change to a speech setting (or the key, which also broadcasts state)
 * must silence what is playing right now — even when main already finished
 * synthesising and sent no cancel event for that path. A `tts:stateChanged`
 * that leaves these fields untouched (last error cleared, catalog refreshed,
 * auth recovered) leaves the reading alone.
 */
function applyState(state: TtsState): void {
  const next = speechSettingsKey(state.config);
  if (lastSpeechSettings !== null && lastSpeechSettings !== next) {
    stopLocal();
    clearSpeaking();
  }
  lastSpeechSettings = next;
  const canRead = state.reason !== "incomplete";
  if (appStore.tts.canRead !== canRead) {
    appStore.tts.canRead = canRead;
  }
  const configured = state.configured === true;
  if (appStore.tts.configured !== configured) {
    appStore.tts.configured = configured;
  }
  const voices = state.voices === null ? null : [...state.voices];
  if (!sameVoiceList(appStore.tts.voices, voices)) {
    appStore.tts.voices = voices;
  }
  const catalogKey = configured
    ? JSON.stringify([
        state.config.baseUrl,
        state.config.model,
        state.hasKey,
        state.keyHint ?? "",
      ])
    : null;
  if (appStore.tts.catalogKey !== catalogKey) {
    appStore.tts.catalogKey = catalogKey;
  }
  if (appStore.tts.rate !== state.config.rate) {
    appStore.tts.rate = state.config.rate;
  }
}

function sameVoiceList(
  a: readonly string[] | null,
  b: readonly string[] | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.length === b.length && a.every((voice, index) => voice === b[index]);
}

function speechSettingsKey(config: TtsConfig): string {
  // Deliberately excludes `format`: it has no settings control and is written
  // automatically by the mp3→wav fallback, whose state broadcast arrives while
  // the renderer is still playing the very utterance that discovered it —
  // treating that as a user change would cut that message short.
  return JSON.stringify([
    config.enabled,
    config.baseUrl,
    config.model,
    config.voice,
    config.rate,
    config.kinds,
    config.maxChars,
  ]);
}

function handleStarted(event: TtsStartedEvent): void {
  stopLocal();
  currentUtterance = event.utteranceId;
  streamFinished = false;
  appStore.tts.speaking = true;
  appStore.tts.utteranceId = event.utteranceId;
  appStore.tts.messageId = event.messageId;
  appStore.tts.speakKey = event.speakKey ?? null;
  appStore.tts.chatId = event.chatId;
  appStore.tts.chatTitle = event.chatTitle;
  appStore.tts.source = event.source;
}

function handleChunk(event: TtsChunkEvent): void {
  if (event.utteranceId !== currentUtterance) return;
  if (event.base64.length === 0) return;
  const mime = event.mime.startsWith("audio/") ? event.mime : "audio/mpeg";
  // A `data:` URL, not a blob URL: Electron rejects `blob:file:///…` media
  // ("Media load rejected by URL safety check") on a file:// page, and the CSP
  // allows `data:` media explicitly (see `index.html`).
  queue.push({ url: `data:${mime};base64,${event.base64}` });
  if (audio === null) playNext();
}

/**
 * Main cancelled the utterance (stop, a newer utterance, or a speech setting /
 * key change). Chunks already queued in this renderer must stop right away —
 * otherwise a settings change would be heard half-way through the old voice.
 */
function handleCancelled(event: TtsCancelledEvent): void {
  if (event.utteranceId !== currentUtterance) return;
  stopLocal();
  clearSpeaking();
}

function handleError(event: TtsErrorEvent): void {
  if (event.utteranceId !== null && event.utteranceId !== currentUtterance) {
    return;
  }
  stopLocal();
  clearSpeaking();
  showError(event.message);
}

/**
 * Main sent the last chunk. The utterance ends only once the queue has drained
 * as well — between chunks the queue is legitimately empty while a slow next
 * sentence is still being synthesised, and that gap must not read as "done"
 * (it would drop every later chunk).
 */
function handleFinished(event: TtsFinishedEvent): void {
  if (event.utteranceId !== currentUtterance) return;
  streamFinished = true;
  if (audio === null && queue.length === 0) finishUtterance();
}

function finishUtterance(): void {
  currentUtterance = null;
  streamFinished = false;
  clearSpeaking();
}

function playbackContext(): AudioContext | null {
  if (audioContextUnavailable) return null;
  try {
    audioContext ??= new AudioContext();
  } catch {
    audioContextUnavailable = true;
    return null;
  }
  if (audioContext.state === "running") return audioContext;
  // Without a running context a routed element would be silent; let this
  // chunk play directly and try again on the next one.
  void audioContext.resume().catch(() => {});
  return null;
}

/** Route the element through channel gain + limiter; unboosted on any failure. */
function attachPlaybackGraph(element: HTMLAudioElement): ActiveAudio {
  const context = playbackContext();
  if (context === null) return { element, nodes: [] };
  let source: MediaElementAudioSourceNode;
  try {
    source = context.createMediaElementSource(element);
  } catch {
    return { element, nodes: [] };
  }
  try {
    const gain = context.createGain();
    gain.gain.value = TTS_VOLUME_GAIN;
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = LIMITER_THRESHOLD_DB;
    limiter.knee.value = 0;
    limiter.ratio.value = LIMITER_RATIO;
    limiter.attack.value = 0;
    limiter.release.value = LIMITER_RELEASE_S;
    source.connect(gain);
    gain.connect(limiter);
    limiter.connect(context.destination);
    return { element, nodes: [source, gain, limiter] };
  } catch {
    // The element is already routed into the graph, so it must still reach
    // the output — just without the boost.
    try {
      source.connect(context.destination);
    } catch {
      // The element is routed into the graph now, so no direct path remains.
    }
    return { element, nodes: [source] };
  }
}

function releaseAudio(active: ActiveAudio): void {
  active.element.onended = null;
  active.element.onerror = null;
  for (const node of active.nodes) {
    try {
      node.disconnect();
    } catch {
      // Best-effort cleanup.
    }
  }
}

function playNext(): void {
  const next = queue.shift();
  if (next === undefined) {
    audio = null;
    if (streamFinished) finishUtterance();
    return;
  }
  const element = new Audio(next.url);
  const media = element as HTMLAudioElement & { preservesPitch?: boolean };
  media.playbackRate = appStore.tts.rate;
  media.preservesPitch = true;
  const active = attachPlaybackGraph(element);
  const done = (): void => {
    releaseAudio(active);
    if (audio === active) audio = null;
    playNext();
  };
  element.onended = done;
  element.onerror = done;
  audio = active;
  void element.play().catch(() => {
    // No audio device (or autoplay refused): skip this chunk silently — a
    // playback problem must never break the chat UI.
    done();
  });
}

function stopLocal(): void {
  if (audio !== null) {
    const active = audio;
    audio = null;
    releaseAudio(active);
    active.element.pause();
  }
  queue = [];
  currentUtterance = null;
  streamFinished = false;
}

function clearSpeaking(): void {
  const tts = appStore.tts;
  tts.speaking = false;
  tts.utteranceId = null;
  tts.messageId = null;
  tts.speakKey = null;
  tts.chatId = null;
  tts.chatTitle = null;
  tts.source = null;
}

function showError(message: string): void {
  appStore.tts.error = message;
  if (errorTimer !== null) clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    errorTimer = null;
    appStore.tts.error = null;
  }, ERROR_NOTICE_MS);
}
