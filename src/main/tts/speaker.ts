import { randomUUID } from "crypto";
import {
  TTS_COOLDOWN_MS,
  TTS_MANUAL_MAX_CHARS,
  TTS_SENTENCE_TIMEOUT_MS,
  TTS_UTTERANCE_IDLE_TIMEOUT_MS,
  TTS_UTTERANCE_TIMEOUT_BASE_MS,
  ttsPreviewText,
} from "@shared/constants/tts";
import type {
  AppendMessageOptions,
  Message,
  TtsAudioFormat,
  TtsCancelledEvent,
  TtsCatalog,
  TtsChunkEvent,
  TtsConfig,
  TtsConfigPatch,
  TtsErrorEvent,
  TtsFinishedEvent,
  TtsModelInfo,
  TtsNotReadyReason,
  TtsSpeakKind,
  TtsSpeakResult,
  TtsStartedEvent,
  TtsState,
  TtsUtteranceSource,
} from "@shared/types";
import {
  speechTextForMessage,
  splitSentences,
  truncateAtSentence,
} from "@shared/tts-text";
import * as dbChats from "../db/chats";
import * as dbEmployees from "../db/employees";
import { getMessageById, onMessageAppended } from "../db/messages";
import { getResolvedLocale } from "../locale";
import { sendToRenderer } from "../notifications";
import {
  TtsError,
  fetchModels,
  fetchVoices,
  synthesizeSentence,
} from "./client";
import {
  getTtsConfig,
  isValidTtsBaseUrl,
  sanitizeTtsConfig,
  ttsConfigured,
  ttsReadyReason,
  updateTtsConfig,
  voiceMismatch,
} from "./config";
import {
  clearTtsKey,
  readTtsKey,
  ttsKeyHint,
  writeTtsKey,
} from "./credentials";

/**
 * Read-aloud orchestration (main process).
 *
 * One utterance runs at a time: a new automatic/manual/preview utterance aborts
 * the previous one, and a settings/key change aborts whatever is speaking (so
 * half a paragraph is never read in the old voice). Text is always synthesised
 * sentence by sentence and pushed to the renderer as `tts:chunk` events; the
 * renderer owns playback (queue, rate, barge-in).
 */

interface CatalogState {
  models: TtsModelInfo[] | null;
  voices: string[] | null;
  /** Model the voice list belongs to; a different model invalidates it. */
  voicesModel: string | null;
}

interface RuntimeState extends CatalogState {
  authFailed: boolean;
  cooldownUntil: number;
  lastError: string | null;
}

interface ActiveUtterance {
  utteranceId: string;
  controller: AbortController;
  /** Employee the utterance speaks for; `null` for preview / unknown speakers. */
  employeeId: number | null;
}

const state: RuntimeState = {
  models: null,
  voices: null,
  voicesModel: null,
  authFailed: false,
  cooldownUntil: 0,
  lastError: null,
};

let active: ActiveUtterance | null = null;
/**
 * The utterance most recently started. Chunks reach the renderer long before
 * playback ends, so by the time a setting changes `active` is usually already
 * `null` (synthesis done) while the renderer still has a queue — the cancel
 * event must name that utterance too.
 */
let lastUtteranceId: string | null = null;
/** Employee of the last-started utterance (as `lastUtteranceId`). */
let lastEmployeeId: number | null = null;
let unsubscribe: (() => void) | null = null;
/**
 * Latest-started catalog probe. Entering Settings probes automatically while a
 * manual refresh can run at the same time; only the newest probe may write
 * `state.models`/`state.voices`, so an older slow response cannot overwrite a
 * newer result.
 */
let catalogProbeSeq = 0;

/** Start listening for appended messages (idempotent; called from both hosts' bootstraps). */
export function initTts(): void {
  if (unsubscribe !== null) return;
  unsubscribe = onMessageAppended((message, options) => {
    handleAppended(message, options);
  });
}

export interface AutoSpeakInput {
  kind: string;
  senderEmployeeId: number | null;
  chat: { fromChatId: number | null; muted: boolean };
  silent: boolean;
  config: TtsConfig;
  reason: TtsNotReadyReason;
  coolingDown: boolean;
}

/**
 * The automatic read-aloud gate. Same semantics as the notification beep
 * (root chat, employee/assistant sender, not silent, not muted) plus the kind
 * whitelist, readiness and the transient-failure cooldown.
 */
export function shouldAutoSpeak(input: AutoSpeakInput): boolean {
  if (!input.config.enabled) return false;
  if (input.chat.fromChatId !== null) return false;
  if (input.senderEmployeeId === null) return false;
  if (input.silent) return false;
  if (input.chat.muted) return false;
  if (!input.config.kinds.includes(input.kind as TtsSpeakKind)) return false;
  if (input.reason !== "ok") return false;
  if (input.coolingDown) return false;
  return true;
}

export function handleAppended(
  message: Message,
  options?: AppendMessageOptions,
): void {
  try {
    const config = getTtsConfig();
    const chat = dbChats.getChat(message.chatId);
    if (chat === null) return;
    const reason = ttsReadyReason(config, { authFailed: state.authFailed });
    if (
      !shouldAutoSpeak({
        kind: message.kind,
        senderEmployeeId: message.senderEmployeeId,
        chat: { fromChatId: chat.fromChatId, muted: chat.muted },
        silent: options?.silent === true,
        config,
        reason,
        coolingDown: Date.now() < state.cooldownUntil,
      })
    ) {
      return;
    }
    const text = speechTextForMessage(message.kind, message.content);
    if (text === null) return;
    const spoken = truncateAtSentence(text, config.maxChars);
    if (spoken.length === 0) return;
    const voiceConfig = withEmployeeVoice(config, message.senderEmployeeId);
    // A sender whose effective voice is unusable for the known list stays
    // silent: this is not a global failure (other employees still read).
    if (voiceMismatch(voiceConfig.voice, currentVoices(config))) return;
    void runUtterance({
      text: spoken,
      source: "auto",
      messageId: message.id,
      speakKey: null,
      chatId: message.chatId,
      chatTitle: chat.title,
      config: voiceConfig,
      employeeId: message.senderEmployeeId,
    });
  } catch (err) {
    // A read-aloud failure must never break the message store's append path.
    console.error(
      "[tts] failed to handle an appended message:",
      err instanceof Error ? err.message : err,
    );
  }
}

export interface TtsCatalogSnapshot {
  models: TtsModelInfo[] | null;
  voices: string[] | null;
  voicesModel: string | null;
}

/** Read-only copy of the cached catalog (the HTTP synthesis path must not touch state). */
export function getCatalogSnapshot(): TtsCatalogSnapshot {
  return {
    models: state.models === null ? null : [...state.models],
    voices: state.voices === null ? null : [...state.voices],
    voicesModel: state.voicesModel,
  };
}

export function getState(): TtsState {
  const config = getTtsConfig();
  const voices = currentVoices(config);
  const reason = ttsReadyReason(config, { authFailed: state.authFailed });
  const hint = ttsKeyHint();
  return {
    config,
    hasKey: hint !== null,
    keyHint: hint,
    ready: reason === "ok",
    reason,
    configured: ttsConfigured(config),
    lastError: state.lastError,
    voices,
    models: state.models,
  };
}

export function updateConfig(patch: TtsConfigPatch): TtsState {
  const before = getTtsConfig();
  // A refresh that re-submits the values already stored must not disturb a
  // reading in progress (settings page saves drafts before probing the catalog).
  if (sameTtsConfig(before, sanitizeTtsConfig({ ...before, ...patch }))) {
    return getState();
  }
  const next = updateTtsConfig(patch);
  if (next.baseUrl !== before.baseUrl) {
    state.models = null;
    state.voices = null;
    state.voicesModel = null;
  } else if (next.model !== before.model) {
    state.voices = null;
    state.voicesModel = null;
  }
  const affectsSpeech =
    patch.enabled !== undefined ||
    patch.baseUrl !== undefined ||
    patch.model !== undefined ||
    patch.voice !== undefined ||
    patch.rate !== undefined ||
    patch.format !== undefined ||
    patch.kinds !== undefined ||
    patch.maxChars !== undefined;
  if (affectsSpeech) {
    resetFailures();
    abortActive();
  }
  broadcastState();
  return getState();
}

export function setKey(apiKey: string): TtsState {
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) clearTtsKey();
  else writeTtsKey(trimmed);
  resetFailures();
  abortActive();
  broadcastState();
  return getState();
}

export function clearKey(): TtsState {
  clearTtsKey();
  resetFailures();
  abortActive();
  broadcastState();
  return getState();
}

/** Result for a probe superseded by a newer one: nothing of it was applied. */
function supersededCatalog(config: TtsConfig): TtsCatalog {
  return {
    ok: true,
    error: null,
    models: state.models,
    voices: currentVoices(config),
  };
}

export async function refreshCatalog(): Promise<TtsCatalog> {
  const seq = ++catalogProbeSeq;
  const config = getTtsConfig();
  if (!isValidTtsBaseUrl(config.baseUrl)) {
    return {
      ok: false,
      error: "Set a service URL first.",
      models: state.models,
      voices: currentVoices(config),
    };
  }
  const key = readTtsKey();
  const models = await fetchModels(config, key);
  if (seq !== catalogProbeSeq) return supersededCatalog(config);
  if (!models.ok) {
    return {
      ok: false,
      error: models.error,
      models: state.models,
      voices: currentVoices(config),
    };
  }
  state.models = models.value;
  let voicesError: string | null = null;
  if (config.model.length > 0) {
    const voices = await fetchVoices(config, key);
    if (seq !== catalogProbeSeq) return supersededCatalog(config);
    if (voices.ok) {
      state.voices = voices.value;
      state.voicesModel = config.model;
    } else {
      voicesError = voices.error;
    }
  }
  // A successful probe proves the credential works, so a stale auth failure
  // must not keep automatic reading blocked.
  if (state.authFailed) state.authFailed = false;
  broadcastState();
  return {
    ok: voicesError === null,
    error: voicesError,
    models: state.models,
    voices: currentVoices(config),
  };
}

export async function preview(voice?: string | null): Promise<TtsSpeakResult> {
  const base = getTtsConfig();
  const chosen = typeof voice === "string" ? voice.trim() : "";
  const config = chosen.length > 0 ? { ...base, voice: chosen } : base;
  const problem = availabilityProblem(config, null);
  if (problem !== null) return { ok: false, error: problem };
  void runUtterance({
    text: ttsPreviewText(getResolvedLocale()),
    source: "preview",
    messageId: null,
    speakKey: null,
    chatId: null,
    chatTitle: null,
    config,
    employeeId: null,
  });
  return { ok: true };
}

export async function speakMessage(messageId: number): Promise<TtsSpeakResult> {
  const message = getMessageById(messageId);
  if (message === null) return { ok: false, error: "Message not found." };
  const chat = dbChats.getChat(message.chatId);
  return startManualReading(
    speechTextForMessage(message.kind, message.content),
    {
      messageId: message.id,
      speakKey: null,
      chatId: message.chatId,
      chatTitle: chat?.title ?? null,
    },
    message.senderEmployeeId,
  );
}

/** Manual reading of a session row's raw Markdown/text (no `messages` row). */
export async function speakText(
  text: string,
  speakKey: string,
  employeeId: number | null = null,
): Promise<TtsSpeakResult> {
  return startManualReading(
    speechTextForMessage("text", text),
    {
      messageId: null,
      speakKey,
      chatId: null,
      chatTitle: null,
    },
    employeeId,
  );
}

function startManualReading(
  text: string | null,
  target: {
    messageId: number | null;
    speakKey: string | null;
    chatId: number | null;
    chatTitle: string | null;
  },
  employeeId: number | null,
): TtsSpeakResult {
  const config = withEmployeeVoice(getTtsConfig(), employeeId);
  const problem = availabilityProblem(config, employeeId);
  if (problem !== null) return { ok: false, error: problem };
  if (text === null) {
    return { ok: false, error: "This message has nothing to read aloud." };
  }
  const spoken = truncateAtSentence(text, TTS_MANUAL_MAX_CHARS);
  if (spoken.length === 0) {
    return { ok: false, error: "This message has nothing to read aloud." };
  }
  void runUtterance({
    text: spoken,
    source: "manual",
    ...target,
    config,
    employeeId,
  });
  return { ok: true };
}

export function stop(): void {
  abortActive();
}

/**
 * Stop the current reading only when it speaks for `employeeId` (their voice
 * was just changed). Unrelated employee edits must not cut a reading short.
 */
export function abortForEmployee(employeeId: number): void {
  const speakingFor = active !== null ? active.employeeId : lastEmployeeId;
  if (speakingFor !== employeeId) return;
  abortActive();
}

interface UtteranceJob {
  text: string;
  source: TtsUtteranceSource;
  messageId: number | null;
  speakKey: string | null;
  chatId: number | null;
  chatTitle: string | null;
  config: TtsConfig;
  employeeId: number | null;
}

/** Thrown when `abortActive()` aborted the utterance; its `tts:cancelled` was already sent. */
const CANCELLED = Symbol("tts-cancelled");

/**
 * E2E seam: a real 60 s idle budget cannot be waited out in a test, so the two
 * budgets can be shortened through the environment. There is no user setting
 * for them.
 */
function timeoutOverride(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

async function runUtterance(job: UtteranceJob): Promise<void> {
  const sentences = splitSentences(job.text);
  if (sentences.length === 0) return;
  abortActive();
  const controller = new AbortController();
  const utteranceId = randomUUID();
  active = { utteranceId, controller, employeeId: job.employeeId };
  lastUtteranceId = utteranceId;
  lastEmployeeId = job.employeeId;

  // A manual read of a long message legitimately runs for minutes, so a flat
  // total deadline would cut it off; the total grows with the sentence count
  // (every request already has its own 30 s timeout) and an idle timer catches
  // a server that stops making progress. A timeout has to end like any other
  // failure: returning silently would leave the renderer on "speaking"
  // forever, because no terminal event would ever reach it.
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
    () => failOnTimeout("Reading took too long and was stopped."),
    totalMs,
  );
  armIdleTimer();
  const throwIfCancelled = (): void => {
    if (!controller.signal.aborted) return;
    if (timeoutMessage !== null) {
      throw new TtsError("transient", timeoutMessage);
    }
    throw CANCELLED;
  };
  const started: TtsStartedEvent = {
    utteranceId,
    source: job.source,
    messageId: job.messageId,
    speakKey: job.speakKey,
    chatId: job.chatId,
    chatTitle: job.chatTitle,
    sentences: sentences.length,
  };
  sendToRenderer("tts:started", started);

  let config = job.config;
  let discoveredFormat: TtsAudioFormat | null = null;
  try {
    let seq = 0;
    for (const sentence of sentences) {
      throwIfCancelled();
      let result: Awaited<ReturnType<typeof synthesizeSentence>>;
      try {
        result = await synthesizeSentence(sentence, {
          signal: controller.signal,
          config,
          key: readTtsKey(),
        });
      } catch (err) {
        throwIfCancelled();
        throw err;
      }
      throwIfCancelled();
      if (result.format !== config.format) {
        // The server rejected mp3 and accepted wav: keep using wav for the rest
        // of this utterance and persist it once the utterance is over (a state
        // change mid-utterance would make the renderer stop the reading).
        config = { ...config, format: result.format };
        discoveredFormat = result.format;
      }
      const chunk: TtsChunkEvent = {
        utteranceId,
        seq,
        mime: result.mime,
        base64: result.bytes.toString("base64"),
      };
      sendToRenderer("tts:chunk", chunk);
      armIdleTimer();
      seq += 1;
    }
    const finished: TtsFinishedEvent = { utteranceId };
    sendToRenderer("tts:finished", finished);
    if (state.authFailed || state.lastError !== null) {
      state.authFailed = false;
      state.lastError = null;
      broadcastState();
    }
  } catch (err) {
    if (err === CANCELLED) return;
    const error =
      err instanceof TtsError
        ? err
        : new TtsError("transient", "Could not reach the speech service.");
    if (error.kind === "auth") state.authFailed = true;
    if (error.kind === "transient") {
      state.cooldownUntil = Date.now() + TTS_COOLDOWN_MS;
    }
    state.lastError = error.message;
    const failure: TtsErrorEvent = { utteranceId, message: error.message };
    sendToRenderer("tts:error", failure);
    broadcastState();
  } finally {
    clearTimeout(totalTimer);
    if (idleTimer !== null) clearTimeout(idleTimer);
    if (discoveredFormat !== null) {
      updateTtsConfig({ format: discoveredFormat });
      broadcastState();
    }
    if (active?.utteranceId === utteranceId) active = null;
  }
}

/**
 * Cancel whatever is playing or being synthesised. Always announces a cancel:
 * synthesis usually finishes before playback does (`active` is already `null`),
 * and the renderer still holds the queued chunks — naming the last utterance
 * lets it drop them; an utterance that already finished is ignored by id.
 */
function abortActive(): void {
  const target = active?.utteranceId ?? lastUtteranceId;
  if (active !== null) {
    const { controller } = active;
    active = null;
    controller.abort();
  }
  if (target !== null) {
    const cancelled: TtsCancelledEvent = { utteranceId: target };
    sendToRenderer("tts:cancelled", cancelled);
  }
}

function sameTtsConfig(a: TtsConfig, b: TtsConfig): boolean {
  return (
    a.enabled === b.enabled &&
    a.baseUrl === b.baseUrl &&
    a.model === b.model &&
    a.voice === b.voice &&
    a.rate === b.rate &&
    a.maxChars === b.maxChars &&
    a.format === b.format &&
    a.privacyAcknowledged === b.privacyAcknowledged &&
    a.kinds.length === b.kinds.length &&
    a.kinds.every((kind, index) => kind === b.kinds[index])
  );
}

function resetFailures(): void {
  state.authFailed = false;
  state.lastError = null;
  state.cooldownUntil = 0;
}

function broadcastState(): void {
  sendToRenderer("tts:stateChanged", getState());
}

/** The voice list for the currently configured model, or `null` when unknown. */
function currentVoices(config: TtsConfig): string[] | null {
  return state.voicesModel === config.model ? state.voices : null;
}

/** The configured model's cached voice list, or `null` when unknown. */
export function getKnownVoices(): string[] | null {
  return currentVoices(getTtsConfig());
}

/**
 * The global config with the speaking employee's own voice applied (when it
 * has one). A missing employee falls back to the default voice.
 */
function withEmployeeVoice(
  config: TtsConfig,
  employeeId: number | null,
): TtsConfig {
  if (employeeId === null) return config;
  let voice = "";
  try {
    voice = dbEmployees.getEmployee(employeeId)?.voice.trim() ?? "";
  } catch (err) {
    // A lookup failure must not break reading: fall back to the default voice.
    console.error(
      "[tts] failed to read the speaking employee's voice:",
      err instanceof Error ? err.message : err,
    );
  }
  return voice.length > 0 ? { ...config, voice } : config;
}

/** Why a manual/preview utterance cannot start, or `null` when it can. */
function availabilityProblem(
  config: TtsConfig,
  employeeId: number | null,
): string | null {
  if (!isValidTtsBaseUrl(config.baseUrl)) {
    return "Set the service URL in Settings › Voice first.";
  }
  if (config.model.length === 0) {
    return "Set the model in Settings › Voice first.";
  }
  if (voiceMismatch(config.voice, currentVoices(config))) {
    if (employeeId !== null) {
      const name = employeeVoiceOwnerName(employeeId);
      if (name.length > 0) {
        return `Pick a voice for ${name} in Employees first.`;
      }
    }
    return "Pick a voice in Settings › Voice first.";
  }
  return null;
}

function employeeVoiceOwnerName(employeeId: number): string {
  try {
    const employee = dbEmployees.getEmployee(employeeId);
    return employee?.voice.trim().length ? (employee.name.trim() ?? "") : "";
  } catch {
    return "";
  }
}
