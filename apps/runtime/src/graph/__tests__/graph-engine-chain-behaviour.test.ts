// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** ADR 0085 through the real engine: chain budget and behaviour monitor. */

import { transactionPublicJwk } from "../../transaction/token.js";
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { AppConfig } from "../../config/index.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import { BehaviourMonitor, runsNeeded } from "../../observability/behaviour-monitor.js";
import { AgentChainService } from "../../transaction/agent-chain.js";
import { InMemoryInvocationLedger } from "../../transaction/ledger.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import { computeFlowDigest } from "../flow-revision.js";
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
  defaultLlm: { provider: "openai", model: "mock-model" },
};

const flow: FlowDefinition = {
  id: "two-calls",
  name: "Two calls",
  nodes: [
    { id: "read", type: "tool", tools: ["fake/read"] },
    { id: "act", type: "tool", tools: ["fake/act"] },
  ],
  edges: [{ source: "read", target: "act" }],
};

async function run(options: {
  behaviour?: BehaviourMonitor;
  agentChains?: AgentChainService;
  ctx?: Partial<RequestContext>;
}) {
  const called: string[] = [];
  const mcpWrapper = {
    connect: async () => {},
    reconnect: async () => {},
    listTools: async () => ["read", "act"],
    getFilteredToolSchema: async (_s: string, name: string) => ({
      name,
      ...(name === "read" ? { annotations: { readOnlyHint: true } } : {}),
      inputSchema: { type: "object", properties: {} },
    }),
    refreshSchemaIfChanged: async () => false,
    callTool: async (_s: string, tool: string) => {
      called.push(tool);
      return { content: "ok" };
    },
    getInstructions: () => undefined,
  } as unknown as McpWrapperService;
  const engine = createGraphEngine(config, {
    flowRegistry: { get: () => flow, list: () => [flow] },
    mcpWrapper,
    ...(options.behaviour !== undefined ? { behaviour: options.behaviour } : {}),
    ...(options.agentChains !== undefined ? { agentChains: options.agentChains } : {}),
  });
  const debug = new InMemoryDebugTraceStore();
  engine.setDebugStore?.(debug);
  const ctx: RequestContext = { ssoToken: "a.b.c", executionId: "e1", ...options.ctx };
  const finish: unknown[] = [];
  await engine.executeFlow(
    flow.id,
    [{ role: "user", content: "go" }],
    ctx,
    async (chunk) => {
      const reason = chunk.choices[0]?.finish_reason;
      if (reason) finish.push(reason);
    },
    async () => {},
  );
  const codes = (debug.getTrace("e1")?.nodes ?? []).flatMap((node) =>
    (node.diagnostics ?? []).map((diagnostic) => diagnostic.code),
  );
  return { called, ctx, finish, codes };
}

function monitor(mode: "observe" | "approve", usual: string[]): BehaviourMonitor {
  return new BehaviourMonitor(mode, 0.02, {
    baselines: {
      format: "atf.behaviour-baseline/1",
      flows: {
        [flow.id]: {
          flowDigest: computeFlowDigest(flow),
          runs: Array.from({ length: runsNeeded(0.02) }, () => usual),
        },
      },
    },
  });
}

describe("behaviour monitor in the engine", () => {
  test("approve: the unusual write call itself is held back", async () => {
    const result = await run({ behaviour: monitor("approve", ["fake/read"]) });
    expect(result.called).toEqual(["read"]);
    expect(result.codes).toContain("behaviour_anomaly");
    expect(result.codes).toContain("tainted_write_tool_approval");
  });

  test("observe: it is reported and runs", async () => {
    const result = await run({ behaviour: monitor("observe", ["fake/read"]) });
    expect(result.called).toEqual(["read", "act"]);
    expect(result.codes).toContain("behaviour_anomaly");
  });

  test("usual behaviour passes, and shadow runs are not judged", async () => {
    const usual = await run({ behaviour: monitor("approve", ["fake/read", "fake/act"]) });
    expect(usual.called).toEqual(["read", "act"]);
    expect(usual.codes).not.toContain("behaviour_anomaly");
    const watching = monitor("observe", ["fake/read"]);
    await run({ behaviour: watching, ctx: { suppressSideEffects: true } });
    expect(watching.status()[flow.id]?.anomalies).toBe(0);
  });

  test("runs are learned as they happen", async () => {
    const learning = new BehaviourMonitor("observe", 0.02);
    await run({ behaviour: learning });
    expect(learning.baselines().flows[flow.id]?.runs).toEqual([["fake/read", "fake/act"]]);
  });
});

describe("chain budget in the engine", () => {
  const signingKeyPem = generateKeyPairSync("ed25519")
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
  const jwks = (async () => {
    const { jwk, kid } = await transactionPublicJwk(signingKeyPem, "EdDSA");
    return Response.json({ keys: [{ ...jwk, kid, alg: "EdDSA" }] });
  }) as unknown as typeof fetch;
  const chains = (maxToolCalls: number) =>
    new AgentChainService(
      { agentId: "a", maxDepth: 2, share: 0.5, root: { maxToolCalls }, trustedIssuers: { a: "https://a.example/jwks" } },
      { issuer: "a", audience: "x", signingKeyPem },
      new InMemoryInvocationLedger(),
      Date.now,
      jwks,
    );

  test("limits a flow that declares no budget itself", async () => {
    const result = await run({ agentChains: chains(1) });
    expect(result.called).toEqual(["read"]);
    expect(result.finish).toContain("budget_exceeded");
  });

  test("the usage lands in the chain a caller passed on", async () => {
    const service = chains(10);
    const chain = await service.admit((await service.start().delegate()).token);
    await run({ agentChains: service, ctx: { agentChain: chain } });
    expect(chain.usage()).toEqual({ tokens: 0, tool_calls: 2 });
  });
});
