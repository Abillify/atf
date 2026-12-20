// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Guards the EU AI Act control catalog (WS24-T04, ADR 0078): the YAML is the
 * data source for the OSCAL catalog export, so a dangling reference would
 * silently produce an export an auditor cannot follow. Every posture_checks
 * id must exist in POSTURE_CHECK_WEIGHTS and every capabilities slug must
 * match a heading in docs/CAPABILITIES.md.
 */

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { POSTURE_CHECK_WEIGHTS } from "../posture.js";

interface CatalogControl {
  id: string;
  title: string;
  applies: string;
  duty: string;
  atf_support: string;
  posture_checks: string[];
  capabilities: string[];
  evidence: string[];
  operator_duties: string;
}

interface CatalogFile {
  framework: string;
  title: string;
  version: string;
  source: string;
  description: string;
  controls: CatalogControl[];
}

const CATALOG_PATH = new URL("../oscal/catalogs/eu-ai-act.yaml", import.meta.url);
// Repo root: apps/runtime/src/compliance/__tests__ -> ../../../../..
const CAPABILITIES_PATH = new URL(
  "../../../../../docs/CAPABILITIES.md",
  import.meta.url,
);

function loadCatalog(): CatalogFile {
  return parse(readFileSync(CATALOG_PATH, "utf8")) as CatalogFile;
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

describe("eu-ai-act OSCAL catalog source", () => {
  const catalog = loadCatalog();

  it("has the expected shape and unique control ids", () => {
    expect(catalog.framework).toBe("eu-ai-act");
    expect(catalog.controls.length).toBeGreaterThan(0);
    const ids = catalog.controls.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const control of catalog.controls) {
      // OSCAL TokenDatatype: ids may not start with a digit.
      expect(control.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(control.title.length).toBeGreaterThan(0);
      expect(control.duty.length).toBeGreaterThan(0);
      expect(["high-risk", "always"]).toContain(control.applies);
      expect(control.operator_duties.length).toBeGreaterThan(0);
    }
  });

  it("references only posture checks that exist", () => {
    const dangling = catalog.controls.flatMap((c) =>
      c.posture_checks
        .filter((id) => !(id in POSTURE_CHECK_WEIGHTS))
        .map((id) => `${c.id} -> ${id}`),
    );
    expect(dangling).toEqual([]);
  });

  it("references only capability anchors that exist", () => {
    const anchors = capabilityAnchors();
    const dangling = catalog.controls.flatMap((c) =>
      c.capabilities
        .filter((slug) => !anchors.has(slug))
        .map((slug) => `${c.id} -> ${slug}`),
    );
    expect(dangling).toEqual([]);
  });

  it("negative case: unknown references are detected", () => {
    const anchors = capabilityAnchors();
    expect("evidence_key" in POSTURE_CHECK_WEIGHTS).toBe(true);
    expect("not_a_posture_check" in POSTURE_CHECK_WEIGHTS).toBe(false);
    expect(anchors.has("compliance-and-evidence")).toBe(true);
    expect(anchors.has("not-a-capability-section")).toBe(false);
  });

  it("covers the articles the mapping table in docs/EU-AI-ACT.md lists", () => {
    const covered = new Set(catalog.controls.map((c) => c.id));
    for (const art of [4, 9, 10, 12, 13, 14, 15, 25, 26, 27, 50, 72, 73, 86]) {
      expect(covered.has(`eu-ai-act-art-${art}`)).toBe(true);
    }
  });
});
