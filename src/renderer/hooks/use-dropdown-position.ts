import { useCallback, useState, type RefObject } from "react";

export interface DropdownPanelStyle {
  /** Viewport-relative offsets; exactly one of `top`/`bottom` is a number. */
  top: number | "auto";
  bottom: number | "auto";
  left: number;
  width: number;
  maxHeight: number;
  /** True when the panel is anchored above its trigger. */
  openUp: boolean;
}

export interface DropdownAnchor {
  top: number;
  bottom: number;
  left: number;
  width: number;
}

const PANEL_GAP = 6;
const PANEL_MAX_HEIGHT = 210;
const VIEWPORT_MARGIN = 8;

/**
 * Place a dropdown panel against an anchor box: above it when the space below
 * is tight and above is roomier, and clamped to both viewport axes so the panel
 * can never be clipped by the window edge. `minWidth` keeps the panel readable
 * when the anchor is narrower (or, for a caret, zero-width).
 */
export function computeDropdownPanelStyle(
  anchor: DropdownAnchor,
  viewportW: number,
  viewportH: number,
  minWidth: number,
  panelMaxHeight: number,
): DropdownPanelStyle {
  const below = viewportH - anchor.bottom - PANEL_GAP - VIEWPORT_MARGIN;
  const above = anchor.top - PANEL_GAP - VIEWPORT_MARGIN;
  // Flip upward when the space below is tight and above is roomier.
  const openUp = below < panelMaxHeight && above > below;
  const maxHeight = Math.max(
    0,
    Math.min(panelMaxHeight, openUp ? above : below),
  );

  const width = Math.max(
    0,
    Math.min(Math.max(anchor.width, minWidth), viewportW - 2 * VIEWPORT_MARGIN),
  );
  let left = anchor.left;
  if (left + width > viewportW - VIEWPORT_MARGIN) {
    left = viewportW - VIEWPORT_MARGIN - width;
  }
  if (left < VIEWPORT_MARGIN) left = VIEWPORT_MARGIN;

  return openUp
    ? {
        top: "auto",
        bottom: viewportH - anchor.top + PANEL_GAP,
        left,
        width,
        maxHeight,
        openUp,
      }
    : {
        top: anchor.bottom + PANEL_GAP,
        bottom: "auto",
        left,
        width,
        maxHeight,
        openUp,
      };
}

/**
 * Fixed-position a dropdown panel against its trigger, flipping above the
 * trigger when there is more room there and clamping both axes to the
 * viewport so the panel can never be clipped by the window edge.
 *
 * When opened upward the panel is anchored by `bottom` (with `top: auto`) so
 * its far edge grows away from the trigger; this needs no content measurement
 * and therefore no first-frame reposition. The portaled panel must be styled
 * `position: fixed` with the returned offsets.
 *
 * `minWidth` keeps the panel readable when the trigger is a small inline
 * control (e.g. the compact tag button in a list row).
 */
export function useDropdownPosition(
  rootRef: RefObject<HTMLElement | null>,
  minWidth = 0,
  panelMaxHeight = PANEL_MAX_HEIGHT,
): {
  panelStyle: DropdownPanelStyle | null;
  positionPanel: () => void;
} {
  const [panelStyle, setPanelStyle] = useState<DropdownPanelStyle | null>(null);

  const positionPanel = useCallback((): void => {
    const el = rootRef.current;
    if (!el) return;
    setPanelStyle(
      computeDropdownPanelStyle(
        el.getBoundingClientRect(),
        window.innerWidth,
        window.innerHeight,
        minWidth,
        panelMaxHeight,
      ),
    );
  }, [rootRef, minWidth, panelMaxHeight]);

  return { panelStyle, positionPanel };
}
