// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the one-call proof builder (WS23-T08, ADR 0077 §5/§7): the
 * approval-rule derivation from the three gating sources (node
 * `requiresApproval`, the global list, compliance-policy `approvalRules`)
 * and the fail-safe reading of rules that cannot be confirmed without a
 * request context. Every flow is synthetic (`acme`, `crm`, `example.test`).
 */

import { describe, expect, it } from "bun:test";
import type { FlowDefinition } from "../../types/flow.js";
import type { CompliancePolicy } from "../policy-schema.js";
import {
  collectApprovalRules,
  proveFlow,
  type ProveFlowInput,
} from "../ifc/prove-flow.js";

const CREATED = "2026-12-18T00:00:00.000Z";

function flow(
  partial: Partial<FlowDefinition> & { id: string },
): FlowDefinition {
  return { name: partial.id, ...partial } as FlowDefinition;
}

/** input → answer(llm ollama, tool crm/update). */
const WRITE_TOOL_FLOW = flow({
  id: "write-flow",
  dataClasses: ["personal"],
  nodes: [
    {
      id: "answer",
      type: "llm",
      llm: { provider: "ollama", model: "local" },
      tools: ["crm/update"],
    },
  ],
  edges: [],
});

const EGRESS_INVENTORY = [
  { id: "crm/update", annotations: { readOnlyHint: false } },
];

function prove(
  definition: FlowDefinition,
  overrides: Partial<Omit<ProveFlowInput, "flow" | "flowDigest">> = {},
) {
  return proveFlow({
    flow: definition,
    flowDigest: "sha256:flow",
    tools: EGRESS_INVENTORY,
    createdAt: CREATED,
    ...overrides,
  });
}

describe("collectApprovalRules", () => {
  it("derives a node-scoped rule from config.requiresApproval (bare pattern)", () => {
    const f = flow({
      id: "n",
      nodes: [
        { id: "a", type: "llm", config: { requiresApproval: ["crm/update"] } },
      ],
      edges: [],
    });
    const { rules, assumptions } = collectApprovalRules(f, undefined, []);
    expect(rules).toEqual([
      {
        toolPattern: "crm/update",
        nodeId: "a",
        ref: "approval-rule:node:n/a:crm/update",
      },
    ]);
    expect(assumptions).toEqual([]);
  });

  it("derives a node-scoped rule from the { tool, approval } form too", () => {
    const f = flow({
      id: "n",
      nodes: [
        {
          id: "a",
          type: "llm",
          config: {
            requiresApproval: [{ tool: "crm/*", approval: { approvers: "other" } }],
          },
        },
      ],
      edges: [],
    });
    const { rules } = collectApprovalRules(f, undefined, []);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.toolPattern).toBe("crm/*");
    expect(rules[0]?.nodeId).toBe("a");
  });

  it("derives global rules from the gating list", () => {
    const f = flow({ id: "n", nodes: [{ id: "a", type: "llm" }], edges: [] });
    const { rules } = collectApprovalRules(f, undefined, ["erp/delete_*"]);
    expect(rules).toEqual([
      { toolPattern: "erp/delete_*", ref: "approval-rule:global:erp/delete_*" },
    ]);
  });

  it("counts unscoped policy approvalRules without role exemptions as releases", () => {
    const f = flow({ id: "n", nodes: [{ id: "a", type: "llm" }], edges: [] });
    const policy = {
      version: "1",
      failClosed: true,
      approvalRules: [{ toolPatterns: ["crm/update", "crm/close"] }],
    } as CompliancePolicy;
    const { rules, assumptions } = collectApprovalRules(f, policy, []);
    expect(rules.map((r) => r.toolPattern)).toEqual(["crm/update", "crm/close"]);
    expect(rules[0]?.ref).toBe("approval-rule:policy:0:crm/update");
    expect(assumptions).toEqual([]);
  });

  it("skips a policy rule scoped to other flows", () => {
    const f = flow({ id: "n", nodes: [{ id: "a", type: "llm" }], edges: [] });
    const policy = {
      version: "1",
      failClosed: true,
      approvalRules: [{ toolPatterns: ["crm/update"], flows: ["other"] }],
    } as CompliancePolicy;
    const { rules } = collectApprovalRules(f, policy, []);
    expect(rules).toEqual([]);
  });

  it("applies a policy rule whose flows list names this flow", () => {
    const f = flow({ id: "n", nodes: [{ id: "a", type: "llm" }], edges: [] });
    const policy = {
      version: "1",
      failClosed: true,
      approvalRules: [{ toolPatterns: ["crm/update"], flows: ["n"] }],
    } as CompliancePolicy;
    const { rules } = collectApprovalRules(f, policy, []);
    expect(rules).toHaveLength(1);
  });

  it("refuses to release through a role-exempting policy rule (fail safe)", () => {
    const f = flow({ id: "n", nodes: [{ id: "a", type: "llm" }], edges: [] });
    const policy = {
      version: "1",
      failClosed: true,
      approvalRules: [{ toolPatterns: ["crm/update"], exemptRoles: ["admin"] }],
    } as CompliancePolicy;
    const { rules, assumptions } = collectApprovalRules(f, policy, []);
    expect(rules).toEqual([]);
    expect(assumptions).toHaveLength(1);
    expect(assumptions[0]).toContain("admin");
    expect(assumptions[0]).toContain("fail safe");
  });

  it("refuses to release through a scoped policy at all (fail safe)", () => {
    const f = flow({ id: "n", nodes: [{ id: "a", type: "llm" }], edges: [] });
    const policy = {
      version: "1",
      failClosed: true,
      scopes: [{ tenant: "t1" }],
      approvalRules: [{ toolPatterns: ["crm/update"] }],
    } as CompliancePolicy;
    const { rules, assumptions } = collectApprovalRules(f, policy, []);
    expect(rules).toEqual([]);
    expect(assumptions.some((a) => a.includes("scoped"))).toBe(true);
  });

  it("de-duplicates a repeated global pattern", () => {
    const f = flow({ id: "n", nodes: [{ id: "a", type: "llm" }], edges: [] });
    const { rules } = collectApprovalRules(f, undefined, [
      "crm/update",
      "crm/update",
    ]);
    expect(rules).toHaveLength(1);
  });

  it("keeps a node rule and the same global pattern as separate rules", () => {
    // The node rule releases only node `a`; the global rule releases every
    // node. They are different facts and both belong in the proof.
    const f = flow({
      id: "n",
      nodes: [
        { id: "a", type: "llm", config: { requiresApproval: ["crm/update"] } },
      ],
      edges: [],
    });
    const { rules } = collectApprovalRules(f, undefined, ["crm/update"]);
    expect(rules.map((r) => r.ref).sort()).toEqual([
      "approval-rule:global:crm/update",
      "approval-rule:node:n/a:crm/update",
    ]);
  });
});

describe("proveFlow", () => {
  it("violates when a forbidden class reaches an ungated egress tool", () => {
    const proof = prove(WRITE_TOOL_FLOW);
    expect(proof.verdict).toBe("violated");
    const sink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(sink?.status).toBe("violated");
    expect(sink?.reachingClasses).toEqual(["personal"]);
  });

  it("declassifies through a node declaration", () => {
    const f = flow({
      ...WRITE_TOOL_FLOW,
      nodes: [
        {
          id: "answer",
          type: "llm",
          llm: { provider: "ollama", model: "local" },
          tools: ["crm/update"],
          config: { requiresApproval: ["crm/update"] },
        },
      ],
    });
    const proof = prove(f);
    expect(proof.verdict).toBe("holds");
    const sink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(sink?.status).toBe("declassified");
    expect(sink?.declassifiedBy?.kind).toBe("approval");
    expect(sink?.declassifiedBy?.ref).toBe(
      "approval-rule:node:write-flow/answer:crm/update",
    );
  });

  it("declassifies through the global gating list", () => {
    const proof = prove(WRITE_TOOL_FLOW, {
      globalApprovalPatterns: ["crm/*"],
    });
    expect(proof.verdict).toBe("holds");
    const sink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(sink?.declassifiedBy?.ref).toBe("approval-rule:global:crm/*");
  });

  it("declassifies through an unscoped policy approvalRule", () => {
    const policy = {
      version: "1",
      failClosed: true,
      approvalRules: [{ toolPatterns: ["crm/update"] }],
    } as CompliancePolicy;
    const proof = prove(WRITE_TOOL_FLOW, { policy });
    expect(proof.verdict).toBe("holds");
    const sink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(sink?.declassifiedBy?.ref).toBe("approval-rule:policy:0:crm/update");
  });

  it("stays violated when the only release is a role-exempting rule, with the reason in assumptions", () => {
    const policy = {
      version: "1",
      failClosed: true,
      approvalRules: [{ toolPatterns: ["crm/update"], exemptRoles: ["admin"] }],
    } as CompliancePolicy;
    const proof = prove(WRITE_TOOL_FLOW, { policy });
    expect(proof.verdict).toBe("violated");
    expect(
      proof.assumptions.some(
        (a) => a.includes("exempts roles admin") && a.includes("fail safe"),
      ),
    ).toBe(true);
  });

  it("records the fail-safe tool-inventory assumption when no tools are given", () => {
    const proof = prove(WRITE_TOOL_FLOW, { tools: [] });
    expect(proof.verdict).toBe("violated");
    expect(
      proof.assumptions.some((a) =>
        a.includes("crm/update is not in the tool inventory"),
      ),
    ).toBe(true);
  });

  it("is deterministic: identical inputs produce an identical document", () => {
    const a = prove(WRITE_TOOL_FLOW, { globalApprovalPatterns: ["crm/*"] });
    const b = prove(WRITE_TOOL_FLOW, { globalApprovalPatterns: ["crm/*"] });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
