// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T08: the component-definition builder (`compliance/oscal/
 * component-definition.ts`) must produce a document that validates against
 * the official vendored OSCAL 1.2.3 component schema, stays byte-stable
 * apart from the timestamp, and carries only boolean config facts — the
 * input type cannot express a secret, and the test proves a fake secret
 * never reaches the output (ADR 0078 decision 3).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import {
  buildOscalComponentDefinition,
  frameworkSourceFromCatalog,
  frameworkSourceFromMappingFile,
  type ComponentDefinitionInput,
  type OscalFrameworkSource,
} from "../oscal/component-definition.js";
import { loadCatalogFile } from "../oscal/catalog.js";
import { FrameworkMappingFileSchema } from "../oscal/mapping-schema.js";
import { atfOscalUuid } from "../oscal/uuid.js";

import {
  createJsonSchemaValidator,
  type JsonSchema,
} from "./json-schema-subset.js";

const SCHEMA_DIR = new URL("../../../schemas/oscal/", import.meta.url);
const CATALOG_PATH = new URL("../oscal/catalogs/eu-ai-act.yaml", import.meta.url);
const EXAMPLE_MAPPING_PATH = fileURLToPath(
  new URL(
    "../../../../../deploy/examples/compliance-policies/iso-iec-42001.mapping.example.yaml",
    import.meta.url,
  ),
);

const componentSchema = JSON.parse(
  readFileSync(new URL("oscal_component_schema.json", SCHEMA_DIR), "utf8"),
) as JsonSchema;
const componentValidator = createJsonSchemaValidator(componentSchema, {});

const TS = "2026-12-19T10:00:00Z";

/**
 * The shipped ISO example carries `TODO(human)` placeholders, which are not
 * OSCAL TokenDatatype ids by design (the file is a template, not an export
 * input). For the schema-valid fixture the test replaces them with
 * synthetic clause ids.
 */
function exampleMappingFilledIn() {
  const parsed = FrameworkMappingFileSchema.parse(
    parse(readFileSync(EXAMPLE_MAPPING_PATH, "utf8")),
  );
  return {
    ...parsed,
    mappings: parsed.mappings.map((m, i) => ({
      ...m,
      control_id: m.control_id === "TODO(human)" ? `clause-${i + 1}` : m.control_id,
    })),
  };
}

function isoSource(): OscalFrameworkSource {
  return frameworkSourceFromMappingFile(exampleMappingFilledIn());
}

function baseInput(): ComponentDefinitionInput {
  return {
    atf_version: "1.2.3-test",
    last_modified: TS,
    sources: [frameworkSourceFromCatalog(loadCatalogFile(CATALOG_PATH)), isoSource()],
    config_facts: { "egress-guard": true, "pq-signing": false },
  };
}

interface OscalImplementedRequirement {
  uuid: string;
  "control-id": string;
  description: string;
  props?: { name: string; value: string }[];
}

interface OscalControlImplementation {
  source: string;
  "implemented-requirements": OscalImplementedRequirement[];
}

interface OscalComponent {
  uuid: string;
  type: string;
  title: string;
  props?: { name: string; value: string }[];
  "control-implementations": OscalControlImplementation[];
}

function componentOf(doc: Record<string, unknown>): OscalComponent {
  const def = doc["component-definition"] as { components: OscalComponent[] };
  expect(def.components.length).toBe(1);
  return def.components[0];
}

describe("OSCAL component-definition export (WS24-T08)", () => {
  const doc = buildOscalComponentDefinition(baseInput());

  test("validates against the official OSCAL 1.2.3 component schema", () => {
    expect(componentValidator.validate(doc)).toEqual([]);
  });

  test("is deterministic apart from the timestamp", () => {
    const again = buildOscalComponentDefinition(baseInput());
    expect(again).toEqual(doc);
    const moved = buildOscalComponentDefinition({
      ...baseInput(),
      last_modified: "2026-12-20T00:00:00Z",
    });
    const d1 = doc["component-definition"] as { metadata: Record<string, unknown> };
    const d2 = moved["component-definition"] as { metadata: Record<string, unknown> };
    expect(d2.metadata["last-modified"]).toBe("2026-12-20T00:00:00Z");
    // Everything but the timestamp is byte-identical.
    const normalized: Record<string, unknown> = {
      ...d2,
      metadata: { ...d2.metadata, "last-modified": TS },
    };
    expect(normalized).toEqual(d1);
  });

  test("carries one software component with one implementation per framework", () => {
    const component = componentOf(doc);
    expect(component.type).toBe("software");
    expect(component.title).toBe("ATF runtime");
    expect(component.uuid).toBe(atfOscalUuid("atf:component:atf-runtime"));
    const sources = component["control-implementations"].map((ci) => ci.source);
    expect(sources).toEqual(["eu-ai-act", "iso-iec-42001"]);
  });

  test("maps catalog and mapping controls to implemented-requirements", () => {
    const component = componentOf(doc);
    const eu = component["control-implementations"][0];
    expect(eu["implemented-requirements"].length).toBeGreaterThan(10);
    const art12 = eu["implemented-requirements"].find(
      (r) => r["control-id"] === "eu-ai-act-art-12",
    );
    expect(art12).toBeDefined();
    expect(art12?.uuid).toBe(atfOscalUuid("atf:implemented:eu-ai-act:eu-ai-act-art-12"));
    expect(art12?.props).toContainEqual({
      name: "atf-implementation-status",
      value: "partial",
    });
    expect(art12?.props).toContainEqual({
      name: "atf-posture-check",
      value: "evidence_key",
    });
    // A catalog control without ATF support is not-applicable, never invented.
    const art4 = eu["implemented-requirements"].find(
      (r) => r["control-id"] === "eu-ai-act-art-4",
    );
    expect(art4?.props).toContainEqual({
      name: "atf-implementation-status",
      value: "not-applicable",
    });
    // Mapping-file statuses pass through: partial stays partial,
    // supported is capped at partial (ADR 0078: static docs cannot verify).
    const iso = component["control-implementations"][1];
    const statuses = iso["implemented-requirements"].map(
      (r) => r.props?.find((p) => p.name === "atf-implementation-status")?.value,
    );
    expect(new Set(statuses)).toEqual(new Set(["partial", "not-applicable"]));
  });

  test("config facts become enabled/disabled props, sorted", () => {
    const component = componentOf(doc);
    expect(component.props).toEqual([
      { name: "atf-config-egress-guard", value: "enabled" },
      { name: "atf-config-pq-signing", value: "disabled" },
    ]);
  });

  test("negative case: a secret cannot enter the document", () => {
    // The input type is Record<string, boolean>; a secret is unrepresentable.
    // Simulate a caller trying anyway through an unchecked cast — the
    // builder must reject non-boolean values, not embed them.
    const sneaky = baseInput();
    (sneaky.config_facts as Record<string, unknown>)["api-key"] =
      "sk-super-secret-value";
    expect(() => buildOscalComponentDefinition(sneaky)).toThrow();
  });

  test("negative case: a non-token config key is rejected", () => {
    const bad = { ...baseInput(), config_facts: { "Bad Key": true } };
    expect(() => buildOscalComponentDefinition(bad)).toThrow();
  });

  test("negative case: an unknown control-id fails TokenDatatype validation", () => {
    const input = baseInput();
    input.sources[0].requirements[0].control_id = "9bad id";
    const bad = buildOscalComponentDefinition(input);
    expect(componentValidator.validate(bad).length).toBeGreaterThan(0);
  });
});
