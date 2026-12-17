// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Flow JSON Schema builder (`src/graph/flow-parser/json-schema-export.ts`)
 *
 * Generates the standalone JSON Schemas from the authoritative Zod schemas so
 * editors can validate `flows/*.yaml` and `flows/templates/*.template.yaml`
 * files WITHOUT running the server: YAML/JSON language servers (the VS Code
 * YAML extension, most JSON LSPs) accept a `$schema`/`yaml.schemas` mapping to
 * a local file and give inline error squiggles + autocomplete as you type.
 * {@link buildFlowJsonSchema} covers flow files (including the template-
 * instance form `extends`/`patches`, ADR 0075); {@link
 * buildFlowTemplateJsonSchema} covers `*.template.yaml` files.
 *
 * Zod 4 ships `z.toJSONSchema()` natively (no extra dependency). A few
 * refinements (`.refine()`, `.superRefine()`) on `FlowNodeSchema` — the
 * cross-field checks for `overrides`, `errorStrategy`, and the
 * type/config-schema dispatch via the node handler registry — cannot be
 * represented in JSON Schema; those become plain `{}` (`unrepresentable:
 * "any"`) rather than throwing, so the export always succeeds. That is an
 * acceptable trade-off: the *structural* shape (required fields, enums,
 * nesting, string/array bounds) is what an editor's inline validation is
 * useful for; the semantic cross-field rules are still enforced at runtime by
 * `validateFlowDefinition` / `bun run scripts/cli.ts validate`.
 *
 * Kept in `src/` (not `scripts/`) so it is covered by the default `bun test`
 * root (`./src`, see bunfig.toml) — `scripts/export-flow-schema.ts` is a thin
 * CLI wrapper around {@link buildFlowJsonSchema} that only does file I/O.
 */

import { z } from "zod";
import { ExtendsSchema, FlowTemplateFileSchema } from "./template.js";
import { FlowDefinitionSchema } from "./validate.js";

export const FLOW_SCHEMA_ID = "https://aiperator.dev/schemas/flow.schema.json";

export const FLOW_TEMPLATE_SCHEMA_ID =
  "https://aiperator.dev/schemas/flow-template.schema.json";

type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The Zod schema validates the RUNTIME form, in which the parser has already
 * expanded `llm: { shortcut }` into provider/model/parameters. Flow FILES are
 * written in the source form, so an editor validating them must also accept
 * the shortcut form: `{ shortcut, parameters? }` (node-level parameters
 * override the preset's; a provider/model next to a shortcut would be
 * overwritten, so the form rejects them).
 */
function withShortcutForm(llm: JsonObject): JsonObject {
  const { description, ...explicit } = llm;
  const properties = isObject(explicit.properties) ? explicit.properties : {};
  return {
    ...(typeof description === "string" ? { description } : {}),
    anyOf: [
      {
        type: "object",
        properties: {
          shortcut: {
            type: "string",
            minLength: 1,
            description:
              "A model shortcut from `model-shortcuts.yaml`, or a `{{vars.*}}` reference to one. Expanded to provider, model and the preset's parameters when the flow loads.",
          },
          ...(properties.parameters !== undefined
            ? {
                parameters: {
                  ...(properties.parameters as JsonObject),
                  description: "Override the preset's parameters (node-level values win).",
                },
              }
            : {}),
        },
        required: ["shortcut"],
        additionalProperties: false,
      },
      explicit,
    ],
  };
}

/** `_`-prefixed keys are annotations (`_comment`, `_comment_tools`, …); the parser ignores them. */
const COMMENT_KEYS = { "^_": { description: "Annotation for readers; ignored by the parser." } };

const toJsonSchema = (schema: z.ZodType): JsonObject =>
  z.toJSONSchema(schema, {
    target: "draft-2020-12",
    // Cross-field .refine()/.superRefine() checks are enforced at runtime and
    // have no JSON Schema representation.
    unrepresentable: "any",
  }) as unknown as JsonObject;

/**
 * Adapts the runtime-form schema to what a flow FILE may contain (the form
 * editors validate), without loosening anything else:
 *
 *   - `llm` accepts `{ shortcut, parameters? }` next to provider/model
 *     ({@link withShortcutForm}), on nodes and overrides;
 *   - flow, node, edge and override objects accept `_`-prefixed comment keys
 *     (other unknown keys stay errors, so typos are still caught);
 *   - `nodes`/`edges` may be omitted when `metadata.$include` merges them in
 *     from sub-flow files, or when `extends` pulls them from a template
 *     ({@link addTemplateInstanceForm}).
 */
function adaptToSourceForm(schema: JsonObject): void {
  const props = schema.properties as JsonObject | undefined;
  const node = (props?.nodes as JsonObject | undefined)?.items as JsonObject | undefined;
  const edge = (props?.edges as JsonObject | undefined)?.items as JsonObject | undefined;
  const nodeProps = node?.properties as JsonObject | undefined;
  const override = (nodeProps?.overrides as JsonObject | undefined)?.items as JsonObject | undefined;

  for (const obj of [node, override]) {
    const p = obj?.properties;
    if (isObject(p) && isObject(p.llm)) p.llm = withShortcutForm(p.llm);
  }
  for (const obj of [schema, node, edge, override]) {
    if (obj !== undefined) obj.patternProperties = COMMENT_KEYS;
  }
  if (Array.isArray(schema.required)) {
    schema.required = schema.required.filter((k) => k !== "nodes" && k !== "edges");
    schema.anyOf = [
      { required: ["nodes", "edges"] },
      {
        required: ["metadata"],
        properties: { metadata: { type: "object", required: ["$include"] } },
      },
    ];
  }
}

/**
 * Adds the template-instance form (ADR 0075) to the flow-file schema: a flow
 * file may carry `extends` (template reference + params) instead of writing
 * out the template's nodes, plus `patches` (same shape and merge semantics as
 * `metadata.$include.patches`) that deep-merge into the expanded nodes. The
 * loader consumes both keys before validation, so they exist only in the file
 * form — exactly what an editor must accept.
 */
function addTemplateInstanceForm(schema: JsonObject): void {
  const props = schema.properties as JsonObject;
  const extendsSchema = toJsonSchema(ExtendsSchema);
  delete extendsSchema.$schema;
  props.extends = {
    ...extendsSchema,
    description:
      "Template reference (ADR 0075): `" +
      '"<template-id>@<version-range>"` plus `params` for the template\'s ' +
      "declared parameters. The loader expands the template into this flow " +
      "before validation; the file itself keeps no nodes from it.",
  };
  props.patches = {
    type: "object",
    propertyNames: { type: "string" },
    additionalProperties: {
      type: "object",
      propertyNames: { type: "string" },
      additionalProperties: {},
    },
    description:
      "Per-node patches over the expanded template: `{ <nodeId>: <partial node> }`, " +
      "deep-merged into the expanded node (objects merge, arrays replace, `null` " +
      "deletes a key); an unknown node id is a load error. Same shape as " +
      "`metadata.$include.patches`; only meaningful next to `extends`.",
  };
  if (Array.isArray(schema.anyOf)) {
    schema.anyOf.push({ required: ["extends"] });
  }
}

/** Builds the exported JSON Schema. Pure — no file I/O. */
export function buildFlowJsonSchema(): Record<string, unknown> {
  const jsonSchema = toJsonSchema(FlowDefinitionSchema);
  adaptToSourceForm(jsonSchema);
  addTemplateInstanceForm(jsonSchema);
  return {
    ...jsonSchema,
    $id: FLOW_SCHEMA_ID,
    title: "aiperator Flow Definition",
    description:
      "Structural schema for aiperator flow YAML/JSON files (flows/*.yaml), " +
      "including template-instance files (`extends`/`patches`, ADR 0075). " +
      "Generated from the Zod FlowDefinitionSchema — do not edit by hand; " +
      "run `bun run flow-reference`. Cross-field validation " +
      "(node type/config compatibility, override well-formedness, edge " +
      "reference integrity, template expansion) is enforced at runtime, not " +
      "by this schema — use `bun run scripts/cli.ts validate <file>` for " +
      "full validation.",
  };
}

/**
 * Builds the JSON Schema for `*.template.yaml` files ({@link
 * FlowTemplateFileSchema}): a `template` header (id, released version,
 * declared params) plus a `flow` body written like a flow file but without
 * `id` (the id belongs to the instance) and without `extends` (a template
 * never extends another template, ADR 0075 decision 2). The `flow` body reuses
 * the flow-file schema's properties so editors validate template nodes exactly
 * like flow nodes; the semantic parameter checks (required vs. default,
 * constraint/type agreement) stay runtime checks.
 */
export function buildFlowTemplateJsonSchema(): Record<string, unknown> {
  const jsonSchema = toJsonSchema(FlowTemplateFileSchema);
  // The flow body is a free-form record in Zod (the expansion is what gets
  // validated as a flow); overlay the flow-file schema on it, minus the keys a
  // template body must not carry.
  const flowFile = buildFlowJsonSchema();
  const { $schema: _s, $id: _i, title: _t, description: _d, $defs, ...flowBody } =
    flowFile as JsonObject & { $defs?: JsonObject };
  const flowProps = { ...(flowBody.properties as JsonObject) };
  delete flowProps.id;
  delete flowProps.extends;
  delete flowProps.patches;
  // No required keys in the body: `name` may come from the instance, and
  // nodes/edges are covered by the anyOf below (own nodes or $include).
  delete flowBody.required;
  const bodyAnyOf = Array.isArray(flowBody.anyOf)
    ? flowBody.anyOf.filter((b) => !JSON.stringify(b).includes('"extends"'))
    : undefined;
  jsonSchema.properties = {
    ...(jsonSchema.properties as JsonObject),
    template: {
      ...((jsonSchema.properties as JsonObject).template as JsonObject),
      description:
        "Template header: a lowercase, file-name safe id, the released SemVer " +
        "version instances pin against, and the declared parameters.",
    },
    flow: {
      ...flowBody,
      ...(bodyAnyOf !== undefined ? { anyOf: bodyAnyOf } : {}),
      properties: flowProps,
      description:
        "The reusable flow body, written like a flow file but without `id` " +
        "(the instance supplies it) and without `extends` (templates never " +
        "extend). Validated as a flow when an instance expands it.",
    },
  };
  const templateProps = ((jsonSchema.properties as JsonObject).template as JsonObject)
    .properties as JsonObject;
  templateProps.params = {
    ...(templateProps.params as JsonObject),
    description:
      "Declared parameters `{ <name>: { type, required?, default?, ... } }`; " +
      "instances supply values through `extends.params`. Types: string, " +
      "integer, number, boolean, string[].",
  };
  return {
    ...jsonSchema,
    ...($defs !== undefined ? { $defs } : {}),
    $id: FLOW_TEMPLATE_SCHEMA_ID,
    title: "aiperator Flow Template",
    description:
      "Structural schema for aiperator flow template files " +
      "(flows/templates/*.template.yaml, ADR 0075). Generated from the Zod " +
      "FlowTemplateFileSchema — do not edit by hand; run `bun run " +
      "flow-reference`. Parameter semantics (required vs. default, constraint/" +
      "type agreement, instance param values) are enforced at load time, not " +
      "by this schema.",
  };
}
