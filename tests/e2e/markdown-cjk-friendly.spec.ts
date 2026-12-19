import { expect, test } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toPlainText } from "../../src/renderer/components/markdown/plain-text";
import { launchApp, type LaunchedApp } from "./helpers/app";
import {
  appendMessage,
  createChat,
  listRows,
  thread,
} from "./helpers/fixtures";

/**
 * CJK-friendly emphasis: `**`/`*`/`_`/`__` adjacent to Chinese text or
 * punctuation (and GFM `~~`) must parse as emphasis, while ASCII identifiers
 * and literal markers keep their existing reading.
 */

const SAMPLE =
  "代表作包括**《时之笛》**、**《风之杖》**、**《黄昏公主》**、**《旷野之息》**、**《王国之泪》**等。2017年的**《旷野之息》**以自由攀爬、物理化学引擎与极高探索自由度重新定义了开放世界游戏，并获多项年度游戏大奖。";

const SAMPLE_PLAIN =
  "代表作包括《时之笛》、《风之杖》、《黄昏公主》、《旷野之息》、《王国之泪》等。2017年的《旷野之息》以自由攀爬、物理化学引擎与极高探索自由度重新定义了开放世界游戏，并获多项年度游戏大奖。";

const SAMPLE_STRONG = [
  "《时之笛》",
  "《风之杖》",
  "《黄昏公主》",
  "《旷野之息》",
  "《王国之泪》",
  "《旷野之息》",
];

test("toPlainText flattens CJK-adjacent emphasis without leaking markers", () => {
  expect(toPlainText(SAMPLE).trim()).toBe(SAMPLE_PLAIN);
  expect(toPlainText("这是_《斜体》_这是").trim()).toBe("这是《斜体》这是");
  expect(toPlainText("这是__《粗体》__这是").trim()).toBe("这是《粗体》这是");
  expect(toPlainText("中文_斜体_中文").trim()).toBe("中文斜体中文");
  expect(toPlainText("这是~~《删除》~~这是").trim()).toBe("这是《删除》这是");
  expect(toPlainText("foo_bar_baz 与 snake_case").trim()).toBe(
    "foo_bar_baz 与 snake_case",
  );
});

test.describe("rendered CJK-friendly Markdown", () => {
  let app: LaunchedApp | undefined;
  const dirs: string[] = [];

  test.beforeEach(async () => {
    app = await launchApp();
  });

  test.afterEach(async () => {
    await app?.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  test("the sample renders in the bubble and the list preview without literal markers", async () => {
    const session = app!;
    const { window } = session;
    const title = "E2E CJK markdown sample";
    const chatId = await createChat(window, title);
    await appendMessage(window, chatId, 0, SAMPLE);
    await session.reload();
    const row = listRows(window).filter({ hasText: title });
    await row.click();

    const bubble = thread(window).locator(".imb-markdown").first();
    await expect(bubble.locator("strong")).toHaveText(SAMPLE_STRONG);
    await expect(bubble).not.toContainText("**");
    expect(await bubble.innerHTML()).toContain(
      "代表作包括<strong>《时之笛》</strong>、<strong>《风之杖》</strong>",
    );

    const rowText = await row.innerText();
    expect(rowText).toContain("《时之笛》");
    expect(rowText).not.toContain("**");
    expect(rowText).not.toContain("\\");
  });

  test("underscore, strikethrough and ASCII negatives keep their expected rendering", async () => {
    const session = app!;
    const { window } = session;
    const lines = [
      "这是**《时之笛》**这是",
      "这是_《斜体》_这是",
      "这是__《粗体》__这是",
      "中文_斜体_中文",
      "这是~~《删除》~~这是",
      "这是~~删除。~~这是",
      "这是*《斜体》*这是",
      "这是***《x》***这是",
      "中文 **粗体** 中文",
      "foo_bar_baz 与 snake_case",
      'word**"quote"**word',
      "**a.**b",
      "a*.*b",
      "a*(b)*c",
      "foo**bar!**baz",
      "3 * 4 * 5",
      "中文** bold **中文",
      "~abc~ 与 a~b~c",
      "\\*\\*《x》\\*\\*",
      "`**《x》**`",
      "《**x**》",
    ];
    const title = "E2E CJK markdown inline";
    const chatId = await createChat(window, title);
    await appendMessage(window, chatId, 0, lines.join("\n\n"));
    await session.reload();
    await listRows(window).filter({ hasText: title }).click();

    const bubble = thread(window).locator(".imb-markdown").first();
    await expect(bubble.locator("p")).toHaveCount(lines.length);
    const paragraphs = await bubble.locator("p").evaluateAll((elements) =>
      elements.map((element) => ({
        text: element.textContent ?? "",
        strong: [...element.querySelectorAll("strong")].map(
          (node) => node.textContent ?? "",
        ),
        em: [...element.querySelectorAll("em")].map(
          (node) => node.textContent ?? "",
        ),
        del: [...element.querySelectorAll("del")].map(
          (node) => node.textContent ?? "",
        ),
      })),
    );
    const inlineOnly = { strong: [], em: [], del: [] };
    expect(paragraphs).toEqual([
      { text: "这是《时之笛》这是", strong: ["《时之笛》"], em: [], del: [] },
      { text: "这是《斜体》这是", strong: [], em: ["《斜体》"], del: [] },
      { text: "这是《粗体》这是", strong: ["《粗体》"], em: [], del: [] },
      { text: "中文斜体中文", strong: [], em: ["斜体"], del: [] },
      { text: "这是《删除》这是", strong: [], em: [], del: ["《删除》"] },
      { text: "这是删除。这是", strong: [], em: [], del: ["删除。"] },
      { text: "这是《斜体》这是", strong: [], em: ["《斜体》"], del: [] },
      { text: "这是《x》这是", strong: ["《x》"], em: ["《x》"], del: [] },
      { text: "中文 粗体 中文", strong: ["粗体"], em: [], del: [] },
      { text: "foo_bar_baz 与 snake_case", ...inlineOnly },
      { text: 'word**"quote"**word', ...inlineOnly },
      { text: "**a.**b", ...inlineOnly },
      { text: "a*.*b", ...inlineOnly },
      { text: "a*(b)*c", ...inlineOnly },
      { text: "foo**bar!**baz", ...inlineOnly },
      { text: "3 * 4 * 5", ...inlineOnly },
      { text: "中文** bold **中文", ...inlineOnly },
      { text: "~abc~ 与 a~b~c", ...inlineOnly },
      { text: "**《x》**", ...inlineOnly },
      { text: "**《x》**", ...inlineOnly },
      { text: "《x》", strong: ["x"], em: [], del: [] },
    ]);
  });

  test("a Markdown attachment renders the same emphasis in the reader", async () => {
    const session = app!;
    const { window } = session;
    const title = "E2E CJK markdown reader";
    await createChat(window, title);
    await session.reload();
    await listRows(window).filter({ hasText: title }).click();

    const dir = mkdtempSync(join(tmpdir(), "imboss-md-cjk-e2e-"));
    dirs.push(dir);
    const md = join(dir, "sample.md");
    writeFileSync(
      md,
      `# 标题\n\n${SAMPLE}\n\n这是_《斜体》_这是，这是__《粗体》__这是，这是~~《删除》~~这是。\n`,
    );
    await window
      .locator('.imb-chat-input-wrap input[type="file"]')
      .setInputFiles([md]);
    await expect(window.locator(".imb-attached-file-thumb")).toHaveCount(1);
    await window.getByRole("button", { name: "Send" }).click();

    const bubble = thread(window).locator(".imb-msg.imb-self");
    const chip = bubble.locator(
      'button.imb-bubble-chip[data-reader-kind="markdown"]',
    );
    await expect(chip).toHaveCount(1);
    await chip.click();

    const sheet = window.locator(".imb-reader-sheet .imb-markdown");
    await expect(sheet.locator("h1")).toHaveText("标题");
    await expect(sheet.locator("strong")).toHaveText([
      ...SAMPLE_STRONG,
      "《粗体》",
    ]);
    await expect(sheet.locator("em")).toHaveText(["《斜体》"]);
    await expect(sheet.locator("del")).toHaveText(["《删除》"]);
    await expect(sheet).not.toContainText("**");
  });
});
