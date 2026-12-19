import {
  TTS_RATE_MAX,
  TTS_RATE_MIN,
  TTS_RATE_PRESETS,
  TTS_RATE_STEP,
  TTS_SPEAKABLE_KINDS,
} from "@shared/constants/tts";
import { t } from "@shared/l10n";
import type { TtsSpeakKind, TtsState } from "@shared/types";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "../../../../app-store";
import { isRemoteMode } from "../../../../remote-files";
import { previewTts, stopTts } from "../../../../tts-player";
import { Button } from "../../../button";
import { DetailBody } from "../../../detail-pane/detail-body";
import { DetailHead } from "../../../detail-pane/detail-head";
import { Field } from "../../../field";
import { Input } from "../../../input";
import { Modal } from "../../../modal";
import { PasswordInput } from "../../../password-input";
import { Select } from "../../../select";
import { Toggle } from "../../../toggle";
import "./index.css";
import { ModelCombo } from "./model-combo";

const RATE_COMMIT_DELAY_MS = 300;

const KIND_LABELS: Record<TtsSpeakKind, string> = {
  report: "Report",
  ask: "Ask",
  text: "Reply",
};

/**
 * Settings → Voice: read-aloud configuration for the single OpenAI-compatible
 * engine (service URL, model, optional API key, voice, speaking rate, which
 * messages are read, truncation). Every field persists immediately and the main
 * process aborts a running utterance on any change, so a setting never applies
 * half-way through a sentence.
 */
export function SettingsVoice(): React.JSX.Element {
  const { tts: playback } = useApp();
  const [state, setState] = useState<TtsState | null>(null);
  const [baseUrlInput, setBaseUrlInput] = useState("");
  const [modelInput, setModelInput] = useState("");
  const [voiceInput, setVoiceInput] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [maxCharsInput, setMaxCharsInput] = useState("");
  const [rateInput, setRateInput] = useState("1");
  const [urlError, setUrlError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [catalogBusy, setCatalogBusy] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [probeEpoch, setProbeEpoch] = useState(0);
  const rateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadedRef = useRef(false);
  const autoProbeKeyRef = useRef<string | null>(null);
  const manualRefreshRef = useRef(false);

  const adopt = useCallback((next: TtsState): void => {
    setState(next);
    if (!loadedRef.current) {
      loadedRef.current = true;
      setBaseUrlInput(next.config.baseUrl);
      setModelInput(next.config.model);
      setVoiceInput(next.config.voice);
      setMaxCharsInput(String(next.config.maxChars));
      setRateInput(String(next.config.rate));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void imb.tts.getState().then((next) => {
      if (alive) adopt(next);
    });
    const unsubscribe = imb.tts.onStateChanged((next) => {
      if (alive) adopt(next);
    });
    return () => {
      alive = false;
      unsubscribe();
      if (rateTimerRef.current !== null) clearTimeout(rateTimerRef.current);
    };
  }, [adopt]);

  // Entering the page (and every change that makes the stored configuration
  // probeable) fetches the model and voice lists once in the background, so the
  // pickers are filled without clicking anything. A failure stays silent, no
  // config is written, and a manual refresh always takes precedence.
  const autoProbeKey =
    state === null ? null : autoProbeSignature(state, probeEpoch);
  useEffect(() => {
    if (autoProbeKey === null) return;
    if (manualRefreshRef.current) return;
    if (autoProbeKeyRef.current === autoProbeKey) return;
    autoProbeKeyRef.current = autoProbeKey;
    void imb.tts.refreshCatalog().catch(() => {
      // Background probe: failures are deliberately silent.
    });
  }, [autoProbeKey]);

  const patch = async (
    value: Parameters<typeof imb.tts.updateConfig>[0],
  ): Promise<void> => {
    try {
      const next = await imb.tts.updateConfig(value);
      adopt(next);
      // The main process clamps out-of-range numbers; show what was stored.
      if (value.maxChars !== undefined) {
        setMaxCharsInput(String(next.config.maxChars));
      }
      setFieldError(null);
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : String(err));
    }
  };

  const commitBaseUrl = (raw: string): void => {
    const value = raw.trim();
    try {
      // Validate locally first so a typo never round-trips as a save attempt.
      if (value.length > 0) {
        new URL(value);
        if (!/^https?:\/\//i.test(value)) throw new Error("bad protocol");
      }
    } catch {
      setUrlError(t("Service URL must be a valid http(s) URL."));
      return;
    }
    setUrlError(null);
    void patch({ baseUrl: value });
  };

  // `onValueCommit` hands over the committed text: state read here would still
  // be the pre-keystroke value when the commit fires in the same event.
  const commitModel = (raw: string = modelInput): void => {
    void patch({ model: raw.trim() });
  };

  const commitVoiceInput = (raw: string = voiceInput): void => {
    void patch({ voice: raw.trim() });
  };

  const commitMaxChars = (raw: string = maxCharsInput): void => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      setMaxCharsInput(String(state?.config.maxChars ?? ""));
      return;
    }
    void patch({ maxChars: parsed });
  };

  const commitRate = (rate: number): void => {
    setRateInput(String(rate));
    if (rateTimerRef.current !== null) clearTimeout(rateTimerRef.current);
    rateTimerRef.current = setTimeout(() => {
      rateTimerRef.current = null;
      void patch({ rate });
    }, RATE_COMMIT_DELAY_MS);
  };

  const saveKey = async (): Promise<void> => {
    try {
      adopt(await imb.tts.setKey(keyInput));
      setKeyInput("");
      setFieldError(null);
      // A new key may fix the catalog probe (e.g. after an auth failure).
      setProbeEpoch((epoch) => epoch + 1);
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : String(err));
    }
  };

  const removeKey = async (): Promise<void> => {
    try {
      adopt(await imb.tts.clearKey());
      setFieldError(null);
      setProbeEpoch((epoch) => epoch + 1);
    } catch (err) {
      setFieldError(err instanceof Error ? err.message : String(err));
    }
  };

  /**
   * Save whatever is still sitting in the text fields, then probe the service
   * for its model and voice lists. Saves first because the probe reads the
   * stored configuration.
   */
  const refreshCatalog = async (): Promise<void> => {
    setCatalogBusy(true);
    manualRefreshRef.current = true;
    setCatalogError(null);
    try {
      const draftBaseUrl = baseUrlInput.trim();
      const draftModel = modelInput.trim();
      const pending: Parameters<typeof imb.tts.updateConfig>[0] = {};
      if (state !== null && draftBaseUrl !== state.config.baseUrl) {
        pending.baseUrl = draftBaseUrl;
      }
      if (state !== null && draftModel !== state.config.model) {
        pending.model = draftModel;
      }
      if (Object.keys(pending).length > 0) {
        await imb.tts.updateConfig(pending);
      }
      const catalog = await imb.tts.refreshCatalog();
      const fresh = await imb.tts.getState();
      adopt(fresh);
      autoProbeKeyRef.current = autoProbeSignature(fresh, probeEpoch);
      setCatalogError(catalog.ok ? null : catalog.error);
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : String(err));
    } finally {
      manualRefreshRef.current = false;
      setCatalogBusy(false);
    }
  };

  if (state === null) {
    return (
      <>
        <DetailHead
          eyebrow="Voice"
          title={t("Voice")}
          sub={t("Give assistant a voice")}
        />
        <DetailBody>
          <p className="imb-voice-loading">{t("Loading…")}</p>
        </DetailBody>
      </>
    );
  }

  const config = state.config;
  const voices = state.voices;
  const hasVoiceList = voices !== null && voices.length > 0;
  const missingVoice = hasVoiceList && !voices.includes(config.voice);
  const incomplete = state.reason === "incomplete";
  const previewing = playback.speaking && playback.source === "preview";
  const canPreview = !incomplete;
  const remoteLoopback = isRemoteMode() && isLoopbackUrl(config.baseUrl);
  // PRD: suggest the TTS models first — oMLX lists `audio_stt` before
  // `audio_tts`, so the raw order would put the right choice second.
  const modelOptions = [...(state.models ?? [])].sort(
    (a, b) => Number(b.type === "audio_tts") - Number(a.type === "audio_tts"),
  );

  return (
    <>
      <DetailHead
        eyebrow="Voice"
        title={t("Voice")}
        sub={t("Give assistant a voice")}
      />
      <DetailBody>
        <div
          className={`imb-voice-status${state.reason !== "ok" ? " imb-voice-status-warn" : ""}`}
          role="status"
        >
          {statusLine(state)}
        </div>

        <Field
          label={t("Read aloud automatically")}
          hint={t(
            "When on, new reports, questions and replies in your own conversations are read out automatically. Task groups, muted conversations and progress cards are never read. When off, you can still read a single message from its Read button.",
          )}
        >
          <Toggle
            checked={config.enabled}
            label={t("Read aloud automatically")}
            onChange={(next) => {
              if (next && !config.privacyAcknowledged) {
                setConfirming(true);
                return;
              }
              void patch({ enabled: next });
            }}
          />
        </Field>

        <Field
          label={t("Service URL")}
          htmlFor="settings-tts-url"
          hint={
            remoteLoopback ? (
              <>
                {t(
                  "In remote-backend mode this address means the backend machine, not this computer.",
                )}
              </>
            ) : (
              t("OpenAI-compatible service root including /v1.")
            )
          }
          error={urlError ?? undefined}
        >
          <Input
            id="settings-tts-url"
            value={baseUrlInput}
            placeholder="http://127.0.0.1:9212/v1"
            mono
            invalid={urlError !== null}
            spellCheck={false}
            onChange={(e) => setBaseUrlInput(e.target.value)}
            onValueCommit={commitBaseUrl}
          />
        </Field>

        <Field
          label={t("API key")}
          htmlFor="settings-tts-key"
          hint={
            state.hasKey
              ? t(
                  "A key is saved (${hint}). Saving a new one replaces it; leaving it empty is fine for a service without authentication.",
                  {
                    hint: state.keyHint ?? "…",
                  },
                )
              : t(
                  "Optional: an unauthenticated local service needs none. oMLX requires the key from its own settings.",
                )
          }
        >
          <div className="imb-voice-row">
            <PasswordInput
              id="settings-tts-key"
              value={keyInput}
              placeholder={state.hasKey ? (state.keyHint ?? "") : t("API key")}
              onChange={setKeyInput}
            />
            <Button
              variant="secondary"
              size="sm"
              disabled={keyInput.trim().length === 0}
              onClick={() => void saveKey()}
            >
              {t("Save")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!state.hasKey}
              onClick={() => void removeKey()}
            >
              {t("Remove")}
            </Button>
          </div>
        </Field>

        <Field
          label={t("TTS model")}
          hint={t(
            "The TTS model to call. Use Fetch models to list what the service offers; an empty value means not configured.",
          )}
        >
          <div className="imb-voice-row">
            <ModelCombo
              id="settings-tts-model"
              value={modelInput}
              placeholder="Qwen3-TTS-12Hz-1.7B-CustomVoice-6bit"
              options={modelOptions.map((model) => ({
                value: model.id,
                note: model.type,
              }))}
              onInput={setModelInput}
              onCommit={commitModel}
              label={t("TTS model")}
            />
            <Button
              variant="secondary"
              size="sm"
              loading={catalogBusy}
              onClick={() => void refreshCatalog()}
            >
              {t("Fetch models")}
            </Button>
          </div>
        </Field>

        <Field
          label={t("Default voice")}
          hint={
            hasVoiceList
              ? missingVoice
                ? t(
                    "The default voice is empty or not offered by the service; employees that rely on it will not be read aloud.",
                  )
                : t("Default voice for employees that do not set their own.")
              : t(
                  "The service did not report a voice list; type a voice name, or leave it empty for the server default.",
                )
          }
        >
          <div className="imb-voice-row">
            {hasVoiceList ? (
              <Select
                id="settings-tts-voice"
                value={config.voice}
                options={[
                  { value: "", label: t("Server default voice") },
                  ...voices.map((voice) => ({ value: voice, label: voice })),
                ]}
                onChange={(value) => void patch({ voice: value })}
              />
            ) : (
              <Input
                id="settings-tts-voice"
                value={voiceInput}
                placeholder={t("Server default voice")}
                mono
                spellCheck={false}
                onChange={(e) => setVoiceInput(e.target.value)}
                onValueCommit={(value) => commitVoiceInput(value)}
              />
            )}
            <Button
              variant="secondary"
              size="sm"
              loading={catalogBusy}
              onClick={() => void refreshCatalog()}
            >
              {t("Refresh voices")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!canPreview}
              onClick={() => {
                if (previewing) stopTts();
                else void previewTts();
              }}
            >
              {previewing ? t("Stop") : t("Preview")}
            </Button>
          </div>
        </Field>

        <Field
          label={t("Speaking rate")}
          hint={t("Only affects playback, not how the audio is synthesised.")}
        >
          <div className="imb-voice-rate">
            <input
              type="range"
              className="imb-voice-rate-slider"
              aria-label={t("Speaking rate")}
              min={TTS_RATE_MIN}
              max={TTS_RATE_MAX}
              step={TTS_RATE_STEP}
              value={Number(rateInput)}
              onChange={(e) => commitRate(Number(e.target.value))}
            />
            <span className="imb-voice-rate-value">
              {Number(rateInput).toFixed(2)}
            </span>
            <div className="imb-voice-rate-presets">
              {TTS_RATE_PRESETS.map((rate) => (
                <button
                  key={rate}
                  type="button"
                  className={`imb-voice-rate-preset${Math.abs(Number(rateInput) - rate) < 0.001 ? " imb-voice-rate-preset-active" : ""}`}
                  onClick={() => commitRate(rate)}
                >
                  {rate === 0.85
                    ? t("Slow")
                    : rate === 1.0
                      ? t("Standard")
                      : t("Fast")}
                </button>
              ))}
            </div>
          </div>
        </Field>

        <Field label={t("Read which messages")}>
          <div className="imb-voice-kinds">
            {TTS_SPEAKABLE_KINDS.map((kind) => {
              const checked = config.kinds.includes(kind);
              return (
                <label key={kind} className="imb-voice-kind">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? [...config.kinds, kind]
                        : config.kinds.filter((k) => k !== kind);
                      void patch({
                        kinds: TTS_SPEAKABLE_KINDS.filter((k) =>
                          next.includes(k),
                        ),
                      });
                    }}
                  />
                  <span>{t(KIND_LABELS[kind])}</span>
                </label>
              );
            })}
          </div>
          {config.kinds.length === 0 && (
            <p className="imb-voice-note">
              {t("No message types are selected, so nothing is read aloud.")}
            </p>
          )}
        </Field>

        <Field
          label={t("Max characters per message")}
          htmlFor="settings-tts-max"
          hint={t(
            "Longer messages are read up to this many characters, stopping at a whole sentence. The per-message Read button always reads the full text.",
          )}
        >
          <Input
            id="settings-tts-max"
            type="number"
            min={100}
            max={4000}
            value={maxCharsInput}
            onChange={(e) => setMaxCharsInput(e.target.value)}
            onValueCommit={(value) => commitMaxChars(value)}
            onBlur={() => commitMaxChars()}
          />
        </Field>

        {(fieldError ?? state.lastError) !== null && (
          <p className="imb-voice-error" role="alert">
            {fieldError ?? state.lastError}
          </p>
        )}
        {catalogError !== null && (
          <p className="imb-voice-error" role="alert">
            {catalogError}
          </p>
        )}

        <p className="imb-voice-privacy">
          {t(
            "Reading aloud sends the plain text of a message to the service URL above to synthesise speech (it may be a cloud provider or a local service such as oMLX). Code blocks, tables and attachments are never sent.",
          )}
        </p>
      </DetailBody>

      <Modal
        open={confirming}
        onClose={() => setConfirming(false)}
        title={t("Turn on automatic reading?")}
        actions={
          <>
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              {t("Cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setConfirming(false);
                void patch({ enabled: true, privacyAcknowledged: true });
              }}
            >
              {t("Turn on")}
            </Button>
          </>
        }
      >
        <ul className="imb-voice-confirm-list">
          <li>
            {t(
              "Privacy: reading aloud sends the plain text of a message to the service URL to synthesise speech (it may be a cloud provider or a local service such as oMLX).",
            )}
          </li>
        </ul>
      </Modal>
    </>
  );
}

function statusLine(state: TtsState): string {
  const config = state.config;
  if (state.reason === "incomplete") {
    return config.enabled
      ? t(
          "Automatic reading is on, but the configuration is incomplete — it will stay silent",
        )
      : t("The configuration is incomplete — reading will stay silent");
  }
  if (state.reason === "auth-failed") {
    return config.enabled
      ? t(
          "Automatic reading is on, but the API Key is invalid or expired — it will stay silent",
        )
      : t("The API Key is invalid or expired (automatic reading is off)");
  }
  if (!config.enabled) {
    return t(
      "Automatic reading is off · you can still read a single message from its Read button",
    );
  }
  return t(
    "Automatic reading is on · OpenAI-compatible API · ${model} · ${voice} · rate ${rate}",
    {
      model: config.model,
      voice: config.voice.length > 0 ? config.voice : t("Server default voice"),
      rate: config.rate.toFixed(2),
    },
  );
}

/**
 * Identity of the background probe this state calls for: the saved URL/model,
 * whether a key exists (and its hint, so a replaced key is a new probe), the
 * explicit key-epoch bump and readiness. Voices/models are deliberately not
 * part of it — receiving a probe's own result must not trigger another probe.
 */
function autoProbeSignature(state: TtsState, epoch: number): string | null {
  if (state.reason === "incomplete") return null;
  if (!isHttpUrl(state.config.baseUrl)) return null;
  return JSON.stringify([
    state.config.baseUrl,
    state.config.model,
    state.hasKey,
    state.keyHint ?? "",
    epoch,
  ]);
}

function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  } catch {
    return false;
  }
}
