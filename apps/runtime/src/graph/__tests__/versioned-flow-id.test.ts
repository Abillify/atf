// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Versioned flow ids, and that rules written for a flow also apply to its
 * canary, A/B and optimizer versions.
 */

import { describe, expect, test } from "bun:test";
import { policyRequiresToolApproval } from "../../compliance/policy-evaluator.js";
import type { CompliancePolicy } from "../../compliance/policy-schema.js";
import type { FlowDefinition } from "../../types/flow.js";
import { decideAccess, decideFlowAccess, type FlowAuthorizer } from "../flow-authorizer.js";
import {
  parseVersionedFlowId,
  policyFlowId,
  versionedFlowId,
} from "../versioned-flow-id.js";

describe("versioned flow ids", () => {
  test("round trip", () => {
    expect(parseVersionedFlowId(versionedFlowId("support", 12))).toEqual({
      flow: "support",
      version: 12,
    });
    for (const id of ["support", "support@0", "support@studio-ab12", "support@v2", "@3"]) {
      expect(parseVersionedFlowId(id)).toBeUndefined();
    }
  });

  test("policyFlowId names the flow a rule is written for", () => {
    expect(policyFlowId("support@3")).toBe("support");
    expect(policyFlowId("support@variant/f-topK-8")).toBe("support");
    expect(policyFlowId("support@scope/a1b2")).toBe("support");
    // Anything else is an id of its own.
    for (const id of ["support", "team@acme", "support@v2"]) expect(policyFlowId(id)).toBe(id);
  });
});

describe("rules of a flow apply to its versions", () => {
  const table = { defaultEffect: "allow" as const, rules: [{ flow: "support", allowRoles: ["admin"] }] };
  const authorizer: FlowAuthorizer = {
    authorize: (id, ctx) => decideAccess(table, id, ctx),
    reload: () => {},
    hasPolicy: () => true,
  };
  const access = (id: string, role: string) =>
    decideFlowAccess(
      { id, name: id, nodes: [], edges: [] } as FlowDefinition,
      { ssoToken: "t", executionId: "e", role },
      authorizer,
    ).allowed;

  test("access.json: a version is not a way around the rule", () => {
    for (const id of ["support", "support@2", "support@variant/x"]) {
      expect(access(id, "guest")).toBe(false);
      expect(access(id, "admin")).toBe(true);
    }
    expect(access("other@2", "guest")).toBe(true);
  });

  test("compliance approvalRules: a canary still needs the approval", () => {
    const policy = {
      version: "1",
      approvalRules: [{ toolPatterns: ["crm/*"], flows: ["support"] }],
    } as unknown as CompliancePolicy;
    const needsApproval = (flowId: string) =>
      policyRequiresToolApproval(policy, "crm/update", { flowId }).required;
    expect(needsApproval("support")).toBe(true);
    expect(needsApproval("support@2")).toBe(true);
    expect(needsApproval("other@2")).toBe(false);
  });
});
