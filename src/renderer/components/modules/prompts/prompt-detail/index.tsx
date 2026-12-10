import { t } from "@shared/l10n";
import type { AgentPrompt, AgentPromptPatch } from "@shared/types";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../../button";
import { DetailBody } from "../../../detail-pane/detail-body";
import { DetailHead } from "../../../detail-pane/detail-head";
import { Field } from "../../../field";
import { Input } from "../../../input";
import { Modal } from "../../../modal";
import { Textarea } from "../../../textarea";

export interface PromptDetailProps {
  prompt: AgentPrompt;
  /**
   * Persist an edit. Debounced here (one write per pause, not per keystroke);
   * a rejection is shown under the fields and the text stays in the editor.
   */
  onPatch: (patch: AgentPromptPatch) => Promise<void>;
  onRemove: () => void;
}

const SAVE_DEBOUNCE_MS = 400;

/**
 * Settings › Prompts › one prompt. The name is the file name (and the `/name`
 * the composer shows), so it is read-only; description and body save on their
 * own debounce.
 */
export function PromptDetail({
  prompt,
  onPatch,
  onRemove,
}: PromptDetailProps): React.JSX.Element {
  const [description, setDescription] = useState(prompt.description);
  const [content, setContent] = useState(prompt.content);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const save = useCallback(
    (next: AgentPromptPatch): void => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        void onPatch(next)
          .then(() => setError(null))
          .catch((err: unknown) =>
            setError(err instanceof Error ? err.message : String(err)),
          );
      }, SAVE_DEBOUNCE_MS);
    },
    [onPatch],
  );

  // A pending debounce must not fire after the editor is gone (it would write
  // the previous prompt's text under the previous name anyway).
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <>
      <DetailHead
        eyebrow="Prompt"
        title={prompt.name}
        sub={description.split("\n")[0] || prompt.content.split("\n")[0] || "—"}
        actions={
          <Button
            variant="danger"
            size="sm"
            onClick={() => setRemoveOpen(true)}
          >
            {t("Delete")}
          </Button>
        }
      />
      <DetailBody>
        <Field
          label={t("Custom prompt name")}
          hint={t("A custom prompt is a file, so its name cannot be changed.")}
          htmlFor="prompt-detail-name"
        >
          <Input id="prompt-detail-name" value={prompt.name} readOnly />
        </Field>
        <Field
          label={t("Description")}
          hint={t("Shown under the name in the / list and in Settings.")}
          htmlFor="prompt-detail-description"
        >
          <Textarea
            id="prompt-detail-description"
            value={description}
            minHeight={64}
            placeholder={t("What this custom prompt is for.")}
            onChange={(e) => {
              setDescription(e.target.value);
              save({ description: e.target.value, content });
            }}
          />
        </Field>
        <Field
          label={t("Custom prompt body")}
          hint={t(
            "This text is pasted into the composer when the custom prompt is picked, and can be edited before sending.",
          )}
          htmlFor="prompt-detail-content"
        >
          <Textarea
            id="prompt-detail-content"
            value={content}
            minHeight={280}
            onChange={(e) => {
              setContent(e.target.value);
              save({ description, content: e.target.value });
            }}
          />
        </Field>
        {error !== null && <p className="imb-error-text">{error}</p>}
      </DetailBody>

      <Modal
        open={removeOpen}
        onClose={() => setRemoveOpen(false)}
        title={t("Delete custom prompt")}
        actions={
          <>
            <Button variant="secondary" onClick={() => setRemoveOpen(false)}>
              {t("Cancel")}
            </Button>
            <Button variant="danger" onClick={onRemove}>
              {t("Delete")}
            </Button>
          </>
        }
      >
        <p className="imb-module-note">
          {t("“${name}” will be removed from this device.", {
            name: prompt.name,
          })}
        </p>
      </Modal>
    </>
  );
}
