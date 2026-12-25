import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { measureCaretAnchor } from "../caret-anchor";
import {
  computeDropdownPanelStyle,
  type DropdownPanelStyle,
} from "./use-dropdown-position";

export interface CaretPopupOptions {
  /** Panel width when the caret anchor itself is narrower. */
  minWidth?: number;
  panelMaxHeight?: number;
}

const DEFAULT_MIN_WIDTH = 280;
const DEFAULT_PANEL_MAX_HEIGHT = 250;

function sameStyle(a: DropdownPanelStyle, b: DropdownPanelStyle): boolean {
  return (
    a.top === b.top &&
    a.bottom === b.bottom &&
    a.left === b.left &&
    a.width === b.width &&
    a.maxHeight === b.maxHeight &&
    a.openUp === b.openUp
  );
}

function toCss(style: DropdownPanelStyle): CSSProperties {
  return {
    top: style.top,
    bottom: style.bottom,
    left: style.left,
    width: style.width,
    maxHeight: style.maxHeight,
  };
}

/**
 * Fixed-position a floating panel against the caret of a text field, flipping
 * above the caret when the space below is tight and clamping both axes to the
 * viewport. While `open`, the panel follows the caret as the field is typed
 * in, scrolled or resized.
 */
export function useCaretPopupPosition(
  getField: () => HTMLInputElement | HTMLTextAreaElement | null,
  open: boolean,
  {
    minWidth = DEFAULT_MIN_WIDTH,
    panelMaxHeight = DEFAULT_PANEL_MAX_HEIGHT,
  }: CaretPopupOptions = {},
): {
  panelStyle: CSSProperties | null;
  positionPanel: () => void;
} {
  const getFieldRef = useRef(getField);
  getFieldRef.current = getField;
  const [panelStyle, setPanelStyle] = useState<DropdownPanelStyle | null>(null);

  const positionPanel = useCallback((): void => {
    const field = getFieldRef.current();
    const anchor = field === null ? null : measureCaretAnchor(field);
    if (anchor === null) {
      setPanelStyle(null);
      return;
    }
    const next = computeDropdownPanelStyle(
      { top: anchor.top, bottom: anchor.bottom, left: anchor.left, width: 0 },
      window.innerWidth,
      window.innerHeight,
      minWidth,
      panelMaxHeight,
    );
    setPanelStyle((previous) =>
      previous !== null && sameStyle(previous, next) ? previous : next,
    );
  }, [minWidth, panelMaxHeight]);

  // Measure before paint so the panel never appears at a stale place first.
  useLayoutEffect(() => {
    if (open) positionPanel();
  }, [open, positionPanel]);

  useEffect(() => {
    if (!open) return;
    const reposition = (): void => positionPanel();
    const onSelectionChange = (): void => {
      const field = getFieldRef.current();
      if (field !== null && document.activeElement === field) reposition();
    };
    window.addEventListener("resize", reposition);
    // Capture: scroll does not bubble, and any ancestor scrolling moves the
    // field (and its caret) under a fixed-positioned panel.
    document.addEventListener("scroll", reposition, true);
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("scroll", reposition, true);
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [open, positionPanel]);

  return { panelStyle: panelStyle ? toCss(panelStyle) : null, positionPanel };
}
