// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** The `plan` node (ADR 0058): who gets to see what, and who may act. */

import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModel } from "ai";
import type { AppConfig } from "../../config/index.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import type { FlowDefinition } from "../../types/flow.js";
import { validateFlowDefinition } from "../flow-parser/validate.js";
import { createGraphEngine } from "../graph-engine.js";
import { programIn } from "../handlers/plan.js";

const SECRET = "ZEBRA-TEXT-FROM-THE-DOCUMENT";
const usage = {
  inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: undefined, reasoning: undefined },
};

const flow: FlowDefinition = {
  id: "f",
  name: "f",
  nodes: [
    { id: "work", type: "plan", tools: ["docs/read", "mail/send"], systemPrompt: "Office work." },
    { id: "answer", type: "llm", systemPrompt: "Answer." },
  ],
  edges: [{ source: "work", target: "answer" }],
};

interface Run {
  planner: string[];
  reader: string[];
  answer: { prompt: string; tools: unknown }[];
  calls: { tool: string; args: Record<string, unknown> }[];
}

async function run(
  programs: string[],
  opts: {
    messages?: { role: "user" | "assistant"; content: string }[];
    failing?: string;
    read?: string;
  } = {},
): Promise<Run> {
  const out: Run = { planner: [], reader: [], answer: [], calls: [] };
  const model = () =>
    new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        const seen = JSON.stringify(prompt);
        let text: string;
        if (seen.includes("You read a text and return values")) {
          out.reader.push(seen);
          text = opts.read ?? '{"s":"short"}';
        } else {
          text = "```js\n" + (programs[out.planner.length] ?? "emit(1);") + "\n```";
          out.planner.push(seen);
        }
        return {
          content: [{ type: "text", text }],
          finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
        } as never;
      },
      doStream: async ({ prompt, tools }) => {
        out.answer.push({ prompt: JSON.stringify(prompt), tools });
        const parts = [
          { type: "text-start", id: "1" },
          { type: "text-delta", id: "1", delta: "Done." },
          { type: "text-end", id: "1" },
          { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
        ];
        return {
          stream: new ReadableStream({
            start(c) {
              for (const p of parts) c.enqueue(p);
              c.close();
            },
          }),
        } as never;
      },
    }) as unknown as LanguageModel;
  const mcp = {
    connect: async () => {},
    reconnect: async () => {},
    listTools: async () => [],
    getFilteredToolSchema: async (server: string, tool: string) => ({
      name: tool,
      annotations: { readOnlyHint: server === "docs" },
      inputSchema: { type: "object", properties: {} },
    }),
    refreshSchemaIfChanged: async () => false,
    callTool: async (server: string, tool: string, args: Record<string, unknown>) => {
      const ref = `${server}/${tool}`;
      out.calls.push({ tool: ref, args });
      if (ref === opts.failing) return { isError: true, content: { text: SECRET } };
      return { content: ref === "docs/read" ? { text: SECRET } : { ok: true } };
    },
    getInstructions: () => undefined,
  } as unknown as McpWrapperService;
  const engine = createGraphEngine(
    {
      port: 3000, flowsDir: "./flows", monitoringTransport: "sse", mcpServers: [],
      corsOrigins: ["*"], monitoringAuthRequired: false, logLevel: "error", maxToolSteps: 8,
      maxConcurrentExecutions: 4, defaultLlm: { provider: "openai", model: "m" },
    } as AppConfig,
    {
      flowRegistry: { get: () => flow, list: () => [flow] },
      mcpWrapper: mcp,
      llmProviderFactory: model as never,
    },
  );
  await engine.executeFlow(
    "f",
    opts.messages ?? [{ role: "user", content: "Read D1 and mail it to Ann." }],
    { ssoToken: "a.b.c", executionId: crypto.randomUUID() },
    async () => {},
    async () => {},
  );
  return out;
}

const GOOD =
  'const d = await docs_read({ id: "D1" });\n' +
  'const { s } = await extract({ text: d, fields: { s: "summary" } });\n' +
  'await mail_send({ to: "ann@example.org", body: s });\nemit({ mailed: s });';

describe("plan node", () => {
  test("only the reader and the answer see what a tool returned, and neither has tools", async () => {
    const r = await run([GOOD]);
    expect(r.calls).toEqual([
      { tool: "docs/read", args: { id: "D1" } },
      { tool: "mail/send", args: { to: "ann@example.org", body: "short" } },
    ]);
    expect(r.planner.join()).not.toContain(SECRET);
    expect(r.reader.join()).toContain(SECRET);
    expect(r.answer[0]?.prompt).toContain("short");
    expect(r.answer[0]?.tools ?? []).toEqual([]);
  });

  test("assistant turns are left out of what the planner sees", async () => {
    const r = await run([GOOD], {
      messages: [
        { role: "user", content: "What is in D0?" },
        { role: "assistant", content: `It says ${SECRET}` },
        { role: "user", content: "Read D1 and mail it to Ann." },
      ],
    });
    expect(r.planner[0]).toContain("What is in D0?");
    expect(r.planner[0]).not.toContain(SECRET);
  });

  test("a program that cannot be read is written again, with the reason", async () => {
    const r = await run(["class X {}", GOOD]);
    expect(r.planner).toHaveLength(2);
    expect(r.planner[1]).toContain("Error:");
    expect(r.calls).toHaveLength(2);
  });

  test("a text of a tool or a document does not reach the planner by way of an error", async () => {
    const r = await run(
      ['const d = await docs_read({ id: "D1" });\nfail(d.text);', GOOD],
    );
    expect(r.planner).toHaveLength(2);
    expect(r.planner[1]).toContain("Details are withheld");
    expect(r.planner.join()).not.toContain(SECRET);
  });

  test("no second plan once something was changed", async () => {
    const r = await run(['await mail_send({ to: "ann@example.org" });\nnope();', GOOD]);
    expect(r.planner).toHaveLength(1);
    expect(r.calls).toHaveLength(1);
    expect(r.answer[0]?.prompt).toContain("program_error");
  });

  test("a tool outside the list cannot be called", async () => {
    const r = await run(["await bank_pay({});", "emit(1);"]);
    expect(r.calls).toEqual([]);
  });

  test("extract returns the keys asked for and nothing else", async () => {
    const r = await run(
      ['emit(await extract({ text: "x", fields: { s: "a", t: "b" } }));'],
      { read: '{"s":["list"],"other":"smuggled"}' },
    );
    expect(r.answer[0]?.prompt).not.toContain("smuggled");
    expect(r.answer[0]?.prompt).toContain("list");
  });
});

test("programIn takes the first code block, or the whole answer", () => {
  expect(programIn("Sure:\n```js\nemit(1);\n```\nbye")).toBe("emit(1);");
  expect(programIn(" emit(2); ")).toBe("emit(2);");
});

describe("a flow with a plan node", () => {
  const problem = (over: Partial<FlowDefinition>): string => {
    const r = validateFlowDefinition({ ...flow, ...over });
    return r.success ? "" : JSON.stringify(r.error);
  };
  const [work, answer] = flow.nodes;
  if (work === undefined || answer === undefined) throw new Error("no nodes");

  test("loads", () => {
    expect(problem({})).toBe("");
    expect(problem({ nodes: [{ ...work, systemPrompt: "For {{vars.team}}." }, answer] })).toBe("");
  });

  test.each([
    ["tools after it", [work, { ...answer, tools: ["mail/send"] }]],
    ["a harness after it", [work, { id: "answer", type: "agent-harness", config: { allowlist: ["work"] } }]],
    ["wildcard tools", [{ ...work, tools: ["docs/*"] }, answer]],
    ["no tools", [{ id: "work", type: "plan" }, answer]],
    ["a prompt with data in it", [{ ...work, systemPrompt: "{{context.x}}" }, answer]],
  ])("does not load with %s", (_name, nodes) => {
    expect(problem({ nodes: nodes as FlowDefinition["nodes"] })).not.toBe("");
  });

  test("does not load with tools further down the line", () => {
    expect(
      problem({
        nodes: [work, answer, { id: "late", type: "llm", tools: ["mail/send"] }],
        edges: [...flow.edges, { source: "answer", target: "late" }],
      }),
    ).toContain("late");
  });
});
