import { t } from "@shared/l10n";
import { previewTts, stopTts } from "../../../../tts-player";
import { Button } from "../../../button";
import { Field } from "../../../field";
import { Input } from "../../../input";
import { Select } from "../../../select";
import "./index.css";

export interface EmployeeVoiceFieldProps {
  employeeId: number;
  /** DOM id prefix for the control (`<prefix>-<employeeId>`). */
  idPrefix?: string;
  value: string;
  /** Service-reported voices for the configured model; `null` = unknown. */
  voices: readonly string[] | null;
  previewing: boolean;
  onChange: (voice: string) => void;
  onCommit: (voice: string) => void;
}

/**
 * Per-employee read-aloud voice: a Select over the service's list when it is
 * known, otherwise a free-text input (same rules as Settings › Voice's voice
 * picker). The caller renders it only while the speech service URL and model
 * are configured.
 */
export function EmployeeVoiceField({
  employeeId,
  idPrefix = "emp-voice",
  value,
  voices,
  previewing,
  onChange,
  onCommit,
}: EmployeeVoiceFieldProps): React.JSX.Element {
  const fieldId = `${idPrefix}-${employeeId}`;
  const voiceList = voices !== null && voices.length > 0 ? voices : null;
  const trimmed = value.trim();
  const missing =
    voiceList !== null && trimmed.length > 0 && !voiceList.includes(trimmed);
  return (
    <Field
      label={t("Speaking voice")}
      htmlFor={fieldId}
      hint={
        voiceList !== null
          ? t(
              "Voice used when this employee's messages are read aloud. Unset uses the default voice.",
            )
          : t(
              "The service did not report a voice list; type a voice name, or leave it empty for the server default.",
            )
      }
      error={
        missing
          ? t(
              "This voice is not offered by the current speech model; pick another one.",
            )
          : undefined
      }
    >
      <div className="imb-emp-voice-row">
        {voiceList !== null ? (
          <Select
            id={fieldId}
            value={value}
            options={[
              { value: "", label: t("Default") },
              ...voiceList.map((voice) => ({ value: voice, label: voice })),
            ]}
            onChange={onCommit}
          />
        ) : (
          <Input
            id={fieldId}
            value={value}
            placeholder={t("Default")}
            mono
            spellCheck={false}
            onChange={(e) => onChange(e.target.value)}
            onValueCommit={onCommit}
          />
        )}
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            if (previewing) stopTts();
            else void previewTts(trimmed.length > 0 ? trimmed : null);
          }}
        >
          {previewing ? t("Stop") : t("Preview")}
        </Button>
      </div>
    </Field>
  );
}
