import { expect, test } from "@playwright/test";
import { TTS_DEFAULT_CONFIG } from "../../src/shared/constants/tts";
import {
  askToSpeech,
  markdownToSpeech,
  speechTextForMessage,
  splitSentences,
  truncateAtSentence,
} from "../../src/shared/tts-text";
import { shouldAutoSpeak } from "../../src/main/tts/speaker";
import type { TtsConfig } from "../../src/shared/types";

/**
 * The spoken-text rules and the automatic read-aloud gate — pure functions, no
 * app launch (same style as `ask-group.spec.ts`). The gate table is the source
 * of truth for "what must never be read" (task groups, muted conversations,
 * silent messages, system kinds, cooldown, not-ready states).
 */

test("markdown is stripped down to speakable prose", () => {
  expect(markdownToSpeech("# 报告\n**结论**：已完成。")).toBe(
    "报告\n结论：已完成。",
  );
  expect(markdownToSpeech("```ts\nconst a = 1;\n```\n完成了。")).toBe(
    "完成了。",
  );
  expect(
    markdownToSpeech("| a | b |\n| --- | --- |\n| 1 | 2 |\n完事了。"),
  ).toBe("完事了。");
  expect(markdownToSpeech("详见 [文档](https://a.b) 与 `来福`。")).toBe(
    "详见 文档 与 来福。",
  );
  expect(markdownToSpeech("见 https://x.y/z 吧。")).toBe("见 吧。");
  expect(markdownToSpeech("> 引用\n- 列表项\n1. 编号项")).toBe(
    "引用\n列表项\n编号项",
  );
  expect(markdownToSpeech("好耶 🎉 完成")).toBe("好耶 完成");
  expect(markdownToSpeech("见 @12 的报告")).toBe("见 的报告");
  // Slash-joined paths are spelled out (the local model garbles raw slashes).
  expect(markdownToSpeech("接口是 `/v1/audio/speech`。")).toBe(
    "接口是 v1 audio speech。",
  );
  expect(markdownToSpeech("见 src/main/tts 目录")).toBe("见 src main tts 目录");
  expect(markdownToSpeech("比例 1/2 不变")).toBe("比例 1/2 不变");
  expect(markdownToSpeech("```\nonly code\n```")).toBe("");
  expect(markdownToSpeech("<b>太粗了</b>")).toBe("太粗了");
});

test("an ask card is read as its questions and options, never the JSON", () => {
  expect(
    askToSpeech(
      JSON.stringify({
        questions: [
          { id: "q", text: "选哪个引擎？", options: ["Qwen", "MiniMax"] },
        ],
      }),
    ),
  ).toBe("选哪个引擎？。选项：Qwen、MiniMax。");
  expect(
    askToSpeech(
      JSON.stringify({
        questions: [
          { id: "a", text: "第一题？", options: ["甲", "乙"] },
          { id: "b", text: "第二题？" },
        ],
      }),
    ),
  ).toBe("问题 1：第一题？。选项：甲、乙。问题 2：第二题？");
  expect(askToSpeech("not json")).toBeNull();
  expect(askToSpeech(JSON.stringify({ questions: [] }))).toBeNull();
});

test("speechTextForMessage whitelists kinds", () => {
  expect(speechTextForMessage("report", "做完了。")).toBe("做完了。");
  expect(speechTextForMessage("text", "收到。")).toBe("收到。");
  expect(
    speechTextForMessage(
      "ask",
      JSON.stringify({ questions: [{ id: "q", text: "选吗？" }] }),
    ),
  ).toBe("选吗？");
  for (const kind of ["progress", "chat", "image", "error", "ack", "answer"]) {
    expect(speechTextForMessage(kind, "内容")).toBeNull();
  }
  expect(speechTextForMessage("report", "```\ncode\n```")).toBeNull();
});

test("sentences split on primary punctuation and long ones on commas", () => {
  expect(splitSentences("第一句。第二句！第三句？")).toEqual([
    "第一句。",
    "第二句！",
    "第三句？",
  ]);
  expect(splitSentences("……\n\n")).toEqual([]);
  const long = `${"甲".repeat(60)}，${"乙".repeat(60)}，${"丙".repeat(60)}。`;
  const pieces = splitSentences(long, 120);
  expect(pieces.length).toBeGreaterThan(1);
  for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(120);
});

test("a full-width colon ends a synthesis unit; an ASCII colon does not", () => {
  // The Ming-3.0 fragmenter cuts long colon-led clauses mid-word otherwise.
  expect(splitSentences("开关说明：新的语音设置已同步。")).toEqual([
    "开关说明：",
    "新的语音设置已同步。",
  ]);
  // Multiple full-width colons split repeatedly.
  expect(splitSentences("例如：甲：乙。")).toEqual(["例如：", "甲：", "乙。"]);
  // Edge positions: trailing colon is its own unit; a leading or doubled colon
  // leaves nothing pronounceable behind it.
  expect(splitSentences("结尾：")).toEqual(["结尾："]);
  expect(splitSentences("：开头")).toEqual(["开头"]);
  expect(splitSentences("标题：：内容。")).toEqual(["标题：", "内容。"]);
  // ASCII colons (times, URLs, ratios) stay inside their sentence.
  expect(splitSentences("会议 10:30 开始。")).toEqual(["会议 10:30 开始。"]);
  expect(splitSentences("比例 a:b 不变。")).toEqual(["比例 a:b 不变。"]);
  // The ask spoken script splits at its colon into a heading and the options.
  expect(splitSentences("选哪个引擎？。选项：Qwen、MiniMax。")).toEqual([
    "选哪个引擎？",
    "选项：",
    "Qwen、MiniMax。",
  ]);
});

test("truncation stops at a whole sentence and adds no aside", () => {
  const text = "第一句话很长很长。第二句也不短。第三句。";
  const cut = truncateAtSentence(text, 17);
  expect(cut).toBe("第一句话很长很长。第二句也不短。");
  expect(cut.endsWith("。")).toBe(true);
  expect(text.includes("未完")).toBe(false);
  expect(truncateAtSentence("单句" + "长".repeat(50) + "。", 10)).toBe(
    ("单句" + "长".repeat(50)).slice(0, 10),
  );
  expect(truncateAtSentence("短句。", 800)).toBe("短句。");
});

test("the auto-speak gate mirrors the beep rule", () => {
  const config: TtsConfig = {
    ...TTS_DEFAULT_CONFIG,
    kinds: [...TTS_DEFAULT_CONFIG.kinds],
    enabled: true,
  };
  const base = {
    kind: "report",
    senderEmployeeId: 0,
    chat: { fromChatId: null as number | null, muted: false },
    silent: false,
    config,
    reason: "ok" as const,
    coolingDown: false,
  };

  expect(shouldAutoSpeak(base)).toBe(true);
  expect(shouldAutoSpeak({ ...base, kind: "ask" })).toBe(true);
  expect(shouldAutoSpeak({ ...base, kind: "text" })).toBe(true);

  expect(
    shouldAutoSpeak({ ...base, config: { ...config, enabled: false } }),
  ).toBe(false);
  expect(
    shouldAutoSpeak({ ...base, chat: { fromChatId: 7, muted: false } }),
  ).toBe(false);
  expect(shouldAutoSpeak({ ...base, senderEmployeeId: null })).toBe(false);
  expect(shouldAutoSpeak({ ...base, silent: true })).toBe(false);
  expect(
    shouldAutoSpeak({ ...base, chat: { fromChatId: null, muted: true } }),
  ).toBe(false);
  for (const kind of [
    "progress",
    "chat",
    "image",
    "error",
    "ack",
    "answer",
    "interrupted",
    "unknown_kind",
  ]) {
    expect(shouldAutoSpeak({ ...base, kind })).toBe(false);
  }
  expect(
    shouldAutoSpeak({ ...base, config: { ...config, kinds: ["ask"] } }),
  ).toBe(false);
  expect(shouldAutoSpeak({ ...base, config: { ...config, kinds: [] } })).toBe(
    false,
  );
  expect(shouldAutoSpeak({ ...base, reason: "incomplete" })).toBe(false);
  expect(shouldAutoSpeak({ ...base, reason: "auth-failed" })).toBe(false);
  expect(shouldAutoSpeak({ ...base, coolingDown: true })).toBe(false);
});
