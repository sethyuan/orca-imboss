import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { launchApp, type LaunchedApp } from "./helpers/app";
import {
  createDirectChat,
  createEmployee,
  detailPane,
  listRows,
} from "./helpers/fixtures";
import {
  settleRun,
  startEmployeeRun,
  startMockModel,
  type MockModel,
} from "./helpers/mock-provider";

/**
 * Custom-provider thinking levels: a model marked as supporting thinking
 * offers every thinking level (off through max) in the employee form, and the
 * chosen level reaches the endpoint as `reasoning_effort` (with the off level
 * sent as the explicit `none` disable value).
 *
 * The run is a real Pi run against the local mock model
 * (`helpers/mock-provider.ts`), whose recorded request bodies are asserted.
 */

let app: LaunchedApp | undefined;
let mock: MockModel | undefined;

test.beforeEach(async () => {
  app = await launchApp();
  mock = await startMockModel();
});

test.afterEach(async () => {
  await mock?.close();
  await app?.close();
});

interface ModelsBridge {
  providers: {
    upsert: (input: {
      id: string;
      kind: string;
      baseUrl: string;
      apiKey: string;
      apiType: string;
      models: Array<{ id: string; input: string[]; reasoning?: boolean }>;
    }) => Promise<unknown>;
  };
  settings: {
    set: (key: string, value: string) => Promise<void>;
  };
  models: {
    list: () => Promise<
      Array<{ provider: string; id: string; thinkingLevels: string[] }>
    >;
  };
}

async function upsertMockProvider(
  window: Page,
  port: number,
  reasoning: boolean,
): Promise<void> {
  await window.evaluate(
    async (input: { port: number; reasoning: boolean }) => {
      const api = (window as unknown as { imb: ModelsBridge }).imb;
      await api.providers.upsert({
        id: "mock",
        kind: "custom",
        baseUrl: `http://127.0.0.1:${input.port}/v1`,
        apiKey: "sk-mock",
        apiType: "openai-completions",
        models: [
          { id: "mock-model", input: ["text"], reasoning: input.reasoning },
        ],
      });
      await api.settings.set("agent.defaultModel", "mock/mock-model");
    },
    { port, reasoning },
  );
}

async function setEmployeeThinking(
  window: Page,
  employeeId: number,
  thinkingLevel: string,
): Promise<void> {
  await window.evaluate(
    async (input: { id: number; thinkingLevel: string }) => {
      const api = (
        window as unknown as {
          imb: {
            employees: {
              update: (
                id: number,
                patch: { thinkingLevel: string },
              ) => Promise<unknown>;
            };
          };
        }
      ).imb;
      await api.employees.update(input.id, {
        thinkingLevel: input.thinkingLevel,
      });
    },
    { id: employeeId, thinkingLevel },
  );
}

function bodiesSince(
  server: MockModel,
  start: number,
): Array<Record<string, unknown>> {
  return server.requestBodies
    .slice(start)
    .map((raw) => JSON.parse(raw) as Record<string, unknown>);
}

function thinkingField(pane: ReturnType<typeof detailPane>) {
  return pane.locator(".imb-field").filter({ hasText: "Thinking level" });
}

test("turning on thinking for a custom model offers every level and persists the map", async () => {
  const session = app!;
  const { window } = session;
  await upsertMockProvider(window, mock!.port, false);
  const employeeId = await createEmployee(window, "Ada");
  await session.reload();

  const nav = window.getByRole("navigation", { name: "Modules" });

  // Before: the custom model offers only Default/Off.
  await nav.getByRole("button", { name: "Employees" }).click();
  await listRows(window).filter({ hasText: "Ada" }).first().click();
  await thinkingField(detailPane(window)).getByRole("combobox").click();
  await expect(
    window.getByRole("option", { name: "Off", exact: true }),
  ).toBeVisible();
  await expect(
    window.getByRole("option", { name: "Low", exact: true }),
  ).toHaveCount(0);
  await window.keyboard.press("Escape");

  // Turn the switch on in the provider form and save.
  await nav.getByRole("button", { name: "Settings" }).click();
  await listRows(window).filter({ hasText: "Model Providers" }).first().click();
  const providerPane = detailPane(window);
  await providerPane
    .locator(".imb-list-row")
    .filter({ hasText: "mock" })
    .first()
    .click();
  const toggle = providerPane.getByRole("switch", {
    name: "Supports thinking",
  });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await providerPane.getByRole("button", { name: "Save", exact: true }).click();

  await expect
    .poll(async () => {
      const models = await window.evaluate(async () => {
        const api = (window as unknown as { imb: ModelsBridge }).imb;
        return await api.models.list();
      });
      return models
        .find((model) => model.provider === "mock" && model.id === "mock-model")
        ?.thinkingLevels.join(",");
    })
    .toBe("off,minimal,low,medium,high,xhigh,max");

  const stored = JSON.parse(
    readFileSync(join(session.dataRoot, "agent", "models.json"), "utf8"),
  ) as {
    providers: Record<string, { models: Array<Record<string, unknown>> }>;
  };
  expect(stored.providers["mock"].models[0]).toMatchObject({
    reasoning: true,
    thinkingLevelMap: { off: "none", xhigh: "xhigh", max: "max" },
  });

  // The employee form now offers every level (off..max) and saves the chosen
  // one.
  await nav.getByRole("button", { name: "Employees" }).click();
  await listRows(window).filter({ hasText: "Ada" }).first().click();
  await thinkingField(detailPane(window)).getByRole("combobox").click();
  for (const label of [
    "Off",
    "Minimal",
    "Low",
    "Medium",
    "High",
    "XHigh",
    "Max",
  ]) {
    await expect(
      window.getByRole("option", { name: label, exact: true }),
    ).toBeVisible();
  }
  await window.getByRole("option", { name: "Max", exact: true }).click();
  await expect
    .poll(async () => {
      return await window.evaluate(async (id: number) => {
        const api = (
          window as unknown as {
            imb: {
              employees: {
                list: () => Promise<
                  Array<{ id: number; thinkingLevel: string | null }>
                >;
              };
            };
          }
        ).imb;
        const employee = (await api.employees.list()).find(
          (item) => item.id === id,
        );
        return employee?.thinkingLevel ?? null;
      }, employeeId);
    })
    .toBe("max");
});

test("the chosen thinking level reaches a custom provider as reasoning_effort", async () => {
  const session = app!;
  const { window } = session;
  await upsertMockProvider(window, mock!.port, true);

  const cases: Array<{ name: string; level: string; wire: string }> = [
    { name: "Ada", level: "max", wire: "max" },
    { name: "Bo", level: "minimal", wire: "minimal" },
    { name: "Cy", level: "off", wire: "none" },
  ];
  for (const item of cases) {
    const employeeId = await createEmployee(window, item.name);
    await setEmployeeThinking(window, employeeId, item.level);
    const chatId = await createDirectChat(window, employeeId);
    const start = mock!.requestBodies.length;
    await startEmployeeRun(window, chatId, employeeId);
    await expect
      .poll(
        () =>
          bodiesSince(mock!, start).some(
            (body) => body["reasoning_effort"] === item.wire,
          ),
        { timeout: 15_000 },
      )
      .toBe(true);
    await settleRun(window, employeeId, chatId);
  }
});
