import type { Processor } from "unified";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import {
  TwoPreviousCode,
  classifyCharacter,
  classifyPrecedingCharacter,
  isCjk,
  isCjkOrIvs,
  isCodeHighSurrogate,
  isCodeLowSurrogate,
  isNonCjkPunctuation,
  isSpaceOrPunctuation,
  isUnicodeWhitespace,
  tryGetGenuineNextCode,
  tryGetGenuinePreviousCode,
} from "micromark-extension-cjk-friendly-util";
import { codes } from "micromark-util-symbol";
import type {
  Code,
  Construct,
  Effects,
  Extension,
  Point,
  State,
  Token,
  TokenizeContext,
} from "micromark-util-types";

/**
 * `micromark-extension-cjk-friendly` (2.0.3, pinned to match
 * `remark-cjk-friendly`) relaxes `*` only in effect: its `_` rules still keep
 * CommonMark's intraword restriction, so `这是_《斜体》_这是` and
 * `这是__粗体__这是` stay literal. Its `attention` construct is shared by both
 * markers and not exported, so we re-wrap the tokenizer and only relax the
 * underscore flags when the outside neighbour is CJK; ASCII identifiers
 * (`foo_bar_baz`, `snake_case`) keep the CommonMark reading.
 */
const baseAttention = cjkFriendlyExtension().text?.[
  codes.underscore
] as Construct;

function relaxUnderscoreFlank(
  token: Token,
  startPrevious: Code,
  startPoint: Point,
  nextCode: Code,
  context: TokenizeContext,
): void {
  const previous = isCodeLowSurrogate(startPrevious)
    ? tryGetGenuinePreviousCode(
        startPrevious,
        startPoint,
        context.sliceSerialize,
      )
    : startPrevious;
  const before = classifyCharacter(previous);
  const twoPrevious = new TwoPreviousCode(
    previous as Exclude<Code, null>,
    startPoint,
    context.sliceSerialize,
  );
  const beforePrimary = classifyPrecedingCharacter(
    before,
    twoPrevious.value.bind(twoPrevious),
    previous,
  );
  const next = isCodeHighSurrogate(nextCode)
    ? tryGetGenuineNextCode(nextCode, context.now(), context.sliceSerialize)
    : nextCode;
  const after = classifyCharacter(next);

  const attentionMarkers =
    context.parser.constructs.attentionMarkers?.null ?? [];
  const beforeNonCjkPunctuation = isNonCjkPunctuation(beforePrimary);
  const beforeCoreAttentionMarker =
    previous === codes.asterisk || previous === codes.underscore;
  const beforeSpaceOrNonCjkPunctuation =
    beforeNonCjkPunctuation ||
    isUnicodeWhitespace(beforePrimary) ||
    beforeCoreAttentionMarker;
  const afterNonCjkPunctuation = isNonCjkPunctuation(after);
  const afterCoreAttentionMarker =
    nextCode === codes.asterisk || nextCode === codes.underscore;
  const afterSpaceOrNonCjkPunctuation =
    afterNonCjkPunctuation ||
    isUnicodeWhitespace(after) ||
    afterCoreAttentionMarker;
  const beforeCjkOrIvs = isCjkOrIvs(beforePrimary);
  const open =
    !afterSpaceOrNonCjkPunctuation ||
    (afterNonCjkPunctuation &&
      (beforeSpaceOrNonCjkPunctuation || beforeCjkOrIvs)) ||
    (attentionMarkers.includes(nextCode) &&
      nextCode !== codes.asterisk &&
      nextCode !== codes.underscore);
  const close =
    !beforeSpaceOrNonCjkPunctuation ||
    (beforeNonCjkPunctuation &&
      (afterSpaceOrNonCjkPunctuation || isCjk(after))) ||
    (attentionMarkers.includes(previous) &&
      previous !== codes.asterisk &&
      previous !== codes.underscore);

  token._open = Boolean(
    open && (isSpaceOrPunctuation(beforePrimary) || beforeCjkOrIvs || !close),
  );
  token._close = Boolean(
    close && (isSpaceOrPunctuation(after) || isCjkOrIvs(after) || !open),
  );
}

function tokenizeUnderscoreAttention(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const context = this;
  let startPrevious: Code = null;
  let startPoint: Point | undefined;
  let token: Token | undefined;

  const tracked: Effects = {
    ...effects,
    enter(type, fields) {
      if (type === "attentionSequence") {
        startPrevious = context.previous;
        startPoint = context.now();
      }
      return effects.enter(type, fields);
    },
    exit(type) {
      const result = effects.exit(type);
      if (type === "attentionSequence") token = result;
      return result;
    },
  };

  return baseAttention.tokenize.call(
    this,
    tracked,
    (code) => {
      if (token !== undefined && startPoint !== undefined) {
        relaxUnderscoreFlank(token, startPrevious, startPoint, code, context);
      }
      return ok(code);
    },
    nok,
  );
}

const underscoreAttention: Construct = {
  ...baseAttention,
  tokenize: tokenizeUnderscoreAttention,
};

export function remarkCjkFriendlyUnderscore(this: Processor): void {
  const data = this.data() as { micromarkExtensions?: Extension[] };
  (data.micromarkExtensions ??= []).push({
    text: { [codes.underscore]: underscoreAttention },
  });
}
