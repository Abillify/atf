// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T10: the three generated OSCAL documents (catalog,
 * component-definition, assessment-results) must validate together against
 * the official vendored 1.2.3 schemas, stay byte-stable across rebuilds
 * apart from timestamps, cross-reference each other consistently
 * (finding → implemented-requirement uuids), and never carry a secret —
 * a fake secret smuggled towards the export must either be rejected or be
 * absent from every serialized document (ADR 0078 decisions 5, 7).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { buildOscalCatalog, loadCatalogFile } from "../oscal/catalog.js";
import {
  buildOscalComponentDefinition,
  frameworkSourceFromCatalog,
  frameworkSourceFromMappingFile,
  type OscalFrameworkSource,
} from "../oscal/component-definition.js";
import {
  buildOscalAssessmentResults,
  type OscalEvidenceSource,
} from "../oscal/assessment-results.js";
import type { PostureCheck, PostureReport, PostureStatus } from "../posture.js";
import { FrameworkMappingFileSchema } from "../oscal/mapping-schema.js";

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

function validatorFor(schemaFile: string) {
  const schema = JSON.parse(
    readFileSync(new URL(schemaFile, SCHEMA_DIR), "utf8"),
  ) as JsonSchema;
  return createJsonSchemaValidator(schema, {});
}

const catalogValidator = validatorFor("oscal_catalog_schema.json");
const componentValidator = validatorFor("oscal_component_schema.json");
const resultsValidator = validatorFor("oscal_assessment-results_schema.json");

const TS = "2026-12-19T10:00:00Z";
const START = "2026-12-19T09:00:00Z";
const FAKE_SECRET = "sk-fake-DO-NOT-LEAK-0123456789";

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

function sources(): OscalFrameworkSource[] {
  return [
    frameworkSourceFromCatalog(loadCatalogFile(CATALOG_PATH)),
    frameworkSourceFromMappingFile(exampleMappingFilledIn()),
  ];
}

function reportWith(statuses: ReadonlyMap<string, PostureStatus>): PostureReport {
  const checks: PostureCheck[] = [...statuses.entries()].map(([id, status]) => ({
    id,
    area: "test",
    status,
    message: `check ${id} is ${status}`,
    weight: 1,
  }));
  return {
    generatedAt: TS,
    operationalProfile: "production",
    preset: null,
    status: "ok",
    score: 100,
    summary: {
      ok: checks.filter((c) => c.status === "ok").length,
      warn: 0,
      fail: 0,
    },
    checks,
    productionGate: { fatal: [], warnings: [] },
  };
}

const EVIDENCE: OscalEvidenceSource[] = [
  {
    id: "ai-bom",
    href: "urn:sha256:1111111111111111111111111111111111111111111111111111111111111111",
    description: "AI-BOM digest of the running deployment.",
  },
];

/** Build the whole export triple from one logical state. */
function buildTriple() {
  const src = sources();
  const statuses = new Map<string, PostureStatus>();
  for (const source of src) {
    for (const req of source.requirements) {
      for (const id of req.posture_checks) statuses.set(id, "ok");
    }
  }
  return {
    catalog: buildOscalCatalog(loadCatalogFile(CATALOG_PATH), TS),
    component: buildOscalComponentDefinition({
      atf_version: "1.2.3-test",
      last_modified: TS,
      sources: src,
      config_facts: { "egress-guard": true, "pq-signing": false },
    }),
    results: buildOscalAssessmentResults({
      atf_version: "1.2.3-test",
      assessment_start: START,
      assessment_end: TS,
      import_ap_href: "oscal/assessment-plan.json",
      sources: src,
      report: reportWith(statuses),
      evidence_sources: EVIDENCE,
    }),
  };
}

describe("OSCAL export triple (WS24-T10)", () => {
  const triple = buildTriple();

  test("all three documents validate against the official schemas", () => {
    expect(catalogValidator.validate(triple.catalog)).toEqual([]);
    expect(componentValidator.validate(triple.component)).toEqual([]);
    expect(resultsValidator.validate(triple.results)).toEqual([]);
  });

  test("rebuilding the same state is byte-identical (stable UUIDs)", () => {
    const again = buildTriple();
    expect(JSON.stringify(again.catalog)).toBe(JSON.stringify(triple.catalog));
    expect(JSON.stringify(again.component)).toBe(
      JSON.stringify(triple.component),
    );
    expect(JSON.stringify(again.results)).toBe(JSON.stringify(triple.results));
  });

  test("findings reference implemented-requirement uuids that exist", () => {
    const componentDoc = triple.component["component-definition"] as {
      components: {
        "control-implementations": {
          "implemented-requirements": { uuid: string }[];
        }[];
      }[];
    };
    const requirementUuids = new Set(
      componentDoc.components
        .flatMap((c) => c["control-implementations"])
        .flatMap((ci) => ci["implemented-requirements"])
        .map((r) => r.uuid),
    );
    const resultsDoc = triple.results["assessment-results"] as {
      results: {
        findings: {
          target: { props?: { name: string; value: string }[] };
        }[];
      }[];
    };
    const findings = resultsDoc.results[0].findings;
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      const prop = (finding.target.props ?? []).find(
        (p) => p.name === "atf-implemented-requirement-uuid",
      );
      expect(prop).toBeDefined();
      expect(requirementUuids.has((prop as { value: string }).value)).toBe(true);
    }
  });

  test("observation uuids referenced by findings all exist", () => {
    const resultsDoc = triple.results["assessment-results"] as {
      results: {
        observations: { uuid: string }[];
        findings: { "related-observations"?: { "observation-uuid": string }[] }[];
      }[];
    };
    const result = resultsDoc.results[0];
    const observationUuids = new Set(result.observations.map((o) => o.uuid));
    for (const finding of result.findings) {
      for (const ref of finding["related-observations"] ?? []) {
        expect(observationUuids.has(ref["observation-uuid"])).toBe(true);
      }
    }
  });

  test("a fake secret cannot enter any of the three documents", () => {
    // 1. config_facts is boolean-only: a string (possible secret) is
    //    rejected at runtime even through a cast.
    expect(() =>
      buildOscalComponentDefinition({
        atf_version: "1.2.3-test",
        last_modified: TS,
        sources: sources(),
        config_facts: { "api-key": FAKE_SECRET } as unknown as Record<
          string,
          boolean
        >,
      }),
    ).toThrow(/must be a boolean/);
    // 2. The honest export of the same state contains no trace of it.
    for (const doc of Object.values(buildTriple())) {
      expect(JSON.stringify(doc)).not.toContain(FAKE_SECRET);
    }
  });
});
