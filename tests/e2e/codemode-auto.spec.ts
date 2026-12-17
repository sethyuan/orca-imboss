import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { launchApp, type LaunchedApp } from "./helpers/app";
import { createDirectChat } from "./helpers/fixtures";
import { startMockMcpEndpoint, type MockMcpEndpoint } from "./helpers/mock-mcp";
import {
  configureMockProvider,
  startEmployeeRun,
  startMockModel,
  type MockModel,
} from "./helpers/mock-provider";

/**
 * Automatic Pi codemode decision for MCP servers, end to end.
 *
 * A real session is built against the local mock model and a local mock MCP
 * endpoint: the model request shows the decided exposure (tools declared vs
 * `codemode` only) and whether the session has the `codemode` tool at all.
 * A large server must be measured before the first session (probe) so its
 * tools are never declared in full for the first run.
 */

let app: LaunchedApp | undefined;
let model: MockModel | undefined;
let mcp: MockMcpEndpoint | undefined;

test.afterEach(async () => {
  await mcp?.close();
  mcp = undefined;
  await model?.close();
  model = undefined;
  await app?.close();
  app = undefined;
});

interface WireTool {
  name?: string;
  function?: { name?: string };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text"
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .join("\n");
  }
  return "";
}

async function firstRequest(): Promise<{
  tools: string[];
  system: string;
}> {
  const mock = model!;
  await expect
    .poll(() => mock.requestBodies.length, { timeout: 20_000 })
    .toBeGreaterThan(0);
  const body = JSON.parse(mock.requestBodies[0] ?? "{}") as {
    messages?: Array<{ role?: unknown; content?: unknown }>;
    tools?: WireTool[];
  };
  const toolNames = (body.tools ?? []).map(
    (tool) => tool.function?.name ?? tool.name ?? "",
  );
  const systemMessage = (body.messages ?? []).find(
    (message) => message.role === "system",
  );
  return { tools: toolNames, system: textOf(systemMessage?.content) };
}

async function launchWithMcp(
  serverName: string,
  mcpUrl: string,
  env?: Record<string, string>,
): Promise<void> {
  app = await launchApp({
    seedFiles: [
      {
        path: "agent/mcp.json",
        content: `${JSON.stringify(
          { mcpServers: { [serverName]: { type: "http", url: mcpUrl } } },
          null,
          2,
        )}\n`,
      },
    ],
    ...(env ? { env } : {}),
  });
  model = await startMockModel({ tokens: 2, delayMs: 5 });
  await configureMockProvider(app.window, model.port);
}

async function startRunWithMcpServer(serverName: string): Promise<void> {
  const { window } = app!;
  const employeeId = await window.evaluate(
    async (input: { mcpName: string }) => {
      const imb = (
        window as unknown as {
          imb: {
            employees: {
              create: (payload: {
                name: string;
                role: string;
                systemPrompt: string;
                mcp: string[];
              }) => Promise<{ id: number }>;
            };
          };
        }
      ).imb;
      const employee = await imb.employees.create({
        name: "Mira",
        role: "Researcher",
        systemPrompt: "",
        mcp: [input.mcpName],
      });
      return employee.id;
    },
    { mcpName: serverName },
  );
  const chatId = await createDirectChat(window, employeeId);
  await startEmployeeRun(window, chatId, employeeId);
}

test("a large MCP server is probed before its first session and exposed through codemode", async () => {
  mcp = await startMockMcpEndpoint([
    {
      name: "big",
      description: "B".repeat(5000),
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
      },
    },
  ]);
  await launchWithMcp("auto-big", mcp.url);
  await startRunWithMcpServer("auto-big");

  const request = await firstRequest();
  expect(request.tools).toContain("codemode");
  expect(request.tools.filter((name) => name.startsWith("mcp__"))).toEqual([]);
  expect(request.system).toContain(
    "- codemode: Run JavaScript that calls other tools",
  );
  expect(request.system).toContain(
    "Use codemode to batch independent tool calls",
  );

  // The probe measured the server before the session and cached the numbers.
  const statsPath = join(app!.dataRoot, "agent", "mcp-tool-stats.json");
  expect(existsSync(statsPath)).toBe(true);
  const stats = JSON.parse(readFileSync(statsPath, "utf8")) as {
    servers?: Record<string, { declChars?: number; toolCount?: number }>;
  };
  expect(stats.servers?.["auto-big"]?.toolCount).toBe(1);
  expect(stats.servers?.["auto-big"]?.declChars ?? 0).toBeGreaterThanOrEqual(
    4000,
  );
  expect(mcp.listCalls).toBeGreaterThanOrEqual(1);

  // The app raised Pi's codemode worker pool for its multi-session process.
  const workers = await app!.app.evaluate(
    () => process.env["PI_CODEMODE_MAX_WORKERS"],
  );
  expect(workers).toBe("8");
});

test("a small MCP server's tools stay declared and codemode stays off", async () => {
  mcp = await startMockMcpEndpoint([
    {
      name: "echo",
      description: "Echo a text",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
      },
    },
  ]);
  await launchWithMcp("auto-small", mcp.url);
  await startRunWithMcpServer("auto-small");

  const request = await firstRequest();
  expect(request.tools).toContain("mcp__auto_small__echo");
  expect(request.tools).not.toContain("codemode");
  expect(request.system).not.toContain("- codemode:");
});

test("IMBOSS_CODEMODE=off forces direct exposure and disables codemode", async () => {
  mcp = await startMockMcpEndpoint([
    {
      name: "big",
      description: "B".repeat(5000),
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
      },
    },
  ]);
  await launchWithMcp("auto-big", mcp.url, { IMBOSS_CODEMODE: "off" });
  await startRunWithMcpServer("auto-big");

  const request = await firstRequest();
  expect(request.tools).toContain("mcp__auto_big__big");
  expect(request.tools).not.toContain("codemode");
  expect(request.system).not.toContain("- codemode:");
  // The kill switch skips the probe and the stats cache entirely.
  expect(existsSync(join(app!.dataRoot, "agent", "mcp-tool-stats.json"))).toBe(
    false,
  );
});
