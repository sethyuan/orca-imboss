import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useComposition } from "../../hooks/use-composition";
import { useDropdownPosition } from "../../hooks/use-dropdown-position";
import { useEmployeeMention } from "../../hooks/use-employee-mention";
import { RefPopup } from "../ref-popup";

/** Popup geometry of the mention list anchored to a form field. */
const POPUP_MIN_WIDTH = 280;
const POPUP_MAX_HEIGHT = 250;

export interface MentionFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Render a `<textarea>` instead of an `<input>`. */
  multiline?: boolean;
  className?: string;
  placeholder?: string;
  disabled?: boolean;
  maxLength?: number;
}

/**
 * A controlled text field that offers the `@` employee picker.
 *
 * The popup is portaled and fixed-positioned against the field: the ask card
 * lives inside the scrolling thread, where an absolutely positioned panel would
 * be clipped (and its offsets invalid after a scroll). Text inserted is the
 * employee's plain name — the answer card echoes it back verbatim in a disabled
 * field, so a backtick-wrapped reference would show its backticks there.
 */
export function MentionField({
  value,
  onChange,
  multiline = false,
  className,
  placeholder,
  disabled = false,
  maxLength,
}: MentionFieldProps): React.JSX.Element {
  const fieldRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const [pendingCaret, setPendingCaret] = useState<number | null>(null);
  const composition = useComposition();

  const mention = useEmployeeMention({
    enabled: !disabled,
    wrapInCode: false,
    readTarget: () => {
      const field = fieldRef.current;
      if (field === null) return null;
      return {
        value: field.value,
        caret: field.selectionStart ?? field.value.length,
      };
    },
    writeTarget: (next, caret) => {
      setPendingCaret(caret);
      onChange(next);
    },
  });

  // A controlled field re-renders with the new value before its caret can be
  // placed, so the caret is put back after the commit.
  useLayoutEffect(() => {
    if (pendingCaret === null) return;
    const field = fieldRef.current;
    if (field !== null) {
      field.focus();
      field.setSelectionRange(pendingCaret, pendingCaret);
    }
    setPendingCaret(null);
  }, [pendingCaret]);

  const { panelStyle, positionPanel } = useDropdownPosition(
    fieldRef,
    POPUP_MIN_WIDTH,
    POPUP_MAX_HEIGHT,
  );
  const trigger = mention.trigger;

  // Place the panel before paint: `panelStyle` may still hold the previous
  // open's offsets for one render.
  useLayoutEffect(() => {
    if (trigger !== null) positionPanel();
  }, [trigger, positionPanel]);

  useEffect(() => {
    if (trigger === null) return;
    const reposition = (): void => positionPanel();
    window.addEventListener("resize", reposition);
    document.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("scroll", reposition, true);
    };
  }, [trigger, positionPanel]);

  const handleChange = (
    event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    const field = event.currentTarget;
    onChange(field.value);
    if (composition.shouldCommit(field.value)) {
      mention.onTextChanged(
        field.value,
        field.selectionStart ?? field.value.length,
      );
    }
  };

  const handleKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    if (composition.isComposing() || event.nativeEvent.isComposing) return;
    mention.onKeyDown(event);
  };

  const handleSelect = (): void => {
    if (composition.isComposing()) return;
    mention.onCaretMove();
  };

  const handleBlur = (): void => {
    mention.close();
  };

  const handleCompositionStart = (): void => {
    composition.onCompositionStart();
  };

  const handleCompositionEnd = (
    event: React.CompositionEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    const field = event.currentTarget;
    composition.onCompositionEnd(field.value);
    mention.onTextChanged(
      field.value,
      field.selectionStart ?? field.value.length,
    );
  };

  const setField = useCallback(
    (node: HTMLInputElement | HTMLTextAreaElement | null): void => {
      fieldRef.current = node;
    },
    [],
  );

  const popup =
    trigger !== null && panelStyle !== null
      ? createPortal(
          <RefPopup
            trigger={trigger}
            candidates={mention.candidates}
            selectedIndex={mention.index}
            onSelect={mention.insert}
            onHoverIndex={mention.setIndex}
            style={{
              top: panelStyle.top,
              bottom: panelStyle.bottom,
              left: panelStyle.left,
              width: panelStyle.width,
              maxHeight: panelStyle.maxHeight,
              right: "auto",
            }}
          />,
          document.body,
        )
      : null;

  const shared = {
    ref: setField,
    className,
    value,
    placeholder,
    disabled,
    maxLength,
    onChange: handleChange,
    onKeyDown: handleKeyDown,
    onSelect: handleSelect,
    onBlur: handleBlur,
    onCompositionStart: handleCompositionStart,
    onCompositionEnd: handleCompositionEnd,
  };

  return (
    <>
      {multiline ? <textarea {...shared} /> : <input {...shared} />}
      {popup}
    </>
  );
}
