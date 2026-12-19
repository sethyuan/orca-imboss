import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough/parseOnly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math-extended";
import type { PluggableList } from "unified";
import { remarkCjkFriendlyUnderscore } from "./cjk-underscore";
import { GFM_OPTIONS } from "./gfm";

/**
 * The one remark plugin list shared by every Markdown pipeline in the app (the
 * renderer in `./index.tsx` and the plain-text flattener in `./plain-text.ts`),
 * so a bubble and its chat-list teaser can never disagree.
 *
 * `GFM_OPTIONS` must also reach the CJK strikethrough plugin: on its own it
 * defaults `singleTilde` to `true` and would turn `~abc~` into `<del>`.
 */
export const REMARK_PLUGINS: PluggableList = [
  [remarkGfm, GFM_OPTIONS],
  remarkMath,
  remarkCjkFriendly,
  [remarkCjkFriendlyGfmStrikethrough, GFM_OPTIONS],
  remarkCjkFriendlyUnderscore,
];
