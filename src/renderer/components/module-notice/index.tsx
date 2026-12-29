import { t } from "@shared/l10n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cls } from "reactutils";
import { IconX } from "../icons";
import "./index.css";

/**
 * Module-level notice: a bottom-centre toast for an informational result, or a
 * dismissible error banner.
 *
 * The status tone is informational and auto-dismisses via `useModuleNotice`
 * (`role="status"`). The error tone is an `alert`, is never auto-dismissed, and
 * carries the same × close button; `inline` renders it in flow (above a composer
 * or at the end of a view) so it can never cover the controls underneath.
 */

/** How long a notice stays on screen (matches the app's other result flashes). */
export const MODULE_NOTICE_MS = 5000;

export type NoticeTone = "status" | "error";

export interface ModuleNoticeProps {
  message: string;
  onDismiss: () => void;
  /** `error` uses the danger recipe and `role="alert"`; default `status`. */
  tone?: NoticeTone;
  /** In-flow strip instead of the fixed bottom-centre toast. */
  inline?: boolean;
}

/** The notice itself; use `useModuleNotice` for the info toast's state + timer. */
export function ModuleNotice({
  message,
  onDismiss,
  tone = "status",
  inline = false,
}: ModuleNoticeProps): React.JSX.Element {
  return (
    <div
      className={cls(
        "imb-module-notice",
        tone === "error" && "imb-module-notice--error",
        inline && "imb-module-notice--inline",
      )}
      role={tone === "error" ? "alert" : "status"}
    >
      <span>{message}</span>
      <button
        type="button"
        className="imb-module-notice-close"
        aria-label={t("Close")}
        title={t("Close")}
        onClick={onDismiss}
      >
        <IconX className="imb-icon imb-sm" />
      </button>
    </div>
  );
}

export interface ModuleNoticeState {
  notice: string | null;
  /** Replace (and re-time) the current notice. */
  show: (message: string) => void;
  /** Hide immediately and cancel the timer. */
  dismiss: () => void;
}

/**
 * State + auto-dismiss timer for `ModuleNotice`. The timer is cleared on
 * unmount so a module switch never leaves a stray `setState` behind.
 */
export function useModuleNotice(
  durationMs: number = MODULE_NOTICE_MS,
): ModuleNoticeState {
  const [notice, setNotice] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dismiss = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setNotice(null);
  }, []);

  const show = useCallback(
    (message: string): void => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      setNotice(message);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setNotice(null);
      }, durationMs);
    },
    [durationMs],
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  // Stable identity while the message is unchanged, so callers can list the
  // whole state object in a `useCallback`/`useEffect` dependency array.
  return useMemo(() => ({ notice, show, dismiss }), [notice, show, dismiss]);
}
