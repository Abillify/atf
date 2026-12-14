// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
  REQUIRED_APPROVER_RULE_META_KEY,
  admitGateVote,
  combineGateApproverRules,
  evaluateGateQuorum,
  gateQuorumNeeded,
  gateRuleRank,
  parseTransmittedApproverRule,
  type GateApprovalVote,
  type GateEffectiveRule,
} from "../../src/mcp/approver-rule.ts";

// ADR 0060 (WS05-T22): unit coverage for the pure rule module the Gate router
// and stores build on — ranking, combination, transmitted-rule parsing, the
// quorum fold and vote admission.

function vote(
  key: string,
  decision: "approved" | "denied",
  scopes: readonly string[] = ["approvals:resolve"],
): GateApprovalVote {
  return {
    key,
    subject: `subject-${key}`,
    tenant: "tenant-a",
    scopes: [...scopes],
    decision,
    at: "2026-12-01T00:00:00.000Z",
  };
}

describe("gateRuleRank / gateQuorumNeeded", () => {
  test("orders self < other < {min:2} < {min:3}", () => {
    expect(gateRuleRank({ approvers: "self" })).toBe(0);
    expect(gateRuleRank({ approvers: "other" })).toBe(1);
    expect(gateRuleRank({ approvers: { min: 2 } })).toBe(2);
    expect(gateRuleRank({ approvers: { min: 5 } })).toBe(5);
    expect(
      gateRuleRank({ approvers: "self" }) <
        gateRuleRank({ approvers: "other" }) &&
        gateRuleRank({ approvers: "other" }) <
          gateRuleRank({ approvers: { min: 2 } }),
    ).toBe(true);
  });

  test("needs one approval for self/other and n for {min:n}", () => {
    expect(gateQuorumNeeded("self")).toBe(1);
    expect(gateQuorumNeeded("other")).toBe(1);
    expect(gateQuorumNeeded({ min: 2 })).toBe(2);
    expect(gateQuorumNeeded({ min: 5 })).toBe(5);
  });
});

describe("combineGateApproverRules (ADR 0060 points 2, 3)", () => {
  const base = { requireDifferentApprover: false, approverScope: "approvals:resolve" };

  test("a service default with no declaration reproduces the switch", () => {
    expect(combineGateApproverRules(base)).toEqual({ approvers: "self", scopes: [] });
    expect(
      combineGateApproverRules({ ...base, requireDifferentApprover: true }),
    ).toEqual({ approvers: "other", scopes: ["approvals:resolve"] });
  });

  test("the strictest approvers wins across own and transmitted rules", () => {
    const combined = combineGateApproverRules({
      ...base,
      own: { approvers: "other" },
      transmitted: { approvers: { min: 3 }, scopes: [] },
    });
    expect(combined.approvers).toEqual({ min: 3 });
  });

  test("a looser transmitted rule cannot relax a stricter own rule", () => {
    const combined = combineGateApproverRules({
      ...base,
      own: { approvers: { min: 2 } },
      transmitted: { approvers: "self", scopes: [] },
    });
    expect(combined.approvers).toEqual({ min: 2 });
  });

  test("scopes of every declaration are required together", () => {
    const combined = combineGateApproverRules({
      ...base,
      own: { approvers: "other", scope: "billing:approve" },
      transmitted: { approvers: "other", scopes: ["approvals:resolve"] },
    });
    expect(combined.scopes).toEqual(["approvals:resolve", "billing:approve"]);
  });

  test("the service default scope participates even when only it applies", () => {
    const combined = combineGateApproverRules({
      requireDifferentApprover: true,
      approverScope: "custom:scope",
    });
    expect(combined).toEqual({ approvers: "other", scopes: ["custom:scope"] });
  });
});

describe("parseTransmittedApproverRule (fail closed)", () => {
  test("the meta key matches the Runtime's transmission key", () => {
    expect(REQUIRED_APPROVER_RULE_META_KEY).toBe("transaction/requiredApproverRule");
  });

  test("parses a JSON string and an object alike", () => {
    expect(
      parseTransmittedApproverRule('{"approvers":{"min":2},"scopes":["s"]}'),
    ).toEqual({ approvers: { min: 2 }, scopes: ["s"] });
    expect(parseTransmittedApproverRule({ approvers: "self" })).toEqual({
      approvers: "self",
      scopes: [],
    });
  });

  test("returns undefined for absent, malformed or out-of-range input", () => {
    expect(parseTransmittedApproverRule(undefined)).toBeUndefined();
    expect(parseTransmittedApproverRule("not json")).toBeUndefined();
    expect(parseTransmittedApproverRule('{"approvers":{"min":9}}')).toBeUndefined();
    expect(parseTransmittedApproverRule({ approvers: "everyone" })).toBeUndefined();
    expect(parseTransmittedApproverRule({ approvers: "self", scopes: "nope" })).toBeUndefined();
  });
});

describe("evaluateGateQuorum (ADR 0060 points 4, 5)", () => {
  const min2: GateEffectiveRule = { approvers: { min: 2 }, scopes: [] };

  test("stays pending until the quorum of distinct principals is reached", () => {
    expect(evaluateGateQuorum(min2, [vote("a", "approved")]).state).toBe("pending");
    const done = evaluateGateQuorum(min2, [vote("a", "approved"), vote("b", "approved")]);
    expect(done.state).toBe("approved");
    expect(done.received).toBe(2);
    expect(done.counted).toEqual(["a", "b"]);
  });

  test("counts a principal only once (no Doppelstimme)", () => {
    const outcome = evaluateGateQuorum(min2, [vote("a", "approved"), vote("a", "approved")]);
    expect(outcome.state).toBe("pending");
    expect(outcome.counted).toEqual(["a"]);
  });

  test("the first denial ends it, even with earlier approvals (deny-wins)", () => {
    const outcome = evaluateGateQuorum(min2, [
      vote("a", "approved"),
      vote("b", "denied"),
    ]);
    expect(outcome.state).toBe("denied");
    expect(outcome.received).toBe(1);
  });

  test("a denial before any approval denies immediately", () => {
    expect(evaluateGateQuorum(min2, [vote("a", "denied")]).state).toBe("denied");
  });

  test("self/other approve on the first approval", () => {
    expect(evaluateGateQuorum({ approvers: "self", scopes: [] }, [vote("a", "approved")]).state).toBe(
      "approved",
    );
  });
});

describe("admitGateVote (ADR 0060 point 4)", () => {
  const owner = "owner-hash";

  test("under self only the requester resolves; others do not see it", () => {
    const rule: GateEffectiveRule = { approvers: "self", scopes: [] };
    expect(admitGateVote(rule, { owner }, { key: owner, scopes: [] }, "approved")).toBeUndefined();
    expect(
      admitGateVote(rule, { owner }, { key: "other", scopes: ["approvals:resolve"] }, "approved"),
    ).toBe("not_visible");
  });

  test("under other the requester may deny but never approve", () => {
    const rule: GateEffectiveRule = { approvers: "other", scopes: ["approvals:resolve"] };
    expect(
      admitGateVote(rule, { owner }, { key: owner, scopes: ["approvals:resolve"] }, "approved"),
    ).toBe("self_not_allowed");
    expect(admitGateVote(rule, { owner }, { key: owner, scopes: [] }, "denied")).toBeUndefined();
  });

  test("a non-requester needs every scope of the rule", () => {
    const rule: GateEffectiveRule = {
      approvers: { min: 2 },
      scopes: ["approvals:resolve", "billing:approve"],
    };
    expect(
      admitGateVote(rule, { owner }, { key: "a", scopes: ["approvals:resolve"] }, "approved"),
    ).toBe("missing_scope");
    expect(
      admitGateVote(
        rule,
        { owner },
        { key: "a", scopes: ["approvals:resolve", "billing:approve"] },
        "approved",
      ),
    ).toBeUndefined();
  });

  test("a non-requester denial still needs the rule scopes", () => {
    const rule: GateEffectiveRule = { approvers: "other", scopes: ["approvals:resolve"] };
    expect(admitGateVote(rule, { owner }, { key: "a", scopes: [] }, "denied")).toBe(
      "missing_scope",
    );
  });
});
