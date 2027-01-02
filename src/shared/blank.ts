/**
 * Whether a value carries no visible text: not a string, empty, or made only of
 * whitespace (spaces, tabs, newlines, NBSP, ideographic space).
 *
 * The one blank test shared by the main-process projection and the renderer, so
 * a model's whitespace-only block is judged by the same rule on both sides.
 * Zero-width characters and Markdown that renders to nothing are deliberately
 * out of scope — only `String.prototype.trim()` decides.
 */
export function isBlankText(value: unknown): boolean {
  return typeof value !== "string" || value.trim().length === 0;
}
