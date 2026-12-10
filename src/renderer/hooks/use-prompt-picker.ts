import { useCallback, useEffect, useMemo, useState } from "react";
import type { RefObject } from "react";
import type { AgentPrompt } from "@shared/types";
import type { ComposerHandle } from "../components/modules/chat/composer-card";
import type { RefCandidate } from "../components/ref-popup";

/**
 * The composer's `/` trigger, shared by both composers (chat and employee
 * session).
 *
 * Picking a prompt pastes its **body** into the message instead of the command:
 * the boss then edits ordinary text, and nothing is left for the agent runtime
 * to expand — a `/name` left in the text would be expanded there, which swallows
 * the `[Comments]` / `[Attachments]` blocks this app appends after it (see
 * `main/agent/prompts.ts`).
 *
 * The trigger only matches as the **first character** of the message, so a path,
 * a fraction or a URL never opens the list.
 */
export interface PromptPicker {
  /** `"/"` while the list is open, `null` when it is closed. */
  trigger: "/" | null;
  candidates: readonly RefCandidate[];
  index: number;
  loading: boolean;
  /** Open/close for the token the caret sits in. */
  onTextChanged: (value: string, caret: number) => void;
  /** Re-check after a caret move (the caret can leave the token without typing). */
  onCaretMove: () => void;
  /** `true` when the key belonged to the popup (navigation / pick / close). */
  onKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  setIndex: (index: number) => void;
  /** Paste one candidate's body at the token. */
  insert: (candidate: RefCandidate) => void;
  close: () => void;
}

/** `/query-to-the-caret`, anchored at the message start. */
const PROMPT_TRIGGER_RE = /^\/([^\s/]*)$/;

export function usePromptPicker(
  card: RefObject<ComposerHandle | null>,
): PromptPicker {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  // Span of the typed `/query` token (replaced as a whole when one is picked).
  const [span, setSpan] = useState({ start: 0, end: 0 });
  const [prompts, setPrompts] = useState<AgentPrompt[]>([]);
  const [loading, setLoading] = useState(false);

  // The list is read every time the popup opens: prompts are plain files the
  // boss (or the assistant, through the built-in `prompt-management` skill) can
  // create or edit while this composer stays mounted.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    void imb.prompts
      .list()
      .then((list) => {
        if (!alive) return;
        setPrompts(list);
        setLoading(false);
      })
      .catch((err) => {
        if (!alive) return;
        // Defensive: a failed read leaves an empty list (the composer keeps
        // working as plain text) and is reported rather than swallowed.
        console.error(
          "[prompt-picker] prompts",
          err instanceof Error ? err.message : err,
        );
        setPrompts([]);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open]);

  const candidates = useMemo((): RefCandidate[] => {
    if (!open) return [];
    const needle = query.toLowerCase().trim();
    return prompts
      .filter(
        (prompt) =>
          needle.length === 0 ||
          prompt.name.toLowerCase().includes(needle) ||
          prompt.description.toLowerCase().includes(needle),
      )
      .map((prompt) => ({
        kind: "prompt" as const,
        name: prompt.name,
        description: prompt.description,
        content: prompt.content,
      }));
  }, [open, query, prompts]);

  const onTextChanged = useCallback((value: string, caret: number): void => {
    const match = PROMPT_TRIGGER_RE.exec(value.slice(0, caret));
    if (match === null) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setQuery(match[1] ?? "");
    setSpan({ start: 0, end: caret });
    setIndex(0);
  }, []);

  const onCaretMove = useCallback((): void => {
    const textarea = card.current?.textarea() ?? null;
    if (textarea === null) return;
    if (
      !PROMPT_TRIGGER_RE.test(
        textarea.value.slice(0, textarea.selectionStart ?? 0),
      )
    ) {
      setOpen(false);
    }
  }, [card]);

  const insert = useCallback(
    (candidate: RefCandidate): void => {
      if (candidate.kind !== "prompt") return;
      const handle = card.current;
      // The textarea is uncontrolled: the DOM owns the live value, so rebuild
      // the text from it rather than from a possibly stale snapshot.
      const prevText = handle?.textarea()?.value ?? "";
      const rest = prevText.slice(span.end);
      const body = candidate.content.trim();
      // Nothing is added around the body: no trailing newline, no blank line
      // before text that already follows the token. A single newline only when
      // the following text would otherwise run into the body.
      const separator = rest.length > 0 && !/^\s/.test(rest) ? "\n" : "";
      const inserted = `${body}${separator}`;
      handle?.setText(
        prevText.slice(0, span.start) + inserted + rest,
        span.start + inserted.length,
      );
      // A prompt can be a whole page: bring the caret's line into view instead
      // of leaving it below the textarea's scroll window.
      handle?.revealCaret();
      setOpen(false);
    },
    [card, span.end, span.start],
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!open) return false;
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        return true;
      }
      // An empty list consumes nothing but `Escape`: `Enter` must still send
      // and every character must still be typed, so an empty popup can never
      // swallow the boss's input.
      if (candidates.length === 0) return false;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setIndex((i) => (i + 1) % candidates.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setIndex((i) => (i - 1 + candidates.length) % candidates.length);
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = candidates[index] ?? candidates[0];
        if (chosen) insert(chosen);
        return true;
      }
      return false;
    },
    [candidates, index, insert, open],
  );

  return {
    trigger: open ? "/" : null,
    candidates,
    index,
    loading,
    onTextChanged,
    onCaretMove,
    onKeyDown,
    setIndex,
    insert,
    close: () => setOpen(false),
  };
}
