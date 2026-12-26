// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * A round that ends with a client-executed tool call is complete.
 *
 * The client runs the call and answers in its next request, so no text follows
 * the last server tool result. Treating that as a missing answer retried the
 * attempt, sent the client the call again, and replayed the unanswered call to
 * the model, which fails with AI_MissingToolResultsError on every candidate.
 */

import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider";
import type { AppConfig } from "../../config/index.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { ChatCompletionChunk, OpenAITool } from "../../types/openai.js";
import { createGraphEngine } from "../graph-engine.js";

const config: AppConfig = {
  port: 3000,
  flowsDir: "./flows",
  monitoringTransport: "sse",
  mcpServers: [],
  corsOrigins: ["*"],
  monitoringAuthRequired: false,
  logLevel: "error",
  maxToolSteps: 5,
  maxConcurrentExecutions: 50,
  llmRetryBackoffMs: 0,
  defaultLlm: { provider: "openai", model: "mock-model" },
};

const flow: FlowDefinition = {
  id: "client-round-end",
  name: "Client round end",
  nodes: [{ id: "llm-1", type: "llm", tools: ["base/datetime"] }],
  edges: [],
};

const openDetail: OpenAITool = {
  type: "function",
  function: {
    name: "open_detail",
    description: "Open a record in the client",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
};

const mcp = {
  connect: async () => {},
  reconnect: async () => {},
  listTools: async () => ["datetime"],
  getFilteredToolSchema: async (_server: string, tool: string) => ({
    name: tool,
    inputSchema: { type: "object", properties: {} },
  }),
  refreshSchemaIfChanged: async () => false,
  callTool: async () => ({ content: "2026-01-01 10:00" }),
  getInstructions: () => undefined,
} as unknown as McpWrapperService;

type Part = { tool: string; input?: string } | { text: string };

const usage = {
  inputTokens: {
    total: 7,
    noCache: undefined,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 3, text: undefined, reasoning: undefined },
};

/** Model call N plays `script[N]`; the last entry repeats. */
async function run(script: Part[][], executionId: string) {
  const prompts: LanguageModelV3CallOptions["prompt"][] = [];
  const model = () =>
    new MockLanguageModelV3({
      doStream: async (options: LanguageModelV3CallOptions) => {
        const n = prompts.push(options.prompt);
        const parts = script[Math.min(n, script.length) - 1] ?? [];
        const usesTool = parts.some((part) => "tool" in part);
        return {
          stream: new ReadableStream({
            start(controller: ReadableStreamDefaultController<unknown>) {
              parts.forEach((part, i) => {
                if ("tool" in part) {
                  controller.enqueue({
                    type: "tool-call",
                    toolCallId: `call-${n}-${i}`,
                    toolName: part.tool,
                    input: part.input ?? "{}",
                  });
                  return;
                }
                const id = `text-${i}`;
                controller.enqueue({ type: "text-start", id });
                controller.enqueue({ type: "text-delta", id, delta: part.text });
                controller.enqueue({ type: "text-end", id });
              });
              controller.enqueue({
                type: "finish",
                finishReason: usesTool
                  ? { unified: "tool-calls", raw: "tool_calls" }
                  : { unified: "stop", raw: "stop" },
                usage,
              });
              controller.close();
            },
          }),
        } as unknown as LanguageModelV3StreamResult;
      },
    });
  const engine = createGraphEngine(config, {
    flowRegistry: { get: (id) => (id === flow.id ? flow : undefined), list: () => [flow] },
    mcpWrapper: mcp,
    llmProviderFactory: model,
  });
  const store = new InMemoryDebugTraceStore();
  engine.setDebugStore?.(store);
  const chunks: ChatCompletionChunk[] = [];
  await engine.executeFlow(
    flow.id,
    [{ role: "user", content: "Open the record" }],
    { ssoToken: "a.b.c", executionId, clientTools: [openDetail] },
    async (chunk) => {
      chunks.push(chunk);
    },
    async () => {},
  );
  const node = store
    .getTrace(executionId)
    ?.nodes.find((entry) => entry.node_id === "llm-1");
  return {
    prompts,
    status: node?.status,
    codes: (node?.diagnostics ?? []).map((entry) => entry.code),
    content: chunks.map((c) => c.choices[0]?.delta.content ?? "").join(""),
    clientCalls: chunks
      .flatMap((c) => c.choices[0]?.delta.tool_calls ?? [])
      .filter((call) => call.function.name === "open_detail"),
  };
}

const serverCall: Part = { tool: "base__datetime" };
const clientCall: Part = { tool: "open_detail", input: '{"id":"r-1"}' };

describe("round ending with a client tool call", () => {
  test("server tool, then client tool: completes without a retry", async () => {
    const r = await run([[serverCall], [clientCall]], "exec-client-end");
    expect(r.status).toBe("completed");
    expect(r.prompts).toHaveLength(2);
    expect(r.clientCalls).toHaveLength(1);
    expect(r.codes).not.toContain("post_tool_answer_missing");
  });

  test.each([
    ["client first", [clientCall, serverCall]],
    ["server first", [serverCall, clientCall]],
  ])("both in one step, %s: completes without a retry", async (name, step) => {
    const r = await run([step], `exec-client-parallel-${name}`);
    expect(r.status).toBe("completed");
    expect(r.prompts).toHaveLength(1);
    expect(r.clientCalls).toHaveLength(1);
    expect(r.codes).not.toContain("post_tool_answer_missing");
  });

  test("a client call the SDK already answered with an error does not excuse a missing answer", async () => {
    const invalid: Part = { tool: "open_detail", input: "{not json" };
    const r = await run(
      [[serverCall], [invalid], [], [{ text: "Done." }]],
      "exec-client-invalid",
    );
    expect(r.codes).toContain("post_tool_answer_missing");
    expect(r.status).toBe("completed");
    expect(r.content).toContain("Done.");
  });

  test("a retry does not replay a client call that has no result", async () => {
    const textCall =
      "<tool_call>\n<function=base__datetime>\n</function>\n</tool_call>";
    const r = await run(
      [[serverCall], [clientCall, { text: textCall }], [{ text: "Done." }]],
      "exec-client-replay",
    );
    expect(r.codes).toContain("text_tool_call_rejected");
    expect(r.status).toBe("completed");
    expect(r.prompts).toHaveLength(3);
    const replayed = JSON.stringify(r.prompts[2]);
    expect(replayed).toContain("2026-01-01 10:00");
    expect(replayed).not.toContain("open_detail");
  });
});
