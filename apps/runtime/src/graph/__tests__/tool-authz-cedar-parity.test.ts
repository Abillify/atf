// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Parity of the Cedar engine with the native engine (ADR 0051, T9.1): for every
 * policy and call, `TOOL_AUTHZ_ENGINE=cedar` must take the decision `native`
 * takes. Hand-written cases cover each rule feature; a seeded generator covers
 * the combinations (globs, context matches, numeric bounds incl. decimals and
 * extreme magnitudes, allowedValues of any JSON type, both constraint modes,
 * rule order, argument provenance).
 */
import { describe, expect, test } from "bun:test";
import { loadCedar } from "../cedar/cedar-engine.js";
import {
  CedarTranslationError,
  decimalText,
  scaleDecimal,
  toCedarText,
  translateToolAuthzPolicy,
} from "../cedar/cedar-translate.js";
import { labelFor, TRUSTED_LABEL } from "../provenance/labels.js";
import { createProvenanceRegistry } from "../provenance/registry.js";
import {
  createToolAuthzEngine,
  createToolAuthzEngineFromJson,
  ToolAuthzPolicySchema,
  type ToolAuthzEngine,
  type ToolAuthzPolicy,
} from "../tool-authz.js";
import type { RequestContext } from "../../types/monitoring.js";

function ctx(o: Partial<RequestContext> = {}): RequestContext {
  return { ssoToken: "t", executionId: "e1", ...o };
}

function both(policy: ToolAuthzPolicy): { native: ToolAuthzEngine; cedar: ToolAuthzEngine } {
  const parsed = ToolAuthzPolicySchema.parse(policy);
  return {
    native: createToolAuthzEngineFromJson(JSON.stringify(parsed)).engine,
    cedar: createToolAuthzEngineFromJson(JSON.stringify(parsed), { engine: "cedar" }).engine,
  };
}

function expectSame(
  engines: { native: ToolAuthzEngine; cedar: ToolAuthzEngine },
  tool: string,
  args: Record<string, unknown>,
  c: RequestContext,
): void {
  const n = engines.native.evaluate(tool, args, c);
  const e = engines.cedar.evaluate(tool, args, c);
  expect({ allowed: e.allowed, ruleId: e.ruleId, reason: e.reason }).toEqual({
    allowed: n.allowed,
    ruleId: n.ruleId,
    reason: n.reason,
  });
}

describe("cedar module", () => {
  test("loads and decides", () => {
    expect(typeof loadCedar().getCedarVersion()).toBe("string");
  });
});

describe("number scaling", () => {
  test("floor and ceil at four places, exact on the shortest decimal text", () => {
    expect(scaleDecimal(100)).toEqual({ floor: 1000000n, ceil: 1000000n });
    expect(scaleDecimal(1.1)).toEqual({ floor: 11000n, ceil: 11000n });
    expect(scaleDecimal(0.00001)).toEqual({ floor: 0n, ceil: 1n });
    expect(scaleDecimal(-0.00001)).toEqual({ floor: -1n, ceil: 0n });
    expect(scaleDecimal(1e21).floor).toBe(10n ** 25n);
    expect(scaleDecimal(1.5e-7)).toEqual({ floor: 0n, ceil: 1n });
    expect(decimalText(-12345n)).toBe("-1.2345");
    expect(decimalText(5n)).toBe("0.0005");
  });
});

describe("globs", () => {
  const ids = ["crm", "crm/x", "crm/delete_case", "crm/un_delete_case", "mail/delete_case", 'a"\\b/x', "crmx/y", "c*m/x", ""];
  test.each(["crm/delete_*", "*/delete_*", "*_case", "c*m/*", "crm/*", 'a"\\b/*', "*", "crm/x", "c**/x", "delete_case"])(
    "%s",
    (tool) => {
      const engines = both({ defaultAction: "allow", rules: [{ id: "r", tool, action: "deny" }] });
      for (const id of ids) expectSame(engines, id, {}, ctx());
    },
  );

  test("a star inside a name matches", () => {
    const { native, cedar } = both({
      defaultAction: "allow",
      rules: [{ id: "r", tool: "crm/delete_*", action: "deny" }],
    });
    for (const engine of [native, cedar]) {
      expect(engine.evaluate("crm/delete_case", {}, ctx()).allowed).toBe(false);
      expect(engine.evaluate("crm/read_case", {}, ctx()).allowed).toBe(true);
    }
  });
});

describe("hand-written policies", () => {
  const policy: ToolAuthzPolicy = {
    defaultAction: "deny",
    rules: [
      { id: "refund-cap", tool: "billing/refund", match: { role: "operator" }, constraints: { amount: { max: 100 } }, action: "deny", reason: "cap" },
      { id: "refund-ok", tool: "billing/*", action: "allow" },
      { id: "search", tool: "search/*", action: "allow" },
      { id: "tenant", tool: "crm/read", match: { tenantId: "acme", userId: "u1" }, action: "allow" },
      { id: "any-mode", tool: "x/y", constraints: { a: { max: 1 }, b: { min: 5 }, c: { allowedValues: ["k", 2, null, { z: 1 }] } }, constraintMode: "any", action: "deny" },
    ],
  };
  const e = both(policy);
  const contexts = [ctx(), ctx({ role: "operator" }), ctx({ role: "admin", clientId: "acme", userId: "u1" }), ctx({ clientId: "acme" })];
  const tools = ["billing/refund", "billing", "billing/other", "billings", "search", "search/a/b", "crm/read", "x/y", "nope", ""];
  const argSets: Array<Record<string, unknown>> = [
    {}, { amount: 100 }, { amount: 100.0001 }, { amount: 99.9999 }, { amount: "500" }, { amount: null },
    { a: 2 }, { b: 4 }, { c: "k" }, { c: 2 }, { c: null }, { c: { z: 1 } }, { c: "x" }, { a: 1, b: 5, c: "k" },
  ];
  test("every tool x context x args combination agrees", () => {
    let n = 0;
    for (const t of tools) for (const c of contexts) for (const a of argSets) { expectSame(e, t, a, c); n++; }
    expect(n).toBe(tools.length * contexts.length * argSets.length);
  });
  test("the reason and rule id of the deciding rule are reported", () => {
    const d = e.cedar.evaluate("billing/refund", { amount: 500 }, ctx({ role: "operator" }));
    expect(d).toEqual({ allowed: false, ruleId: "refund-cap", reason: "cap" });
    expect(e.cedar.evaluate("unknown", {}, ctx())).toEqual({ allowed: false, ruleId: "default" });
  });
  test("a deny that comes after an allow does not override it (first match wins)", () => {
    const p = both({ defaultAction: "allow", rules: [{ id: "a", tool: "t", action: "allow" }, { id: "d", tool: "t", action: "deny" }] });
    expect(p.cedar.evaluate("t", {}, ctx()).allowed).toBe(true);
    expect(p.cedar.evaluate("t", {}, ctx()).ruleId).toBe("a");
  });
  test("names that need escaping in Cedar text", () => {
    const p = both({
      defaultAction: "allow",
      rules: [
        { id: "s1", tool: 'we"ird\\tool*', action: "deny" },
        { id: "s2", tool: "pre*fix/*", action: "deny" },
        { id: "s3", tool: "q/r", constraints: { 'ar"g.na\\me': { allowedValues: ['v"\\'] } }, action: "deny" },
        { id: "s4", tool: "ünï/*", match: { role: "rö\nle" }, action: "deny" },
      ],
    });
    for (const t of ['we"ird\\tool*', 'we"ird\\toolX', "pre*fix", "pre*fix/a", "preXfix/a", "q/r", "ünï/z", "ünï"]) {
      for (const a of [{}, { 'ar"g.na\\me': 'v"\\' }, { 'ar"g.na\\me': "other" }]) {
        for (const c of [ctx(), ctx({ role: "rö\nle" })]) expectSame(p, t, a, c);
      }
    }
  });
  test("an empty rule list follows defaultAction", () => {
    for (const d of ["allow", "deny"] as const) {
      const p = both({ defaultAction: d, rules: [] });
      expectSame(p, "t", {}, ctx());
    }
  });
  test("policyHash is the hash of the source policy under both engines", () => {
    expect(e.cedar.policyHash()).toBe(e.native.policyHash());
  });
});

// --- seeded generator ---------------------------------------------------------

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

describe("generated policies", () => {
  const TOOLS = ["a/b", "a/c", "a", "ab", "b/x/y", "*", "z"];
  const PATTERNS = ["*", "a/*", "b/*", "a/b", "a/c", "z", "a", "ab/*", "b/x/y"];
  const BOUNDS = [0, 1, 5, 10, 100, -3, 0.5, 99.9999, 100.0001, -0.0001, 1000000, 123456789.1234, 8999999999999];
  const VALUES: unknown[] = [
    0, 1, 5, 10, 100, 100.0001, 100.00011, 99.99999, -3, -3.00001, 0.1 + 0.2, 1e21, -1e21, 1e-7, -1e-7,
    5e14, 1.7976931348623157e308, "5", "k", "", null, true, false, [1], { z: 1 }, Number("9007199254740993"),
  ];
  const ALLOWED = ["k", 5, 100, null, true, { z: 1 }, [1], "", 0.30000000000000004];
  const NAMES = ["amount", "b", "c", "x.y"];
  const ROLES = ["operator", "admin", undefined];
  const CLIENTS = ["acme", "globex", undefined];
  const USERS = ["u1", "u2", undefined];

  function pick<T>(r: () => number, xs: readonly T[]): T {
    return xs[Math.floor(r() * xs.length)] as T;
  }

  test("2000 policies x 20 calls agree", () => {
    const r = rng(20261209);
    let compared = 0;
    for (let p = 0; p < 2000; p++) {
      const rules: ToolAuthzPolicy["rules"] = [];
      const count = 1 + Math.floor(r() * 5);
      for (let i = 0; i < count; i++) {
        const constraints: Record<string, { min?: number; max?: number; allowedValues?: unknown[] }> = {};
        const nc = Math.floor(r() * 3);
        for (let k = 0; k < nc; k++) {
          const spec: { min?: number; max?: number; allowedValues?: unknown[] } = {};
          if (r() < 0.5) spec.max = pick(r, BOUNDS);
          if (r() < 0.4) spec.min = pick(r, BOUNDS);
          if (r() < 0.4) spec.allowedValues = Array.from({ length: Math.floor(r() * 4) }, () => pick(r, ALLOWED));
          constraints[pick(r, NAMES)] = spec;
        }
        const match: Record<string, string> = {};
        const role = pick(r, ROLES);
        if (role !== undefined && r() < 0.5) match["role"] = role;
        const client = pick(r, CLIENTS);
        if (client !== undefined && r() < 0.3) match[r() < 0.5 ? "tenantId" : "clientId"] = client;
        const user = pick(r, USERS);
        if (user !== undefined && r() < 0.3) match["userId"] = user;
        rules.push({
          id: `rule-${i}`,
          tool: pick(r, PATTERNS),
          ...(Object.keys(match).length > 0 ? { match } : {}),
          ...(nc > 0 ? { constraints } : {}),
          ...(r() < 0.5 ? { constraintMode: "any" as const } : {}),
          action: r() < 0.5 ? "allow" : "deny",
          ...(r() < 0.3 ? { reason: `why-${i}` } : {}),
        });
      }
      const e = both({ defaultAction: r() < 0.5 ? "allow" : "deny", rules });
      for (let c = 0; c < 20; c++) {
        const args: Record<string, unknown> = {};
        for (const name of NAMES) if (r() < 0.6) args[name] = pick(r, VALUES);
        expectSame(e, pick(r, TOOLS), args, ctx({ role: pick(r, ROLES), clientId: pick(r, CLIENTS), userId: pick(r, USERS) }));
        compared++;
      }
    }
    expect(compared).toBe(40000);
  }, 60_000); // property run: ~3 s locally, ~9 s on a shared CI runner
});

// --- argument rules -----------------------------------------------------------

describe("argument rules", () => {
  const policy: ToolAuthzPolicy = {
    defaultAction: "allow",
    rules: [
      { id: "plain", tool: "x/*", action: "allow" },
      { id: "recipient", tool: "crm/update", match: { role: "agent" }, argumentRules: [{ arg: "recipient", requireOrigin: "trusted", onViolation: "approval" }, { arg: "filter.tag", requireOrigin: "trusted", onViolation: "deny" }], action: "allow" },
      { id: "all-mail", tool: "mail/*", argumentRules: [{ arg: "to", requireOrigin: "trusted", onViolation: "deny" }], action: "allow" },
    ],
  };
  const e = both(policy);
  const registry = () => {
    const reg = createProvenanceRegistry();
    reg.register("trusted@example.com", TRUSTED_LABEL);
    reg.register("evil@attacker.test", labelFor("untrusted", ["retrieval/kb"]));
    return reg;
  };
  const calls: Array<[string, Record<string, unknown>, RequestContext]> = [
    ["crm/update", { recipient: "trusted@example.com" }, ctx({ role: "agent" })],
    ["crm/update", { recipient: "evil@attacker.test" }, ctx({ role: "agent" })],
    ["crm/update", { recipient: "never-seen@x.test", filter: { tag: "evil@attacker.test" } }, ctx({ role: "agent" })],
    ["crm/update", { recipient: "evil@attacker.test" }, ctx({ role: "other" })],
    ["crm/update", {}, ctx({ role: "agent" })],
    ["mail/send", { to: "evil@attacker.test" }, ctx()],
    ["mail/send", { to: "trusted@example.com" }, ctx()],
    ["mail/send", { to: undefined }, ctx()],
    ["other/tool", { to: "evil@attacker.test" }, ctx()],
  ];
  test("hasArgumentRules matches", () => {
    expect(e.cedar.hasArgumentRules).toBe(true);
    expect(both({ defaultAction: "allow", rules: [{ id: "r", tool: "*", action: "allow" }] }).cedar.hasArgumentRules).toBe(false);
  });
  test("violations and the detailed record agree with native", () => {
    for (const [tool, args, c] of calls) {
      expect(e.cedar.evaluateArguments(tool, args, c, registry())).toEqual(e.native.evaluateArguments(tool, args, c, registry()));
      expect(e.cedar.evaluateArgumentsDetailed(tool, args, c, registry())).toEqual(e.native.evaluateArgumentsDetailed(tool, args, c, registry()));
    }
  });
  test("an untrusted recipient is a violation with its sources", () => {
    const v = e.cedar.evaluateArguments("crm/update", { recipient: "evil@attacker.test" }, ctx({ role: "agent" }), registry());
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ ruleId: "recipient", arg: "recipient", origin: "untrusted", onViolation: "approval" });
    expect(v[0]?.sources).toEqual(["retrieval/kb"]);
  });
  test("the decision itself ignores argument rules, as in the native engine", () => {
    for (const [tool, args, c] of calls) expectSame(e, tool, args, c);
  });
});

// --- failure behaviour --------------------------------------------------------

describe("translation limits fail closed", () => {
  const tooFine: ToolAuthzPolicy = { defaultAction: "allow", rules: [{ id: "fine", tool: "t", constraints: { a: { max: 1.00001 } }, action: "deny" }] };
  test("a bound with more than four decimal places is refused", () => {
    expect(() => translateToolAuthzPolicy(ToolAuthzPolicySchema.parse(tooFine))).toThrow(CedarTranslationError);
    const { engine, error } = createToolAuthzEngineFromJson(JSON.stringify(tooFine), { engine: "cedar" });
    expect(error).toContain("decimal places");
    expect(engine.evaluate("t", { a: 0 }, ctx())).toMatchObject({ allowed: false, ruleId: "fail-closed" });
    // fail-open only when the operator opted out, exactly like a malformed policy
    const open = createToolAuthzEngineFromJson(JSON.stringify(tooFine), { engine: "cedar", failClosed: false });
    expect(open.engine.evaluate("t", { a: 0 }, ctx()).allowed).toBe(true);
  });
  test("a bound beyond the Cedar decimal range is refused", () => {
    const p = ToolAuthzPolicySchema.parse({ rules: [{ id: "big", tool: "t", constraints: { a: { max: 1e15 } }, action: "deny" }] });
    expect(() => translateToolAuthzPolicy(p)).toThrow(CedarTranslationError);
  });
  test("more rules than the limit are refused", () => {
    const rules = Array.from({ length: 201 }, (_, i) => ({ id: `r${i}`, tool: "t", action: "allow" as const }));
    expect(() => translateToolAuthzPolicy(ToolAuthzPolicySchema.parse({ rules }))).toThrow(/limit/);
  });
  test("the translated policy is valid Cedar and readable", () => {
    const p = ToolAuthzPolicySchema.parse({ defaultAction: "deny", rules: [{ id: "r", tool: "a/*", match: { role: "x" }, constraints: { n: { max: 5 } }, action: "allow", argumentRules: [{ arg: "to", requireOrigin: "trusted" }] }] });
    const text = toCedarText(p);
    expect(loadCedar().checkParsePolicySet({ staticPolicies: text }).type).toBe("success");
    expect(text).toContain("@id(\"r0\")");
    expect(text).toContain("permit (principal, action, resource)");
    expect(text).toContain("forbid (principal, action, resource)");
  });
  test("malformed JSON still fails closed under cedar", () => {
    const { engine, error } = createToolAuthzEngineFromJson("{nope", { engine: "cedar" });
    expect(error).toBeDefined();
    expect(engine.evaluate("t", {}, ctx()).allowed).toBe(false);
  });
});

describe("native stays the default", () => {
  test("without an engine option the native engine is used", () => {
    const engine = createToolAuthzEngine({ rules: [{ id: "r", tool: "t", action: "deny" }] });
    expect(engine.evaluate("t", {}, ctx()).allowed).toBe(false);
    expect(engine.constructor.name).not.toMatch(/Cedar/);
  });
});

describe("approver rules (ADR 0060, T06)", () => {
  function expectSameApproverRules(
    engines: { native: ToolAuthzEngine; cedar: ToolAuthzEngine },
    tool: string,
    args: Record<string, unknown>,
    c: RequestContext,
  ): void {
    expect(engines.cedar.approvalRules(tool, args, c)).toEqual(
      engines.native.approvalRules(tool, args, c),
    );
  }

  test("every matching rule contributes, regardless of action and order", () => {
    const engines = both({
      defaultAction: "allow",
      rules: [
        { id: "b", tool: "billing/*", action: "deny", approval: { approvers: { min: 3 } } },
        { id: "a", tool: "billing/refund", action: "allow", approval: { approvers: "self" } },
        { id: "c", tool: "billing/refund", action: "allow" },
      ],
    });
    // The deny of b decides the call (first match), but the approver-rule
    // collection sees a and b both: the effective rule is the strictest,
    // resolved by the caller — a later stricter rule is never hidden.
    for (const engine of [engines.native, engines.cedar]) {
      expect(engine.evaluate("billing/refund", {}, ctx()).allowed).toBe(false);
    }
    expectSameApproverRules(engines, "billing/refund", {}, ctx());
    expect(engines.native.approvalRules("billing/refund", {}, ctx())).toEqual([
      { ruleId: "b", rule: { approvers: { min: 3 } } },
      { ruleId: "a", rule: { approvers: "self" } },
    ]);
    expectSameApproverRules(engines, "billing/other", {}, ctx());
    expect(engines.native.approvalRules("billing/other", {}, ctx())).toEqual([
      { ruleId: "b", rule: { approvers: { min: 3 } } },
    ]);
    expectSameApproverRules(engines, "crm/read", {}, ctx());
    expect(engines.native.approvalRules("crm/read", {}, ctx())).toEqual([]);
  });

  test("context match and constraints gate the approver rule too", () => {
    const engines = both({
      defaultAction: "allow",
      rules: [
        {
          id: "big",
          tool: "billing/refund",
          match: { role: "operator" },
          constraints: { amount: { max: 100 } },
          action: "allow",
          approval: { approvers: "other", scope: "payments" },
        },
      ],
    });
    // The rule fires (and carries its approver rule) only when role matches
    // AND the amount breaches the bound — same reading as the deny cascade.
    expectSameApproverRules(engines, "billing/refund", { amount: 50 }, ctx({ role: "operator" }));
    expect(engines.native.approvalRules("billing/refund", { amount: 50 }, ctx({ role: "operator" }))).toEqual([]);
    expectSameApproverRules(engines, "billing/refund", { amount: 500 }, ctx({ role: "operator" }));
    expect(engines.native.approvalRules("billing/refund", { amount: 500 }, ctx({ role: "operator" }))).toEqual([
      { ruleId: "big", rule: { approvers: "other", scope: "payments" } },
    ]);
    expectSameApproverRules(engines, "billing/refund", { amount: 500 }, ctx({ role: "viewer" }));
    expect(engines.native.approvalRules("billing/refund", { amount: 500 }, ctx({ role: "viewer" }))).toEqual([]);
  });

  test("a policy without approval fields costs nothing and returns nothing", () => {
    const engines = both({ defaultAction: "allow", rules: [{ id: "r", tool: "*", action: "allow" }] });
    expectSameApproverRules(engines, "any/tool", {}, ctx());
    expect(engines.native.approvalRules("any/tool", {}, ctx())).toEqual([]);
  });

  test("the approver rule travels in the Cedar annotation of the decision policy", () => {
    const p = ToolAuthzPolicySchema.parse({
      rules: [{ id: "r", tool: "billing/refund", action: "allow", approval: { approvers: { min: 2 }, scope: "p" } }],
    });
    const text = toCedarText(p);
    expect(loadCedar().checkParsePolicySet({ staticPolicies: text }).type).toBe("success");
    expect(text).toContain('@atf_approval("{\\"approvers\\":{\\"min\\":2},\\"scope\\":\\"p\\"}")');
  });

  test("observe mode keeps approver rules (they are not a refusal)", () => {
    const policy = ToolAuthzPolicySchema.parse({
      mode: "observe",
      rules: [{ id: "r", tool: "t", action: "deny", approval: { approvers: "other" } }],
    });
    const engine = createToolAuthzEngine(policy);
    expect(engine.evaluate("t", {}, ctx()).allowed).toBe(true);
    expect(engine.approvalRules("t", {}, ctx())).toEqual([
      { ruleId: "r", rule: { approvers: "other" } },
    ]);
  });
});
