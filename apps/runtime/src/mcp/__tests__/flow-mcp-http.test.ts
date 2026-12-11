// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

// The flow MCP endpoint as a real client uses it: over HTTP, with a flow that
// takes longer than the request handler needs to return.

import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createFlowMcpServer } from "../flow-mcp-server.js";

test("an MCP client over HTTP gets the answer of a slow flow", async () => {
  const server = createFlowMcpServer({
    authorizationEnabled: false,
    flowRegistry: { list: () => [{ id: "f", name: "F" }], get: () => ({ id: "f" }) } as never,
    graphEngine: {
      executeFlow: async (
        _flow: string,
        _messages: unknown,
        _ctx: unknown,
        onChunk: (chunk: unknown) => Promise<void>,
        onDone: (usage: unknown) => Promise<void>,
      ) => {
        await Bun.sleep(50);
        await onChunk({ choices: [{ delta: { content: "late answer" } }] });
        await onDone({});
      },
    } as never,
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://atf.test/mcp"), {
      fetch: (url, init) => server.handleRequest(new Request(url as string, init as RequestInit), "token"),
    }) as never,
  );
  expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["f"]);
  const result = await client.callTool({ name: "f", arguments: { message: "x" } }, undefined, { timeout: 2000 });
  expect(JSON.stringify(result.content)).toContain("late answer");
}, 5000);
