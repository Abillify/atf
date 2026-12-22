// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the load-time IFC enforcement gate (WS23-T12, ADR 0077 §8):
 * mode resolution, the skip-while-inventory-absent rule, warn vs. enforce,
 * the approval-gate precondition, and that the gate's verdict matches
 * `proveFlow` for the same inputs. All flows are synthetic (`acme`, `crm`,
 * `example.test`).
 */

import { describe, expect, it } from "bun:test";
import type { FlowDefinition } from "../../types/flow.js";
import type { CompliancePolicy } from "../policy-schema.js";
import type { IfcToolInfo } from "../ifc/analyze.js";
import { proveFlow } from "../ifc/prove-flow.js";
import { computeFlowDigest } from "../../graph/flow-revision.js";
import { ifcProofContentDigest } from "../ifc/sign.js";
import {
  assertInformationFlow,
  createIfcLoadGate,
  ifcEnforcementMode,
  proveFlowFromContext,
  type IfcLoadGateContext,
} from "../ifc/load-gate.js";

function flow(partial: Partial<FlowDefinition> & { id: string }): FlowDefinition {
  return { name: partial.id, ...partial } as FlowDefinition;
}

/** input → answer(llm ollama, tool crm/update). personal data, no approval. */
const VIOLATING_FLOW = flow({
  id: "leaky",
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

/** Same flow, but the tool call is gated by a node approval rule. */
const APPROVED_FLOW = flow({
  id: "gated",
  dataClasses: ["personal"],
  nodes: [
    {
      id: "answer",
      type: "llm",
      llm: { provider: "ollama", model: "local" },
      tools: ["crm/update"],
      config: { requiresApproval: ["crm/update"] },
    },
  ],
  edges: [],
});

/** Only public data → no forbidden class can reach a sink. */
const CLEAN_FLOW = flow({
  id: "clean",
  dataClasses: ["public"],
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

const EGRESS_INVENTORY: IfcToolInfo[] = [
  { id: "crm/update", annotations: { readOnlyHint: false } },
];

function policy(
  enforcement: "off" | "warn" | "enforce",
): CompliancePolicy {
  return { informationFlow: { enforcement } } as CompliancePolicy;
}

function gate(
  enforcement: "off" | "warn" | "enforce",
  overrides: Partial<IfcLoadGateContext> = {},
) {
  return createIfcLoadGate({
    policy: policy(enforcement),
    tools: EGRESS_INVENTORY,
    ...overrides,
  });
}

describe("ifcEnforcementMode", () => {
  it("is off without a policy or without the informationFlow block", () => {
    expect(ifcEnforcementMode(undefined)).toBe("off");
    expect(ifcEnforcementMode({} as CompliancePolicy)).toBe("off");
  });
  it("reads the policy value", () => {
    expect(ifcEnforcementMode(policy("warn"))).toBe("warn");
    expect(ifcEnforcementMode(policy("enforce"))).toBe("enforce");
  });
});

describe("createIfcLoadGate", () => {
  it("off: never analyses, never blocks, never skips", () => {
    const result = gate("off").check(VIOLATING_FLOW);
    expect(result.mode).toBe("off");
    expect(result.blocked).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.proof).toBeUndefined();
  });

  it("skips while the tool inventory is absent (not yet loaded)", () => {
    const result = gate("enforce", { tools: undefined }).check(VIOLATING_FLOW);
    expect(result.skipped).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.reason).toContain("not loaded yet");
  });

  it("an empty inventory is a real inventory: fail safe, every tool is egress", () => {
    const result = gate("enforce", { tools: [] }).check(VIOLATING_FLOW);
    expect(result.skipped).toBe(false);
    expect(result.blocked).toBe(true);
    expect(result.violations.length).toBeGreaterThan(0);
  });

  it("warn: violations are reported but never block", () => {
    const result = gate("warn").check(VIOLATING_FLOW);
    expect(result.mode).toBe("warn");
    expect(result.blocked).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.violations).toHaveLength(1);
    const v = result.violations[0];
    expect(v?.nodeId).toBe("answer");
    expect(v?.kind).toBe("tool");
    expect(v?.ref).toBe("crm/update");
    expect(v?.reachingClasses).toContain("personal");
    expect(result.reason).toContain("information-flow violation");
    expect(result.reason).toContain("leaky");
  });

  it("enforce: a violating flow is blocked with a reason", () => {
    const result = gate("enforce").check(VIOLATING_FLOW);
    expect(result.blocked).toBe(true);
    expect(result.reason).toBeDefined();
    expect(result.proof?.verdict).toBe("violated");
  });

  it("a clean flow passes in every mode", () => {
    for (const mode of ["warn", "enforce"] as const) {
      const result = gate(mode).check(CLEAN_FLOW);
      expect(result.blocked).toBe(false);
      expect(result.violations).toEqual([]);
      expect(result.preconditionFailures).toEqual([]);
      expect(result.proof?.verdict).toBe("holds");
    }
  });

  it("approval-declassified flow: blocked under enforce while the gate is inactive", () => {
    const inactive = gate("enforce").check(APPROVED_FLOW);
    expect(inactive.violations).toEqual([]);
    expect(inactive.preconditionFailures).toHaveLength(1);
    expect(inactive.preconditionFailures[0]).toContain("approval gate is inactive");
    expect(inactive.blocked).toBe(true);

    const active = gate("enforce", { approvalGateActive: true }).check(APPROVED_FLOW);
    expect(active.blocked).toBe(false);
    expect(active.proof?.verdict).toBe("holds");
  });

  it("warn mode reports the precondition failure without blocking", () => {
    const result = gate("warn").check(APPROVED_FLOW);
    expect(result.blocked).toBe(false);
    expect(result.preconditionFailures).toHaveLength(1);
    expect(result.reason).toContain("approval gate is inactive");
  });

  it("the verdict matches proveFlow for the same inputs (no drift)", () => {
    const result = gate("enforce", { approvalGateActive: true }).check(VIOLATING_FLOW);
    const direct = proveFlow({
      flow: VIOLATING_FLOW,
      flowDigest: computeFlowDigest(VIOLATING_FLOW),
      tools: EGRESS_INVENTORY,
    });
    expect(result.proof?.verdict).toBe(direct.verdict);
    expect(result.proof?.sinks).toEqual(direct.sinks);
    expect(result.proof?.flowDigest).toBe(computeFlowDigest(VIOLATING_FLOW));
  });

  it("reads the mode fresh on every check (policy hot-reload)", () => {
    let current: CompliancePolicy | undefined = policy("off");
    const g = createIfcLoadGate({
      get policy() {
        return current;
      },
      tools: EGRESS_INVENTORY,
    });
    expect(g.check(VIOLATING_FLOW).skipped).toBe(false);
    expect(g.check(VIOLATING_FLOW).blocked).toBe(false);
    current = policy("enforce");
    expect(g.check(VIOLATING_FLOW).blocked).toBe(true);
  });
});

describe("assertInformationFlow (ADR 0082)", () => {
  const context: IfcLoadGateContext = { policy: policy("off"), tools: EGRESS_INVENTORY };

  it("states the verdict and the digest a reviewer can recompute", () => {
    const stated = assertInformationFlow(context, CLEAN_FLOW);
    expect(stated?.verdict).toBe("holds");
    expect(stated?.proofDigest).toBe(
      ifcProofContentDigest(proveFlowFromContext(context, CLEAN_FLOW)),
    );
    expect(assertInformationFlow(context, VIOLATING_FLOW)?.verdict).toBe("violated");
  });

  it("does not state that a proof holds while its approval gate is inactive", () => {
    expect(assertInformationFlow(context, APPROVED_FLOW)?.verdict).toBe("violated");
    expect(
      assertInformationFlow({ ...context, approvalGateActive: true }, APPROVED_FLOW)?.verdict,
    ).toBe("holds");
  });

  it("states nothing without a tool inventory", () => {
    expect(assertInformationFlow({ policy: policy("off") }, CLEAN_FLOW)).toBeUndefined();
  });
});
