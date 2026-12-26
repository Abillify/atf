// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Deployment facts the policy supplies to the information-flow proof (ADR
 * 0077): tool annotations the runtime cannot list at startup, approvals the
 * tool's own server asks for, and data classes allowed in a user's memory.
 */

import { describe, expect, it } from "bun:test";
import type { FlowDefinition } from "../../types/flow.js";
import { analyzeIfc } from "../ifc/analyze.js";
import { declaredToolMismatch } from "../ifc/declared-tools.js";
import { buildIfcGraph } from "../ifc/graph.js";
import { createIfcLoadGate } from "../ifc/load-gate.js";
import { IfcProofSchema } from "../ifc/proof-schema.js";
import { proveFlow } from "../ifc/prove-flow.js";
import { CompliancePolicySchema } from "../policy-schema.js";

const policyOf = (informationFlow: Record<string, unknown>) =>
  CompliancePolicySchema.parse({ version: "1", informationFlow });

const flow = {
  id: "assistant",
  name: "assistant",
  dataClasses: ["confidential", "personal"],
  nodes: [
    {
      id: "respond",
      type: "llm",
      llm: { provider: "ollama", model: "local" },
      tools: ["crm/search", "crm/update"],
    },
    { id: "learn", type: "assistant-learn" },
  ],
  edges: [{ source: "respond", target: "learn" }],
} as unknown as FlowDefinition;

const prove = (
  informationFlow: Record<string, unknown>,
  tools: Parameters<typeof proveFlow>[0]["tools"] = [],
) => {
  const proof = proveFlow({
    flow,
    flowDigest: "sha256:flow",
    policy: policyOf(informationFlow),
    tools,
    createdAt: "2026-12-26T00:00:00.000Z",
  });
  // Every proof these settings produce stays a valid document.
  expect(IfcProofSchema.safeParse(proof).success).toBe(true);
  return proof;
};
const status = (proof: ReturnType<typeof prove>, ref: string) =>
  proof.sinks.find((s) => s.sink.ref === ref)?.status;

const ALL = {
  toolAnnotations: { "crm/search": { readOnlyHint: true } },
  externalApprovals: ["crm/update"],
  userMemory: ["confidential", "personal"],
};

describe("without the settings", () => {
  it("every unlisted tool and every memory write is a violation", () => {
    const proof = prove({});
    for (const ref of ["crm/search", "crm/update", "learn"]) {
      expect(status(proof, ref)).toBe("violated");
    }
  });
});

describe("toolAnnotations", () => {
  it("releases a declared lookup, names it, and changes the inventory digest", () => {
    const proof = prove({ toolAnnotations: ALL.toolAnnotations });
    expect(status(proof, "crm/search")).toBe("allowed");
    expect(status(proof, "crm/update")).toBe("violated");
    expect(proof.assumptions.some((a) => a.includes("toolAnnotations") && a.includes("crm/search"))).toBe(true);
    expect(proof.runtimePreconditions.some((p) => p.includes("toolAnnotations"))).toBe(true);
    expect(proof.toolInventoryDigest).not.toBe(prove({}).toolInventoryDigest);
  });

  it("never overrides what the server listed, annotated or not", () => {
    const settings = { toolAnnotations: ALL.toolAnnotations };
    expect(status(prove(settings, [{ id: "crm/search", annotations: { readOnlyHint: false } }]), "crm/search")).toBe("violated");
    expect(status(prove(settings, [{ id: "crm/search" }]), "crm/search")).toBe("violated");
  });

  it("keeps an open-world or destructive tool an egress", () => {
    for (const hint of ["openWorldHint", "destructiveHint"]) {
      const proof = prove({ toolAnnotations: { "crm/search": { readOnlyHint: true, [hint]: true } } });
      expect(status(proof, "crm/search")).toBe("violated");
    }
  });
});

describe("externalApprovals", () => {
  it("counts as an approval but does not claim the local gate", () => {
    const proof = prove({ externalApprovals: ["crm/update"] });
    const sink = proof.sinks.find((s) => s.sink.ref === "crm/update");
    expect(sink?.declassifiedBy).toEqual({ kind: "approval", ref: "approval-rule:external:crm/update" });
    expect(proof.runtimePreconditions.some((p) => p.startsWith("the approval gate is active"))).toBe(false);
    expect(status(proof, "crm/search")).toBe("violated");
  });

  it("does not release a call the runtime makes itself", () => {
    const graph = buildIfcGraph(flow);
    const proof = analyzeIfc({
      graph: {
        ...graph,
        sinks: graph.sinks.map((s) => (s.sink.ref === "crm/update" ? { ...s, ungated: true as const } : s)),
      },
      flowDigest: "sha256:flow",
      policy: policyOf({ externalApprovals: ["crm/update"] }),
      tools: [],
    });
    expect(proof.sinks.find((s) => s.sink.ref === "crm/update")?.status).toBe("violated");
  });
});

describe("userMemory", () => {
  it("releases a user-bound write only when every reaching class is allowed", () => {
    expect(status(prove({ userMemory: ["personal"] }), "learn")).toBe("violated");
    const proof = prove({ userMemory: ALL.userMemory });
    expect(proof.sinks.find((s) => s.sink.ref === "learn")?.declassifiedBy?.kind).toBe("user-memory");
  });

  it("does not release a memory write that is not bound to a user", () => {
    const graph = buildIfcGraph(flow);
    const proof = analyzeIfc({
      graph: { ...graph, sinks: graph.sinks.map(({ nodeId, sink }) => ({ nodeId, sink })) },
      flowDigest: "sha256:flow",
      policy: policyOf({ userMemory: ALL.userMemory }),
      tools: [],
    });
    expect(proof.sinks.find((s) => s.sink.kind === "memory")?.status).toBe("violated");
  });
});

describe("load gate", () => {
  it("loads the flow under enforce with all three settings, refuses it without one", () => {
    const check = (settings: Record<string, unknown>) =>
      createIfcLoadGate({ policy: policyOf({ enforcement: "enforce", ...settings }), tools: [], approvalGateActive: false }).check(flow);
    expect(check(ALL)).toMatchObject({ blocked: false, violations: [], preconditionFailures: [] });
    for (const key of Object.keys(ALL)) {
      expect(check({ ...ALL, [key]: undefined }).blocked).toBe(true);
    }
  });
});

describe("schema", () => {
  it("rejects wildcards, bare names and unknown fields", () => {
    const valid = (informationFlow: Record<string, unknown>) =>
      CompliancePolicySchema.safeParse({ version: "1", informationFlow }).success;
    expect(valid(ALL)).toBe(true);
    for (const id of ["crm/*", "*", "update", "crm/", "/update"]) {
      expect(valid({ externalApprovals: [id] })).toBe(false);
      expect(valid({ toolAnnotations: { [id]: { readOnlyHint: true } } })).toBe(false);
    }
    expect(valid({ toolAnnotations: { "crm/search": { readonlyHint: true } } })).toBe(false);
    expect(valid({ userMemory: ["secret"] })).toBe(false);
  });
});

describe("declaredToolMismatch", () => {
  const policy = (enforcement: string) => policyOf({ enforcement, ...ALL });
  it("refuses under enforce, reports under warn, stays silent under off", () => {
    const write = { readOnlyHint: false };
    expect(declaredToolMismatch(policy("enforce"), "crm/search", write)?.refuse).toBe(true);
    expect(declaredToolMismatch(policy("warn"), "crm/search", write)?.refuse).toBe(false);
    expect(declaredToolMismatch(policy("off"), "crm/search", write)).toBeUndefined();
  });
  it("treats an undescribed tool as a mismatch and ignores the rest", () => {
    expect(declaredToolMismatch(policy("enforce"), "crm/search", undefined)?.refuse).toBe(true);
    expect(declaredToolMismatch(policy("enforce"), "crm/search", { readOnlyHint: true })).toBeUndefined();
    expect(declaredToolMismatch(policy("enforce"), "crm/update", undefined)).toBeUndefined();
    expect(declaredToolMismatch(undefined, "crm/search", undefined)).toBeUndefined();
  });
});
