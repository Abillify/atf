// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * ADR 0044 (WS05-T26) — Runtime elicitation handler.
 *
 * The Runtime MCP wrapper declares the `elicitation.form` client capability
 * and registers a handler that answers every `elicitation/create` request with
 * a clean decline. This keeps a stateful Gate (which may offer an approval
 * elicitation on an approval-required tool call) from blocking on an
 * unanswered request: the pending approval stays open for the Gate's operator
 * surfaces instead. Fail-closed — the Runtime never auto-approves.
 *
 * These tests exercise the wrapper with an injected fake client that records
 * the registered handler, so the decline behaviour is verified without a real
 * MCP server.
 */

import { describe, expect, test, beforeEach } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMcpWrapper } from "../wrapper/client.js";
import type { McpServerConfig } from "../../config/index.js";

type ElicitHandler = (params: unknown) => Promise<{ action: string }>;

const created: HandlerFakeClient[] = [];

class HandlerFakeClient {
  lastTransport: unknown = null;
  handlers = new Map<unknown, ElicitHandler>();
  constructor(_info: unknown) {
    created.push(this);
  }
  async connect(transport: unknown): Promise<void> {
    this.lastTransport = transport;
  }
  getInstructions(): string | undefined {
    return undefined;
  }
  async listTools(): Promise<{ tools: Array<{ name: string; inputSchema: object }> }> {
    return { tools: [{ name: "t", inputSchema: { type: "object", properties: {} } }] };
  }
  setRequestHandler(schema: unknown, handler: ElicitHandler): void {
    this.handlers.set(schema, handler);
  }
  async callTool(): Promise<{ content: unknown; isError?: boolean }> {
    return { content: [{ type: "text", text: "ok" }], isError: false };
  }
  async close(): Promise<void> {}
}

const clientFactory = (info: { name: string; version: string }): Client =>
  new HandlerFakeClient(info) as unknown as Client;

function mkConfig(name: string): McpServerConfig {
  return { url: "http://localhost:9999/mcp", transport: "http", name } as McpServerConfig;
}

beforeEach(() => {
  created.length = 0;
});

describe("Runtime elicitation decline handler (ADR 0044 / WS05-T26)", () => {
  test("registers an elicitation handler on a stateful client", async () => {
    const wrapper = createMcpWrapper({ clientFactory });
    await wrapper.connect(mkConfig("srv"));
    expect(created.length).toBe(1);
    const handler = created[0]?.handlers.get(ElicitRequestSchema);
    expect(handler).toBeFunction();
  });

  test("the handler declines every elicitation request (fail-closed)", async () => {
    const wrapper = createMcpWrapper({ clientFactory });
    await wrapper.connect(mkConfig("srv"));
    const handler = created[0]?.handlers.get(ElicitRequestSchema);
    if (!handler) throw new Error("elicitation handler was not registered");
    const result = await handler({
      mode: "form",
      message: "Approve execution of 'send_invoice'?",
      requestedSchema: {
        type: "object",
        properties: { decision: { type: "string", enum: ["approve", "deny"] } },
        required: ["decision"],
      },
    });
    expect(result.action).toBe("decline");
  });

  test("a client factory without setRequestHandler does not break connect", async () => {
    // Regression guard: injected fakes (and any minimal client) that lack
    // handler registration must still connect — the wrapper guards the call.
    class MinimalClient {
      constructor(_info: unknown) {}
      async connect(): Promise<void> {}
      getInstructions(): string | undefined {
        return undefined;
      }
      async listTools(): Promise<{ tools: Array<{ name: string; inputSchema: object }> }> {
        return { tools: [{ name: "t", inputSchema: { type: "object", properties: {} } }] };
      }
      async callTool(): Promise<{ content: unknown }> {
        return { content: [{ type: "text", text: "ok" }] };
      }
      async close(): Promise<void> {}
    }
    const wrapper = createMcpWrapper({
      clientFactory: (info) => new MinimalClient(info) as unknown as Client,
    });
    // Must not throw: the wrapper guards `setRequestHandler` registration.
    await wrapper.connect(mkConfig("srv"));
    const tools = await wrapper.listTools("srv");
    expect(tools).toContain("t");
  });
});
