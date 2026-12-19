// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Guards the NIST AI RMF -> ATF control mapping (WS24-T05b, ADR 0078): the
 * YAML must cover exactly the subcategories of the vendored official OSCAL
 * catalog (no gaps, no invented ids), and every reference it makes must
 * resolve — posture ids in POSTURE_CHECK_WEIGHTS, capability slugs in
 * docs/CAPABILITIES.md. A dangling reference would silently produce an OSCAL
 * export an auditor cannot follow. The supported/not-applicable judgement
 * itself is a human call (PRUEFUNG-ARTUR); this test only guards structure.
 */

import { describe, it, expect } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { POSTURE_CHECK_WEIGHTS } from "../posture.js";

interface RmfMapping {
  id: string;
  status: string;
  rationale: string;
  posture_checks?: string[];
  capabilities?: string[];
  evidence?: string[];
}

interface RmfMappingFile {
  framework: string;
  title: string;
  version: string;
  catalog: string;
  catalog_sha256: string;
  mappings: RmfMapping[];
}

const MAPPING_PATH = new URL("../oscal/catalogs/nist-ai-rmf.yaml", import.meta.url);
const CAPABILITIES_PATH = new URL(
  "../../../../../docs/CAPABILITIES.md",
  import.meta.url,
);

function loadMapping(): RmfMappingFile {
  return parse(readFileSync(MAPPING_PATH, "utf8")) as RmfMappingFile;
}

/** Leaf (subcategory) ids of the vendored catalog: groups -> controls -> controls. */
function catalogSubcontrolIds(): Set<string> {
  // The `catalog` field in the YAML is relative to the YAML file itself.
  const catalogPath = new URL(loadMapping().catalog, MAPPING_PATH);
  const doc = JSON.parse(readFileSync(catalogPath, "utf8")) as {
    catalog: {
      groups?: Array<{
        controls?: Array<{ id: string; controls?: Array<{ id: string }> }>;
      }>;
    };
  };
  const ids = new Set<string>();
  for (const group of doc.catalog.groups ?? []) {
    for (const control of group.controls ?? []) {
      for (const sub of control.controls ?? []) ids.add(sub.id);
    }
  }
  return ids;
}

/** GitHub-style anchor slug of a Markdown heading text. */
function headingSlug(heading: string): string {
  return heading
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-");
}

function capabilityAnchors(): Set<string> {
  const md = readFileSync(CAPABILITIES_PATH, "utf8");
  const anchors = new Set<string>();
  for (const match of md.matchAll(/^#{2,3} (.+)$/gm)) {
    anchors.add(headingSlug(match[1]));
  }
  return anchors;
}

describe("nist-ai-rmf ATF mapping source", () => {
  const mapping = loadMapping();

  it("has the expected shape and unique mapping ids", () => {
    expect(mapping.framework).toBe("nist-ai-rmf");
    expect(mapping.mappings.length).toBeGreaterThan(0);
    const ids = mapping.mappings.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of mapping.mappings) {
      expect(m.id).toMatch(/^(GOVERN|MANAGE|MAP|MEASURE)_[1-9]\.[0-9]+$/);
      expect(["supported", "not-applicable"]).toContain(m.status);
      expect(m.rationale.length).toBeGreaterThan(0);
    }
  });

  it("covers exactly the subcategories of the vendored catalog", () => {
    const catalogIds = catalogSubcontrolIds();
    expect(catalogIds.size).toBe(72);
    const mapped = new Set(mapping.mappings.map((m) => m.id));
    const missing = [...catalogIds].filter((id) => !mapped.has(id));
    const invented = [...mapped].filter((id) => !catalogIds.has(id));
    expect({ missing, invented }).toEqual({ missing: [], invented: [] });
  });

  it("supported mappings cite at least one mechanism; not-applicable cite none", () => {
    for (const m of mapping.mappings) {
      const cited =
        (m.posture_checks?.length ?? 0) +
        (m.capabilities?.length ?? 0) +
        (m.evidence?.length ?? 0);
      if (m.status === "supported") {
        expect(cited, m.id).toBeGreaterThan(0);
      } else {
        // not-applicable must not smuggle in references that would imply support
        expect(cited, m.id).toBe(0);
        expect(m.rationale.toLowerCase()).toContain("outside the software");
      }
    }
  });

  it("references only posture checks that exist", () => {
    const dangling = mapping.mappings.flatMap((m) =>
      (m.posture_checks ?? [])
        .filter((id) => !(id in POSTURE_CHECK_WEIGHTS))
        .map((id) => `${m.id} -> ${id}`),
    );
    expect(dangling).toEqual([]);
  });

  it("references only capability anchors that exist", () => {
    const anchors = capabilityAnchors();
    const dangling = mapping.mappings.flatMap((m) =>
      (m.capabilities ?? [])
        .filter((slug) => !anchors.has(slug))
        .map((slug) => `${m.id} -> ${slug}`),
    );
    expect(dangling).toEqual([]);
  });

  it("pins the vendored catalog by SHA-256", () => {
    const catalogPath = new URL(mapping.catalog, MAPPING_PATH);
    const hash = createHash("sha256")
      .update(readFileSync(catalogPath))
      .digest("hex");
    expect(mapping.catalog_sha256).toBe(hash);
  });

  it("negative case: unknown references are detected", () => {
    const anchors = capabilityAnchors();
    expect("evidence_key" in POSTURE_CHECK_WEIGHTS).toBe(true);
    expect("not_a_posture_check" in POSTURE_CHECK_WEIGHTS).toBe(false);
    expect(anchors.has("compliance-and-evidence")).toBe(true);
    expect(anchors.has("not-a-capability-section")).toBe(false);
    const catalogIds = catalogSubcontrolIds();
    expect(catalogIds.has("GOVERN_1.1")).toBe(true);
    expect(catalogIds.has("GOVERN_99.9")).toBe(false);
  });
});
