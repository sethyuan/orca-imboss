import { t } from "@shared/l10n";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { cls } from "reactutils";
import { IconChevronDown } from "../../../icons";
import { Input } from "../../../input";

export interface ModelComboOption {
  value: string;
  /** Muted gloss after the label (the server's model type, when known). */
  note?: string | null;
}

export interface ModelComboProps {
  id: string;
  /** Current text (free-form: it may be a value that is not in `options`). */
  value: string;
  placeholder?: string;
  /** Suggestions to offer; an empty list renders as a plain input with no caret. */
  options: ModelComboOption[];
  /** Every keystroke. */
  onInput: (value: string) => void;
  /** The value to persist (commit on blur, Enter, or picking a suggestion). */
  onCommit: (value: string) => void;
  label?: string;
}

/**
 * Free-text model field with its own suggestion list — the model must remain
 * hand-typable (services do not always list every usable model), so it cannot
 * be the fixed-option `Select`. Chromium draws its own arrow for a native
 * `datalist` whenever suggestions exist, which doubled up with the Select-style
 * caret, so the list is rendered here instead (same panel/option classes as
 * `Select`) and no datalist is attached at all.
 */
export function ModelCombo({
  id,
  value,
  placeholder,
  options,
  onInput,
  onCommit,
  label,
}: ModelComboProps): React.JSX.Element {
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const hasOptions = options.length > 0;
  const visible = useMemo(() => {
    const needle = value.trim().toLowerCase();
    if (needle.length === 0) return options;
    // An exact pick keeps the whole list reachable (so switching is one click).
    if (options.some((option) => option.value === value)) return options;
    return options.filter(
      (option) =>
        option.value.toLowerCase().includes(needle) ||
        (option.note ?? "").toLowerCase().includes(needle),
    );
  }, [options, value]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, [open]);

  const showPanel = open && hasOptions && visible.length > 0;

  const pick = (next: string): void => {
    onInput(next);
    onCommit(next);
    setOpen(false);
    setActive(-1);
  };

  const openPanel = (): void => {
    if (!hasOptions) return;
    setOpen(true);
    const index = visible.findIndex((option) => option.value === value);
    setActive(index >= 0 ? index : visible.length > 0 ? 0 : -1);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Escape") {
      setOpen(false);
      return;
    }
    if (!hasOptions) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openPanel();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((current) => {
        const size = visible.length;
        if (size === 0) return -1;
        const next = current < 0 ? 0 : (current + step + size) % size;
        return next;
      });
      return;
    }
    if (event.key === "Enter") {
      if (open && active >= 0 && active < visible.length) {
        event.preventDefault();
        pick(visible[active]!.value);
      } else {
        setOpen(false);
      }
    }
  };

  return (
    <div
      className="imb-select-wrap imb-voice-model-wrap"
      ref={rootRef}
      onBlur={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node)) {
          setOpen(false);
        }
      }}
    >
      <Input
        id={id}
        className="imb-voice-model-input"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        role="combobox"
        aria-expanded={showPanel}
        aria-controls={showPanel ? listboxId : undefined}
        aria-autocomplete="list"
        aria-label={label}
        onFocus={() => openPanel()}
        onClick={() => openPanel()}
        onChange={(event) => {
          onInput(event.target.value);
          if (hasOptions) setOpen(true);
        }}
        onKeyDown={onKeyDown}
        onValueCommit={(next) => onCommit(next)}
        onBlur={() => onCommit(value)}
      />
      {hasOptions && (
        <button
          type="button"
          className="imb-voice-model-toggle"
          tabIndex={-1}
          aria-label={t("Show models")}
          title={t("Show models")}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (open) setOpen(false);
            else openPanel();
          }}
        >
          <IconChevronDown
            className={cls(
              "imb-icon",
              "imb-sm",
              "imb-voice-model-caret",
              open && "imb-is-open",
            )}
          />
        </button>
      )}
      {showPanel && (
        <ul
          className="imb-select-panel imb-menu-surface imb-voice-model-panel"
          id={listboxId}
          role="listbox"
        >
          {visible.map((option, index) => (
            <li
              key={option.value}
              role="option"
              aria-selected={option.value === value}
              className={cls(
                "imb-select-option imb-menu-row",
                index === active && "imb-is-active",
                option.value === value && "imb-is-selected",
              )}
              onMouseEnter={() => setActive(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(option.value)}
            >
              <span
                className={cls(
                  "imb-select-option-label",
                  option.note && "imb-has-note",
                )}
              >
                {option.note ? (
                  <>
                    <span className="imb-select-value-main">
                      {option.value}
                    </span>
                    <span className="imb-select-note">{option.note}</span>
                  </>
                ) : (
                  option.value
                )}
              </span>
              {option.value === value && (
                <span className="imb-select-check" aria-hidden="true">
                  ✓
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
