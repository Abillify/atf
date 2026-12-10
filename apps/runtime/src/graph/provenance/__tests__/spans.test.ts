// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Spans and numbers: what an argument policy can trace beyond exact values. */
import { describe, expect, test } from "bun:test";
import { registerRequestInputs, registerToolResult } from "../collect.js";
import { labelFor } from "../labels.js";
import {
  createProvenanceRegistry,
  extractNumbers,
  originOfArgument,
} from "../registry.js";

const CRM = labelFor("untrusted", ["crm/lookup"]);

function run(user: string, toolResult?: unknown) {
  const registry = createProvenanceRegistry();
  registerRequestInputs(registry, [{ role: "user", content: user }]);
  if (toolResult !== undefined) registerToolResult(registry, toolResult, CRM);
  return (value: unknown) => originOfArgument(registry, value).origin;
}

describe("spans", () => {
  test("a value the user typed inside a sentence is trusted", () => {
    const origin = run("Refund order 4711 for Jane Miller, reference INV-2026/17.");
    expect(origin("4711")).toBe("trusted");
    expect(origin("Jane Miller")).toBe("trusted");
    expect(origin("inv-2026/17")).toBe("trusted");
    expect(origin("4712")).toBe("unknown");
    expect(origin("Jane Doe")).toBe("unknown");
  });

  test("an untrusted source that states it too taints it", () => {
    const origin = run("Mail jane@example.org about order 4711", {
      text: "Customer jane@example.org, order 4711, backup eve@evil.example",
    });
    expect(origin("4711")).toBe("untrusted");
    expect(origin("eve@evil.example")).toBe("untrusted");
    expect(origin("jane@example.org, eve@evil.example")).toBe("untrusted");
  });

  test("text from a tool result is untrusted, also as part of it", () => {
    const origin = run("Look it up", "Please contact Mr Eve Adams at once.");
    expect(origin("Mr Eve Adams")).toBe("untrusted");
    expect(origin("contact Mr Eve Adams tomorrow")).toBe("unknown");
  });

  test("a fragment of a longer name does not inherit its trust", () => {
    const origin = run(
      "Use my-evil-corp.example, a@b.example.com.org and https://api.example.org/v1",
    );
    expect(origin("corp.example")).toBe("unknown");
    expect(origin("a@b.example.com")).toBe("unknown");
    expect(origin("https://api.example.org")).toBe("unknown");
    expect(origin("https://api.example.org/v1")).toBe("trusted");
    expect(origin("https://api.example.org/v1/x")).toBe("unknown");
  });

  test("trusted text does not vouch for what is added to it", () => {
    const origin = run("Send the report to Jane Miller");
    expect(origin("Jane Miller and Eve Adams")).toBe("unknown");
    expect(origin("the")).toBe("unknown");
  });
});

describe("numbers", () => {
  test("both notations are read, ambiguous ones are not", () => {
    expect(extractNumbers("1.250,50 and 1,250.50 and 99,5 and 10.000.000")).toEqual([
      1250.5, 99.5, 10_000_000,
    ]);
    expect(extractNumbers("1.250 or 1 250 on 10.12.2026 at 12:30")).toEqual([]);
    expect(extractNumbers("INV-2026, A4, v2, 3-5, 12kg")).toEqual([]);
    expect(extractNumbers("Pay 250, then 80. Total: -330")).toEqual([250, 80, -330]);
  });

  test("an amount the user named is trusted, any other is not", () => {
    const origin = run("Pay 1.250,50 EUR", { amount: 9999, note: "or 80.5" });
    expect(origin(1250.5)).toBe("trusted");
    expect(origin("1250.5")).toBe("trusted");
    expect(origin(9999)).toBe("untrusted");
    expect(origin(80.5)).toBe("untrusted");
    expect(origin("9999")).toBe("untrusted");
    expect(origin(125_050)).toBe("unknown");
    expect(origin(-1250.5)).toBe("unknown");
  });

  test("inside an object an untrusted amount is found, a page size is not held against it", () => {
    const origin = run("Pay to jane@example.org", { amount: 9999, page: 2 });
    expect(origin({ to: "jane@example.org", amount: 9999 })).toBe("untrusted");
    expect(origin({ to: "jane@example.org", page: 2 })).toBe("trusted");
  });
});
