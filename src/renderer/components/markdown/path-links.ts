import { pathInCodeSpan, splitTextPaths } from "@shared/path-links";
import { hasMathClass } from "./mention";

/**
 * Absolute file-system paths in Markdown content become `<imb-pathlink>`
 * elements the Markdown component maps to a button that opens the path (reader /
 * image viewer / folder / reveal — see `renderer/path-link.ts`).
 *
 * The transform is deliberately conservative:
 * - running text (`text` nodes) only inside prose: `a`, `code`, `pre` and math
 *   subtrees are never touched;
 * - a fenced / indented code block is left alone (it is `pre > code`);
 * - an **inline** `code` span is rewritten only when its whole content is one
 *   absolute path (spaces allowed there — the span is an exact token);
 * - what counts as an absolute path is the shared rule set in
 *   `src/shared/path-links.ts` (POSIX `/...` and Windows `C:\...`).
 */

/** Custom hast tag emitted for a path; mapped to a component in `Markdown`. */
export const PATH_LINK_TAG = "imb-pathlink";

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  value?: string;
}

function isText(node: HastNode): node is HastNode & { value: string } {
  return node.type === "text" && typeof node.value === "string";
}

function isElement(node: HastNode): node is HastNode & {
  tagName: string;
  children: HastNode[];
  properties: Record<string, unknown>;
} {
  return (
    node.type === "element" &&
    typeof node.tagName === "string" &&
    Array.isArray(node.children)
  );
}

/** Subtrees whose running text is never split (links, code, pre). */
const SKIP_SUBTREES = new Set(["a", "pre", "code"]);

function hasLanguageClass(
  properties: Record<string, unknown> | undefined,
): boolean {
  const className = properties?.className;
  const values = Array.isArray(className)
    ? className
    : typeof className === "string"
      ? className.split(/\s+/)
      : [];
  return values.some(
    (value) => typeof value === "string" && value.startsWith("language-"),
  );
}

function pathElement(path: string, text: string): HastNode {
  return {
    type: "element",
    tagName: PATH_LINK_TAG,
    properties: { path },
    children: [{ type: "text", value: text }],
  };
}

/** Concatenated text of an element, or `null` when it holds anything else. */
function plainTextOf(node: HastNode): string | null {
  const children = node.children ?? [];
  let out = "";
  for (const child of children) {
    if (!isText(child)) return null;
    out += child.value;
  }
  return out;
}

function transform(node: HastNode): void {
  const children = node.children;
  if (!Array.isArray(children)) return;
  const next: HastNode[] = [];
  for (const child of children) {
    if (isText(child)) {
      for (const part of splitTextPaths(child.value)) {
        next.push(
          part.type === "path"
            ? pathElement(part.path, part.value)
            : { type: "text", value: part.value },
        );
      }
      continue;
    }
    if (isElement(child) && !hasMathClass(child.properties)) {
      if (child.tagName === "code") {
        if (!hasLanguageClass(child.properties)) {
          const raw = plainTextOf(child);
          const path = raw === null ? null : pathInCodeSpan(raw);
          if (path !== null) child.children = [pathElement(path, path)];
        }
      } else if (!SKIP_SUBTREES.has(child.tagName)) {
        transform(child);
      }
    }
    next.push(child);
  }
  node.children = next;
}

/** Rehype plugin: split absolute paths out of Markdown text into path links. */
export function pathLinksPlugin(): (tree: HastNode) => void {
  return (tree) => {
    transform(tree);
  };
}
