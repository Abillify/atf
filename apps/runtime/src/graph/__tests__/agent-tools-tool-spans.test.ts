// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Wiring tests for the `execute_tool` span runner in `buildAiTools`
 * (agent-tools.ts) — WS-22-T05b / ADR 0076.
 *
 * The runner itself is tested in `graph-engine/__tests__/tool-spans.test.ts`;
 * these tests verify that the agent-loop dispatch actually goes through it:
 * the span wraps the WHOLE execute body (guard returns included), the span
 * options carry the tool ref, the node id and the model call id, and an
 * absent runner leaves the dispatch untouched.
 */

import { describe, it, expect } from "bun:test";
import { buildAiTools } from "../agent-tools.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import type { FlowNode } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import type { ToolSet } from "ai";
import type {
  ToolSpanRunner,
  ToolSpanRunOptions,
} from "../graph-engine/tool-spans.js";

interface RunRecord {
  opts: ToolSpanRunOptions;
  outcome: unknown;
}

/** Runner stub that records every `run` and returns the dispatch result. */
function recordingRunner(): {
  runner: ToolSpanRunner;
  runs: RunRecord[];
} {
  const runs: RunRecord[] = [];
  return {
    runs,
    runner: {
      async run<T>(opts: ToolSpanRunOptions, fn: () => Promise<T>) {
        const result = await fn();
        runs.push({ opts, outcome: result });
        return result;
      },
    },
  };
}

async function executeOnlyTool(
  tools: ToolSet,
  args: unknown,
  toolCallId = "tool-call-1",
): Promise<unknown> {
  const [key] = Object.keys(tools);
  if (key === undefined) throw new Error("expected exactly one tool");
  const tool = tools[key];
  if (tool?.execute === undefined)
    throw new Error("expected the tool to have an execute function");
  return tool.execute(args, { toolCallId } as never);
}

function fakeMcp(
  result: { content: unknown; isError?: boolean; error?: string } = {
    content: "ok",
  },
): McpWrapperService {
  return {
    connect: async () => {},
    reconnect: async () => {},
    listTools: async () => ["search"],
    getFilteredToolSchema: async (_s, t) => ({
      name: t,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
      },
    }),
    refreshSchemaIfChanged: async () => false,
    callTool: async () => result,
    getInstructions: () => undefined,
  };
}

const CTX: RequestContext = { ssoToken: "a.b.c", executionId: "exec-1" };

const NODE: FlowNode = {
  id: "researcher",
  type: "llm",
  tools: ["vectorsearch/search"],
  config: {},
};

describe("buildAiTools — execute_tool span wiring (WS22-T05b)", () => {
  it("wraps a successful dispatch with the tool ref, node id and call id", async () => {
    const { runner, runs } = recordingRunner();
    const { tools } = await buildAiTools(NODE, fakeMcp(), CTX, undefined, undefined, undefined, undefined, undefined, { toolSpan: runner });
    const result = await executeOnlyTool(tools, { query: "test" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.opts).toEqual({
      toolRef: "vectorsearch/search",
      nodeId: "researcher",
      callId: "tool-call-1",
    });
    expect(runs[0]?.outcome).toBe(result);
  });

  it("wraps a guard return (missing required params) inside the span", async () => {
    const { runner, runs } = recordingRunner();
    const mcp = fakeMcp();
    mcp.getFilteredToolSchema = async (_s, t) => ({
      name: t,
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    });
    const { tools } = await buildAiTools(NODE, mcp, CTX, undefined, undefined, undefined, undefined, undefined, { toolSpan: runner });
    const result = (await executeOnlyTool(tools, {})) as Record<string, unknown>;
    // The guard fires before the MCP call — the span must still exist so the
    // outcome (here: error) is observable, not silently dropped.
    expect(result.isError).toBe(true);
    expect(result.error).toBe("missing_required_params");
    expect(runs).toHaveLength(1);
    expect(runs[0]?.opts.toolRef).toBe("vectorsearch/search");
  });

  it("passes a thrown dispatch error through unchanged", async () => {
    const { runner, runs } = recordingRunner();
    const mcp = fakeMcp();
    mcp.callTool = async () => {
      throw new Error("transport down");
    };
    const { tools } = await buildAiTools(NODE, mcp, CTX, undefined, undefined, undefined, undefined, undefined, { toolSpan: runner });
    await expect(executeOnlyTool(tools, { query: "x" })).rejects.toThrow(
      "transport down",
    );
    // The runner re-throws, so nothing is recorded — the span wrapper in
    // tool-spans.ts records the error itself. Here: no swallow, no record.
    expect(runs).toHaveLength(0);
  });

  it("runs the dispatch unchanged when no runner is given", async () => {
    let called = false;
    const mcp = fakeMcp();
    mcp.callTool = async () => {
      called = true;
      return { content: "ok" };
    };
    const { tools } = await buildAiTools(NODE, mcp, CTX);
    const result = await executeOnlyTool(tools, { query: "x" });
    expect(called).toBe(true);
    // The execute body unwraps the MCP result to its content.
    expect(result).toBe("ok");
  });
});
