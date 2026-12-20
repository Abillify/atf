// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Wiring tests for the `execute_tool` span runner in the tool-context
 * retrieval helper (`tool-context.ts`) — WS-22-T05c / ADR 0076.
 *
 * The context retrieval is one of the four span-less MCP dispatch paths;
 * these tests verify its own `callTool` goes through the runner with the
 * retrieval tool ref, and that an absent runner keeps the old behavior.
 */

import { describe, it, expect } from "bun:test";
import {
  enrichToolArguments,
  groundToolResult,
  type ToolContextConfig,
} from "../tool-context.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import type { RequestContext } from "../../types/monitoring.js";
import type {
  ToolSpanRunner,
  ToolSpanRunOptions,
} from "../graph-engine/tool-spans.js";

const CTX: RequestContext = { ssoToken: "a.b.c", executionId: "exec-1" };

const CONFIG: ToolContextConfig = {
  server: "vectorsearch",
  tool: "search",
  pre: {
    match: ["crm/*"],
    queryTemplate: "{{tool}}",
    arguments: {},
    required: false,
    appendEvidence: true,
    maxResultChars: 1000,
  },
  post: {
    match: ["crm/*"],
    queryTemplate: "{{tool}}",
    arguments: {},
    required: false,
    appendEvidence: true,
    maxResultChars: 1000,
  },
};

function fakeMcp(onCall: () => void): McpWrapperService {
  return {
    connect: async () => {},
    reconnect: async () => {},
    listTools: async () => [],
    getFilteredToolSchema: async (_s, t) => ({
      name: t,
      inputSchema: { type: "object", properties: {} },
    }),
    refreshSchemaIfChanged: async () => false,
    callTool: async () => {
      onCall();
      return { content: "evidence" };
    },
    getInstructions: () => undefined,
  };
}

function recordingRunner(): {
  runner: ToolSpanRunner;
  opts: ToolSpanRunOptions[];
} {
  const opts: ToolSpanRunOptions[] = [];
  return {
    opts,
    runner: {
      async run<T>(o: ToolSpanRunOptions, fn: () => Promise<T>) {
        opts.push(o);
        return fn();
      },
    },
  };
}

describe("tool-context — execute_tool span wiring (WS22-T05c)", () => {
  it("wraps the pre-stage retrieval call with the retrieval tool ref", async () => {
    let calls = 0;
    const { runner, opts } = recordingRunner();
    const result = await enrichToolArguments(
      fakeMcp(() => calls++),
      CONFIG,
      "crm/update",
      { id: 1 },
      CTX,
      undefined,
      runner,
      "n1",
    );
    expect(calls).toBe(1);
    expect(result.evidence).toBe("evidence");
    expect(opts).toEqual([
      { toolRef: "vectorsearch/search", nodeId: "n1" },
    ]);
  });

  it("wraps the post-stage grounding call", async () => {
    let calls = 0;
    const { runner, opts } = recordingRunner();
    const grounded = await groundToolResult(
      fakeMcp(() => calls++),
      CONFIG,
      "crm/update",
      { id: 1 },
      "tool result",
      CTX,
      undefined,
      runner,
      "n1",
    );
    expect(calls).toBe(1);
    expect(grounded).toMatchObject({ result: "tool result" });
    expect(opts).toEqual([
      { toolRef: "vectorsearch/search", nodeId: "n1" },
    ]);
  });

  it("calls the MCP tool without a span when no runner is given", async () => {
    let calls = 0;
    const result = await enrichToolArguments(
      fakeMcp(() => calls++),
      CONFIG,
      "crm/update",
      { id: 1 },
      CTX,
    );
    expect(calls).toBe(1);
    expect(result.evidence).toBe("evidence");
  });

  it("skips both the call and the span for a non-matching tool ref", async () => {
    let calls = 0;
    const { runner, opts } = recordingRunner();
    const result = await enrichToolArguments(
      fakeMcp(() => calls++),
      CONFIG,
      "other/tool",
      {},
      CTX,
      undefined,
      runner,
      "n1",
    );
    expect(calls).toBe(0);
    expect(opts).toHaveLength(0);
    expect(result).toEqual({ args: {} });
  });
});
