import { expect, test } from "@playwright/test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchApp, type LaunchedApp } from "./helpers/app";
import {
  appendMessage,
  createChat,
  createEmployee,
  listRows,
  thread,
} from "./helpers/fixtures";
import { seedSessionTranscript } from "./helpers/session-fixture";

/**
 * The in-app attachment reader: chips, modal shell, Markdown/TXT/PDF content,
 * the HTML opaque-origin sandbox, multi-document navigation + dropdown list,
 * draft chips and the state blocks (missing / too-large).
 *
 * Attachments are produced through the real composer (`input[type=file]` →
 * Send) so the reader reads genuinely stored records. HTML sibling assets live
 * next to the attached HTML file in a temp directory, which is what the
 * `imb-reader:` directory-scoped view serves.
 */

let app: LaunchedApp | undefined;
const dirs: string[] = [];

/** A tiny valid one-page PDF so Chromium's viewer can actually render it. */
const MINIMAL_PDF = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 44 >>
stream
BT /F1 24 Tf 20 100 Td (Hello PDF) Tj ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000241 00000 n 
0000000335 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
414
%%EOF
`;

function makeDocsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "imboss-reader-e2e-"));
  dirs.push(dir);
  return dir;
}

test.beforeEach(async () => {
  app = await launchApp();
});

test.afterEach(async () => {
  await app?.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

async function openChat(session: LaunchedApp, title: string): Promise<void> {
  const { window } = session;
  await createChat(window, title);
  await session.reload();
  await listRows(window).filter({ hasText: title }).click();
}

async function attachFiles(
  window: LaunchedApp["window"],
  paths: string[],
): Promise<void> {
  await window
    .locator('.imb-chat-input-wrap input[type="file"]')
    .setInputFiles(paths);
}

async function sendDraft(window: LaunchedApp["window"]): Promise<void> {
  await window.getByRole("button", { name: "Send" }).click();
}

test("a Markdown chip opens the reader with zero chip visual diff and restores focus on Escape", async () => {
  const session = app!;
  const { window } = session;
  await openChat(session, "E2E reader markdown");
  const dir = makeDocsDir();
  const md = join(dir, "guide.md");
  writeFileSync(
    md,
    "# Reader Heading\n\nSome **bold** text.\n\n[bad](javascript:alert(1))\n",
  );
  const docx = join(dir, "brief.docx");
  writeFileSync(docx, "not a real docx");
  await attachFiles(window, [md, docx]);
  await expect(window.locator(".imb-attached-file-thumb")).toHaveCount(2);
  await sendDraft(window);

  const bubble = thread(window).locator(".imb-msg.imb-self");
  const mdChip = bubble.locator(
    'button.imb-bubble-chip[data-reader-kind="markdown"]',
  );
  const docxChip = bubble
    .locator("button.imb-bubble-chip")
    .filter({ hasText: "brief.docx" });
  await expect(mdChip).toHaveCount(1);
  await expect(docxChip).toHaveCount(1);
  await expect(mdChip).toHaveAttribute("title", "Preview");
  await expect(docxChip).toHaveAttribute("title", "Show in folder");
  await expect(docxChip).not.toHaveAttribute("data-reader-kind");

  // D3: previewable and non-previewable chips are visually identical.
  const styleOf = (locator: typeof mdChip) =>
    locator.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        background: style.backgroundColor,
        color: style.color,
        padding: style.padding,
        border: style.border,
        radius: style.borderRadius,
        font: style.font,
        cursor: style.cursor,
      };
    });
  expect(await styleOf(mdChip)).toEqual(await styleOf(docxChip));

  // D11: the manual dark switch reaches the chip's dark colours (not only the
  // system colour-scheme media query), and explicit light keeps the light one.
  const chipBackground = () =>
    mdChip.evaluate((el) => getComputedStyle(el).backgroundColor);
  const lightBackground = await chipBackground();
  await window.evaluate(() => {
    document.documentElement.dataset.themeMode = "dark";
  });
  const darkBackground = await chipBackground();
  expect(darkBackground).not.toBe(lightBackground);
  expect(darkBackground).toBe("rgba(64, 64, 64, 0.25)");
  await window.evaluate(() => {
    document.documentElement.dataset.themeMode = "light";
  });
  expect(await chipBackground()).toBe(lightBackground);
  await window.evaluate(() => {
    delete document.documentElement.dataset.themeMode;
  });

  // FLIP: the panel's first laid-out frame is the clicked chip's rect (not
  // the final dialog size), measured before any paint from a mutation observer.
  const originRect = await mdChip.evaluate((el) =>
    el.getBoundingClientRect().toJSON(),
  );
  await window.evaluate(() => {
    (window as unknown as { __readerFirstRect: unknown }).__readerFirstRect =
      null;
    const observer = new MutationObserver(() => {
      const target = document.querySelector(".imb-reader-dialog");
      if (target === null) return;
      const holder = window as unknown as { __readerFirstRect: unknown };
      if (holder.__readerFirstRect !== null) return;
      const rect = target.getBoundingClientRect();
      holder.__readerFirstRect = {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      };
      observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await mdChip.click();
  const dialog = window.locator(".imb-reader-dialog");
  await expect(dialog).toBeVisible();
  await expect(
    window.locator('.imb-reader-overlay[data-phase="open"]'),
  ).toHaveCount(1);
  expect(
    await window.evaluate(() =>
      document.activeElement?.classList.contains("imb-reader-dialog"),
    ),
  ).toBe(true);
  await expect(window.locator(".imb-reader-name")).toHaveText("guide.md");
  await expect(window.locator(".imb-reader-meta")).toContainText("MD");
  await expect(window.locator(".imb-reader-foot")).toHaveCount(0);
  await expect(window.locator(".imb-reader-sheet .imb-markdown h1")).toHaveText(
    "Reader Heading",
  );
  await expect(
    window.locator(".imb-reader-sheet .imb-markdown strong"),
  ).toHaveText("bold");
  await expect(
    window.locator('.imb-reader-sheet a[href^="javascript"]'),
  ).toHaveCount(0);
  await expect(
    window.locator(".imb-reader-sheet .imb-md-link-inert"),
  ).toHaveText("bad");
  const firstRect = await window.evaluate(
    () =>
      (
        window as unknown as {
          __readerFirstRect: {
            x: number;
            y: number;
            width: number;
            height: number;
          };
        }
      ).__readerFirstRect,
  );
  expect(firstRect).not.toBeNull();
  expect(Math.abs(firstRect.x - originRect.x)).toBeLessThan(2);
  expect(Math.abs(firstRect.y - originRect.y)).toBeLessThan(2);
  expect(Math.abs(firstRect.width - originRect.width)).toBeLessThan(2);
  expect(Math.abs(firstRect.height - originRect.height)).toBeLessThan(2);
  // The open animation's inline FLIP state is cleared once it finishes.
  expect(
    await dialog.evaluate((el) => ({
      transform: getComputedStyle(el).transform,
      animation: getComputedStyle(el).animationName,
      open: el.getAttribute("data-open"),
      flip: (el as HTMLElement).style.getPropertyValue("--imb-reader-flip-sx"),
    })),
  ).toEqual({ transform: "none", animation: "none", open: null, flip: "" });

  await window.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(
    await window.evaluate(() =>
      document.activeElement?.getAttribute("data-reader-kind"),
    ),
  ).toBe("markdown");
});

test("multi-document reading: n / m, TXT, the document list, arrows and PDF", async () => {
  const session = app!;
  const { window } = session;
  await openChat(session, "E2E reader multi");
  const dir = makeDocsDir();
  const alpha = join(dir, "alpha.md");
  writeFileSync(alpha, "# Alpha\n\nfirst document\n");
  const notes = join(dir, "notes.txt");
  writeFileSync(notes, "line one\n\tindented\n\nlast");
  const paper = join(dir, "paper.pdf");
  writeFileSync(paper, MINIMAL_PDF);
  await attachFiles(window, [alpha, notes, paper]);
  await expect(window.locator(".imb-attached-file-thumb")).toHaveCount(3);
  await sendDraft(window);

  const bubble = thread(window).locator(".imb-msg.imb-self");
  const chips = bubble.locator("button.imb-bubble-chip[data-reader-kind]");
  await expect(chips).toHaveCount(3);
  await chips.nth(0).click();

  const dialog = window.locator(".imb-reader-dialog");
  const name = window.locator(".imb-reader-name");
  const count = window.locator(".imb-reader-count");
  await expect(
    window.locator('.imb-reader-overlay[data-phase="open"]'),
  ).toHaveCount(1);
  await expect(name).toHaveText("alpha.md");
  await expect(count).toContainText("1 / 3");
  await expect(window.locator(".imb-reader-foot")).toBeVisible();

  // ←/→ switches documents and the TXT renders monospace with pre-wrap.
  await window.keyboard.press("ArrowRight");
  await expect(name).toHaveText("notes.txt");
  await expect(count).toContainText("2 / 3");
  const pre = window.locator(".imb-reader-text");
  await expect(pre).toHaveText("line one\n\tindented\n\nlast");
  const textStyle = await pre.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      whiteSpace: style.whiteSpace,
      overflowWrap: style.overflowWrap,
      fontFamily: style.fontFamily,
    };
  });
  expect(textStyle.whiteSpace).toBe("pre-wrap");
  expect(textStyle.overflowWrap).toBe("anywhere");
  expect(textStyle.fontFamily.toLowerCase()).toContain("mono");

  // The n / m button opens the document list (D9).
  await count.click();
  const list = window.locator('.imb-reader-doclist[role="listbox"]');
  await expect(list).toBeVisible();
  await expect(count).toHaveAttribute("aria-expanded", "true");
  await expect(list.locator('[role="option"]')).toHaveCount(3);
  const currentRow = list.locator('[role="option"][aria-current="true"]');
  await expect(currentRow).toHaveCount(1);
  await expect(currentRow).toContainText("notes.txt");
  await expect(currentRow).toHaveClass(/imb-is-current/);
  const rowBackgrounds = await list
    .locator('[role="option"]')
    .evaluateAll((rows) =>
      rows.map((row) => getComputedStyle(row).backgroundColor),
    );
  expect(rowBackgrounds[1]).not.toBe(rowBackgrounds[0]);
  expect(
    await window.evaluate(() => ({
      list: getComputedStyle(document.querySelector(".imb-reader-doclist")!)
        .zIndex,
      overlay: getComputedStyle(document.querySelector(".imb-reader-overlay")!)
        .zIndex,
    })),
  ).toEqual({ list: "360", overlay: "340" });
  expect(
    await window.evaluate(() => document.activeElement?.getAttribute("role")),
  ).toBe("option");

  // While the list is open, ←/→ must not switch documents and Esc closes only
  // the list (the reader keeps showing notes.txt).
  await window.keyboard.press("ArrowRight");
  await expect(name).toHaveText("notes.txt");
  await window.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(name).toHaveText("notes.txt");

  // Re-open via ArrowDown on the focused trigger, move to the PDF row, Enter.
  await count.focus();
  await window.keyboard.press("ArrowDown");
  await expect(list).toBeVisible();
  await window.keyboard.press("ArrowDown");
  await window.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  await expect(name).toHaveText("paper.pdf");
  await expect(count).toContainText("3 / 3");
  expect(
    await window.evaluate(() =>
      document.activeElement?.classList.contains("imb-reader-count"),
    ),
  ).toBe(true);

  const pdfFrame = window.locator("iframe.imb-reader-frame");
  await expect(pdfFrame).toHaveCount(1);
  const pdfInfo = await pdfFrame.evaluate((el) => {
    const frame = el as HTMLIFrameElement;
    return { src: frame.src, sandbox: frame.getAttribute("sandbox") };
  });
  expect(pdfInfo.src.startsWith("blob:")).toBe(true);
  expect(pdfInfo.sandbox).toBeNull();

  // → wraps back to the first document; Esc closes and returns focus to the
  // chip the reader was opened from.
  await window.keyboard.press("ArrowRight");
  await expect(name).toHaveText("alpha.md");
  await expect(count).toContainText("1 / 3");
  await window.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(
    await window.evaluate(() =>
      document.activeElement?.getAttribute("data-reader-kind"),
    ),
  ).toBe("markdown");
});

test("an HTML document runs scripts and loads siblings in an opaque-origin sandbox", async () => {
  const session = app!;
  const { window } = session;
  await openChat(session, "E2E reader html");
  const dir = makeDocsDir();
  writeFileSync(
    join(dir, "style.css"),
    "#html-title { color: rgb(255, 0, 0); }",
  );
  writeFileSync(join(dir, "app.js"), "window.EXTERNAL_RAN = true;");
  writeFileSync(join(dir, "data.json"), '{"v":"42"}');
  writeFileSync(
    join(dir, "other.html"),
    "<!doctype html><html><body><h1 id='other'>Other page</h1></body></html>",
  );
  const html = join(dir, "page.html");
  writeFileSync(
    html,
    `<!doctype html><html><head><meta charset="utf-8"><title>Reader HTML</title>
<link rel="stylesheet" href="style.css">
<script src="app.js"></script></head><body>
<h1 id="html-title">HTML page</h1>
<a id="rel" href="other.html">next</a>
<script>
  try { window.__parentImb = typeof window.parent.imb; } catch (e) { window.__parentImb = "blocked"; }
  fetch("data.json").then(r => r.json()).then(j => { document.body.dataset.fetch = j.v; }).catch(() => { document.body.dataset.fetch = "ERR"; });
</script>
</body></html>`,
  );
  await attachFiles(window, [html]);
  await sendDraft(window);
  const bubble = thread(window).locator(".imb-msg.imb-self");
  await bubble
    .locator('button.imb-bubble-chip[data-reader-kind="html"]')
    .click();

  await expect(
    window.locator('.imb-reader-overlay[data-phase="open"]'),
  ).toHaveCount(1);
  const frameEl = window.locator("iframe.imb-reader-frame");
  await expect(frameEl).toHaveCount(1);
  const info = await frameEl.evaluate((el) => {
    const frame = el as HTMLIFrameElement;
    return { src: frame.src, sandbox: frame.getAttribute("sandbox") };
  });
  expect(info.src.startsWith("imb-reader://")).toBe(true);
  expect(info.src).not.toContain("page.html");
  expect(info.sandbox).toContain("allow-scripts");
  expect(info.sandbox).not.toContain("allow-same-origin");

  const frame = window.frameLocator("iframe.imb-reader-frame");
  await expect(frame.locator("#html-title")).toHaveText("HTML page");
  await expect
    .poll(() => frame.locator("body").getAttribute("data-fetch"))
    .toBe("42");
  const inner = window
    .frames()
    .find((candidate) => candidate.url().startsWith("imb-reader://"));
  expect(inner).toBeDefined();
  const state = await inner!.evaluate(() => ({
    externalRan:
      (window as unknown as { EXTERNAL_RAN?: boolean }).EXTERNAL_RAN === true,
    parentImb: (window as unknown as { __parentImb?: string }).__parentImb,
    color: getComputedStyle(document.getElementById("html-title")!).color,
  }));
  expect(state).toEqual({
    externalRan: true,
    parentImb: "blocked",
    color: "rgb(255, 0, 0)",
  });
  // The injected external-link bridge is part of the served document.
  expect(await frame.locator("head").innerHTML()).toContain("window.open");

  await frame.locator("#rel").click();
  await expect(frame.locator("#other")).toHaveText("Other page");

  // The keyboard lives inside the sandboxed frame after interacting with it,
  // so Esc does not reach the shell until the reader's own chrome is clicked.
  await window.keyboard.press("Escape");
  await expect(window.locator(".imb-reader-dialog")).toBeVisible();
  await window.locator(".imb-reader-name").click();
  await window.keyboard.press("Escape");
  await expect(window.locator(".imb-reader-dialog")).toHaveCount(0);
});

test("a missing file and an oversized text show the reader's state blocks", async () => {
  const session = app!;
  const { window } = session;
  await openChat(session, "E2E reader states");
  const dir = makeDocsDir();
  const gone = join(dir, "gone.md");
  writeFileSync(gone, "# Gone\n");
  const big = join(dir, "big.txt");
  writeFileSync(big, Buffer.alloc(1024 * 1024 + 1, 0x61));
  await attachFiles(window, [gone, big]);
  await sendDraft(window);

  const bubble = thread(window).locator(".imb-msg.imb-self");
  const chips = bubble.locator("button.imb-bubble-chip[data-reader-kind]");
  await expect(chips).toHaveCount(2);
  unlinkSync(gone);
  await chips.nth(0).click();
  const dialog = window.locator(".imb-reader-dialog");
  await expect(dialog).toBeVisible();
  await expect(window.locator(".imb-reader-state-title")).toHaveText(
    "The file no longer exists.",
  );
  await expect(window.locator(".imb-reader-state-desc")).toHaveText(
    "It may have been moved or deleted.",
  );
  await expect(
    window.locator(".imb-reader-state").getByRole("button", { name: "Retry" }),
  ).toHaveCount(1);
  await expect(
    window.locator(".imb-reader-head").getByRole("button", {
      name: "Show in folder",
    }),
  ).toHaveCount(1);

  // Second document in the same sequence is over the text cap.
  await window.keyboard.press("ArrowRight");
  await expect(window.locator(".imb-reader-state-title").last()).toHaveText(
    "This file is too large to preview.",
  );
  await expect(window.locator(".imb-reader-state-desc").last()).toHaveText(
    "The preview limit is 1.0 MB.",
  );
  await expect(
    window.locator(".imb-reader-state").getByRole("button", { name: "Retry" }),
  ).toHaveCount(0);

  await window.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("reduced motion skips the reader's animations and closes instantly", async () => {
  const session = app!;
  const { window } = session;
  await openChat(session, "E2E reader reduced motion");
  const dir = makeDocsDir();
  const md = join(dir, "quiet.md");
  writeFileSync(md, "# Quiet\n");
  await attachFiles(window, [md]);
  await sendDraft(window);
  await window.emulateMedia({ reducedMotion: "reduce" });
  const chip = thread(window).locator(
    'button.imb-bubble-chip[data-reader-kind="markdown"]',
  );
  await chip.click();
  const dialog = window.locator(".imb-reader-dialog");
  await expect(dialog).toBeVisible();
  expect(
    await dialog.evaluate((el) => ({
      transform: getComputedStyle(el).transform,
      animation: getComputedStyle(el).animationName,
      open: el.getAttribute("data-open"),
      phase: el.closest(".imb-reader-overlay")?.getAttribute("data-phase"),
    })),
  ).toEqual({
    transform: "none",
    animation: "none",
    open: null,
    phase: "open",
  });
  await expect(window.locator(".imb-reader-sheet .imb-markdown h1")).toHaveText(
    "Quiet",
  );
  await window.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(
    await window.evaluate(() =>
      document.activeElement?.getAttribute("data-reader-kind"),
    ),
  ).toBe("markdown");
});

test("draft document chips open the reader and hand focus back to the composer", async () => {
  const session = app!;
  const { window } = session;
  await openChat(session, "E2E reader draft");
  const dir = makeDocsDir();
  const draft = join(dir, "draft.md");
  writeFileSync(draft, "# Draft heading\n");
  const json = join(dir, "data.json");
  writeFileSync(json, "{}\n");
  await attachFiles(window, [draft, json]);
  await expect(window.locator(".imb-attached-file-thumb")).toHaveCount(2);
  const openButtons = window.locator("button.imb-attached-doc-open");
  await expect(openButtons).toHaveCount(1);
  await expect(openButtons).toHaveAttribute("aria-label", "Preview");
  await expect(openButtons).toHaveAttribute("data-reader-kind", "markdown");

  await openButtons.click();
  const dialog = window.locator(".imb-reader-dialog");
  await expect(dialog).toBeVisible();
  await expect(
    window.locator('.imb-reader-overlay[data-phase="open"]'),
  ).toHaveCount(1);
  await expect(window.locator(".imb-reader-name")).toHaveText("draft.md");
  await expect(window.locator(".imb-reader-sheet .imb-markdown h1")).toHaveText(
    "Draft heading",
  );
  // A draft has no stored record to reveal.
  await expect(window.locator(".imb-reader-reveal")).toHaveCount(0);

  await window.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(
    await window.evaluate(() =>
      document.activeElement?.classList.contains("imb-chat-input-textarea"),
    ),
  ).toBe(true);
});

test("an agent-session prompt's document chip opens the same reader", async () => {
  const session = app!;
  const { window } = session;
  const name = "Ada";
  const employeeId = await createEmployee(window, name, "Researcher");
  const chatId = await createChat(window, "E2E reader session");
  // Gives the thread an avatar to open this employee's session from.
  await appendMessage(window, chatId, employeeId, "assistant placeholder");
  const attachmentDir = join(session.dataRoot, "workdir");
  mkdirSync(attachmentDir, { recursive: true });
  const attachmentPath = join(attachmentDir, "draft.md");
  writeFileSync(attachmentPath, "# Session draft\n");
  await seedSessionTranscript(session, employeeId, chatId, [
    {
      role: "user",
      text: `review this\n\n[Attachments]\n- draft.md (text/markdown, 14 B): ${attachmentPath}`,
    },
    { role: "assistant", text: "好的。" },
  ]);
  await session.reload();
  await thread(window).getByRole("button", { name }).click();
  const transcript = window.locator(".imb-session-thread");
  const chip = transcript.locator(
    'button.imb-bubble-chip[data-reader-kind="markdown"]',
  );
  await expect(chip).toHaveCount(1);
  await chip.click();
  await expect(window.locator(".imb-reader-dialog")).toBeVisible();
  await expect(window.locator(".imb-reader-sheet .imb-markdown h1")).toHaveText(
    "Session draft",
  );
  await expect(
    window.locator(".imb-reader-head").getByRole("button", {
      name: "Show in folder",
    }),
  ).toHaveCount(1);
  await window.keyboard.press("Escape");
  await expect(window.locator(".imb-reader-dialog")).toHaveCount(0);
});
