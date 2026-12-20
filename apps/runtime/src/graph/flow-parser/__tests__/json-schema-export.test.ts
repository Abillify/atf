// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import {
  buildFlowJsonSchema,
  buildFlowTemplateJsonSchema,
  FLOW_SCHEMA_ID,
  FLOW_TEMPLATE_SCHEMA_ID,
} from "../json-schema-export.js";
import { isReservedFlowBase } from "../loader.js";
import { validateFlowDefinition } from "../../flow-parser.js";

const fixture = { id: "public-schema-fixture", name: "Public schema fixture", nodes: [{ id: "start", type: "llm" }], edges: [] };

describe("buildFlowJsonSchema", () => {
  test("produces a deterministic draft-2020-12 top-level schema", () => {
    const schema = buildFlowJsonSchema();
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$id).toBe(FLOW_SCHEMA_ID);
    expect(schema.type).toBe("object");
    // nodes/edges are required unless metadata.$include supplies them (see below).
    expect(schema.required).toEqual(expect.arrayContaining(["id", "name"]));
    expect(JSON.stringify(schema)).toBe(JSON.stringify(buildFlowJsonSchema()));
  });

  test("has every exported required property after validating a public fixture", () => {
    const result = validateFlowDefinition(fixture);
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error.reason);
    const required = buildFlowJsonSchema().required;
    expect(Array.isArray(required)).toBe(true);
    for (const key of required as string[]) expect(result.data).toHaveProperty(key);
  });
});

/**
 * The exported schema describes flow FILES (source form). Zod's
 * fromJSONSchema is used to run positive cases; it does not enforce
 * patternProperties/root anyOf strictly, so the strict parts are asserted on
 * the schema structure instead.
 */
describe("flow.schema.json accepts the source form", () => {
  // Deep structural assertions on raw JSON Schema nodes; typing every level
  // would add ceremony without catching more mistakes.
  // biome-ignore lint/suspicious/noExplicitAny: raw JSON Schema traversal in tests
  const schema = buildFlowJsonSchema() as Record<string, any>;
  const accepts = (flow: unknown): boolean =>
    z.fromJSONSchema(schema as never).safeParse(flow).success;
  const node = schema.properties.nodes.items;
  const override = node.properties.overrides.items;

  test("llm is a shortcut or an explicit provider/model, on nodes and overrides", () => {
    for (const llm of [node.properties.llm, override.properties.llm]) {
      const [shortcut, explicit] = llm.anyOf;
      expect(shortcut.required).toEqual(["shortcut"]);
      expect(Object.keys(shortcut.properties)).toEqual([
        "shortcut",
        "parameters",
      ]);
      expect(shortcut.additionalProperties).toBe(false); // provider/model next to a shortcut are rejected
      expect(explicit.required).toEqual(["provider", "model"]);
    }
    const base = { id: "f", name: "F", edges: [] };
    expect(
      accepts({
        ...base,
        nodes: [{ id: "a", type: "llm", llm: { shortcut: "fast-pool" } }],
      }),
    ).toBe(true);
    expect(
      accepts({
        ...base,
        nodes: [
          {
            id: "a",
            type: "llm",
            llm: { shortcut: "x", parameters: { temperature: 0.2 } },
          },
        ],
      }),
    ).toBe(true);
    expect(
      accepts({
        ...base,
        nodes: [
          { id: "a", type: "llm", llm: { shortcut: "x", provider: "openai" } },
        ],
      }),
    ).toBe(false);
    expect(
      accepts({
        ...base,
        nodes: [{ id: "a", type: "llm", llm: { model: "m" } }],
      }),
    ).toBe(false);
  });

  test("_-prefixed comment keys are allowed; other unknown keys are not", () => {
    for (const obj of [schema, node, schema.properties.edges.items, override]) {
      expect(obj.additionalProperties).toBe(false);
      expect(Object.keys(obj.patternProperties)).toEqual(["^_"]);
    }
  });

  test("nodes/edges may come from metadata.$include or extends instead", () => {
    expect(schema.required).not.toContain("nodes");
    expect(schema.anyOf).toEqual([
      { required: ["nodes", "edges"] },
      {
        required: ["metadata"],
        properties: { metadata: { type: "object", required: ["$include"] } },
      },
      { required: ["extends"] },
    ]);
  });

  test("template-instance form: extends + patches are accepted keys", () => {
    expect(schema.properties.extends.required).toEqual(["template"]);
    expect(schema.properties.extends.properties.template.pattern).toContain("@");
    expect(schema.properties.extends.additionalProperties).toBe(false);
    expect(schema.properties.patches.type).toBe("object");
    const base = { id: "f", name: "F" };
    expect(
      accepts({ ...base, extends: { template: "research@^1", params: { t: "x" } } }),
    ).toBe(true);
    expect(
      accepts({
        ...base,
        extends: { template: "research@^1" },
        patches: { guard: { label: "Guard" } },
      }),
    ).toBe(true);
    // extends.template must carry the version range; unknown extends keys stay errors.
    expect(accepts({ ...base, extends: { template: "research" } })).toBe(false);
    expect(accepts({ ...base, extends: { template: "r@1", extra: 1 } })).toBe(false);
  });

  test("every example flow in deploy/examples/flows validates", () => {
    const dir = path.join(
      import.meta.dirname,
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "deploy",
      "examples",
      "flows",
    );
    // Same skip rules the loader applies when it walks a flows directory: a
    // flows dir may hold non-flow config under a reserved name (`mcp.yaml`
    // declares the MCP servers these flows call) and documentation templates.
    const files = fs
      .readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f) && !f.includes(".example."))
      .filter((f) => !isReservedFlowBase(path.basename(f, path.extname(f))));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect({
        f,
        ok: accepts(parse(fs.readFileSync(path.join(dir, f), "utf8"))),
      }).toEqual({ f, ok: true });
    }
  });
});

/**
 * `schemas/flow-template.schema.json` describes `*.template.yaml` files
 * (ADR 0075): a `template` header plus a `flow` body written like a flow file
 * without `id`/`extends`/`patches`. Same positive-case/structural split as
 * above — `z.fromJSONSchema` does not enforce every strict root keyword.
 */
describe("flow-template.schema.json", () => {
  // biome-ignore lint/suspicious/noExplicitAny: raw JSON Schema traversal in tests
  const schema = buildFlowTemplateJsonSchema() as Record<string, any>;
  const accepts = (templateFile: unknown): boolean =>
    z.fromJSONSchema(schema as never).safeParse(templateFile).success;

  test("has a deterministic draft-2020-12 top level keyed to the template file", () => {
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$id).toBe(FLOW_TEMPLATE_SCHEMA_ID);
    expect(schema.required).toEqual(["template", "flow"]);
    expect(schema.additionalProperties).toBe(false);
    expect(JSON.stringify(schema)).toBe(
      JSON.stringify(buildFlowTemplateJsonSchema()),
    );
  });

  test("template header: id/version required, params typed", () => {
    const header = schema.properties.template;
    expect(header.required).toEqual(["id", "version"]);
    expect(header.additionalProperties).toBe(false);
    expect(header.properties.id.pattern).toBe("^[a-z][a-z0-9._-]*$");
    const param = header.properties.params.additionalProperties;
    expect(param.required).toEqual(["type"]);
    expect(param.properties.type.enum).toEqual([
      "string",
      "integer",
      "number",
      "boolean",
      "string[]",
    ]);
  });

  test("flow body reuses the flow-file shape minus id/extends/patches", () => {
    const body = schema.properties.flow;
    expect(body.properties.id).toBeUndefined();
    expect(body.properties.extends).toBeUndefined();
    expect(body.properties.patches).toBeUndefined();
    expect(body.properties.nodes).toBeDefined();
    expect(body.additionalProperties).toBe(false);
    expect(body.anyOf).toEqual([
      { required: ["nodes", "edges"] },
      {
        required: ["metadata"],
        properties: { metadata: { type: "object", required: ["$include"] } },
      },
    ]);
  });

  test("accepts a well-formed template file", () => {
    expect(
      accepts({
        template: {
          id: "research-assistant",
          version: "1.0.0",
          params: { topic: { type: "string", required: true } },
        },
        flow: {
          name: "Research assistant",
          nodes: [
            { id: "answer", type: "llm", llm: { shortcut: "fast-pool" } },
          ],
          edges: [],
        },
      }),
    ).toBe(true);
  });

  test("rejects a template header without a released version", () => {
    expect(
      accepts({
        template: { id: "research-assistant", version: "1.0" },
        flow: { name: "R", nodes: [{ id: "a", type: "llm" }], edges: [] },
      }),
    ).toBe(false);
  });
});
