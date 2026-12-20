// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T02: prove the local draft-07 subset validator
 * (`./json-schema-subset.ts`) is sufficient for the vendored OSCAL 1.2.3
 * schemas — without adding a JSON Schema dependency — and pin the required
 * fields / datatype rules the WS-24 exporters must satisfy.
 *
 * Keyword inventory (WS24-T02), derived from a full walk of the three vendored
 * documents in `apps/runtime/schemas/oscal/`:
 *
 *   $ref (local pointer only — each model is self-contained), type (single
 *   string), properties, required, additionalProperties (boolean), items
 *   (schema; no tuples), enum, anyOf, allOf, minItems, minimum, pattern,
 *   format.
 *
 * Every one of those keywords was already implemented for the CycloneDX set.
 * The only gap was two `format` values OSCAL uses that CycloneDX does not:
 * `email` and `uri-reference`. Both are accepted leniently (see the validator
 * header): OSCAL pairs them with its own `pattern` keyword
 * (`EmailAddressDatatype` = `^.+@.+$`; `URIReferenceDatatype` is any RFC 3986
 * §4.1 reference, which `pattern` already enforces), so the `format` keyword
 * adds no assertion our exports rely on. No keyword logic was added — only the
 * two format cases — and no dependency was introduced.
 *
 * Datatype rules pinned below (from the schema `definitions`):
 * - `UUIDDatatype`: RFC 4122 version 4 or 5 only (`[45]` in the third group),
 *   so the stable UUIDv5 derivation planned in ADR 0078 is schema-valid.
 * - `DateTimeWithTimezoneDatatype`: ISO 8601 with a timezone offset; a naive
 *   timestamp fails.
 * - `TokenDatatype`: `^(\p{L}|_)(\p{L}|\p{N}|[.\-_])*$` — a control id or
 *   target id may not start with a digit.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  createJsonSchemaValidator,
  type JsonSchema,
} from "./json-schema-subset.js";

const SCHEMA_DIR = new URL("../../../schemas/oscal/", import.meta.url);

function loadSchema(file: string): JsonSchema {
  return JSON.parse(readFileSync(new URL(file, SCHEMA_DIR), "utf8")) as JsonSchema;
}

const catalogSchema = loadSchema("oscal_catalog_schema.json");
const componentSchema = loadSchema("oscal_component_schema.json");
const assessmentResultsSchema = loadSchema("oscal_assessment-results_schema.json");

// Each OSCAL model is self-contained (no cross-document $ref), so the library
// map stays empty — unlike the CycloneDX set.
const catalogValidator = createJsonSchemaValidator(catalogSchema, {});
const componentValidator = createJsonSchemaValidator(componentSchema, {});
const assessmentValidator = createJsonSchemaValidator(assessmentResultsSchema, {});

const TS = "2026-12-19T10:00:00Z";
// Fresh object per call so negative tests can mutate without leaking state.
function meta(): Record<string, unknown> {
  return {
    title: "ATF compliance export",
    "last-modified": TS,
    version: "1.0.0",
    "oscal-version": "1.2.3",
  };
}

/** Deterministic UUIDv5 (RFC 4122) so exports stay comparable across runs. */
function uuidv5(name: string, namespace: string): string {
  const nsBytes = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const hash = createHash("sha1").update(nsBytes).update(name, "utf8").digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // variant 10
  const h = hash.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const NS = "6ba7b810-9dad-41d9-80b4-00c04fd430c8"; // RFC 4122 namespace (DNS)
const DOC_UUID = uuidv5("atf:catalog", NS);

function minimalCatalog(): JsonSchema {
  return {
    catalog: {
      uuid: DOC_UUID,
      metadata: meta(),
      controls: [
        {
          id: "eu-ai-act-art-12",
          title: "Record keeping",
          props: [{ name: "atf-posture", value: "receipts" }],
        },
      ],
    },
  };
}

function minimalComponentDefinition(): JsonSchema {
  return {
    "component-definition": {
      uuid: uuidv5("atf:component-definition", NS),
      metadata: meta(),
      components: [
        {
          uuid: uuidv5("atf:runtime", NS),
          type: "software",
          title: "ATF Runtime",
          description: "The ATF runtime component.",
          "control-implementations": [
            {
              uuid: uuidv5("atf:impl:eu-ai-act", NS),
              source: "eu-ai-act",
              description: "ATF implements the EU AI Act catalogue.",
              "implemented-requirements": [
                {
                  uuid: uuidv5("atf:req:eu-ai-act-art-12", NS),
                  "control-id": "eu-ai-act-art-12",
                  description: "Satisfied by the receipts posture check.",
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

function minimalAssessmentResults(): JsonSchema {
  return {
    "assessment-results": {
      uuid: uuidv5("atf:assessment-results", NS),
      metadata: meta(),
      "import-ap": { href: "atf-assessment-plan.json" },
      results: [
        {
          uuid: uuidv5("atf:result:latest", NS),
          title: "Latest posture evaluation",
          description: "Recomputed from the runtime posture report.",
          start: TS,
          "reviewed-controls": {
            "control-selections": [{ "include-all": {} }],
          },
          observations: [
            {
              uuid: uuidv5("atf:obs:receipts", NS),
              description: "receipts posture check reported ok",
              methods: ["EXAMINE"],
              collected: TS,
            },
          ],
          findings: [
            {
              uuid: uuidv5("atf:finding:eu-ai-act-art-12", NS),
              title: "Record keeping satisfied",
              description: "All mapped posture checks passed.",
              target: {
                type: "statement-id",
                "target-id": "eu-ai-act-art-12",
                status: { state: "satisfied" },
              },
            },
          ],
        },
      ],
    },
  };
}

describe("OSCAL 1.2.3 official schemas validate through the subset validator", () => {
  test("minimal catalog is valid", () => {
    expect(catalogValidator.validate(minimalCatalog())).toEqual([]);
  });

  test("minimal component-definition is valid", () => {
    expect(componentValidator.validate(minimalComponentDefinition())).toEqual([]);
  });

  test("minimal assessment-results is valid", () => {
    expect(assessmentValidator.validate(minimalAssessmentResults())).toEqual([]);
  });

  test("UUIDv5 derivation is accepted by UUIDDatatype (stable exports, ADR 0078)", () => {
    // A v5 UUID must satisfy the [45] version rule the schema enforces.
    expect(uuidv5("atf:catalog", NS)).toMatch(/^[0-9a-f-]{36}$/);
    expect(uuidv5("atf:catalog", NS)[14]).toBe("5");
    // Deterministic: same inputs → same UUID, so two exports compare equal.
    expect(uuidv5("atf:catalog", NS)).toBe(uuidv5("atf:catalog", NS));
    // A random v4 also passes; a v1 does not.
    const base = minimalCatalog().catalog as Record<string, unknown>;
    const bad = { catalog: { ...base, uuid: "6ba7b810-9dad-11d9-80b4-00c04fd430c8" } };
    const issues = catalogValidator.validate(bad);
    expect(issues.some((i) => i.path.endsWith(".uuid"))).toBe(true);
  });

  test("missing required metadata field is rejected", () => {
    const doc = minimalCatalog();
    delete (doc.catalog as { metadata: Record<string, unknown> }).metadata.version;
    const issues = catalogValidator.validate(doc);
    expect(issues.some((i) => i.message.includes('missing required property "version"'))).toBe(true);
  });

  test("naive timestamp (no timezone) is rejected by DateTimeWithTimezoneDatatype", () => {
    const doc = minimalCatalog();
    (doc.catalog as { metadata: Record<string, unknown> }).metadata["last-modified"] =
      "2026-12-19T10:00:00";
    const issues = catalogValidator.validate(doc);
    expect(issues.some((i) => i.path.includes("last-modified"))).toBe(true);
  });

  test("control id starting with a digit is rejected by TokenDatatype", () => {
    const doc = minimalCatalog();
    const controls = (doc.catalog as { controls: Array<{ id: string }> }).controls;
    controls[0].id = "12-art";
    const issues = catalogValidator.validate(doc);
    expect(issues.some((i) => i.path.endsWith(".id"))).toBe(true);
  });

  test("additionalProperties:false rejects unknown keys", () => {
    const doc = minimalComponentDefinition();
    const cd = doc["component-definition"] as { components: Array<Record<string, unknown>> };
    cd.components[0].unexpected = true;
    const issues = componentValidator.validate(doc);
    expect(issues.some((i) => i.message.includes('additional property "unexpected"'))).toBe(true);
  });

  test("email format is accepted leniently (OSCAL pairs it with a pattern)", () => {
    // OSCAL's EmailAddressDatatype = format:email + pattern ^.+@.+$ . The
    // subset validator ignores the format keyword but still enforces the
    // pattern, so a valid address passes and a bare token without "@" fails
    // on the pattern — never on the (ignored) format keyword.
    const doc = minimalCatalog();
    const md = (doc.catalog as { metadata: Record<string, unknown> }).metadata;
    md.parties = [
      {
        uuid: uuidv5("atf:party:auditor", NS),
        type: "organization",
        name: "Auditor",
        "email-addresses": ["auditor@example.test"],
      },
    ];
    expect(catalogValidator.validate(doc)).toEqual([]);

    const bad = minimalCatalog();
    const badMd = (bad.catalog as { metadata: Record<string, unknown> }).metadata;
    badMd.parties = [
      {
        uuid: uuidv5("atf:party:auditor", NS),
        type: "organization",
        name: "Auditor",
        "email-addresses": ["not-an-address"],
      },
    ];
    const issues = catalogValidator.validate(bad);
    // The party is modeled as an anyOf; the failing pattern bubbles up as an
    // anyOf mismatch on the party itself, proving the pattern (not the
    // ignored format keyword) is what rejects the bad address.
    expect(issues.some((i) => i.path.includes("parties"))).toBe(true);
  });
});
