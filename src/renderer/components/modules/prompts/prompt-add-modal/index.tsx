import { t } from "@shared/l10n";
import type { AgentPromptInput } from "@shared/types";
import { useState } from "react";
import { Button } from "../../../button";
import { Field } from "../../../field";
import { Input } from "../../../input";
import { Modal } from "../../../modal";
import { Textarea } from "../../../textarea";

export interface PromptAddModalProps {
  open: boolean;
  onClose: () => void;
  /** Returns false when the prompt could not be created (the modal stays open). */
  onCreate: (input: AgentPromptInput) => Promise<boolean>;
}

/**
 * The name rule the app creates prompts under (`src/main/agent/prompts.ts`
 * enforces the same one). Files that already exist may be named differently;
 * only what this modal creates is constrained.
 */
const PROMPT_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function PromptAddModal({
  open,
  onClose,
  onCreate,
}: PromptAddModalProps): React.JSX.Element {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reset = (): void => {
    setName("");
    setDescription("");
    setContent("");
    setError(null);
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    const safeName = name.trim();
    if (!PROMPT_NAME_RE.test(safeName)) {
      setError(
        t(
          "Custom prompt names use lowercase letters, digits and dashes (1-64 characters).",
        ),
      );
      return;
    }
    if (content.trim().length === 0) {
      setError(t("Please enter the custom prompt body."));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const ok = await onCreate({
        name: safeName,
        description,
        content,
      });
      if (ok) {
        reset();
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) {
          reset();
          onClose();
        }
      }}
      title={t("New custom prompt")}
      sub={t(
        "A reusable message: pick it from the composer with / and edit it before sending.",
      )}
      error={error ?? undefined}
      actions={
        <>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              reset();
              onClose();
            }}
          >
            {t("Cancel")}
          </Button>
          <Button loading={busy} onClick={() => void submit()}>
            {t("Create")}
          </Button>
        </>
      }
    >
      <Field
        label={t("Custom prompt name")}
        hint={t(
          "Lowercase letters, digits and dashes; you pick it with / in a composer.",
        )}
        htmlFor="prompt-new-name"
      >
        <Input
          id="prompt-new-name"
          value={name}
          placeholder={t("e.g. review-my-code")}
          data-autofocus
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field
        label={t("Description")}
        hint={t("Optional, one line.")}
        htmlFor="prompt-new-description"
      >
        <Textarea
          id="prompt-new-description"
          value={description}
          placeholder={t("What this custom prompt is for.")}
          minHeight={60}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      <Field label={t("Custom prompt body")} htmlFor="prompt-new-content">
        <Textarea
          id="prompt-new-content"
          value={content}
          placeholder={t("The text that will be pasted into your message.")}
          onChange={(e) => setContent(e.target.value)}
        />
      </Field>
    </Modal>
  );
}
