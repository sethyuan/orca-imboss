import { employeeMatchesQuery } from "@shared/employee-query";
import { matchMentionTrigger } from "@shared/mention-trigger";
import { normalizeRefName, wrapRefName } from "@shared/ref-names";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { appStore, useAppSync } from "../app-store";
import type { RefCandidate } from "../components/ref-popup";

/**
 * The chat-only `@` trigger: the employee reference picker, shared by the chat
 * composer and the ask card's answer fields so both keep one trigger pattern,
 * one candidate filter and one insertion rule.
 *
 * `#` task groups and `/` custom prompts stay with their own callers: only `@`
 * is offered in an ask card.
 */
export interface EmployeeMentionTarget {
  value: string;
  caret: number;
}

export interface EmployeeMentionOptions {
  /** When false the picker never opens and `@` stays ordinary text. */
  enabled?: boolean;
  /**
   * Wrap the picked name in backticks (`` `名字` ``, the chat message form) or
   * write it plain (the ask card echo is verbatim text, not Markdown).
   */
  wrapInCode?: boolean;
  /** Reads the bound field's live text and caret; `null` when it has none. */
  readTarget: () => EmployeeMentionTarget | null;
  /** Replaces the bound field's text and places the caret. */
  writeTarget: (value: string, caret: number) => void;
}

export interface EmployeeMentionPicker {
  /** `"@"` while the popup is open, `null` when it is closed. */
  trigger: "@" | null;
  candidates: readonly RefCandidate[];
  index: number;
  /** Open/close for the token the caret sits in. */
  onTextChanged: (value: string, caret: number) => void;
  /** Re-check after a caret move (the caret can leave the token without typing). */
  onCaretMove: () => void;
  /** `true` when the key belonged to the popup (navigation / pick / close). */
  onKeyDown: (
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => boolean;
  setIndex: (index: number) => void;
  /** Replace the typed `@query` token with the employee's reference. */
  insert: (candidate: RefCandidate) => void;
  close: () => void;
}

export function useEmployeeMention({
  enabled = true,
  wrapInCode = true,
  readTarget,
  writeTarget,
}: EmployeeMentionOptions): EmployeeMentionPicker {
  const snap = useAppSync();
  const employees = snap.data.employees.items;

  useEffect(() => {
    appStore.ensureEmployees();
  }, []);

  // The bound field changes every render (the caller passes fresh closures);
  // keeping the latest ones in refs keeps the callbacks below stable.
  const readTargetRef = useRef(readTarget);
  readTargetRef.current = readTarget;
  const writeTargetRef = useRef(writeTarget);
  writeTargetRef.current = writeTarget;

  const [open, setOpenState] = useState(false);
  // Mirrors `open` synchronously: a caret event in the same dispatch as the
  // key/Escape that closed the picker must already see it closed.
  const openRef = useRef(false);
  const setOpen = useCallback((next: boolean): void => {
    openRef.current = next;
    setOpenState(next);
  }, []);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  // Caret span of the typed `@query` token, replaced as a whole when a
  // candidate is picked.
  const [span, setSpan] = useState({ start: 0, end: 0 });

  useEffect(() => {
    if (!enabled) setOpen(false);
  }, [enabled, setOpen]);

  const candidates = useMemo((): RefCandidate[] => {
    if (!open) return [];
    return employees
      .filter(
        (employee) =>
          employeeMatchesQuery(employee, query) ||
          String(employee.id).includes(query.trim().toLowerCase()),
      )
      .map((employee) => ({
        kind: "employee" as const,
        id: employee.id,
        name: employee.name,
        role: employee.role,
      }));
  }, [open, query, employees]);

  const sync = useCallback(
    (value: string, caret: number, allowOpen: boolean): void => {
      if (!enabled) {
        setOpen(false);
        return;
      }
      const match = matchMentionTrigger(value.slice(0, caret));
      if (match === null) {
        setOpen(false);
        return;
      }
      // A caret move only keeps an already-open list in step with the token; it
      // never reopens a dismissed one (Escape stays dismissed until typing).
      if (!allowOpen && !openRef.current) return;
      setOpen(true);
      setQuery(match.query);
      setSpan({ start: match.start, end: caret });
      setIndex(0);
    },
    [enabled, setOpen],
  );

  const onTextChanged = useCallback(
    (value: string, caret: number): void => sync(value, caret, true),
    [sync],
  );

  const close = useCallback((): void => setOpen(false), [setOpen]);

  const onCaretMove = useCallback((): void => {
    const target = readTargetRef.current();
    if (target === null) {
      setOpen(false);
      return;
    }
    sync(target.value, target.caret, false);
  }, [setOpen, sync]);

  /**
   * The trigger character is not written — it only opened the popup — and a
   * trailing space is added so typing continues outside the reference, unless
   * the text already continues with whitespace. The chat composer wraps the
   * name in backticks so it stays one inline-code token
   * (`shared/ref-names.ts`); a plain field (`wrapInCode: false`) gets the name
   * alone.
   */
  const insert = useCallback(
    (candidate: RefCandidate): void => {
      if (candidate.kind !== "employee") return;
      const target = readTargetRef.current();
      if (target === null) return;
      const rest = target.value.slice(span.end);
      const raw = candidate.name || candidate.role || String(candidate.id);
      const name = wrapInCode
        ? wrapRefName(raw, candidate.id)
        : normalizeRefName(raw, candidate.id);
      const tag = name + (/^\s/.test(rest) ? "" : " ");
      const nextText = target.value.slice(0, span.start) + tag + rest;
      writeTargetRef.current(nextText, span.start + tag.length);
      setOpen(false);
    },
    [span.end, span.start, wrapInCode, setOpen],
  );

  const onKeyDown = useCallback(
    (
      event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
    ): boolean => {
      if (!open) return false;
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        return true;
      }
      // An open popup with no candidates consumes nothing but `Escape`: `Enter`
      // must still send / break the line and every character must still be
      // typed, so an empty list can never swallow the boss's input.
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
    [candidates, index, insert, open, setOpen],
  );

  return {
    trigger: open ? "@" : null,
    candidates,
    index,
    onTextChanged,
    onCaretMove,
    onKeyDown,
    setIndex,
    insert,
    close,
  };
}
