import { createServer } from "node:http";

/**
 * A minimal MCP Streamable-HTTP server exposing `tools/list`, so an E2E case
 * can give a real session an MCP server with tools of a chosen size and
 * observe what the app's tool-count probe measures.
 */

export interface MockMcpTool {
  name: string;
  description: string;
  inputSchema?: unknown;
}

export interface MockMcpEndpoint {
  readonly url: string;
  /** Number of `tools/list` requests received so far. */
  readonly listCalls: number;
  close(): Promise<void>;
}

export async function startMockMcpEndpoint(
  tools: readonly MockMcpTool[],
): Promise<MockMcpEndpoint> {
  let listCalls = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let message: { id?: unknown; method?: unknown } = {};
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: unknown;
          method?: unknown;
        };
      } catch {
        /* not JSON: answer an empty result below */
      }
      const reply = (result: unknown): void => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ jsonrpc: "2.0", id: message.id, result }),
        );
      };
      if (message.method === "initialize") {
        reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "e2e-mcp", version: "0.1" },
        });
      } else if (message.method === "notifications/initialized") {
        response.writeHead(202).end();
      } else if (message.method === "tools/list") {
        listCalls += 1;
        reply({ tools });
      } else {
        reply({});
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port =
    typeof address === "object" && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    get listCalls(): number {
      return listCalls;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
