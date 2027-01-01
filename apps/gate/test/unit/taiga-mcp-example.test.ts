// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `deploy/examples/gate/taiga-mcp` replaces the removed tool type `taigaApi`.
 * Its own tests cover the behaviour towards Taiga; these check what only the
 * Gate can: that the shipped configuration loads, and that the MCP client the
 * Gate uses understands the server.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaigaMcpHandler } from "../../../../deploy/examples/gate/taiga-mcp/server.ts";
import { loadConfig } from "../../src/config/loader.ts";

const EXAMPLE = new URL("../../../../deploy/examples/gate/taiga-mcp/gate-tools.yaml", import.meta.url).pathname;

function exampleTools() {
  const dir = mkdtempSync(join(tmpdir(), "gate-taiga-"));
  // The example holds only `tools`; a Gate configuration also needs its `auth`.
  const auth = "auth:\n  mode: static\n  static:\n    tokens: [{ token: t, subject: s }]\n";
  writeFileSync(join(dir, "config.yaml"), auth + readFileSync(EXAMPLE, "utf8"));
  const before = process.env.TAIGA_MCP_CLIENT_SECRET;
  process.env.TAIGA_MCP_CLIENT_SECRET = "example-secret";
  try {
    return loadConfig(dir).config.tools;
  } finally {
    if (before === undefined) delete process.env.TAIGA_MCP_CLIENT_SECRET;
    else process.env.TAIGA_MCP_CLIENT_SECRET = before;
  }
}

test("the Gate's MCP client can list and call the tools the example configures", async () => {
  const handler = createTaigaMcpHandler({
    taigaUrl: "https://taiga.example.com",
    fetchImpl: async (url) =>
      url.endsWith("/auth")
        ? Response.json({ auth_token: "session" })
        : Response.json({ id: 7, subject: "Write the minutes" }, { status: 201 }),
  });
  const client = new Client({ name: "gate-test", version: "0.0.0" }, { capabilities: {} });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://taiga-mcp.example.com/mcp"), {
      requestInit: { headers: { Authorization: "Bearer exchanged" } },
      fetch: (input, init) => handler(new Request(input, init)),
    }),
  );
  try {
    const served = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
    const configured = exampleTools();
    expect(configured).toHaveLength(3);
    for (const tool of configured) {
      if (tool.type !== "mcp") throw new Error(`${tool.name} is not an mcp tool`);
      expect(tool.access).toBe("write");
      expect(tool.server.tokenExchange?.clientSecret).toBe("example-secret");
      const target = served.get(tool.targetTool);
      expect(Object.keys(target?.inputSchema.properties ?? {}).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
      expect(target?.inputSchema.required).toEqual(tool.inputSchema.required);
    }
    const result = await client.callTool({
      name: "task_create",
      arguments: { project: 1, user_story: 2, subject: "Write the minutes" },
    });
    expect(result.structuredContent).toEqual({
      operation: "task_create",
      task: { id: 7, subject: "Write the minutes" },
    });
  } finally {
    await client.close();
  }
});
