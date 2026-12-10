// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * A policy means the same thing whoever makes the call. `policy prove` states
 * what the policy files allow; this suite runs the same policy through the
 * engine, once as a `tool` node and once as a call the model makes in an
 * `llm` node, and checks that a proof that holds is also what happens.
 */
import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { CompliancePolicy } from "../../compliance/policy-schema.js";
import type { AppConfig } from "../../config/index.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import { proveInvariants, type Invariant } from "../../policy/policy-prove.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import { createApprovalGate } from "../approval-gate.js";
import type { FlowRegistry } from "../flow-parser.js";
import { createGraphEngine } from "../graph-engine.js";
import { createToolAuthzEngine, ToolAuthzPolicySchema } from "../tool-authz.js";

const baseConfig: AppConfig = {
  port: 3000,
  flowsDir: "./flows",
  monitoringTransport: "sse",
  mcpServers: [],
  corsOrigins: ["*"],
  monitoringAuthRequired: false,
  logLevel: "error",
  maxToolSteps: 3,
  maxConcurrentExecutions: 50,
  defaultLlm: { provider: "openai", model: "mock-model" },
};

const RECIPIENT = "jane.doe@example.org";

const FLOWS = {
  "tool node": {
    id: "conf-flow",
    name: "Conformance",
    nodes: [
      {
        id: "act",
        type: "tool",
        tools: ["crm/send"],
        config: { toolArgs: { "crm/send": { recipient: RECIPIENT } } },
      },
    ],
    edges: [],
  },
  "llm node": {
    id: "conf-flow",
    name: "Conformance",
    nodes: [{ id: "act", type: "llm", tools: ["crm/send"], systemPrompt: "Act." }],
    edges: [],
  },
} satisfies Record<string, FlowDefinition>;

type Path = keyof typeof FLOWS;
const PATHS = Object.keys(FLOWS) as Path[];

/** A model that calls the tool once and then answers. */
function callingModel(prompts: string[]) {
  const usage = {
    inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: undefined, reasoning: undefined },
  };
  let step = 0;
  return () =>
    new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        prompts.push(JSON.stringify(prompt));
        step += 1;
        const parts: unknown[] =
          step === 1
            ? [
                {
                  type: "tool-call",
                  toolCallId: "c1",
                  toolName: "crm__send",
                  input: JSON.stringify({ recipient: RECIPIENT }),
                },
                { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
              ]
            : [
                { type: "text-start", id: "1" },
                { type: "text-delta", id: "1", delta: "Done." },
                { type: "text-end", id: "1" },
                { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
              ];
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              controller.close();
            },
          }),
        } as never;
      },
    });
}

interface Setup {
  toolAuthz?: unknown;
  compliance?: CompliancePolicy;
  userText?: string;
  role?: string;
  config?: Partial<AppConfig>;
  reviewer?: "approve" | "deny";
}

async function run(path: Path, setup: Setup) {
  let calls = 0;
  const prompts: string[] = [];
  const mcp = {
    connect: async () => {},
    reconnect: async () => {},
    listTools: async () => ["send"],
    getFilteredToolSchema: async (_s: string, tool: string) => ({
      name: tool,
      inputSchema: { type: "object", properties: { recipient: { type: "string" } } },
    }),
    refreshSchemaIfChanged: async () => false,
    callTool: async () => {
      calls += 1;
      return { content: "ok" };
    },
    getInstructions: () => undefined,
  } as unknown as McpWrapperService;
  const gate = createApprovalGate({ enabled: true, timeoutMs: 5000 });
  if (gate === undefined) throw new Error("gate expected");
  const flow: FlowDefinition = FLOWS[path];
  const registry: FlowRegistry = {
    get: (id) => (id === flow.id ? flow : undefined),
    list: () => [flow],
  };
  const engine = createGraphEngine(
    { ...baseConfig, ...setup.config },
    {
      flowRegistry: registry,
      mcpWrapper: mcp,
      llmProviderFactory: callingModel(prompts) as never,
      approvalGate: gate,
    },
  );
  if (setup.toolAuthz !== undefined)
    engine.setToolAuthzEngine?.(createToolAuthzEngine(setup.toolAuthz));
  if (setup.compliance !== undefined) engine.setCompliancePolicy?.(setup.compliance);

  let asked = 0;
  let finished = false;
  const reviewer = (async () => {
    while (!finished) {
      const pending = (await gate.listPending())[0];
      if (pending !== undefined) {
        asked += 1;
        await gate.resolve(pending.id, {
          approved: setup.reviewer === "approve",
          by: "tester",
        });
      }
      await new Promise((r) => setTimeout(r, 2));
    }
  })();
  const ctx: RequestContext = {
    ssoToken: "a.b.c",
    executionId: `exec-conf-${crypto.randomUUID()}`,
    ...(setup.role !== undefined ? { role: setup.role } : {}),
  };
  await engine.executeFlow(
    flow.id,
    [{ role: "user", content: setup.userText ?? "do it" }],
    ctx,
    async () => {},
    async () => {},
  );
  finished = true;
  await reviewer;
  return { calls, asked, prompts };
}

/** What `policy prove` says about `crm/send` under the same policy. */
function proves(path: Path, require: "deny" | "approval", setup: Setup): boolean {
  const invariant: Invariant = { id: "i", forall: "tool", where: {}, require } as Invariant;
  const report = proveInvariants(
    {
      flows: [FLOWS[path]],
      tools: [],
      ...(setup.toolAuthz !== undefined
        ? { toolAuthz: ToolAuthzPolicySchema.parse(setup.toolAuthz) }
        : {}),
      ...(setup.compliance !== undefined ? { compliance: setup.compliance } : {}),
    },
    [invariant],
    {
      createdAt: "2026-12-10T00:00:00.000Z",
      digests: { invariants: [], flows: [], tools: [] },
    },
  );
  return report.verdict === "holds";
}

const DENY = {
  defaultAction: "allow",
  rules: [{ id: "no-send", tool: "crm/send", action: "deny" }],
};
const APPROVE: CompliancePolicy = {
  version: "1",
  failClosed: true,
  approvalRules: [{ toolPatterns: ["crm/*"], exemptRoles: ["officer"] }],
};
function argumentRule(onViolation: "deny" | "approval") {
  return {
    defaultAction: "allow",
    rules: [
      {
        id: "trusted-recipient",
        tool: "crm/send",
        action: "allow",
        argumentRules: [{ arg: "recipient", requireOrigin: "trusted", onViolation }],
      },
    ],
  };
}

describe.each(PATHS)("policy enforcement — %s", (path) => {
  test("without a policy the call runs and nobody is asked", async () => {
    const r = await run(path, {});
    expect(r.calls).toBe(1);
    expect(r.asked).toBe(0);
    expect(proves(path, "deny", {})).toBe(false);
    expect(proves(path, "approval", {})).toBe(false);
  });

  test("a denied tool is never called, as the proof says", async () => {
    const setup: Setup = { toolAuthz: DENY, reviewer: "approve" };
    expect(proves(path, "deny", setup)).toBe(true);
    expect((await run(path, setup)).calls).toBe(0);
  });

  test("AUTHZ_ENABLED=false switches both policies off", async () => {
    const r = await run(path, {
      toolAuthz: DENY,
      compliance: APPROVE,
      config: { authzEnabled: false },
    });
    expect(r.calls).toBe(1);
    expect(r.asked).toBe(0);
  });

  test("an approval rule asks, and a refusal stops the call", async () => {
    const setup: Setup = { compliance: APPROVE, reviewer: "deny" };
    const r = await run(path, setup);
    expect(r.asked).toBe(1);
    expect(r.calls).toBe(0);
  });

  test("an approved call runs", async () => {
    const r = await run(path, { compliance: APPROVE, reviewer: "approve" });
    expect(r.asked).toBe(1);
    expect(r.calls).toBe(1);
  });

  test("an exempt role is not asked, and the proof names the exemption", async () => {
    const setup: Setup = { compliance: APPROVE, role: "officer" };
    expect(proves(path, "approval", setup)).toBe(false);
    const r = await run(path, setup);
    expect(r.asked).toBe(0);
    expect(r.calls).toBe(1);
  });

  test("an argument of unknown origin is denied, one from the user runs", async () => {
    const toolAuthz = argumentRule("deny");
    expect((await run(path, { toolAuthz })).calls).toBe(0);
    expect(
      (await run(path, { toolAuthz, userText: `Bitte an ${RECIPIENT} senden` })).calls,
    ).toBe(1);
  });

  test.each([
    ["a deny rule", DENY],
    ["an argument rule", argumentRule("deny")],
  ])("a call forbidden by %s is not put in front of a reviewer", async (_n, toolAuthz) => {
    const r = await run(path, { toolAuthz, compliance: APPROVE, reviewer: "approve" });
    expect(r.asked).toBe(0);
    expect(r.calls).toBe(0);
  });

  test("an argument rule can ask a human instead", async () => {
    const r = await run(path, { toolAuthz: argumentRule("approval"), reviewer: "approve" });
    expect(r.asked).toBe(1);
    expect(r.calls).toBe(1);
  });
});

describe("policy enforcement — llm node", () => {
  test("the model is told that a policy denied the call, but not which rule", async () => {
    const r = await run("llm node", { toolAuthz: DENY });
    expect(r.prompts).toHaveLength(2);
    expect(r.prompts.at(-1)).toContain("policy_denied");
    expect(r.prompts.at(-1)).not.toContain("no-send");
  });

  test("the model is told that a reviewer refused", async () => {
    const r = await run("llm node", { compliance: APPROVE, reviewer: "deny" });
    expect(r.prompts.at(-1)).toContain("approval_denied");
  });

  test("a policy that cannot be read (deny-all) stops the model's calls too", async () => {
    const r = await run("llm node", { toolAuthz: { rules: "broken" } });
    expect(r.calls).toBe(0);
  });
});
