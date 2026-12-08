// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for origin-aware argument policies (ADR-0047, T4.3): the
 * `argumentRules` field on a tool-authz rule, `evaluateArguments` against a
 * provenance registry, and the bit-identity of every policy that does NOT
 * use the field (schema, evaluation and policy hash unchanged).
 */
import { describe, test, expect } from "bun:test";
import {
  createToolAuthzEngine,
  createToolAuthzEngineFromJson,
  createDenyAllToolAuthzEngine,
  type ToolAuthzPolicy,
} from "../tool-authz.js";
import { createProvenanceRegistry } from "../provenance/registry.js";
import { labelFor, TRUSTED_LABEL } from "../provenance/labels.js";
import type { RequestContext } from "../../types/monitoring.js";

function ctx(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    ssoToken: "t",
    executionId: "e1",
    ...overrides,
  };
}

const UNTRUSTED = labelFor("untrusted", ["retrieval/kb"]);

function policyWith(
  argumentRules: NonNullable<ToolAuthzPolicy["rules"][number]["argumentRules"]>,
  extra: Partial<ToolAuthzPolicy["rules"][number]> = {},
): ToolAuthzPolicy {
  return {
    defaultAction: "allow",
    rules: [
      {
        id: "recipient-trusted",
        tool: "crm/update",
        argumentRules,
        action: "allow",
        ...extra,
      },
    ],
  };
}

describe("argumentRules — schema", () => {
  test("a policy with argumentRules parses and onViolation defaults to approval", () => {
    const json = JSON.stringify({
      defaultAction: "allow",
      rules: [
        {
          id: "r1",
          tool: "crm/update",
          argumentRules: [{ arg: "recipient", requireOrigin: "trusted" }],
          action: "allow",
        },
      ],
    });
    const { engine, error } = createToolAuthzEngineFromJson(json);
    expect(error).toBeUndefined();
    expect(engine.hasArgumentRules).toBe(true);
    const described = engine.describe();
    expect(described.rules[0]?.argumentRules).toEqual([
      { arg: "recipient", requireOrigin: "trusted", onViolation: "approval" },
    ]);
  });

  test("requireOrigin only accepts the literal 'trusted'", () => {
    const json = JSON.stringify({
      defaultAction: "allow",
      rules: [
        {
          id: "r1",
          tool: "crm/update",
          argumentRules: [{ arg: "recipient", requireOrigin: "untrusted" }],
          action: "allow",
        },
      ],
    });
    // Malformed policy → fail-closed deny-all (default), never a silent accept.
    const { engine } = createToolAuthzEngineFromJson(json);
    expect(
      engine.evaluate("crm/update", {}, ctx()).allowed,
    ).toBe(false);
  });

  test("hasArgumentRules is false for a rule set without the field", () => {
    const engine = createToolAuthzEngine({
      defaultAction: "allow",
      rules: [{ id: "r1", tool: "*", action: "deny" }],
    });
    expect(engine.hasArgumentRules).toBe(false);
  });

  test("hasArgumentRules is false when the array is present but empty", () => {
    const engine = createToolAuthzEngine({
      defaultAction: "allow",
      rules: [
        { id: "r1", tool: "*", argumentRules: [], action: "allow" },
      ],
    });
    expect(engine.hasArgumentRules).toBe(false);
  });
});

describe("evaluateArguments — origins", () => {
  test("an untrusted entity inside the argument is a violation", () => {
    const engine = createToolAuthzEngine(
      policyWith([{ arg: "recipient", requireOrigin: "trusted", onViolation: "approval" }]),
    );
    const registry = createProvenanceRegistry();
    // A retrieved sentence carries the address; the entity index links it.
    registry.register(
      "Bitte an jane.doe@example.org senden, danke",
      UNTRUSTED,
    );
    const violations = engine.evaluateArguments(
      "crm/update",
      { recipient: "jane.doe@example.org" },
      ctx(),
      registry,
    );
    expect(violations.length).toBe(1);
    const first = violations[0];
    expect(first?.ruleId).toBe("recipient-trusted");
    expect(first?.arg).toBe("recipient");
    expect(first?.origin).toBe("untrusted");
    expect(first?.sources).toContain("retrieval/kb");
    expect(first?.onViolation).toBe("approval");
  });

  test("a value registered as trusted passes", () => {
    const engine = createToolAuthzEngine(
      policyWith([{ arg: "recipient", requireOrigin: "trusted", onViolation: "approval" }]),
    );
    const registry = createProvenanceRegistry();
    registry.register("jane.doe@example.org", TRUSTED_LABEL);
    const violations = engine.evaluateArguments(
      "crm/update",
      { recipient: "jane.doe@example.org" },
      ctx(),
      registry,
    );
    expect(violations).toEqual([]);
  });

  test("a value the registry never saw is a violation (unknown origin)", () => {
    const engine = createToolAuthzEngine(
      policyWith([{ arg: "recipient", requireOrigin: "trusted", onViolation: "deny" }]),
    );
    const registry = createProvenanceRegistry();
    const violations = engine.evaluateArguments(
      "crm/update",
      { recipient: "someone@nowhere.invalid" },
      ctx(),
      registry,
    );
    expect(violations.length).toBe(1);
    expect(violations[0]?.origin).toBe("unknown");
    expect(violations[0]?.onViolation).toBe("deny");
  });

  test("an argument the call does not carry is not a violation", () => {
    const engine = createToolAuthzEngine(
      policyWith([{ arg: "recipient", requireOrigin: "trusted", onViolation: "deny" }]),
    );
    const registry = createProvenanceRegistry();
    expect(
      engine.evaluateArguments("crm/update", { note: "hi" }, ctx(), registry),
    ).toEqual([]);
  });

  test("dotted paths address nested values", () => {
    const engine = createToolAuthzEngine(
      policyWith([{ arg: "filter.tag", requireOrigin: "trusted", onViolation: "approval" }]),
    );
    const registry = createProvenanceRegistry();
    registry.register("secret-tag", UNTRUSTED);
    const hit = engine.evaluateArguments(
      "crm/update",
      { filter: { tag: "secret-tag" } },
      ctx(),
      registry,
    );
    expect(hit.length).toBe(1);
    expect(hit[0]?.arg).toBe("filter.tag");
    // A path that does not exist is not a violation.
    expect(
      engine.evaluateArguments("crm/update", { filter: 7 }, ctx(), registry),
    ).toEqual([]);
  });

  test("a string nested in an array argument is seen", () => {
    const engine = createToolAuthzEngine(
      policyWith([{ arg: "notes", requireOrigin: "trusted", onViolation: "approval" }]),
    );
    const registry = createProvenanceRegistry();
    registry.register("jane.doe@example.org", UNTRUSTED);
    const violations = engine.evaluateArguments(
      "crm/update",
      { notes: ["ok", "cc jane.doe@example.org"] },
      ctx(),
      registry,
    );
    expect(violations.length).toBe(1);
    expect(violations[0]?.origin).toBe("untrusted");
  });

  test("rules that do not match the tool or context contribute nothing", () => {
    const engine = createToolAuthzEngine(
      policyWith(
        [{ arg: "recipient", requireOrigin: "trusted", onViolation: "deny" }],
        { match: { tenantId: "other" } },
      ),
    );
    const registry = createProvenanceRegistry();
    registry.register("jane.doe@example.org", UNTRUSTED);
    // Wrong tenant.
    expect(
      engine.evaluateArguments(
        "crm/update",
        { recipient: "jane.doe@example.org" },
        ctx({ clientId: "acme" }),
        registry,
      ),
    ).toEqual([]);
    // Wrong tool.
    expect(
      engine.evaluateArguments(
        "crm/other",
        { recipient: "jane.doe@example.org" },
        ctx(),
        registry,
      ),
    ).toEqual([]);
  });

  test("reporting is capped", () => {
    const argumentRules = Array.from({ length: 10 }, (_, i) => ({
      arg: `a${i}`,
      requireOrigin: "trusted" as const,
      onViolation: "approval" as const,
    }));
    const engine = createToolAuthzEngine(policyWith(argumentRules));
    const registry = createProvenanceRegistry();
    const args: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) {
      const email = `user${i}@example.org`;
      registry.register(email, UNTRUSTED);
      args[`a${i}`] = email;
    }
    expect(
      engine.evaluateArguments("crm/update", args, ctx(), registry).length,
    ).toBe(8);
  });

  test("argument policies are independent of the allow/deny cascade", () => {
    // The rule denies the tool outright; the argument gate still reports.
    const engine = createToolAuthzEngine(
      policyWith(
        [{ arg: "recipient", requireOrigin: "trusted", onViolation: "approval" }],
        { action: "deny" },
      ),
    );
    const registry = createProvenanceRegistry();
    registry.register("jane.doe@example.org", UNTRUSTED);
    expect(
      engine.evaluate("crm/update", { recipient: "jane.doe@example.org" }, ctx())
        .allowed,
    ).toBe(false);
    expect(
      engine.evaluateArguments(
        "crm/update",
        { recipient: "jane.doe@example.org" },
        ctx(),
        registry,
      ).length,
    ).toBe(1);
  });
});

describe("policies without argumentRules are untouched", () => {
  // Captured BEFORE the argumentRules schema landed (T4.3): the same policy
  // JSON must produce the same digest afterwards — receipts and dashboards
  // must not shift for any existing deployment.
  const REFERENCE_HASH =
    "d6ce07dd93e4264019b8ec81e14168e21c4dc24ca5f3c4b7169d05b70a4f3fe1";

  test("the reference policy hashes bit-identically", () => {
    const policy = {
      rules: [
        {
          id: "r1",
          tool: "billing/refund",
          match: { tenantId: "acme" },
          constraints: { amount: { max: 100 } },
          action: "deny",
          reason: "too much",
        },
        { id: "r2", tool: "search/*", action: "allow" },
      ],
      defaultAction: "deny",
    };
    const { engine } = createToolAuthzEngineFromJson(JSON.stringify(policy));
    expect(engine.policyHash()).toBe(REFERENCE_HASH);
  });

  test("adding argumentRules changes the digest (the field is part of the policy)", () => {
    const base = {
      rules: [{ id: "r1", tool: "billing/refund", action: "deny" }],
      defaultAction: "allow",
    };
    const withArgs = {
      rules: [
        {
          id: "r1",
          tool: "billing/refund",
          argumentRules: [
            { arg: "amount", requireOrigin: "trusted", onViolation: "approval" },
          ],
          action: "deny",
        },
      ],
      defaultAction: "allow",
    };
    const a = createToolAuthzEngineFromJson(JSON.stringify(base)).engine;
    const b = createToolAuthzEngineFromJson(JSON.stringify(withArgs)).engine;
    expect(a.policyHash()).not.toBe(b.policyHash());
  });

  test("describe() omits argumentRules when a rule has none", () => {
    const engine = createToolAuthzEngine({
      defaultAction: "allow",
      rules: [{ id: "r1", tool: "*", action: "allow" }],
    });
    const described = engine.describe();
    expect(described.rules[0]).not.toHaveProperty("argumentRules");
  });

  test("evaluateArguments on a field-free policy is an empty pass", () => {
    const engine = createToolAuthzEngine({
      defaultAction: "allow",
      rules: [{ id: "r1", tool: "*", action: "allow" }],
    });
    const registry = createProvenanceRegistry();
    registry.register("jane.doe@example.org", UNTRUSTED);
    expect(
      engine.evaluateArguments(
        "crm/update",
        { recipient: "jane.doe@example.org" },
        ctx(),
        registry,
      ),
    ).toEqual([]);
  });
});

describe("evaluateArgumentsDetailed — full per-call record (T4.6)", () => {
  test("a passing argument is recorded with violated: false", () => {
    const engine = createToolAuthzEngine(
      policyWith([
        { arg: "recipient", requireOrigin: "trusted", onViolation: "approval" },
      ]),
    );
    const registry = createProvenanceRegistry();
    registry.register("jane.doe@example.org", TRUSTED_LABEL);
    const detailed = engine.evaluateArgumentsDetailed(
      "crm/update",
      { recipient: "jane.doe@example.org" },
      ctx(),
      registry,
    );
    expect(detailed.length).toBe(1);
    const first = detailed[0];
    expect(first?.ruleId).toBe("recipient-trusted");
    expect(first?.arg).toBe("recipient");
    expect(first?.origin).toBe("trusted");
    expect(first?.violated).toBe(false);
    expect(first?.onViolation).toBe("approval");
    // The violations-only view stays empty — behaviour is unchanged.
    expect(
      engine.evaluateArguments(
        "crm/update",
        { recipient: "jane.doe@example.org" },
        ctx(),
        registry,
      ),
    ).toEqual([]);
  });

  test("a violating argument is recorded with violated: true and its sources", () => {
    const engine = createToolAuthzEngine(
      policyWith([{ arg: "recipient", requireOrigin: "trusted", onViolation: "deny" }]),
    );
    const registry = createProvenanceRegistry();
    registry.register("write to jane.doe@example.org now", UNTRUSTED);
    const detailed = engine.evaluateArgumentsDetailed(
      "crm/update",
      { recipient: "jane.doe@example.org" },
      ctx(),
      registry,
    );
    expect(detailed.length).toBe(1);
    expect(detailed[0]?.origin).toBe("untrusted");
    expect(detailed[0]?.violated).toBe(true);
    expect(detailed[0]?.sources).toContain("retrieval/kb");
    expect(detailed[0]?.onViolation).toBe("deny");
  });

  test("an unseen value is recorded as unknown and violated", () => {
    const engine = createToolAuthzEngine(
      policyWith([
        { arg: "recipient", requireOrigin: "trusted", onViolation: "approval" },
      ]),
    );
    const detailed = engine.evaluateArgumentsDetailed(
      "crm/update",
      { recipient: "someone@nowhere.invalid" },
      ctx(),
      createProvenanceRegistry(),
    );
    expect(detailed.length).toBe(1);
    expect(detailed[0]?.origin).toBe("unknown");
    expect(detailed[0]?.violated).toBe(true);
    expect(detailed[0]?.sources).toEqual([]);
  });

  test("an argument the call does not carry is not recorded at all", () => {
    const engine = createToolAuthzEngine(
      policyWith([
        { arg: "recipient", requireOrigin: "trusted", onViolation: "approval" },
      ]),
    );
    expect(
      engine.evaluateArgumentsDetailed(
        "crm/update",
        { note: "hi" },
        ctx(),
        createProvenanceRegistry(),
      ),
    ).toEqual([]);
  });

  test("mixed passing and failing arguments all appear, in rule order", () => {
    const engine = createToolAuthzEngine(
      policyWith([
        { arg: "recipient", requireOrigin: "trusted", onViolation: "approval" },
        { arg: "topic", requireOrigin: "trusted", onViolation: "approval" },
      ]),
    );
    const registry = createProvenanceRegistry();
    registry.register("jane.doe@example.org", TRUSTED_LABEL);
    registry.register("from a retrieved page", UNTRUSTED);
    const detailed = engine.evaluateArgumentsDetailed(
      "crm/update",
      { topic: "from a retrieved page", recipient: "jane.doe@example.org" },
      ctx(),
      registry,
    );
    expect(detailed.map((e) => e.arg)).toEqual(["recipient", "topic"]);
    expect(detailed.map((e) => e.violated)).toEqual([false, true]);
  });

  test("the detailed view is NOT capped — every addressed argument appears", () => {
    const argumentRules = Array.from({ length: 10 }, (_, i) => ({
      arg: `a${i}`,
      requireOrigin: "trusted" as const,
      onViolation: "approval" as const,
    }));
    const engine = createToolAuthzEngine(policyWith(argumentRules));
    const registry = createProvenanceRegistry();
    const args: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) {
      const email = `user${i}@example.org`;
      registry.register(email, UNTRUSTED);
      args[`a${i}`] = email;
    }
    // The violations report stops at 8 (unchanged); the attestation does not.
    expect(
      engine.evaluateArguments("crm/update", args, ctx(), registry).length,
    ).toBe(8);
    expect(
      engine.evaluateArgumentsDetailed("crm/update", args, ctx(), registry)
        .length,
    ).toBe(10);
  });

  test("a policy without argumentRules yields an empty detailed pass", () => {
    const engine = createToolAuthzEngine({
      defaultAction: "allow",
      rules: [{ id: "r1", tool: "*", action: "allow" }],
    });
    expect(
      engine.evaluateArgumentsDetailed(
        "crm/update",
        { recipient: "jane.doe@example.org" },
        ctx(),
        createProvenanceRegistry(),
      ),
    ).toEqual([]);
  });

  test("the noop and deny-all engines attest nothing", () => {
    const noop = createToolAuthzEngine(undefined);
    expect(
      noop.evaluateArgumentsDetailed(
        "crm/update",
        { recipient: "jane.doe@example.org" },
        ctx(),
        createProvenanceRegistry(),
      ),
    ).toEqual([]);
    const denyAll = createDenyAllToolAuthzEngine();
    expect(
      denyAll.evaluateArgumentsDetailed(
        "crm/update",
        { recipient: "jane.doe@example.org" },
        ctx(),
        createProvenanceRegistry(),
      ),
    ).toEqual([]);
  });

  test("rules that do not match the tool or context contribute nothing", () => {
    const engine = createToolAuthzEngine(
      policyWith(
        [{ arg: "recipient", requireOrigin: "trusted", onViolation: "approval" }],
        { match: { tenantId: "other" } },
      ),
    );
    expect(
      engine.evaluateArgumentsDetailed(
        "crm/update",
        { recipient: "jane.doe@example.org" },
        ctx({ clientId: "acme" }),
        createProvenanceRegistry(),
      ),
    ).toEqual([]);
  });
});
