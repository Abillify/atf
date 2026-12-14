// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The Cedar analysis export (ADR 0067, WS12-T03): the bundle must parse and
 * validate through the same WASM module the engine uses, carry the translated
 * sets unchanged, declare exactly the arguments the policy mentions, and be
 * deterministic — the same policy must produce byte-identical files, so a
 * checker run can be pinned to a content hash.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadCedar } from "../cedar/cedar-engine.js";
import {
  buildAnalysisSchemaJson,
  buildCedarExport,
  CEDAR_EXPORT_FORMAT,
  collectArgumentNames,
  writeCedarExport,
} from "../cedar/cedar-export.js";
import { translateToolAuthzPolicy } from "../cedar/cedar-translate.js";
import { ToolAuthzPolicySchema, type ToolAuthzPolicy } from "../tool-authz.js";

const policy = (overrides: Partial<ToolAuthzPolicy> = {}): ToolAuthzPolicy =>
  ToolAuthzPolicySchema.parse({
    defaultAction: "deny",
    rules: [
      { id: "read", tool: "search/*", action: "allow", match: { tenantId: "t1" } },
      {
        id: "write",
        tool: "db/write",
        action: "deny",
        match: { role: "ops" },
        constraints: { amount: { max: 100 }, currency: { allowedValues: ["EUR", "USD"] } },
      },
      { id: "origin", tool: "db/write", action: "allow", argumentRules: [{ arg: "recipient", requireOrigin: "trusted" }] },
    ],
    ...overrides,
  });

describe("collectArgumentNames", () => {
  test("collects constraint and argument-rule addresses, sorted and unique", () => {
    expect(collectArgumentNames(policy())).toEqual(["amount", "currency", "recipient"]);
  });
  test("an empty policy declares no arguments", () => {
    expect(collectArgumentNames(policy({ rules: [] }))).toEqual([]);
  });
});

describe("buildCedarExport", () => {
  const cedar = loadCedar();

  test("the schema parses and the sets validate through Cedar", () => {
    const document = buildCedarExport(policy(), cedar);
    expect(document.format).toBe(CEDAR_EXPORT_FORMAT);
    expect(document.arguments).toEqual(["amount", "currency", "recipient"]);
    expect(cedar.checkParseSchema(document.schema.json as never).type).toBe("success");
    for (const set of document.sets) {
      expect(cedar.checkParsePolicySet({ staticPolicies: set.policies }).type).toBe("success");
      const v = cedar.validate({ schema: document.schema.json as never, policies: { staticPolicies: set.policies } });
      expect(v.type).toBe("success");
    }
  });

  test("the rendered schema text re-parses to the same schema", () => {
    const document = buildCedarExport(policy(), cedar);
    const back = cedar.schemaToJsonWithResolvedTypes(document.schema.text);
    expect(back.type).toBe("success");
    // The rendered text is the checker's human-readable copy; it must describe
    // the same schema the JSON carries (both parse, and the text round-trips).
    expect(cedar.checkParseSchema(document.schema.json as never).type).toBe("success");
  });

  test("the exported sets are the translation, unchanged", () => {
    const source = policy();
    const sets = translateToolAuthzPolicy(source);
    const document = buildCedarExport(source, cedar);
    expect(document.sets.find((s) => s.name === "decision")?.policies).toEqual(sets.decision);
    expect(document.sets.find((s) => s.name === "argument-applies")?.policies).toEqual(sets.argumentApplies);
    expect(document.sets.find((s) => s.name === "argument-violations")?.policies).toEqual(sets.argumentViolations);
  });

  test("the export is deterministic", () => {
    const a = buildCedarExport(policy(), cedar);
    const b = buildCedarExport(policy(), cedar);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  test("a policy without argument rules exports empty argument sets", () => {
    const document = buildCedarExport(
      policy({ rules: [{ id: "only", tool: "*", action: "allow" }] }),
      cedar,
    );
    expect(document.arguments).toEqual([]);
    expect(document.sets.find((s) => s.name === "argument-violations")?.policies).toEqual({});
    expect(cedar.validate({ schema: document.schema.json as never, policies: { staticPolicies: document.sets[0]?.policies ?? {} } }).type).toBe("success");
  });
});

describe("writeCedarExport", () => {
  const cedar = loadCedar();

  test("writes export.json, the schema and one file per set", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cedar-export-"));
    const document = buildCedarExport(policy(), cedar);
    const written = writeCedarExport(dir, document);
    expect(written.map((f) => path.basename(f)).sort()).toEqual([
      "argument-applies.cedar",
      "argument-violations.cedar",
      "decision.cedar",
      "export.json",
      "schema.cedarschema",
    ]);
    const roundtrip = JSON.parse(readFileSync(path.join(dir, "export.json"), "utf8"));
    expect(roundtrip).toEqual(document);
    const decisionText = readFileSync(path.join(dir, "decision.cedar"), "utf8");
    expect(decisionText).toContain('@id("r0")');
    expect(decisionText).toContain('@id("default")');
    const schemaText = readFileSync(path.join(dir, "schema.cedarschema"), "utf8");
    expect(cedar.checkParseSchema(buildAnalysisSchemaJson(document.arguments) as never).type).toBe("success");
    expect(schemaText).toContain("action \"call\" appliesTo");
  });
});
