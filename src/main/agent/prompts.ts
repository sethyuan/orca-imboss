/**
 * The boss's own prompt templates ("custom prompts").
 *
 * A prompt is one Markdown file in `<agent-dir>/prompts/<name>.md`, which is
 * exactly where the Pi SDK discovers prompt templates: the file stem is the
 * template name (`/review`) and the body is what gets inserted. The app owns
 * that folder the way it owns `agent/skills` — the Settings › Prompts page and
 * the built-in `prompt-management` skill both read/write these files, and
 * nothing else does.
 *
 * The app never hands a `/name` message to Pi (see `expandLeadingPromptCommand`
 * and `.pi/facts/custom-prompts-research.md`): Pi would treat everything after
 * the name — including the `[Comments]` / `[Attachments]` blocks this app
 * appends — as template arguments and drop them.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { join, resolve, sep } from "path";
import type {
  AgentPrompt,
  AgentPromptInput,
  AgentPromptPatch,
} from "@shared/types";
import { getAgentPromptsDir } from "../data-dir";
import { parseSkillFrontmatter } from "./skill-metadata";

/** Extension of a prompt template file (Pi loads `.md` children only). */
const PROMPT_EXT = ".md";

/**
 * Names the app creates: lowercase letters, digits and single dashes, the same
 * rule Skills use. It is also what keeps a `/name` token path-safe, since the
 * name becomes a file name.
 */
const PROMPT_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

/**
 * Loose shape for names that already exist on disk (hand-written files, an
 * imported folder, a file the assistant created): they may use anything that
 * cannot escape the prompts folder, so they stay listed and deletable instead
 * of becoming invisible garbage.
 */
const ANY_SAFE_NAME_RE = /^[^/\\\u0000-\u001f]{1,128}$/;

/** Frontmatter `description` cap (it is rendered on one line). */
const MAX_DESCRIPTION_LENGTH = 200;

/** Body cap. Prompts are pasted into a message, so they must stay small. */
const MAX_CONTENT_LENGTH = 64 * 1024;

/** How much of the body's first line Pi uses as the fallback description. */
const FALLBACK_DESCRIPTION_LENGTH = 60;

/** Whether `name` is a name the app is willing to create. */
function isValidPromptName(name: string): boolean {
  return PROMPT_NAME_RE.test(name);
}

/** Whether `name` may address an existing file (no traversal, no controls). */
function isAddressableName(name: string): boolean {
  return ANY_SAFE_NAME_RE.test(name) && name !== "." && name !== "..";
}

/** Absolute path of a prompt file, or `null` when `name` cannot be one. */
function promptFilePath(name: string): string | null {
  if (!isAddressableName(name)) return null;
  const root = resolve(getAgentPromptsDir());
  const file = resolve(join(root, `${name}${PROMPT_EXT}`));
  // `isAddressableName` already rejects separators; this keeps the guarantee
  // even if that regex is ever loosened.
  return file.startsWith(`${root}${sep}`) ? file : null;
}

/** Split a prompt file into its frontmatter (if any) and its body. */
function splitPromptFile(raw: string): {
  frontmatter: string | null;
  body: string;
} {
  const text = raw.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match === null) return { frontmatter: null, body: text.trim() };
  return {
    frontmatter: match[1] ?? "",
    body: text.slice(match[0].length).trim(),
  };
}

/**
 * The description shown in the UI: the frontmatter value, else the body's first
 * non-empty line — the same fallback Pi applies, so the list never claims a
 * description the model will not see.
 */
function promptDescription(frontmatter: string | null, body: string): string {
  const declared =
    frontmatter === null
      ? null
      : parseSkillFrontmatter(frontmatter).description;
  if (declared !== null && declared.trim().length > 0) return declared.trim();
  const firstLine =
    body.split("\n").find((line) => line.trim().length > 0) ?? "";
  const trimmed = firstLine.trim();
  return trimmed.length > FALLBACK_DESCRIPTION_LENGTH
    ? `${trimmed.slice(0, FALLBACK_DESCRIPTION_LENGTH)}...`
    : trimmed;
}

/** Parse one prompt file. Throws only on an unreadable file. */
function readPromptFile(name: string, file: string): AgentPrompt {
  const { frontmatter, body } = splitPromptFile(readFileSync(file, "utf8"));
  return {
    name,
    description: promptDescription(frontmatter, body),
    content: body,
  };
}

/** Render a prompt file: frontmatter (only when there is a description) + body. */
function renderPromptFile(description: string, content: string): string {
  const oneLine = description.replace(/[\r\n]+/g, " ").trim();
  const body = `${content.trim()}\n`;
  return oneLine.length === 0
    ? body
    : `---\ndescription: ${oneLine}\n---\n\n${body}`;
}

/** Trim + cap a description; newlines would break the YAML frontmatter. */
function normalizeDescription(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, MAX_DESCRIPTION_LENGTH);
}

/** Ensure the prompts folder exists (it is not created at startup). */
function ensurePromptsDir(): void {
  mkdirSync(getAgentPromptsDir(), { recursive: true });
}

/**
 * Every prompt on disk, ordered `name ASC`.
 *
 * Best-effort by design: a missing folder yields `[]` and an unreadable file is
 * skipped, so a broken prompt can never take the Settings page down.
 */
export function listPrompts(): AgentPrompt[] {
  let entries: string[];
  try {
    entries = readdirSync(getAgentPromptsDir());
  } catch {
    return [];
  }
  const prompts: AgentPrompt[] = [];
  for (const entry of entries) {
    if (entry.startsWith(".") || !entry.endsWith(PROMPT_EXT)) continue;
    const name = entry.slice(0, -PROMPT_EXT.length);
    const file = promptFilePath(name);
    if (file === null) continue;
    try {
      if (!statSync(file).isFile()) continue;
      prompts.push(readPromptFile(name, file));
    } catch {
      continue;
    }
  }
  return prompts.sort((a, b) => a.name.localeCompare(b.name));
}

/** One prompt, or `null` when the file does not exist. */
function getPrompt(name: string): AgentPrompt | null {
  const file = promptFilePath(name);
  if (file === null || !existsSync(file)) return null;
  try {
    return readPromptFile(name, file);
  } catch {
    return null;
  }
}

/** Validate a create payload (throws with a message the UI can show). */
function validatePromptInput(input: AgentPromptInput): AgentPromptInput {
  if (!isValidPromptName(input.name)) {
    throw new Error(
      "Custom prompt names use lowercase letters, digits and dashes (1-64 characters).",
    );
  }
  const content = input.content.trim();
  if (content.length === 0) throw new Error("A custom prompt needs a body.");
  if (content.length > MAX_CONTENT_LENGTH) {
    throw new Error("That custom prompt is too long.");
  }
  return {
    name: input.name,
    description: normalizeDescription(input.description),
    content,
  };
}

/** Create one prompt file. Refuses to overwrite an existing name. */
export function createPrompt(input: AgentPromptInput): AgentPrompt {
  const safe = validatePromptInput(input);
  const file = promptFilePath(safe.name);
  if (file === null) throw new Error("Invalid custom prompt name.");
  if (existsSync(file))
    throw new Error(`A custom prompt named "${safe.name}" already exists.`);
  ensurePromptsDir();
  writeFileSync(file, renderPromptFile(safe.description, safe.content), "utf8");
  return {
    name: safe.name,
    description: safe.description,
    content: safe.content,
  };
}

/** Rewrite one existing prompt (the name is the file, so it cannot change). */
export function updatePrompt(
  name: string,
  patch: AgentPromptPatch,
): AgentPrompt {
  const file = promptFilePath(name);
  if (file === null) throw new Error("Invalid custom prompt name.");
  if (!existsSync(file)) throw new Error(`No custom prompt named "${name}".`);
  const content = patch.content.trim();
  if (content.length === 0) throw new Error("A custom prompt needs a body.");
  if (content.length > MAX_CONTENT_LENGTH)
    throw new Error("That custom prompt is too long.");
  const description = normalizeDescription(patch.description);
  writeFileSync(file, renderPromptFile(description, content), "utf8");
  return { name, description, content };
}

/** Delete one prompt file. */
export function deletePrompt(name: string): void {
  const file = promptFilePath(name);
  if (file === null) throw new Error("Invalid custom prompt name.");
  if (!existsSync(file)) throw new Error(`No custom prompt named "${name}".`);
  rmSync(file, { force: true });
}

/**
 * Replace a typed `/name …` with the prompt's body (plus whatever the boss
 * typed after the name), or return `text` untouched.
 *
 * This is the safety net behind the composer's `/` picker: a hand-typed
 * `/name` must never reach Pi, because Pi would expand it and treat the
 * `[Comments]` / boss-direct hint / `[Attachments]` blocks this app appends as
 * template arguments — silently dropping them. The composer inserts the body
 * itself, so this only fires when the popup was dismissed or the message came
 * from another client.
 *
 * Names that could not have been created by the app (mixed case, spaces) are
 * left alone: `/usr/bin/env …` and `1/2` are ordinary text, not commands.
 */
export function expandLeadingPromptCommand(text: string): string {
  if (!text.startsWith("/")) return text;
  // Pi's own split, minus the parameters: `/name` alone or `/name <rest>`.
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (match === null) return text;
  const name = match[1] ?? "";
  if (!isValidPromptName(name)) return text;
  const prompt = getPrompt(name);
  if (prompt === null) return text;
  const rest = (match[2] ?? "").trim();
  return rest.length === 0 ? prompt.content : `${prompt.content}\n\n${rest}`;
}
