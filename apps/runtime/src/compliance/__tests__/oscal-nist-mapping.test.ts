// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T12: the shipped NIST AI RMF mapping file must load through the
 * dedicated `nist-mapping.ts` schema (it deliberately does NOT fit the
 * strict customer `FrameworkMappingFileSchema`), normalise into an
 * `OscalFrameworkSource` the component-definition builder accepts, and keep
 * the two honesty invariants (supported cites a mechanism, not-applicable
 * cites none) enforced at load time — the export must fail loudly rather
 * than emit a source the drift test would reject (ADR 0078).
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  frameworkSourceFromNistMappingFile,
  loadNistMappingFile,
  NistMappingFileSchema,
} from "../oscal/nist-mapping.js";
import { buildOscalComponentDefinition } from "../oscal/component-definition.js";

const NIST_PATH = new URL("../oscal/catalogs/nist-ai-rmf.yaml", import.meta.url);

describe("NIST AI RMF mapping loader (WS24-T12)", () => {
  const file = loadNistMappingFile(NIST_PATH);

  test("the shipped file loads and normalises into a framework source", () => {
    expect(file.framework).toBe("nist-ai-rmf");
    expect(file.mappings.length).toBeGreaterThan(0);
    const source = frameworkSourceFromNistMappingFile(file);
    expect(source.framework).toBe("nist-ai-rmf");
    expect(source.requirements.length).toBe(file.mappings.length);
    // Normalisation contract: id → control_id, rationale → description.
    const first = file.mappings[0];
    const firstReq = source.requirements[0];
    expect(firstReq.control_id).toBe(first.id);
    expect(firstReq.description).toBe(first.rationale);
    expect(firstReq.status).toBe(first.status);
  });

  test("the normalised source feeds the component-definition builder", () => {
    const doc = buildOscalComponentDefinition({
      atf_version: "0-test",
      last_modified: "2026-12-20T00:00:00Z",
      sources: [frameworkSourceFromNistMappingFile(file)],
      config_facts: {},
    });
    const components = (doc["component-definition"] as {
      components: { "control-implementations": { source: string }[] }[];
    }).components;
    expect(components[0]["control-implementations"][0].source).toBe(
      "nist-ai-rmf",
    );
  });

  test("supported without any citation is rejected", () => {
    const bad = {
      framework: "x",
      title: "t",
      version: "1",
      source: "s",
      catalog: "c.json",
      catalog_sha256: "0".repeat(64),
      description: "d",
      mappings: [
        { id: "A_1.1", status: "supported", rationale: "r" },
      ],
    };
    expect(NistMappingFileSchema.safeParse(bad).success).toBe(false);
  });

  test("not-applicable with a citation is rejected", () => {
    const bad = {
      framework: "x",
      title: "t",
      version: "1",
      source: "s",
      catalog: "c.json",
      catalog_sha256: "0".repeat(64),
      description: "d",
      mappings: [
        {
          id: "A_1.1",
          status: "not-applicable",
          rationale: "r",
          posture_checks: ["egress"],
        },
      ],
    };
    expect(NistMappingFileSchema.safeParse(bad).success).toBe(false);
  });

  test("duplicate ids are rejected", () => {
    const bad = {
      framework: "x",
      title: "t",
      version: "1",
      source: "s",
      catalog: "c.json",
      catalog_sha256: "0".repeat(64),
      description: "d",
      mappings: [
        { id: "A_1.1", status: "not-applicable", rationale: "r" },
        { id: "A_1.1", status: "not-applicable", rationale: "r2" },
      ],
    };
    expect(NistMappingFileSchema.safeParse(bad).success).toBe(false);
  });

  test("the customer vocabulary (partial) is NOT accepted here", () => {
    // The NIST file's vocabulary is supported/not-applicable only; the
    // customer schema's "partial" must not sneak in through this loader.
    const bad = {
      framework: "x",
      title: "t",
      version: "1",
      source: "s",
      catalog: "c.json",
      catalog_sha256: "0".repeat(64),
      description: "d",
      mappings: [
        { id: "A_1.1", status: "partial", rationale: "r", capabilities: ["c"] },
      ],
    };
    expect(NistMappingFileSchema.safeParse(bad).success).toBe(false);
  });

  test("loadNistMappingFile reads a file path and fails on a broken file", () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-nist-map-"));
    try {
      const good = join(dir, "m.yaml");
      writeFileSync(
        good,
        [
          "framework: x",
          "title: t",
          'version: "1"',
          "source: s",
          "catalog: c.json",
          `catalog_sha256: "${"0".repeat(64)}"`,
          "description: d",
          "mappings:",
          "  - id: A_1.1",
          "    status: not-applicable",
          "    rationale: r",
        ].join("\n"),
      );
      expect(loadNistMappingFile(good).mappings.length).toBe(1);
      const broken = join(dir, "broken.yaml");
      writeFileSync(broken, "framework: x\n");
      expect(() => loadNistMappingFile(broken)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
