// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T09: the assessment-results builder (`compliance/oscal/
 * assessment-results.ts`) must produce a document that validates against
 * the official vendored OSCAL 1.2.3 assessment-results schema, stay
 * byte-stable apart from timestamps, and derive finding statuses by the
 * plan's rules: all assigned checks ok → satisfied; any fail (or a check
 * that did not run) → not-satisfied; no assignment → not-applicable with a
 * reason (ADR 0078 decision 4).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import type { PostureCheck, PostureReport, PostureStatus } from "../posture.js";
import { loadCatalogFile } from "../oscal/catalog.js";
import {
  frameworkSourceFromCatalog,
  frameworkSourceFromMappingFile,
  type OscalFrameworkSource,
} from "../oscal/component-definition.js";
import {
  buildOscalAssessmentResults,
  deriveFindingStatus,
  type AssessmentResultsInput,
  type OscalEvidenceSource,
} from "../oscal/assessment-results.js";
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

const arSchema = JSON.parse(
  readFileSync(
    new URL("oscal_assessment-results_schema.json", SCHEMA_DIR),
    "utf8",
  ),
) as JsonSchema;
const arValidator = createJsonSchemaValidator(arSchema, {});

const START = "2026-12-19T09:00:00Z";
const END = "2026-12-19T10:00:00Z";

/** Same fixture as the WS24-T08 test: TODO(human) → synthetic clause ids. */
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

/** Every posture check id the fixture sources assign. */
function assignedCheckIds(allSources: OscalFrameworkSource[]): string[] {
  const ids = new Set<string>();
  for (const source of allSources) {
    for (const req of source.requirements) {
      for (const id of req.posture_checks) ids.add(id);
    }
  }
  return [...ids].sort();
}

function reportWith(
  statuses: ReadonlyMap<string, PostureStatus>,
): PostureReport {
  const checks: PostureCheck[] = [...statuses.entries()].map(([id, status]) => ({
    id,
    area: "test",
    status,
    message: `check ${id} is ${status}`,
    weight: 1,
  }));
  const summary = {
    ok: checks.filter((c) => c.status === "ok").length,
    warn: checks.filter((c) => c.status === "warn").length,
    fail: checks.filter((c) => c.status === "fail").length,
  };
  return {
    generatedAt: END,
    operationalProfile: "production",
    preset: null,
    status: summary.fail > 0 ? "fail" : summary.warn > 0 ? "warn" : "ok",
    score: 100,
    summary,
    checks,
    productionGate: { fatal: [], warnings: [] },
  };
}

const EVIDENCE: OscalEvidenceSource[] = [
  {
    id: "ai-bom",
    href: "urn:sha256:0000000000000000000000000000000000000000000000000000000000000000",
    description: "AI-BOM of the running deployment, digest-pinned.",
  },
  {
    id: "audit-chain",
    href: "/admin/compliance/audit-report",
    description: "Audit log chain verification endpoint.",
  },
];

function baseInput(): AssessmentResultsInput {
  const src = sources();
  const statuses = new Map(assignedCheckIds(src).map((id) => [id, "ok" as const]));
  return {
    atf_version: "1.2.3-test",
    assessment_start: START,
    assessment_end: END,
    import_ap_href: "oscal/assessment-plan.json",
    sources: src,
    report: reportWith(statuses),
    evidence_sources: EVIDENCE,
    check_evidence: { evidence_key: ["ai-bom"], anchors: ["audit-chain"] },
  };
}

interface OscalResult {
  uuid: string;
  title: string;
  start: string;
  end: string;
  observations: Record<string, unknown>[];
  findings: Record<string, unknown>[];
  "reviewed-controls": {
    "control-selections": {
      "include-controls"?: { "control-id": string }[];
      "exclude-controls"?: { "control-id": string }[];
      remarks?: string;
    }[];
    remarks?: string;
  };
}

function resultOf(doc: Record<string, unknown>): OscalResult {
  const ar = doc["assessment-results"] as { results: OscalResult[] };
  expect(ar.results.length).toBe(1);
  return ar.results[0];
}

function findingFor(
  result: OscalResult,
  controlId: string,
): Record<string, unknown> {
  const found = (result.findings as Record<string, unknown>[]).find(
    (f) => (f.target as { "target-id": string })["target-id"] === controlId,
  );
  expect(found).toBeDefined();
  return found as Record<string, unknown>;
}

function targetStatus(finding: Record<string, unknown>): {
  state: string;
  reason: string;
  props: { name: string; value: string }[];
} {
  const target = finding.target as {
    status: { state: string; reason: string };
    props: { name: string; value: string }[];
  };
  return { state: target.status.state, reason: target.status.reason, props: target.props };
}

describe("OSCAL assessment-results export (WS24-T09)", () => {
  const doc = buildOscalAssessmentResults(baseInput());

  test("validates against the official OSCAL 1.2.3 assessment-results schema", () => {
    expect(arValidator.validate(doc)).toEqual([]);
  });

  test("is deterministic apart from the timestamps", () => {
    const moved = buildOscalAssessmentResults({
      ...baseInput(),
      assessment_start: "2026-12-20T09:00:00Z",
      assessment_end: "2026-12-20T10:00:00Z",
    });
    const r1 = resultOf(doc);
    const r2 = resultOf(moved);
    expect(r2.start).toBe("2026-12-20T09:00:00Z");
    const normalized: OscalResult = {
      ...r2,
      start: START,
      end: END,
      observations: r2.observations.map((o) => ({
        ...o,
        collected: END,
      })),
    };
    expect(normalized).toEqual(r1);
  });

  test("carries one observation per posture check with status props", () => {
    const result = resultOf(doc);
    expect(result.observations.length).toBe(baseInput().report.checks.length);
    const observation = result.observations.find(
      (o) => (o.props as { name: string; value: string }[])[0].value === "evidence_key",
    );
    expect(observation).toBeDefined();
    const props = (observation as Record<string, unknown>).props as {
      name: string;
      value: string;
    }[];
    expect(props).toContainEqual({ name: "atf-posture-check", value: "evidence_key" });
    expect(props).toContainEqual({ name: "atf-status", value: "ok" });
    expect((observation as Record<string, unknown>)["relevant-evidence"]).toEqual([
      { href: EVIDENCE[0].href, description: EVIDENCE[0].description },
    ]);
  });

  test("reviewed-controls include the assessed controls of every source", () => {
    const result = resultOf(doc);
    const selections = result["reviewed-controls"]["control-selections"];
    expect(selections.length).toBe(2);
    const included = selections.flatMap((s) =>
      (s["include-controls"] ?? []).map((c) => c["control-id"]),
    );
    expect(included).toContain("eu-ai-act-art-12");
    expect(included).toContain("clause-2");
  });

  test("all-ok checks satisfy the control, reason pass", () => {
    const finding = findingFor(resultOf(doc), "eu-ai-act-art-12");
    const target = targetStatus(finding);
    expect(target.state).toBe("satisfied");
    expect(target.reason).toBe("pass");
    expect(target.props).toContainEqual({
      name: "atf-finding-status",
      value: "satisfied",
    });
  });

  test("a failing check makes the finding not-satisfied, reason fail", () => {
    const src = sources();
    const statuses = new Map<string, PostureStatus>(
      assignedCheckIds(src).map((id) => [id, "ok" as PostureStatus]),
    );
    statuses.set("evidence_key", "fail");
    const failed = buildOscalAssessmentResults({
      ...baseInput(),
      sources: src,
      report: reportWith(statuses),
    });
    const finding = findingFor(resultOf(failed), "eu-ai-act-art-12");
    const target = targetStatus(finding);
    expect(target.state).toBe("not-satisfied");
    expect(target.reason).toBe("fail");
    expect(finding.remarks).toContain("evidence_key");
  });

  test("a control without assigned checks gets no finding and is listed as excluded", () => {
    const unassessed = sources()
      .flatMap((s) => s.requirements)
      .filter((r) => r.posture_checks.length === 0)
      .map((r) => r.control_id);
    expect(unassessed.length).toBeGreaterThan(0);
    const result = resultOf(doc);
    const withFinding = result.findings.map(
      (f) => (f.target as { "target-id": string })["target-id"],
    );
    const selections = result["reviewed-controls"]["control-selections"];
    const included = selections.flatMap((s) => s["include-controls"] ?? []);
    const excluded = selections.flatMap((s) => s["exclude-controls"] ?? []);
    for (const id of unassessed) {
      expect(withFinding).not.toContain(id);
      expect(included).not.toContainEqual({ "control-id": id });
      expect(excluded).toContainEqual({ "control-id": id });
    }
    expect(included.length).toBe(withFinding.length);
    for (const selection of selections) {
      if (selection["exclude-controls"] === undefined) continue;
      expect(selection.remarks).toContain("not assessed");
    }
  });

  test("a framework without any assigned check claims nothing and stays schema-valid", () => {
    const bare = buildOscalAssessmentResults({
      ...baseInput(),
      sources: sources().map((s) => ({
        ...s,
        requirements: s.requirements.map((r) => ({ ...r, posture_checks: [] })),
      })),
      report: reportWith(new Map()),
      check_evidence: {},
    });
    expect(arValidator.validate(bare)).toEqual([]);
    expect(resultOf(bare).findings).toBeUndefined();
    expect(JSON.stringify(bare)).not.toContain('"satisfied"');
  });

  test("one framework without assigned checks is named as not assessed", () => {
    const [first, second] = sources();
    const mixed = buildOscalAssessmentResults({
      ...baseInput(),
      sources: [
        first,
        {
          ...second,
          requirements: second.requirements.map((r) => ({ ...r, posture_checks: [] })),
        },
      ],
    });
    expect(arValidator.validate(mixed)).toEqual([]);
    const reviewed = resultOf(mixed)["reviewed-controls"];
    expect(reviewed["control-selections"].length).toBe(1);
    expect(reviewed.remarks).toContain(second.title);
  });

  test("a warn counts against the control (fail-closed), reason other", () => {
    const src = sources();
    const statuses = new Map<string, PostureStatus>(
      assignedCheckIds(src).map((id) => [id, "ok" as PostureStatus]),
    );
    statuses.set("egress", "warn");
    const warned = buildOscalAssessmentResults({
      ...baseInput(),
      sources: src,
      report: reportWith(statuses),
    });
    const controlsWithEgress = src
      .flatMap((s) => s.requirements)
      .filter((r) => r.posture_checks.includes("egress"));
    expect(controlsWithEgress.length).toBeGreaterThan(0);
    for (const req of controlsWithEgress) {
      const target = targetStatus(findingFor(resultOf(warned), req.control_id));
      expect(target.state).toBe("not-satisfied");
      expect(target.reason).toBe("other");
    }
  });

  test("an assigned check that did not run fails the control without dangling refs", () => {
    const src = sources();
    const statuses = new Map<string, PostureStatus>(
      assignedCheckIds(src).map((id) => [id, "ok" as PostureStatus]),
    );
    statuses.delete("evidence_key");
    const partial = buildOscalAssessmentResults({
      ...baseInput(),
      sources: src,
      report: reportWith(statuses),
    });
    const result = resultOf(partial);
    const finding = findingFor(result, "eu-ai-act-art-12");
    const target = targetStatus(finding);
    expect(target.state).toBe("not-satisfied");
    expect(target.reason).toBe("other");
    // No observation-uuid may reference an observation that is not there.
    const observationUuids = new Set(
      result.observations.map((o) => o.uuid as string),
    );
    const related = (finding["related-observations"] ?? []) as {
      "observation-uuid": string;
    }[];
    for (const ref of related) {
      expect(observationUuids.has(ref["observation-uuid"])).toBe(true);
    }
    expect(related).not.toContainEqual({
      "observation-uuid": atfOscalUuid("atf:observation:evidence_key"),
    });
  });

  test("negative case: unknown evidence id in check_evidence is rejected", () => {
    expect(() =>
      buildOscalAssessmentResults({
        ...baseInput(),
        check_evidence: { evidence_key: ["does-not-exist"] },
      }),
    ).toThrow(/unknown evidence source/);
  });

  test("deriveFindingStatus: empty assignment is not-applicable with reason", () => {
    const checksById = new Map<string, PostureCheck>();
    const derived = deriveFindingStatus("ctrl-x", [], checksById);
    expect(derived.status).toBe("not-applicable");
    expect(derived.remarks).toContain("ctrl-x");
  });
});
