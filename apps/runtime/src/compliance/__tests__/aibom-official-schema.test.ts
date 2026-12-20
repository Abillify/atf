// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * validate the generated flow AI-BOM against the *official*
 * CycloneDX 1.6 JSON Schema — not our zod mirror.
 *
 * Provenance of the vendored schemas (`apps/runtime/schemas/`):
 * - `bom-1.6.schema.json`, `jsf-0.82.schema.json`, `spdx.schema.json` are the
 *   published CycloneDX 1.6 artifacts, taken verbatim from the CycloneDX
 *   specification repository (github.com/CycloneDX/specification, master).
 *   The bom schema is byte-identical in meaning to the artifact served at
 *   https://www.cyclonedx.org/schema/bom-1.6.schema.json (sha256 of the
 *   minified www copy:
 *   1ebcb88a2c845ecb6ff7bee7aeabdff9422cb0347f3d6875b241bd444b7e098f,
 *   verified equal via parsed-JSON comparison).
 * - License: the schemas themselves are published "under the terms of the
 *   Apache License 2.0" (their own $comment); they are validation fixtures,
 *   not linked code, and are kept unmodified so upstream stays diffable.
 *
 * Validation runs through the local draft-07 subset validator
 * (`./json-schema-subset.ts`) instead of adding a dependency; its keyword
 * coverage was derived from a full inventory of these three documents.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

import type { FlowDefinition } from "../../types/flow.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import { parseEvidencePqSigningKey } from "../../observability/evidence-key-pq.js";
import { computeFlowDigest } from "../../graph/flow-revision.js";
import {
  AIBOM_PQ_ALGORITHM,
  aibomSerialNumberFromDigest,
  buildFlowAibom,
  signFlowAibom,
} from "../aibom.js";
import {
  createJsonSchemaValidator,
  type JsonSchema,
  type SchemaIssue,
} from "./json-schema-subset.js";

const SCHEMA_DIR = new URL("../../../schemas/", import.meta.url);

function loadSchema(file: string): JsonSchema {
  return JSON.parse(readFileSync(new URL(file, SCHEMA_DIR), "utf8")) as JsonSchema;
}

const bomSchema = loadSchema("bom-1.6.schema.json");
const jsfSchema = loadSchema("jsf-0.82.schema.json");
const spdxSchema = loadSchema("spdx.schema.json");

const validator = createJsonSchemaValidator(bomSchema, {
  "http://cyclonedx.org/schema/jsf-0.82.schema.json": jsfSchema,
  "http://cyclonedx.org/schema/spdx.schema.json": spdxSchema,
});

const SEED_B64 = Buffer.from(randomBytes(32)).toString("base64");
// Fixed ML-DSA-65 seed (bytes 200-i), matching the PQ fixtures elsewhere.
const PQ_SEED_B64 = Buffer.from(
  Array.from({ length: 32 }, (_, i) => 200 - i),
).toString("base64");
const signingKey = parseEvidenceSigningKey(SEED_B64);
if (!signingKey) throw new Error("test seed key must parse");
const TS = "2026-12-14T10:00:00.000Z";

/** A flow exercising every AI-BOM component family at once. */
function richFlow(): FlowDefinition {
  return {
    id: "claims-flow",
    name: "Claims",
    description: "Answers claims questions",
    // WS21-T08: the flow extends a template, so the AI-BOM carries a template
    // component (loader bookkeeping key, excluded from the flow digest).
    metadata: {
      version: "3.1",
      $templateProvenance: {
        id: "research-assistant",
        version: "1.2.0",
        sha256: "c".repeat(64),
      },
    },
    dataClasses: ["personal"],
    nodes: [
      {
        id: "answer",
        type: "llm",
        llm: { provider: "openai", model: "gpt-4o-mini" },
        systemPrompt: "You answer claims questions.",
        tools: ["vectorsearch/search"],
        overrides: [{ whenClass: "ESCALATE", systemPrompt: "Escalate politely." }],
      },
      {
        id: "retrieve",
        type: "retrieval",
        config: { collection: "case-docs", topK: 6 },
      },
      {
        id: "local-classify",
        type: "classifier",
        llm: { provider: "ollama", model: "llama3.1" },
      },
    ],
    edges: [],
  };
}

function richAibom(): Record<string, unknown> {
  const flow = richFlow();
  return buildFlowAibom({
    flow,
    timestamp: TS,
    serialNumber: aibomSerialNumberFromDigest(computeFlowDigest(flow)),
    promptPaths: { answer: "prompts/answer.md" },
    embedding: { model: "bge-m3", dimension: 1024 },
    policies: {
      toolAuthz: "a".repeat(64),
      compliance: null,
      guardrails: { maxInputChars: 20000 },
      approverRules: { rules: [] },
    },
    release: { receiptId: "rcpt-0001", benchDigest: `sha256:${"b".repeat(64)}` },
  });
}

function expectValid(doc: unknown): void {
  const issues = validator.validate(doc);
  if (issues.length > 0) {
    throw new Error(
      `official CycloneDX 1.6 schema rejected the document:\n${issues
        .map((i: SchemaIssue) => `  ${i.path}: ${i.message}`)
        .join("\n")}`,
    );
  }
}

function expectInvalid(doc: unknown, pathFragment: string): SchemaIssue[] {
  const issues = validator.validate(doc);
  expect(issues.length).toBeGreaterThan(0);
  expect(issues.some((i) => i.path.includes(pathFragment))).toBe(true);
  return issues;
}

describe("flow AI-BOM against the official CycloneDX 1.6 schema", () => {
  test("the generated document validates", () => {
    expectValid(richAibom());
  });

  test("the template component validates and hangs off the flow", () => {
    const doc = richAibom();
    expectValid(doc);
    const components = doc.components as Array<Record<string, unknown>>;
    const template = components.find(
      (c) => c["bom-ref"] === "atf:template:research-assistant",
    );
    expect(template?.type).toBe("data");
    expect(template?.hashes).toEqual([
      { alg: "SHA-256", content: "c".repeat(64) },
    ]);
    const dependencies = doc.dependencies as Array<{
      ref: string;
      dependsOn?: string[];
    }>;
    expect(dependencies[0]?.dependsOn).toContain(
      "atf:template:research-assistant",
    );
  });

  test("the signed document validates, signature included (JSF)", () => {
    const signed = signFlowAibom(richAibom(), signingKey);
    expectValid(signed);
    const sig = signed.signature as Record<string, unknown>;
    expect(sig.algorithm).toBe("Ed25519");
    expect(typeof sig.keyId).toBe("string");
  });

  test("the hybrid multisignature validates against JSF (ADR 0080)", () => {
    const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
    if (pqKey === undefined) throw new Error("test PQ seed key must parse");
    const signed = signFlowAibom(richAibom(), signingKey, pqKey);
    expectValid(signed);
    const sig = signed.signature as {
      signers: Array<Record<string, unknown>>;
    };
    expect(sig.signers.map((s) => s.algorithm)).toEqual([
      "Ed25519",
      AIBOM_PQ_ALGORITHM,
    ]);
    // The PQ algorithm passes the JSF URI branch — a bare "ML-DSA-65" would
    // match neither the JWA enum nor format:uri and fail the oneOf.
    expect(sig.signers[1]?.keyId).toBe(pqKey.kid);
  });

  test('a bare "ML-DSA-65" signer algorithm is invalid — JSF wants a URI', () => {
    const signed = signFlowAibom(richAibom(), signingKey);
    const tampered = {
      ...signed,
      signature: {
        signers: [
          signed.signature,
          { algorithm: "ML-DSA-65", value: "aGk" },
        ],
      },
    };
    const issues = expectInvalid(tampered, "$.signature");
    expect(issues.length).toBeGreaterThan(0);
  });

  test("a minimal document (no optional members) validates", () => {
    const minimal = buildFlowAibom({ flow: richFlow(), timestamp: TS });
    expect(minimal.serialNumber).toBeUndefined();
    expect(minimal.externalReferences).toBeUndefined();
    expectValid(minimal);
  });

  test("removing bomFormat is invalid", () => {
    const doc = richAibom();
    delete doc.bomFormat;
    const issues = expectInvalid(doc, "$");
    expect(issues.some((i) => i.message.includes("bomFormat"))).toBe(true);
  });

  test("an unknown top-level property is invalid (additionalProperties: false)", () => {
    const doc = { ...richAibom(), atfExtra: "nope" };
    const issues = expectInvalid(doc, "$");
    expect(issues.some((i) => i.message.includes("atfExtra"))).toBe(true);
  });

  test('signature algorithm "EdDSA" is invalid — JSF demands the explicit Ed* name', () => {
    const signed = signFlowAibom(richAibom(), signingKey);
    const tampered = {
      ...signed,
      signature: {
        ...(signed.signature as Record<string, unknown>),
        algorithm: "EdDSA",
      },
    };
    const issues = expectInvalid(tampered, "$.signature.algorithm");
    // Exactly one oneOf branch may match: the enum branch (uri-strict keeps
    // "EdDSA" out of the format:uri branch).
    expect(
      issues.some((i) => i.message.includes("oneOf branches")),
    ).toBe(true);
  });

  test("an unknown signature property is invalid", () => {
    const signed = signFlowAibom(richAibom(), signingKey);
    const tampered = {
      ...signed,
      signature: {
        ...(signed.signature as Record<string, unknown>),
        kid: "wrong-member-name",
      },
    };
    const issues = expectInvalid(tampered, "$.signature");
    expect(issues.some((i) => i.message.includes("kid"))).toBe(true);
  });

  test("an uppercase serialNumber is invalid (official pattern is lowercase)", () => {
    const doc = { ...richAibom() };
    doc.serialNumber = String(doc.serialNumber).toUpperCase();
    expectInvalid(doc, "$.serialNumber");
  });

  test("an unknown component property is invalid", () => {
    const doc = richAibom();
    const components = doc.components as Array<Record<string, unknown>>;
    expect(components.length).toBeGreaterThan(0);
    components[0].atfSneak = true;
    expectInvalid(doc, "$.components[0]");
  });

  test("a malformed hash value is invalid", () => {
    const doc = richAibom();
    const components = doc.components as Array<Record<string, unknown>>;
    const withHash = components.find((c) => Array.isArray(c.hashes));
    expect(withHash).toBeDefined();
    (withHash as Record<string, unknown>).hashes = [{ alg: "SHA-256", content: "nothex" }];
    expectInvalid(doc, "hashes");
  });

  test("a non-ISO metadata timestamp is invalid (format: date-time)", () => {
    const doc = richAibom();
    (doc.metadata as Record<string, unknown>).timestamp = "14.12.2026 10:00";
    expectInvalid(doc, "$.metadata.timestamp");
  });
});
