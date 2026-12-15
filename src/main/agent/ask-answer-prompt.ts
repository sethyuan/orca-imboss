/**
 * The wake prompt that hands the boss's answer to the employee who asked.
 *
 * The assistant is woken with `READ_CHAT_PROMPT` and reads the `answer` row from
 * the chat's messages — correct there, because the card sits in a *different*
 * chat than its session. An employee's card sits in the very conversation its
 * session renders, so the same prompt would arrive as an internal wake separator
 * (`session-view.classifyWakePrompt`) and the boss would see his own answer
 * nowhere. Composing the answer into the prompt instead makes it a readable
 * message in that transcript, and spares the employee a read of a chat it is
 * already living in.
 *
 * Pure on purpose: the rendering rule is asserted without a database or a queue.
 * Every parse is defensive — an unreadable payload degrades to the raw answer
 * JSON, which is still the answer, and never throws (the answer row is already
 * stored by the time this runs).
 */

interface AskQuestion {
  id: string;
  text: string;
}

interface AnswerItem {
  questionId: string;
  selected: string[];
  text: string;
}

/** Parse the question list of a stored `ask` message's content. */
function parseQuestions(content: string): AskQuestion[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  const questions = (parsed as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(questions)) return [];
  const out: AskQuestion[] = [];
  for (const raw of questions) {
    if (typeof raw !== "object" || raw === null) continue;
    const record = raw as Record<string, unknown>;
    const id = record["id"];
    const text = record["text"];
    if (typeof id !== "string" || id.length === 0) continue;
    out.push({ id, text: typeof text === "string" ? text.trim() : "" });
  }
  return out;
}

/** Parse the answers of a stored `answer` message's content. */
function parseAnswers(content: string): {
  items: AnswerItem[];
  supplement: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { items: [], supplement: "" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { items: [], supplement: "" };
  }
  const record = parsed as Record<string, unknown>;
  const rawAnswers = Array.isArray(record["answers"]) ? record["answers"] : [];
  const items: AnswerItem[] = [];
  for (const raw of rawAnswers) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const questionId = entry["questionId"];
    if (typeof questionId !== "string" || questionId.length === 0) continue;
    const selected = Array.isArray(entry["selected"])
      ? entry["selected"].filter((s): s is string => typeof s === "string")
      : [];
    const text = typeof entry["text"] === "string" ? entry["text"].trim() : "";
    items.push({ questionId, selected, text });
  }
  const supplement =
    typeof record["supplement"] === "string" ? record["supplement"].trim() : "";
  return { items, supplement };
}

/** One line per answered question, in the order the card asked them. */
function answerLines(askContent: string, answerContent: string): string[] {
  const questions = parseQuestions(askContent);
  const { items } = parseAnswers(answerContent);
  const byId = new Map(questions.map((question) => [question.id, question]));
  const lines: string[] = [];
  for (const item of items) {
    const answer = [...item.selected, item.text]
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .join(" / ");
    if (answer.length === 0) continue;
    const question = byId.get(item.questionId);
    lines.push(
      question !== undefined && question.text.length > 0
        ? `${question.text} → ${answer}`
        : `${item.questionId} → ${answer}`,
    );
  }
  return lines;
}

/**
 * Opening of every answer prompt.
 *
 * The session projection recognizes this to draw **one** card instead of two rows:
 * the answer prompt is delivered to the asking session (the model must read it),
 * but the question card right above it already shows the same answers in its
 * answered state, so repeating them as the boss's message row would say everything
 * twice. See `session-view.classifyWakePrompt`.
 */
const ANSWER_PROMPT_HEAD = "The boss answered your question card";

/** `true` for the prompt `formatAnswerPrompt` composed (never a typed message). */
export function isAnswerPrompt(text: string): boolean {
  return text.trimStart().startsWith(ANSWER_PROMPT_HEAD);
}

/**
 * Render one `ask` + its `answer` as the prompt that wakes the asker.
 *
 * `ask` is the stored question card (its `content` is the question-set JSON) and
 * `answerContent` the stored answer's JSON. Only sentences the model acts on —
 * no UI wording.
 */
export function formatAnswerPrompt(
  ask: { id: number; content: string },
  answerContent: string,
): string {
  const lines = answerLines(ask.content, answerContent);
  const { supplement } = parseAnswers(answerContent);
  const parts = [`${ANSWER_PROMPT_HEAD} (message ${ask.id}).`];
  if (lines.length > 0) {
    parts.push(lines.map((line) => `- ${line}`).join("\n"));
  }
  if (supplement.length > 0) {
    parts.push(`Additional notes from the boss: ${supplement}`);
  }
  if (lines.length === 0 && supplement.length === 0) {
    // Nothing the card asked was answered and no notes were written: the raw
    // payload is still the boss's whole reply, so hand it over verbatim.
    parts.push(answerContent);
  }
  parts.push(
    "Treat it as his decision and continue from here; do not ask the same questions again.",
  );
  return parts.join("\n\n");
}
