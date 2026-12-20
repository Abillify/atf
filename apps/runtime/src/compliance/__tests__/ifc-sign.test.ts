// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for IFC proof signing and content digest (WS23-T07, ADR 0077 §7).
 * Mirrors the AI-BOM signing tests: round-trip, tamper detection, and a
 * stable digest independent of `createdAt`. WS27-T08 adds the hybrid
 * ML-DSA-65 envelope (ADR 0080).
 */

import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import type { FlowDefinition } from "../../types/flow.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import {
  MLDSA65_ALG,
  parseEvidencePqSigningKey,
} from "../../observability/evidence-key-pq.js";
import { buildIfcGraph } from "../ifc/graph.js";
import {
  analyzeIfc,
  IfcProofSchema,
  type IfcProof,
} from "../ifc/analyze.js";
import {
  ifcProofContentDigest,
  ifcProofSigningBytes,
  signIfcProof,
  verifyIfcProofSignature,
} from "../ifc/sign.js";

const SEED_B64 = Buffer.from(randomBytes(32)).toString("base64");
// Fixed ML-DSA-65 seed (bytes 200-i) for the hybrid fixtures (ADR 0080).
const PQ_SEED_B64 = Buffer.from(
  Array.from({ length: 32 }, (_, i) => 200 - i),
).toString("base64");
const CREATED_AT = "2026-12-18T00:00:00.000Z";

const FLOW: FlowDefinition = {
  id: "sign-flow",
  version: 1,
  dataClasses: ["confidential"],
  nodes: [
    { id: "retrieve", type: "retrieval", config: { collection: "acme_docs" } },
    {
      id: "answer",
      type: "llm",
      llm: { provider: "openai", model: "gpt-test" },
      tools: ["crm/update"],
    },
  ],
  edges: [{ source: "retrieve", target: "answer" }],
} as unknown as FlowDefinition;

function proof(createdAt: string = CREATED_AT): IfcProof {
  return analyzeIfc({
    graph: buildIfcGraph(FLOW),
    flowDigest: "sha256:flow",
    tools: [],
    createdAt,
  });
}

describe("IFC proof signing (WS23-T07)", () => {
  it("sign/verify round-trip with the evidence key", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const signed = signIfcProof(proof(), key);
    expect(signed.signature).toBeDefined();
    expect(signed.signature?.alg).toBe("EdDSA");
    expect(signed.signature?.kid).toBe(key.kid);
    expect(verifyIfcProofSignature(signed, key.publicKeyRaw)).toBe(true);
  });

  it("a tampered field invalidates the signature", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const signed = signIfcProof(proof(), key);
    const tampered: IfcProof = { ...signed, verdict: "holds" };
    expect(verifyIfcProofSignature(tampered, key.publicKeyRaw)).toBe(false);
    const violatedIndex = signed.sinks.findIndex((s) => s.status === "violated");
    expect(violatedIndex).toBeGreaterThanOrEqual(0);
    const tamperedSink: IfcProof = {
      ...signed,
      sinks: signed.sinks.map((s, i) =>
        i === violatedIndex ? { ...s, status: "allowed" as const } : s,
      ),
    };
    expect(verifyIfcProofSignature(tamperedSink, key.publicKeyRaw)).toBe(false);
  });

  it("changing createdAt does not change the content digest, but signing bytes differ", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const a = signIfcProof(proof("2026-12-18T00:00:00.000Z"), key);
    const b = signIfcProof(proof("2026-12-19T12:34:56.789Z"), key);
    expect(ifcProofContentDigest(a)).toBe(ifcProofContentDigest(b));
    expect(ifcProofSigningBytes(a)).not.toBe(ifcProofSigningBytes(b));
    // Each signature still verifies against its own document.
    expect(verifyIfcProofSignature(a, key.publicKeyRaw)).toBe(true);
    expect(verifyIfcProofSignature(b, key.publicKeyRaw)).toBe(true);
  });

  it("content digest changes when a signed field changes", () => {
    const base = ifcProofContentDigest(proof());
    const other: IfcProof = { ...proof(), flowDigest: "sha256:other" };
    expect(ifcProofContentDigest(other)).not.toBe(base);
  });

  it("verification never throws and fails closed", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const otherKey = parseEvidenceSigningKey(Buffer.from(randomBytes(32)).toString("base64"));
    if (otherKey === undefined) throw new Error("expected a key");
    // Unsigned proof.
    expect(verifyIfcProofSignature(proof(), key.publicKeyRaw)).toBe(false);
    // Wrong public key.
    const signed = signIfcProof(proof(), key);
    expect(verifyIfcProofSignature(signed, otherKey.publicKeyRaw)).toBe(false);
    // Garbage signature.
    const garbage: IfcProof = {
      ...signed,
      signature: { alg: "EdDSA", kid: key.kid, sig: "not-base64url!!!" },
    };
    expect(verifyIfcProofSignature(garbage, key.publicKeyRaw)).toBe(false);
    // kid mismatch against a different expected kid.
    expect(verifyIfcProofSignature(signed, key.publicKeyRaw, otherKey.kid)).toBe(false);
    expect(verifyIfcProofSignature(signed, key.publicKeyRaw, key.kid)).toBe(true);
  });

  it("signing leaves the unsigned proof untouched and is deterministic", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const original = proof();
    const snapshot = canonicalSnapshot(original);
    const s1 = signIfcProof(original, key);
    const s2 = signIfcProof(original, key);
    expect(original.signature).toBeUndefined();
    expect(canonicalSnapshot(original)).toBe(snapshot);
    expect(s1.signature?.sig).toBe(s2.signature?.sig);
  });
});

describe("IFC proof hybrid signing (ADR 0080, WS27-T08)", () => {
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("expected a key");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (pqKey === undefined) throw new Error("expected a PQ key");

  it("with the PQ key both signatures are present over the same bytes", () => {
    const signed = signIfcProof(proof(), key, pqKey);
    expect(signed.signatures?.map((s) => s.alg)).toEqual(["EdDSA", MLDSA65_ALG]);
    expect(signed.signatures?.[0]?.kid).toBe(key.kid);
    expect(signed.signatures?.[1]?.kid).toBe(pqKey.kid);
    expect(IfcProofSchema.safeParse(signed).success).toBe(true);
    expect(
      verifyIfcProofSignature(signed, key.publicKeyRaw, key.kid, {
        pqPublicKey: pqKey.publicKeyRaw,
        pqKid: pqKey.kid,
        requirePq: true,
      }),
    ).toBe(true);
    // Neither signature form enters the stable content digest (ADR 0077 §7).
    expect(ifcProofContentDigest(signed)).toBe(
      ifcProofContentDigest(signIfcProof(proof(), key)),
    );
  });

  it("without the PQ key the proof keeps the Ed25519-only shape", () => {
    const signed = signIfcProof(proof(), key);
    expect(signed.signatures).toBeUndefined();
    expect(JSON.stringify(signed)).not.toContain("signatures");
    expect(verifyIfcProofSignature(signed, key.publicKeyRaw)).toBe(true);
  });

  it("a tampered proof fails both signature forms at once", () => {
    const signed = signIfcProof(proof(), key, pqKey);
    const tampered: IfcProof = { ...signed, verdict: "holds" };
    expect(
      verifyIfcProofSignature(tampered, key.publicKeyRaw, undefined, {
        pqPublicKey: pqKey.publicKeyRaw,
      }),
    ).toBe(false);
  });

  it("a present-but-invalid PQ entry fails despite the valid Ed25519 one", () => {
    const signed = signIfcProof(proof(), key, pqKey);
    const signers = signed.signatures;
    if (signers === undefined) throw new Error("fixture envelope missing");
    const broken: IfcProof = {
      ...signed,
      signatures: [
        signers[0] as (typeof signers)[number],
        {
          alg: MLDSA65_ALG,
          kid: pqKey.kid,
          sig: Buffer.alloc(3309, 5).toString("base64url"),
        },
      ],
    };
    expect(
      verifyIfcProofSignature(broken, key.publicKeyRaw, key.kid, {
        pqPublicKey: pqKey.publicKeyRaw,
        pqKid: pqKey.kid,
      }),
    ).toBe(false);
  });

  it("a PQ envelope without a PQ verification key fails (no downgrade)", () => {
    const signed = signIfcProof(proof(), key, pqKey);
    expect(verifyIfcProofSignature(signed, key.publicKeyRaw)).toBe(false);
  });

  it("requirePq demands a valid PQ entry", () => {
    const edOnly = signIfcProof(proof(), key);
    expect(
      verifyIfcProofSignature(edOnly, key.publicKeyRaw, undefined, {
        pqPublicKey: pqKey.publicKeyRaw,
        requirePq: true,
      }),
    ).toBe(false);
  });

  it("a JSON round-trip keeps the hybrid proof verifiable", () => {
    const signed = signIfcProof(proof(), key, pqKey);
    const restored = IfcProofSchema.parse(JSON.parse(JSON.stringify(signed)));
    expect(
      verifyIfcProofSignature(restored, key.publicKeyRaw, key.kid, {
        pqPublicKey: pqKey.publicKeyRaw,
        pqKid: pqKey.kid,
        requirePq: true,
      }),
    ).toBe(true);
  });
});

function canonicalSnapshot(p: IfcProof): string {
  const { signature: _signature, ...unsigned } = p;
  return JSON.stringify(unsigned);
}
