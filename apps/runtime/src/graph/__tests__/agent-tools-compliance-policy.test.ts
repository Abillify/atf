// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";
import { buildAiTools, type AgentCompliancePolicyHooks } from "../agent-tools.js";
import type { ApprovalRequest } from "../approval-gate.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import type { ToolSet } from "ai";
import type { FlowNode } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import type { CompliancePolicy } from "../../compliance/policy-schema.js";

async function executeOnlyTool(tools: ToolSet): Promise<unknown> {
  const [key] = Object.keys(tools);
  if (key === undefined) throw new Error("expected exactly one tool");
  const agentTool = tools[key];
  if (agentTool?.execute === undefined) throw new Error("expected executable tool");
  return agentTool.execute({}, {} as never);
}

const NODE: FlowNode = { id: "n1", type: "llm", tools: ["fake/lookup"] };
const CTX: RequestContext = { ssoToken: "a.b.c", executionId: "exec-1" };
const POLICY: CompliancePolicy = {
  version: "1",
  failClosed: true,
  approvalRules: [{ toolPatterns: ["fake/*"] }],
};

function mcpCounting(calls: string[]): McpWrapperService {
  return {
    connect: async () => {},
    reconnect: async () => {},
    listTools: async () => ["lookup"],
    getFilteredToolSchema: async (_server, tool) => ({
      name: tool,
      inputSchema: { type: "object", properties: {} },
    }),
    refreshSchemaIfChanged: async () => false,
    callTool: async (_server: string, tool: string) => {
      calls.push(tool);
      return { content: "ok" };
    },
    getInstructions: () => undefined,
  };
}

/** Run the tool once; returns the MCP calls made and the approvals requested. */
async function runWith(
  policy: AgentCompliancePolicyHooks | undefined,
  ctx: RequestContext = CTX,
  approved = true,
) {
  const calls: string[] = [];
  const requests: ApprovalRequest[] = [];
  const approval = {
    gate: {
      requires: () => false,
      request: async (request: ApprovalRequest) => {
        requests.push(request);
        return { approved };
      },
    },
  } as never;
  const { tools } = await buildAiTools(
    NODE,
    mcpCounting(calls),
    ctx,
    approval,
    undefined,
    undefined,
    policy,
  );
  return { result: await executeOnlyTool(tools), calls, requests };
}

// approvalRules used to bind `tool` nodes only, so the same policy protected a
// tool or not depending on which node type called it.
describe("buildAiTools — compliance-policy approvalRules", () => {
  it("asks for approval before the call and passes the rule's timeout", async () => {
    const r = await runWith({
      policy: {
        ...POLICY,
        approvalRules: [{ toolPatterns: ["fake/*"], timeoutMs: 45_000 }],
      },
    });
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]?.tool).toBe("fake/lookup");
    expect(r.requests[0]?.timeoutMs).toBe(45_000);
    expect(r.calls).toEqual(["lookup"]);
  });

  it("does not call the tool when the reviewer refuses", async () => {
    const r = await runWith({ policy: POLICY }, CTX, false);
    expect(r.calls).toEqual([]);
    expect(r.result).toMatchObject({ isError: true, error: "approval_denied" });
  });

  it("leaves tools no rule matches alone", async () => {
    const r = await runWith({
      policy: { ...POLICY, approvalRules: [{ toolPatterns: ["other/*"] }] },
    });
    expect(r.requests).toEqual([]);
    expect(r.calls).toEqual(["lookup"]);
  });

  it("honours exempt roles and flow scopes", async () => {
    const policy: CompliancePolicy = {
      ...POLICY,
      approvalRules: [{ toolPatterns: ["fake/*"], exemptRoles: ["officer"] }],
    };
    expect(
      (await runWith({ policy }, { ...CTX, role: "officer" })).requests,
    ).toEqual([]);
    const scoped: CompliancePolicy = { ...POLICY, scopes: [{ flow: "support-*" }] };
    expect((await runWith({ policy: scoped, flowId: "faq" })).requests).toEqual([]);
    expect(
      (await runWith({ policy: scoped, flowId: "support-1" })).requests,
    ).toHaveLength(1);
  });
});
