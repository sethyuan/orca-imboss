/** Viewport-relative box of the text line a field's caret sits on. */
export interface CaretAnchor {
  left: number;
  top: number;
  bottom: number;
  height: number;
}

type TextField = HTMLInputElement | HTMLTextAreaElement;

const COPIED_STYLE_PROPERTIES = [
  "direction",
  "font-family",
  "font-size",
  "font-stretch",
  "font-style",
  "font-variant",
  "font-weight",
  "letter-spacing",
  "line-height",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "tab-size",
  "text-align",
  "text-indent",
  "text-transform",
  "word-break",
  "word-spacing",
  "overflow-wrap",
] as const;

/**
 * Measure the caret of an `<input>` / `<textarea>` in viewport coordinates.
 *
 * There is no DOM API for a caret rectangle, so a hidden mirror with the
 * field's text metrics is laid out with a zero-width marker at the caret; the
 * marker's box gives the line and column. The field's border, padding (copied
 * into the mirror), and scroll offset are then applied to reach viewport
 * coordinates. Returns `null` when the field has no layout box.
 */
export function measureCaretAnchor(
  field: TextField,
  position?: number,
): CaretAnchor | null {
  const style = window.getComputedStyle(field);
  const fieldRect = field.getBoundingClientRect();
  if (fieldRect.width === 0 && fieldRect.height === 0) return null;

  const value = field.value;
  const requested =
    position ??
    (typeof field.selectionStart === "number"
      ? field.selectionStart
      : value.length);
  const caret = Math.min(Math.max(requested, 0), value.length);
  const isTextarea = field.tagName === "TEXTAREA";

  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.position = "absolute";
  mirror.style.top = "0";
  mirror.style.left = "-10000px";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.boxSizing = "border-box";
  mirror.style.border = "0";
  mirror.style.margin = "0";
  mirror.style.width = `${field.clientWidth}px`;
  mirror.style.height = "auto";
  mirror.style.overflow = "hidden";
  for (const property of COPIED_STYLE_PROPERTIES) {
    mirror.style.setProperty(property, style.getPropertyValue(property));
  }
  // An input is single-line and never wraps, even if its computed `white-space`
  // says otherwise; a textarea keeps its own wrapping mode.
  if (isTextarea) {
    const whiteSpace = style.getPropertyValue("white-space");
    mirror.style.setProperty(
      "white-space",
      whiteSpace === "normal" ? "pre-wrap" : whiteSpace,
    );
  } else {
    mirror.style.setProperty("white-space", "pre");
  }

  mirror.appendChild(document.createTextNode(value.slice(0, caret)));
  const marker = document.createElement("span");
  marker.textContent = "\u200b";
  mirror.appendChild(marker);
  const tail = value.slice(caret);
  if (tail.length > 0) {
    mirror.appendChild(document.createTextNode(tail));
  }

  document.body.appendChild(mirror);
  try {
    const mirrorRect = mirror.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();
    const measuredHeight = markerRect.height;
    const cssLineHeight = Number.parseFloat(style.lineHeight);
    const lineHeight =
      Number.isFinite(cssLineHeight) && cssLineHeight > 0
        ? cssLineHeight
        : measuredHeight;
    // The inline marker's box is the font's content area, centred inside the
    // line box: lift it to the line box's own top edge so the anchor covers the
    // whole line the caret is on.
    const top =
      fieldRect.top +
      (Number.parseFloat(style.borderTopWidth) || 0) +
      (markerRect.top - mirrorRect.top) -
      (lineHeight - measuredHeight) / 2 -
      field.scrollTop;
    const left =
      fieldRect.left +
      (Number.parseFloat(style.borderLeftWidth) || 0) +
      (markerRect.left - mirrorRect.left) -
      field.scrollLeft;
    const height = Math.max(lineHeight, measuredHeight);
    return { left, top, bottom: top + height, height };
  } finally {
    mirror.remove();
  }
}
