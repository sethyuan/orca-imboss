import type { AgentPromptInput, AgentPromptPatch } from "@shared/types";
import {
  createPrompt,
  deletePrompt,
  listPrompts,
  updatePrompt,
} from "../agent/prompts";
import { assertObject, assertString } from "./helpers";
import type { Binder } from "../rpc/types";

/**
 * Prompt templates (`~/.imboss/agent/prompts/<name>.md`): list and manage.
 *
 * The files are the source of truth — the Pi SDK loads them as `/name`
 * templates and the assistant edits them directly through the built-in
 * `prompt-management` skill — so this is a thin, validating shell over
 * `agent/prompts.ts`. Mutations return the new state and the two readers (the
 * Settings page and the composer's `/` popup) re-list on entry, which is what
 * makes an edit made outside the app visible without an event channel.
 */
export function registerPromptHandlers(bind: Binder): void {
  bind("prompts:list", () => listPrompts());

  bind("prompts:create", (_ctx, input: unknown) =>
    createPrompt(validateInput(input)),
  );

  bind("prompts:update", (_ctx, name: unknown, patch: unknown) =>
    updatePrompt(
      assertString(name, "custom prompt name"),
      validatePatch(patch),
    ),
  );

  bind("prompts:remove", (_ctx, name: unknown) => {
    deletePrompt(assertString(name, "custom prompt name"));
    return true;
  });
}

/** Narrow a create payload (every field is untrusted renderer input). */
function validateInput(value: unknown): AgentPromptInput {
  const record = assertObject(value, "custom prompt");
  return {
    name: assertString(record["name"], "custom prompt name"),
    description: optionalString(
      record["description"],
      "custom prompt description",
    ),
    content: assertString(record["content"], "custom prompt body"),
  };
}

/** Narrow an update payload (the name travels as its own argument). */
function validatePatch(value: unknown): AgentPromptPatch {
  const record = assertObject(value, "custom prompt");
  return {
    description: optionalString(
      record["description"],
      "custom prompt description",
    ),
    content: assertString(record["content"], "custom prompt body"),
  };
}

/** A description is optional: absent/null means "no description". */
function optionalString(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  return assertString(value, field);
}
