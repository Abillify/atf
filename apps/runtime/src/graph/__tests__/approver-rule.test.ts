// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
  ApproverRuleSchema,
  approvalPatternMatches,
  normalizeNodeApprovalEntries,
  nodeEntryPatterns,
  rank,
  resolveEffectiveRule,
  serviceDefaultApproverRule,
  strictest,
  type ApproverRule,
} from "../approver-rule.js";

describe("ApproverRuleSchema (ADR 0060 point 1)", () => {
  test("accepts self and other", () => {
    expect(ApproverRuleSchema.parse({ approvers: "self" })).toEqual({
      approvers: "self",
    });
    expect(ApproverRuleSchema.parse({ approvers: "other" })).toEqual({
      approvers: "other",
    });
  });

  test("accepts { min: n } for 2..5 and an optional scope", () => {
    for (const n of [2, 3, 4, 5]) {
      expect(ApproverRuleSchema.parse({ approvers: { min: n } })).toEqual({
        approvers: { min: n },
      });
    }
    expect(
      ApproverRuleSchema.parse({ approvers: "other", scope: "approver.payments" }),
    ).toEqual({ approvers: "other", scope: "approver.payments" });
  });

  test("rejects min outside 2..5, non-integers and unknown approvers", () => {
    expect(ApproverRuleSchema.safeParse({ approvers: { min: 1 } }).success).toBe(
      false,
    );
    expect(ApproverRuleSchema.safeParse({ approvers: { min: 6 } }).success).toBe(
      false,
    );
    expect(
      ApproverRuleSchema.safeParse({ approvers: { min: 2.5 } }).success,
    ).toBe(false);
    expect(ApproverRuleSchema.safeParse({ approvers: "anyone" }).success).toBe(
      false,
    );
    expect(ApproverRuleSchema.safeParse({}).success).toBe(false);
  });

  test("rejects an empty scope", () => {
    expect(
      ApproverRuleSchema.safeParse({ approvers: "other", scope: "" }).success,
    ).toBe(false);
  });
});

describe("rank / strictest (ADR 0060 point 3)", () => {
  const self: ApproverRule = { approvers: "self" };
  const other: ApproverRule = { approvers: "other" };
  const min2: ApproverRule = { approvers: { min: 2 } };
  const min3: ApproverRule = { approvers: { min: 3 } };

  test("self < other < {min:2} < {min:3}", () => {
    expect(rank(self)).toBeLessThan(rank(other));
    expect(rank(other)).toBeLessThan(rank(min2));
    expect(rank(min2)).toBeLessThan(rank(min3));
  });

  test("strictest picks the highest rank of every combination", () => {
    expect(strictest([self, other])?.approvers).toEqual("other");
    expect(strictest([other, self])?.approvers).toEqual("other");
    expect(strictest([self, min2])?.approvers).toEqual({ min: 2 });
    expect(strictest([other, min2])?.approvers).toEqual({ min: 2 });
    expect(strictest([min2, min3])?.approvers).toEqual({ min: 3 });
    expect(strictest([min3, min2, other, self])?.approvers).toEqual({ min: 3 });
    expect(strictest([self])?.approvers).toEqual("self");
  });

  test("strictest unions the scopes of ALL rules, not only the strictest", () => {
    const combined = strictest([
      { approvers: "self", scope: "finance" },
      { approvers: "other" },
      { approvers: { min: 2 }, scope: "payments" },
      { approvers: "other", scope: "finance" },
    ]);
    expect(combined?.approvers).toEqual({ min: 2 });
    expect(combined?.scopes).toEqual(["finance", "payments"]);
  });

  test("no scopes means no scope restriction", () => {
    expect(strictest([self, other])?.scopes).toEqual([]);
  });

  test("empty input has no rule (caller falls back to the service default)", () => {
    expect(strictest([])).toBeUndefined();
  });
});

describe("serviceDefaultApproverRule (ADR 0060 point 2)", () => {
  test("APPROVAL_REQUIRE_DIFFERENT_APPROVER on → other, off/absent → self", () => {
    expect(serviceDefaultApproverRule(true)).toEqual({ approvers: "other" });
    expect(serviceDefaultApproverRule(false)).toEqual({ approvers: "self" });
    expect(serviceDefaultApproverRule(undefined)).toEqual({ approvers: "self" });
  });
});

describe("approvalPatternMatches", () => {
  test("full ref, bare name, server/* and * match", () => {
    expect(approvalPatternMatches("erp/update_order", "erp/update_order")).toBe(
      true,
    );
    expect(approvalPatternMatches("erp/update_order", "update_order")).toBe(
      true,
    );
    expect(approvalPatternMatches("erp/update_order", "erp/*")).toBe(true);
    expect(approvalPatternMatches("erp/update_order", "*")).toBe(true);
  });

  test("globs with / match the full ref, without / the bare name", () => {
    expect(approvalPatternMatches("erp/update_order", "erp/update_*")).toBe(
      true,
    );
    expect(approvalPatternMatches("crm/update_order", "erp/update_*")).toBe(
      false,
    );
    expect(approvalPatternMatches("erp/update_order", "update_*")).toBe(true);
    expect(approvalPatternMatches("erp/delete_order", "update_*")).toBe(false);
    expect(approvalPatternMatches("erp/update_order", "*_order")).toBe(true);
  });

  test("non-matching and empty patterns", () => {
    expect(approvalPatternMatches("erp/update_order", "erp/delete_order")).toBe(
      false,
    );
    expect(approvalPatternMatches("erp/update_order", "")).toBe(false);
    expect(approvalPatternMatches("erp/update_order", "   ")).toBe(false);
  });
});

describe("normalizeNodeApprovalEntries (rule input)", () => {
  test("classic string[] parses unchanged", () => {
    expect(normalizeNodeApprovalEntries(["billing/refund", "crm/*"])).toEqual([
      "billing/refund",
      "crm/*",
    ]);
  });

  test("object form with and without approval rule", () => {
    expect(
      normalizeNodeApprovalEntries([
        "read_only_tool",
        { tool: "billing/refund", approval: { approvers: { min: 2 } } },
        { tool: "crm/delete_case" },
      ]),
    ).toEqual([
      "read_only_tool",
      { tool: "billing/refund", approval: { approvers: { min: 2 } } },
      { tool: "crm/delete_case" },
    ]);
  });

  test("absent, non-array and empty are 'not configured'", () => {
    expect(normalizeNodeApprovalEntries(undefined)).toBeUndefined();
    expect(normalizeNodeApprovalEntries("billing/refund")).toBeUndefined();
    expect(normalizeNodeApprovalEntries([])).toBeUndefined();
  });

  test("invalid entries are dropped, never thrown (parser rejects at load)", () => {
    expect(
      normalizeNodeApprovalEntries([
        "ok/tool",
        42,
        { tool: "" },
        { tool: "x", approval: { approvers: { min: 9 } } },
      ]),
    ).toEqual(["ok/tool"]);
  });

  test("nodeEntryPatterns extracts the patterns of both forms", () => {
    expect(
      nodeEntryPatterns([
        "a/b",
        { tool: "c/d", approval: { approvers: "other" } },
      ]),
    ).toEqual(["a/b", "c/d"]);
  });
});

describe("resolveEffectiveRule (ADR 0060 points 2, 3, 7)", () => {
  const serviceSelf = serviceDefaultApproverRule(false);
  const serviceOther = serviceDefaultApproverRule(true);

  test("no explicit rule → service default, listed as source", () => {
    const r = resolveEffectiveRule("erp/update_order", {
      nodeEntries: ["erp/update_order"],
      serviceDefault: serviceSelf,
    });
    expect(r.rule).toEqual({ approvers: "self", scopes: [] });
    expect(r.fromServiceDefault).toBe(true);
    expect(r.sources).toEqual([
      { origin: "node", pattern: "erp/update_order" },
      { origin: "service-default", rule: serviceSelf },
    ]);
  });

  test("nothing matches at all → still the service default", () => {
    const r = resolveEffectiveRule("erp/update_order", {
      nodeEntries: ["other/tool"],
      globalPatterns: ["nothing/*"],
      serviceDefault: serviceOther,
    });
    expect(r.rule.approvers).toEqual("other");
    expect(r.fromServiceDefault).toBe(true);
    expect(r.sources.length).toBe(1);
  });

  test("a node rule beats the service default", () => {
    const r = resolveEffectiveRule("billing/refund", {
      nodeEntries: [
        { tool: "billing/refund", approval: { approvers: { min: 2 } } },
      ],
      serviceDefault: serviceSelf,
    });
    expect(r.rule.approvers).toEqual({ min: 2 });
    expect(r.fromServiceDefault).toBe(false);
    expect(r.sources).toEqual([
      {
        origin: "node",
        pattern: "billing/refund",
        rule: { approvers: { min: 2 } },
      },
    ]);
  });

  test("the strictest of node and tool-authz wins, scopes are unioned", () => {
    const r = resolveEffectiveRule("billing/refund", {
      nodeEntries: [
        { tool: "billing/refund", approval: { approvers: "self", scope: "a" } },
      ],
      toolAuthzRules: [
        {
          ruleId: "policy-1",
          rule: { approvers: { min: 3 }, scope: "b" },
        },
      ],
      serviceDefault: serviceSelf,
    });
    expect(r.rule.approvers).toEqual({ min: 3 });
    expect(r.rule.scopes).toEqual(["a", "b"]);
    expect(r.fromServiceDefault).toBe(false);
    expect(r.sources.map((s) => s.origin)).toEqual(["node", "tool-authz"]);
  });

  test("a tool-authz rule alone applies even without a flow declaration", () => {
    const r = resolveEffectiveRule("billing/refund", {
      toolAuthzRules: [
        { ruleId: "policy-1", rule: { approvers: "other" } },
      ],
      serviceDefault: serviceSelf,
    });
    expect(r.rule.approvers).toEqual("other");
    expect(r.fromServiceDefault).toBe(false);
  });

  test("a non-matching node entry contributes nothing", () => {
    const r = resolveEffectiveRule("billing/refund", {
      nodeEntries: [
        { tool: "crm/delete_case", approval: { approvers: { min: 5 } } },
      ],
      serviceDefault: serviceSelf,
    });
    expect(r.rule.approvers).toEqual("self");
    expect(r.sources.length).toBe(1);
    expect(r.sources[0]?.origin).toBe("service-default");
  });

  test("the global list explains WHY but never WHO", () => {
    const r = resolveEffectiveRule("billing/refund", {
      globalPatterns: ["billing/*"],
      serviceDefault: serviceSelf,
    });
    expect(r.fromServiceDefault).toBe(true);
    expect(r.sources).toEqual([
      { origin: "global", pattern: "billing/*" },
      { origin: "service-default", rule: serviceSelf },
    ]);
  });

  test("explicit self is a rule, not the service default", () => {
    const r = resolveEffectiveRule("billing/refund", {
      nodeEntries: [{ tool: "billing/refund", approval: { approvers: "self" } }],
      serviceDefault: serviceOther,
    });
    expect(r.rule.approvers).toEqual("self");
    expect(r.fromServiceDefault).toBe(false);
  });

  test("sources keep declaration order node → global → tool-authz", () => {
    const r = resolveEffectiveRule("billing/refund", {
      nodeEntries: ["billing/refund"],
      globalPatterns: ["*"],
      toolAuthzRules: [
        { ruleId: "p1", rule: { approvers: "other" } },
        { ruleId: "p2", rule: { approvers: { min: 2 }, scope: "x" } },
      ],
      serviceDefault: serviceSelf,
    });
    expect(r.sources.map((s) => s.origin)).toEqual([
      "node",
      "global",
      "tool-authz",
      "tool-authz",
    ]);
    expect(r.rule.approvers).toEqual({ min: 2 });
    expect(r.rule.scopes).toEqual(["x"]);
  });
});
