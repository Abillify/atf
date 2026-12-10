// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
  createToolAuthzEngine,
  ToolAuthzPolicySchema,
  type ObservedRefusal,
} from "../../graph/tool-authz.js";
import { createProvenanceRegistry } from "../../graph/provenance/registry.js";
import type { RequestContext } from "../../types/monitoring.js";
import { collectCalls, suggestPolicy } from "../policy-suggest.js";

const CTX = { executionId: "e1" } as unknown as RequestContext;

describe("policy suggest", () => {
  const trace = {
    nodes: [
      { steps: [{ toolCalls: [{ name: "mail/send", arguments: '{"to":"jane@example.org","text":"Hi"}' }] }] },
      { tool: "crm/get_case", args: { id: 7, email: "jane@example.org" } },
      { tool: "mail/send", args: { to: "bob@example.org", "x.y": "eve@example.org" } },
      { tool: "retrieval/docs", args: { query: "x" } },
      { name: "not a tool", args: {} },
    ],
  };

  test("finds the calls and asks for a trusted origin where it matters", () => {
    const { policy, seen } = suggestPolicy(collectCalls(trace));
    expect(seen).toEqual([
      { toolRef: "mail/send", calls: 2, args: ["to"] },
      { toolRef: "crm/get_case", calls: 1, args: [] },
    ]);
    expect(ToolAuthzPolicySchema.parse(policy)).toMatchObject({
      mode: "observe",
      defaultAction: "deny",
    });
  });

  test("the inventory decides what only reads", () => {
    const calls = [{ toolRef: "crm/get_case", args: { email: "a@example.org" } }];
    expect(
      suggestPolicy(calls, [{ id: "crm/get_case", annotations: { readOnlyHint: false } }]).seen[0]
        ?.args,
    ).toEqual(["email"]);
  });

  test("enforced, it allows what was seen and nothing else", () => {
    const { policy } = suggestPolicy(collectCalls(trace));
    const engine = createToolAuthzEngine({ ...policy, mode: "enforce" });
    expect(engine.evaluate("crm/get_case", {}, CTX).allowed).toBe(true);
    expect(engine.evaluate("crm/delete_case", {}, CTX).allowed).toBe(false);
  });
});

describe("observe mode", () => {
  const rules = [{ id: "no-delete", tool: "crm/delete_case", action: "deny" }];

  test("refuses nothing and reports each call once", () => {
    const seen: ObservedRefusal[] = [];
    const engine = createToolAuthzEngine(
      { mode: "observe", defaultAction: "allow", rules },
      { onObserved: (r) => seen.push(r) },
    );
    for (let i = 0; i < 3; i++) {
      expect(engine.evaluate("crm/delete_case", { id: 1 }, CTX).allowed).toBe(true);
    }
    expect(engine.evaluate("crm/read", {}, CTX).allowed).toBe(true);
    expect(seen).toEqual([
      { toolId: "crm/delete_case", ruleId: "no-delete", kind: "deny", executionId: "e1" },
    ]);
    expect(engine.describe().mode).toBe("observe");
  });

  test("argument rules are reported, with the origin kept for the receipt", () => {
    const seen: ObservedRefusal[] = [];
    const policy = {
      defaultAction: "allow",
      rules: [
        {
          id: "to",
          tool: "mail/send",
          action: "allow",
          argumentRules: [{ arg: "to", requireOrigin: "trusted", onViolation: "deny" }],
        },
      ],
    };
    const engine = createToolAuthzEngine(
      { ...policy, mode: "observe" },
      { onObserved: (r) => seen.push(r) },
    );
    const registry = createProvenanceRegistry();
    const args = { to: "eve@evil.example" };
    expect(engine.active && engine.hasArgumentRules).toBe(true);
    expect(engine.policyHash()).not.toBe("");
    expect(engine.evaluateArguments("mail/send", args, CTX, registry)).toEqual([]);
    expect(engine.evaluateArgumentsDetailed("mail/send", args, CTX, registry)).toEqual([
      expect.objectContaining({ arg: "to", origin: "unknown", violated: false }),
    ]);
    expect(seen).toEqual([
      { toolId: "mail/send", ruleId: "to", kind: "argument", arg: "to", executionId: "e1" },
    ]);
    const enforcing = createToolAuthzEngine(policy);
    expect(enforcing.evaluateArguments("mail/send", args, CTX, registry)).toHaveLength(1);
  });

  test("a broken policy still denies everything", () => {
    const engine = createToolAuthzEngine({ mode: "observe", defaultAction: "perhaps", rules: [] });
    expect(engine.evaluate("crm/read", {}, CTX).allowed).toBe(false);
  });
});
