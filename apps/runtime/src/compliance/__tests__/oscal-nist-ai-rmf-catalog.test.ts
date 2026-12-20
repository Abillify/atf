// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T05a: the NIST AI RMF ships an official OSCAL catalog, so ATF vendors
 * it verbatim instead of retyping the framework (decision D-16). This test
 * keeps that vendoring honest: the bytes must match the pinned SHA-256 (so a
 * silent edit is caught), the document must validate against the official
 * OSCAL 1.2.3 catalog schema, and the group/control identifiers the ATF
 * mapping (WS24-T05b) points at must be present with the documented shape.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  createJsonSchemaValidator,
  type JsonSchema,
} from "./json-schema-subset.js";

const OSCAL_DIR = new URL("../../../schemas/oscal/", import.meta.url);
const CATALOG_FILE = "NIST_AI-RMF_v1_catalog.json";

// Pinned at vendoring time (see schemas/oscal/README.md). A change here means
// the upstream catalog moved and must be re-reviewed, not silently accepted.
const EXPECTED_SHA256 =
  "09de09ecd15f861c4ec05aa192872dc2faafc3bef41c4bc57e19247e84f92545";

function loadJson(file: string): JsonSchema {
  return JSON.parse(readFileSync(new URL(file, OSCAL_DIR), "utf8")) as JsonSchema;
}

const catalogSchema = loadJson("oscal_catalog_schema.json");
const catalogValidator = createJsonSchemaValidator(catalogSchema, {});

const rawBytes = readFileSync(new URL(CATALOG_FILE, OSCAL_DIR));
const catalogDoc = JSON.parse(rawBytes.toString("utf8")) as {
  catalog: {
    uuid: string;
    metadata: { "oscal-version": string; title: string };
    groups: { id: string; controls?: OSCALControl[] }[];
  };
};
const catalog = catalogDoc.catalog;

interface OSCALControl {
  id: string;
  controls?: OSCALControl[];
}

describe("vendored NIST AI RMF OSCAL catalog", () => {
  test("bytes match the pinned SHA-256", () => {
    const hash = createHash("sha256").update(rawBytes).digest("hex");
    expect(hash).toBe(EXPECTED_SHA256);
  });

  test("validates against the official OSCAL 1.2.3 catalog schema", () => {
    expect(catalogValidator.validate(catalogDoc)).toEqual([]);
  });

  test("carries the documented version and the four framework functions", () => {
    // NIST's own catalog content uses the "v"-prefixed form; the schema
    // accepts it and ATF's exporters emit the bare "1.2.3" (ADR 0078).
    expect(catalog.metadata["oscal-version"]).toBe("v1.2.3");
    const groupIds = catalog.groups.map((g) => g.id).sort();
    expect(groupIds).toEqual(["GOVERN", "MANAGE", "MAP", "MEASURE"]);
  });

  test("control ids are dotted subcontrols under their group", () => {
    // The ATF mapping (WS24-T05b) references ids like GOVERN_1.1; pin that the
    // vendored catalog actually uses this id scheme so the mapping resolves.
    // Subcontrols nest, so collect ids recursively.
    const ids = new Set<string>();
    const walk = (controls: OSCALControl[]): void => {
      for (const control of controls) {
        ids.add(control.id);
        walk(control.controls ?? []);
      }
    };
    for (const group of catalog.groups) walk(group.controls ?? []);
    for (const probe of ["GOVERN_1", "GOVERN_1.1", "MAP_2.3", "MEASURE_2.7", "MANAGE_4.1"]) {
      expect(ids.has(probe)).toBe(true);
    }
  });

  test("negative case: a tampered catalog fails the hash pin", () => {
    const tampered = new TextEncoder().encode(
      JSON.stringify({ catalog: { ...catalog, uuid: "0".repeat(8) } }),
    );
    const hash = createHash("sha256").update(tampered).digest("hex");
    expect(hash).not.toBe(EXPECTED_SHA256);
  });
});
