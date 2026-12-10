/**
 * One prompt template the boss manages in Settings › Prompts. Backed by
 * `<agent-dir>/prompts/<name>.md` (see `src/main/agent/prompts.ts`); the file
 * stem is the name, `description` is the frontmatter hint and `content` is the
 * body the composer inserts.
 */
export interface AgentPrompt {
  name: string;
  description: string;
  content: string;
}

/** Payload of `prompts:create`. */
export interface AgentPromptInput {
  name: string;
  description: string;
  content: string;
}

/** Payload of `prompts:update` — the name is the file, so it never changes. */
export interface AgentPromptPatch {
  description: string;
  content: string;
}
