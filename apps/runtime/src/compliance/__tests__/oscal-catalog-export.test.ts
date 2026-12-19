// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T07: the YAML → OSCAL catalog builder (`compliance/oscal/catalog.ts`)
 * must produce a document that (a) validates against the official vendored
 * OSCAL 1.2.3 catalog schema, (b) is byte-stable apart from the timestamp
 * (UUIDv5, ADR 0078 decision 5), and (c) carries every YAML field into the
 * OSCAL structure an auditor reads (props for posture checks/capabilities,
 * parts for duty/support/evidence/operator duties).
 *
 * The NIST AI RMF is NOT rebuilt here: it ships as a vendored official OSCAL
 * catalog (WS24-T05a), guarded by oscal-nist-ai-rmf-catalog.test.ts.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  buildOscalCatalog,
  ControlCatalogFileSchema,
  loadCatalogFile,
  OSCAL_VERSION,
  type ControlCatalogFile,
} from "../oscal/catalog.js";
import { atfOscalUuid, ATF_OSCAL_NAMESPACE } from "../oscal/uuid.js";

import {
  createJsonSchemaValidator,
  type JsonSchema,
} from "./json-schema-subset.js";

const SCHEMA_DIR = new URL("../../../schemas/oscal/", import.meta.url);
const CATALOG_PATH = new URL("../oscal/catalogs/eu-ai-act.yaml", import.meta.url);

const catalogSchema = JSON.parse(
  readFileSync(new URL("oscal_catalog_schema.json", SCHEMA_DIR), "utf8"),
) as JsonSchema;
const catalogValidator = createJsonSchemaValidator(catalogSchema, {});

const TS = "2026-12-19T10:00:00Z";

const source = loadCatalogFile(CATALOG_PATH);
const doc = buildOscalCatalog(source, TS);

interface OscalControl {
  id: string;
  class?: string;
  title: string;
  props?: { name: string; value: string }[];
  parts?: { name: string; prose?: string }[];
}

function controls(): OscalControl[] {
  return doc.catalog.controls as unknown as OscalControl[];
}

describe("OSCAL catalog export (WS24-T07)", () => {
  test("validates against the official OSCAL 1.2.3 catalog schema", () => {
    expect(catalogValidator.validate(doc)).toEqual([]);
  });

  test("metadata carries the file header and the pinned OSCAL version", () => {
    const { metadata } = doc.catalog;
    expect(metadata["oscal-version"]).toBe(OSCAL_VERSION);
    expect(metadata.title).toBe(source.title);
    expect(metadata.version).toBe(source.version);
    expect(metadata["last-modified"]).toBe(TS);
    // The YAML description has no OSCAL metadata field of its own; it goes
    // to remarks so the scope note ("orientation, not legal advice") ships.
    expect(metadata.remarks).toBe(source.description);
  });

  test("uuids are stable UUIDv5 under the ATF namespace", () => {
    const again = buildOscalCatalog(source, TS);
    expect(again).toEqual(doc);
    expect(doc.catalog.uuid).toBe(atfOscalUuid("atf:catalog:eu-ai-act"));
    // OSCAL UUIDDatatype: RFC 4122 version 4 or 5 only.
    expect(doc.catalog.uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // Namespace is a constant documented in uuid.ts (frozen export format).
    expect(ATF_OSCAL_NAMESPACE).toBe("0a8d7314-b53f-4ee5-a6b5-fca1fb44e6f4");
  });

  test("every YAML control becomes a control with mapped props and parts", () => {
    const out = controls();
    expect(out.length).toBe(source.controls.length);
    const byId = new Map(out.map((c) => [c.id, c]));
    for (const yamlControl of source.controls) {
      const c = byId.get(yamlControl.id);
      expect(c).toBeDefined();
      expect(c?.class).toBe("control");
      expect(c?.title).toBe(yamlControl.title);
      const props = c?.props ?? [];
      expect(props).toContainEqual({
        name: "atf-applies",
        value: yamlControl.applies,
      });
      for (const check of yamlControl.posture_checks) {
        expect(props).toContainEqual({ name: "atf-posture-check", value: check });
      }
      for (const slug of yamlControl.capabilities) {
        expect(props).toContainEqual({ name: "atf-capability", value: slug });
      }
      const parts = c?.parts ?? [];
      expect(parts).toContainEqual({ name: "objective", prose: yamlControl.duty });
      expect(parts).toContainEqual({
        name: "atf-operator-duties",
        prose: yamlControl.operator_duties,
      });
      expect(
        parts.filter((p) => p.name === "atf-evidence").length,
      ).toBe(yamlControl.evidence.length);
      if (yamlControl.atf_support.length === 0) {
        expect(parts.some((p) => p.name === "atf-support")).toBe(false);
      } else {
        expect(parts).toContainEqual({
          name: "atf-support",
          prose: yamlControl.atf_support,
        });
      }
    }
  });

  test("negative case: naive timestamp fails the official schema", () => {
    const naive = buildOscalCatalog(source, "2026-12-19T10:00:00");
    const issues = catalogValidator.validate(naive);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.some((i) => i.path.includes("last-modified"))).toBe(true);
  });

  test("negative case: unknown YAML keys are rejected by the loader schema", () => {
    const tampered = {
      ...source,
      controls: [{ ...source.controls[0], secret_sauce: "x" }],
    };
    expect(() => ControlCatalogFileSchema.parse(tampered)).toThrow();
  });

  test("negative case: a digit-leading control id fails TokenDatatype", () => {
    const tampered: ControlCatalogFile = {
      ...source,
      controls: [{ ...source.controls[0], id: "9bad" }, ...source.controls.slice(1)],
    };
    const bad = buildOscalCatalog(tampered, TS);
    expect(catalogValidator.validate(bad).length).toBeGreaterThan(0);
  });
});
