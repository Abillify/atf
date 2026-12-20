// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";

import {
  parseEvidenceSigningKey,
  type Ed25519EvidenceKey,
} from "../evidence-key.js";
import {
  evidencePqPublicKeyFromRaw,
  MLDSA65_PUB_KEY_BYTES,
  MLDSA65_SIGNATURE_BYTES,
  parseEvidencePqSigningKey,
  signEvidencePqBytes,
  signHybrid,
  verifyEvidencePqBytes,
  verifyHybrid,
  type EvidenceSignature,
  type MlDsaEvidenceKey,
} from "../evidence-key-pq.js";

/** Deterministic 32-byte seeds for reproducible keys in tests. */
const ED_SEED_B64 = Buffer.alloc(32, 1).toString("base64");
const PQ_SEED_B64 = Buffer.alloc(32, 7).toString("base64");

/** Narrow a parsed key; a missing key is a test-setup bug, not a case. */
function mustKey<K>(key: K | undefined): K {
  if (key === undefined) throw new Error("expected a key");
  return key;
}

/** Index an envelope entry; out-of-range is a test-setup bug. */
function entry(
  sigs: readonly EvidenceSignature[],
  i: number,
): EvidenceSignature {
  const e = sigs[i];
  if (e === undefined) throw new Error(`expected signature at ${i}`);
  return e;
}

const ed: Ed25519EvidenceKey = mustKey(parseEvidenceSigningKey(ED_SEED_B64));
const pq: MlDsaEvidenceKey = mustKey(parseEvidencePqSigningKey(PQ_SEED_B64));
const DATA = '{"subject":"anchor","seq":1}';

function keys(overrides: { requirePq?: boolean; pqKid?: string } = {}) {
  return {
    ed25519: { publicKey: ed.publicKeyRaw, kid: ed.kid },
    pq: { publicKey: pq.publicKeyRaw, kid: overrides.pqKid ?? pq.kid },
    ...(overrides.requirePq !== undefined
      ? { requirePq: overrides.requirePq }
      : {}),
  };
}

describe("parseEvidencePqSigningKey", () => {
  it("returns undefined for unset/blank input (feature off by default)", () => {
    expect(parseEvidencePqSigningKey(undefined)).toBeUndefined();
    expect(parseEvidencePqSigningKey("")).toBeUndefined();
    expect(parseEvidencePqSigningKey("   ")).toBeUndefined();
  });

  it("derives the key, raw public key and kid from a 32-byte seed", () => {
    expect(pq.publicKeyRaw.length).toBe(MLDSA65_PUB_KEY_BYTES);
    expect(pq.kid).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pq.jwk).toEqual({
      kty: "AKP",
      alg: "ML-DSA-65",
      pub: Buffer.from(pq.publicKeyRaw).toString("base64url"),
    });
  });

  it("is deterministic — the same seed yields the same kid", () => {
    expect(mustKey(parseEvidencePqSigningKey(PQ_SEED_B64)).kid).toBe(pq.kid);
  });

  it("rejects a seed that is not 32 bytes", () => {
    expect(() =>
      parseEvidencePqSigningKey(Buffer.alloc(31, 7).toString("base64")),
    ).toThrow(/32-byte ML-DSA-65 seed/);
    expect(() => parseEvidencePqSigningKey("not base64 at all $$$")).toThrow();
  });
});

describe("signEvidencePqBytes / verifyEvidencePqBytes", () => {
  it("round-trips and produces the FIPS 204 signature size", () => {
    const sig = signEvidencePqBytes(pq, DATA);
    expect(Buffer.from(sig, "base64url").length).toBe(MLDSA65_SIGNATURE_BYTES);
    expect(verifyEvidencePqBytes(pq.publicKeyRaw, DATA, sig)).toBe(true);
  });

  it("rejects a tampered payload and a tampered signature", () => {
    const sig = signEvidencePqBytes(pq, DATA);
    expect(verifyEvidencePqBytes(pq.publicKeyRaw, `${DATA}x`, sig)).toBe(false);
    expect(
      verifyEvidencePqBytes(
        pq.publicKeyRaw,
        DATA,
        Buffer.alloc(MLDSA65_SIGNATURE_BYTES).toString("base64url"),
      ),
    ).toBe(false);
  });

  it("verifies via a public key re-imported from raw bytes", () => {
    const sig = signEvidencePqBytes(pq, DATA);
    expect(
      verifyEvidencePqBytes(
        evidencePqPublicKeyFromRaw(pq.publicKeyRaw),
        DATA,
        sig,
      ),
    ).toBe(true);
  });

  it("never throws on malformed input", () => {
    expect(verifyEvidencePqBytes(pq.publicKeyRaw, DATA, "!!!")).toBe(false);
    expect(() => evidencePqPublicKeyFromRaw(new Uint8Array(10))).toThrow(
      /must be 1952 bytes/,
    );
  });
});

describe("signHybrid", () => {
  it("emits EdDSA first, ML-DSA-65 second, both over the same bytes", () => {
    const sigs = signHybrid(DATA, { ed25519: ed, pq });
    expect(sigs.map((s) => s.alg)).toEqual(["EdDSA", "ML-DSA-65"]);
    expect(entry(sigs, 0).kid).toBe(ed.kid);
    expect(entry(sigs, 1).kid).toBe(pq.kid);
  });

  it("emits only EdDSA when no PQ key is supplied", () => {
    const sigs = signHybrid(DATA, { ed25519: ed });
    expect(sigs.map((s) => s.alg)).toEqual(["EdDSA"]);
  });
});

describe("verifyHybrid", () => {
  const sigs = signHybrid(DATA, { ed25519: ed, pq });
  const edEntry = entry(sigs, 0);
  const pqEntry = entry(sigs, 1);

  it("accepts an intact envelope", () => {
    const result = verifyHybrid(DATA, sigs, keys());
    expect(result.valid).toBe(true);
    expect(result.pqPresent).toBe(true);
    expect(result.pqValid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("fails when the EdDSA entry is tampered", () => {
    const bad: EvidenceSignature[] = [
      { ...edEntry, sig: Buffer.alloc(64).toString("base64url") },
      pqEntry,
    ];
    const result = verifyHybrid(DATA, bad, keys());
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("EdDSA");
  });

  it("fails when the ML-DSA-65 entry is tampered (never a downgrade)", () => {
    const bad: EvidenceSignature[] = [
      edEntry,
      {
        ...pqEntry,
        sig: Buffer.alloc(MLDSA65_SIGNATURE_BYTES).toString("base64url"),
      },
    ];
    const result = verifyHybrid(DATA, bad, keys());
    expect(result.valid).toBe(false);
    expect(result.pqValid).toBe(false);
    expect(result.errors.join(" ")).toContain("ML-DSA-65");
  });

  it("accepts a PQ-less envelope without requirePq, rejects it with requirePq", () => {
    const edOnly = [edEntry];
    expect(verifyHybrid(DATA, edOnly, keys()).valid).toBe(true);
    expect(verifyHybrid(DATA, edOnly, keys({ requirePq: true })).valid).toBe(
      false,
    );
  });

  it("treats a legacy envelope (no signatures field) as valid unless requirePq", () => {
    expect(verifyHybrid(DATA, undefined, keys()).valid).toBe(true);
    expect(verifyHybrid(DATA, [], keys()).valid).toBe(true);
    expect(verifyHybrid(DATA, undefined, keys({ requirePq: true })).valid).toBe(
      false,
    );
  });

  it("rejects an unknown kid instead of skipping the entry", () => {
    const result = verifyHybrid(DATA, sigs, keys({ pqKid: "unknown-kid" }));
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("unknown kid");
  });

  it("rejects a PQ entry when no PQ key is configured to verify it", () => {
    const result = verifyHybrid(DATA, sigs, {
      ed25519: { publicKey: ed.publicKeyRaw, kid: ed.kid },
    });
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("no post-quantum key");
  });

  it("ignores an unknown alg entry", () => {
    const withUnknown: EvidenceSignature[] = [
      ...sigs,
      { alg: "ML-DSA-99", kid: "whatever", sig: "AAAA" },
    ];
    expect(verifyHybrid(DATA, withUnknown, keys()).valid).toBe(true);
  });
});
