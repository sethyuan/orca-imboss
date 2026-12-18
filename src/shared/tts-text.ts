import { TTS_SENTENCE_MAX_CHARS } from "./constants/tts";

/**
 * Turn a stored message into the spoken (口播) text, and split it into
 * sentences for synthesis.
 *
 * Shared on purpose: the main process synthesises from it and the renderer
 * decides whether a message offers "Read this message" — one rule set, both
 * sides. Pure and dependency-free so the node test runner can assert it.
 */

const FENCED_CODE_RE = /```[\s\S]*?```/g;
const IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
const LINK_RE = /\[([^\]]*)\]\([^)]*\)/g;
const BARE_URL_RE = /https?:\/\/[^\s)）\]】>,，。；;：:"'`]+/g;
const HTML_TAG_RE = /<\/?[A-Za-z][^>]*>/g;
const INLINE_CODE_RE = /`([^`]*)`/g;
const TABLE_LINE_RE = /^\s*\|/;
const LIST_PREFIX_RE = /^\s*(?:#{1,6}\s+|>+\s*|[-*+]\s+|\d+[.)]\s+)/;
const EMPHASIS_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\*\*([^*]+)\*\*/g, "$1"],
  [/\*([^*\n]+)\*/g, "$1"],
  [/__([^_]+)__/g, "$1"],
  [/~~([^~\n]+)~~/g, "$1"],
];
const EMOJI_RE = /\p{Extended_Pictographic}|\uFE0F|\u200D/gu;
/**
 * Slash-joined path token (`/v1/audio/speech`, `src/main/index`, …): at least
 * two `/`-separated segments, optional leading slash. Single-slash tokens
 * (`1/2`) are left alone.
 */
const SLASH_PATH_RE =
  /(?<![\w/])\/?[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+){2,}(?![\w/])/g;
const LEGACY_MENTION_RE = /@\d+/g;
const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

/** Strip Markdown down to prose that reads well aloud. Returns `""` when nothing is left. */
export function markdownToSpeech(markdown: string): string {
  if (typeof markdown !== "string" || markdown.length === 0) return "";
  let text = markdown;
  // Fenced code blocks and tables carry no read-aloud value.
  text = text.replace(FENCED_CODE_RE, "\n");
  text = text
    .split("\n")
    .filter((line) => !TABLE_LINE_RE.test(line))
    .join("\n");
  text = text.replace(IMAGE_RE, "");
  text = text.replace(LINK_RE, "$1");
  text = text.replace(BARE_URL_RE, "");
  text = text.replace(HTML_TAG_RE, "");
  // Inline code keeps its text: the composer writes mentions as `` `name` ``.
  text = text.replace(INLINE_CODE_RE, "$1");
  text = text.replace(LEGACY_MENTION_RE, "");
  // Paths are read out garbled by the local model ("/v1/audio/speech" came back
  // as "V E Audio MX Speech" in ASR runs); spelling them as separate words is
  // understood reliably instead. Only ≥2-segment paths are touched.
  text = text.replace(SLASH_PATH_RE, (token) =>
    token.replace(/\//g, " ").trim(),
  );

  let lines = text.split("\n");
  // Nesting is rare but real (`> - item`), so peel prefixes twice.
  for (let pass = 0; pass < 2; pass += 1) {
    lines = lines.map((line) => line.replace(LIST_PREFIX_RE, ""));
  }
  text = lines.join("\n");
  for (const [pattern, replacement] of EMPHASIS_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(EMOJI_RE, "");
  // Emoji removal can leave a space-only tail; tidy what is left.
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return text.trim();
}

/** Spoken form of an `ask` card: question texts plus their options, never the JSON. */
export function askToSpeech(content: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const rawQuestions = (parsed as Record<string, unknown>)["questions"];
  if (!Array.isArray(rawQuestions)) return null;

  const questions: Array<{ text: string; options: string[] }> = [];
  for (const item of rawQuestions) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const text =
      typeof record["text"] === "string"
        ? markdownToSpeech(record["text"])
        : "";
    if (text.length === 0) continue;
    const options = Array.isArray(record["options"])
      ? record["options"]
          .filter((o): o is string => typeof o === "string")
          .map((o) => markdownToSpeech(o))
          .filter((o) => o.length > 0)
      : [];
    questions.push({ text, options });
  }
  if (questions.length === 0) return null;

  const multiple = questions.length > 1;
  return questions
    .map((question, index) => {
      const prefix = multiple ? `问题 ${index + 1}：` : "";
      const options =
        question.options.length > 0
          ? `。选项：${question.options.join("、")}。`
          : "";
      return `${prefix}${question.text}${options}`;
    })
    .join("");
}

/**
 * The spoken text of a stored message, or `null` when it has nothing worth
 * reading (unsupported kind, code-only body, unreadable ask payload).
 */
export function speechTextForMessage(
  kind: string,
  content: string,
): string | null {
  if (typeof content !== "string") return null;
  if (kind === "ask") {
    const spoken = askToSpeech(content);
    return spoken !== null && spoken.length > 0 ? spoken : null;
  }
  if (kind === "report" || kind === "text") {
    const spoken = markdownToSpeech(content);
    return spoken.length > 0 ? spoken : null;
  }
  return null;
}

/** True when a piece of text has something a TTS engine can actually pronounce. */
export function isSpeakableText(text: string): boolean {
  return SPEAKABLE_RE.test(text);
}

/**
 * Full-width `：` ends a unit too: besides being a natural pause, the Ming-3.0
 * fragmenter (24-character fragments, clauses only at `，；、`) would otherwise
 * cut a long colon-led clause mid-word. ASCII `:` stays inside (times, URLs).
 */
const PRIMARY_BREAKS = "。！？!?；;…：\n";
const SECONDARY_BREAKS = "，,、：:";

/**
 * Split spoken text into synthesis units: primary punctuation (and newlines)
 * end a sentence; a sentence longer than `maxLen` is cut at secondary
 * punctuation first and hard-cut as a last resort.
 */
export function splitSentences(
  text: string,
  maxLen: number = TTS_SENTENCE_MAX_CHARS,
): string[] {
  const limit = Math.max(1, Math.trunc(maxLen));
  const primary: string[] = [];
  let buffer = "";
  for (const ch of text) {
    buffer += ch;
    if (PRIMARY_BREAKS.includes(ch)) {
      primary.push(buffer);
      buffer = "";
    }
  }
  if (buffer.trim().length > 0) primary.push(buffer);

  const out: string[] = [];
  for (const raw of primary) {
    const sentence = raw.trim();
    if (sentence.length === 0) continue;
    if (sentence.length <= limit) {
      if (isSpeakableText(sentence)) out.push(sentence);
      continue;
    }
    for (const piece of splitLongSentence(sentence, limit)) {
      if (isSpeakableText(piece)) out.push(piece);
    }
  }
  return out;
}

function splitLongSentence(sentence: string, limit: number): string[] {
  const pieces: string[] = [];
  let buffer = "";
  for (const ch of sentence) {
    buffer += ch;
    if (SECONDARY_BREAKS.includes(ch)) {
      pieces.push(buffer);
      buffer = "";
    }
  }
  if (buffer.length > 0) pieces.push(buffer);

  const out: string[] = [];
  let current = "";
  for (const piece of pieces) {
    if (piece.length > limit) {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
      for (let i = 0; i < piece.length; i += limit) {
        out.push(piece.slice(i, i + limit));
      }
      continue;
    }
    if (current.length + piece.length > limit && current.length > 0) {
      out.push(current);
      current = piece;
    } else {
      current += piece;
    }
  }
  if (current.length > 0) out.push(current);
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * Cut at whole sentences so the spoken text never ends mid-sentence and never
 * adds a "truncated" aside. When the first sentence alone is over the limit it
 * is hard-cut to `maxChars`.
 */
export function truncateAtSentence(text: string, maxChars: number): string {
  const limit = Math.max(1, Math.trunc(maxChars));
  if (text.length <= limit) return text;
  const sentences = splitSentences(text);
  if (sentences.length === 0) return "";
  let out = "";
  for (const sentence of sentences) {
    if (out.length + sentence.length > limit) break;
    out += sentence;
  }
  if (out.length > 0) return out;
  return sentences[0].slice(0, limit);
}
