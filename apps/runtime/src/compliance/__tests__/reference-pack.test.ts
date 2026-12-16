// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import {
  buildReferencePackManifest,
  referencePackContentDigest,
  referencePackSigningBytes,
  REFERENCE_PACK_SCHEMA,
  ReferencePackManifestSchema,
  signReferencePackManifest,
  verifyReferencePackSignature,
  type ReferencePackFileInput,
} from "../reference-pack.js";

const SEED_B64 = Buffer.from(randomBytes(32)).toString("base64");

function sampleFiles(): ReferencePackFileInput[] {
  return [
    { name: "posture.json", bytes: '{"score":95}' },
    { name: "dossier.json", bytes: Buffer.from('{"evaluations":[]}', "utf8") },
    { name: "claims.aibom.json", bytes: '{"bomFormat":"CycloneDX"}' },
  ];
}

function build(overrides: Partial<Parameters<typeof buildReferencePackManifest>[0]> = {}) {
  return buildReferencePackManifest({
    createdAt: "2026-12-16T10:00:00.000Z",
    atfVersion: "0.39.0",
    postureScore: 95,
    criticalFailures: [],
    files: sampleFiles(),
    ...overrides,
  });
}

describe("buildReferencePackManifest", () => {
  test("produces the atf.reference-pack/1 shape with sorted, hashed files", () => {
    const m = build();
    expect(m.schema).toBe(REFERENCE_PACK_SCHEMA);
    expect(m.files.map((f) => f.name)).toEqual([
      "claims.aibom.json",
      "dossier.json",
      "posture.json",
    ]);
    const posture = m.files.find((f) => f.name === "posture.json");
    expect(posture?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(posture?.bytes).toBe(12);
    // Unsigned is schema-valid — signing is a separate step.
    expect(ReferencePackManifestSchema.safeParse(m).success).toBe(true);
  });

  test("is deterministic: same inputs, identical canonical bytes regardless of fetch order", () => {
    const a = build();
    const b = build({ files: sampleFiles().reverse() });
    expect(referencePackSigningBytes(b)).toBe(referencePackSigningBytes(a));
  });

  test("missing parts are recorded without hash or size, never as hashed empty files", () => {
    const m = build({
      files: [
        { name: "posture.json", bytes: "{}" },
        { name: "smt-report.json", missing: true },
      ],
    });
    const smt = m.files.find((f) => f.name === "smt-report.json");
    expect(smt).toEqual({ name: "smt-report.json", missing: true });
    expect(ReferencePackManifestSchema.safeParse(m).success).toBe(true);
  });

  test("rejects path traversal and duplicate artifact names", () => {
    expect(() => build({ files: [{ name: "../escape.json", bytes: "x" }] })).toThrow(
      /flat filename/,
    );
    expect(() =>
      build({ files: [{ name: "a.json", bytes: "1" }, { name: "a.json", bytes: "2" }] }),
    ).toThrow(/duplicate/);
  });

  test("criticalFailures are sorted for stable bytes", () => {
    const m = build({ criticalFailures: ["tenant_isolation", "evidence_key"] });
    expect(m.criticalFailures).toEqual(["evidence_key", "tenant_isolation"]);
  });
});

describe("signing and verification (ADR 0074 decision 2)", () => {
  test("signed manifest verifies against the public key; tampering does not", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (!key) throw new Error("key parse failed");
    const signed = signReferencePackManifest(build(), key);
    expect(signed.signature?.algorithm).toBe("Ed25519");
    expect(signed.signature?.keyId).toBe(key.kid);
    expect(verifyReferencePackSignature(signed, key.publicKeyRaw)).toBe(true);

    const tampered = { ...signed, postureScore: 42 };
    expect(verifyReferencePackSignature(tampered, key.publicKeyRaw)).toBe(false);

    const otherKey = parseEvidenceSigningKey(Buffer.from(randomBytes(32)).toString("base64"));
    if (!otherKey) throw new Error("key parse failed");
    expect(verifyReferencePackSignature(signed, otherKey.publicKeyRaw)).toBe(false);
  });

  test("unsigned manifest never verifies", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (!key) throw new Error("key parse failed");
    expect(verifyReferencePackSignature(build(), key.publicKeyRaw)).toBe(false);
  });

  test("content digest ignores createdAt and signature but binds content", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (!key) throw new Error("key parse failed");
    const m1 = signReferencePackManifest(build(), key);
    const m2 = signReferencePackManifest(
      build({ createdAt: "2027-01-01T00:00:00.000Z" }),
      key,
    );
    expect(referencePackContentDigest(m1)).toBe(referencePackContentDigest(m2));
    expect(referencePackContentDigest(m1)).toMatch(/^sha256:[0-9a-f]{64}$/);

    const changed = signReferencePackManifest(build({ postureScore: 90 }), key);
    expect(referencePackContentDigest(changed)).not.toBe(referencePackContentDigest(m1));
  });

  test("schema gate rejects malformed manifests (negative cases)", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (!key) throw new Error("key parse failed");
    const signed = signReferencePackManifest(build(), key) as unknown as Record<
      string,
      unknown
    >;
    // A file with both missing and a digest is contradictory.
    const bad = structuredClone(signed) as {
      files: Array<Record<string, unknown>>;
    };
    bad.files[0] = { name: "x.json", sha256: "0".repeat(64), bytes: 3, missing: true };
    expect(ReferencePackManifestSchema.safeParse(bad).success).toBe(false);
    // Unknown members are rejected (additionalProperties: false).
    expect(
      ReferencePackManifestSchema.safeParse({ ...signed, extra: 1 }).success,
    ).toBe(false);
    // Wrong schema id is rejected.
    expect(
      ReferencePackManifestSchema.safeParse({ ...signed, schema: "atf.reference-pack/2" })
        .success,
    ).toBe(false);
  });
});
