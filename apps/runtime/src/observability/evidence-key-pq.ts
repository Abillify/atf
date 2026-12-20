// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Post-quantum companion to the evidence signing key
 * (`src/observability/evidence-key-pq.ts`, ADR 0080).
 *
 * `evidence-key.ts` signs the whole evidence chain with Ed25519. Ed25519 is
 * fine against everything except a future cryptographically-relevant quantum
 * computer, which is exactly the threat that matters for artefacts kept for
 * years — erasure receipts, audit anchors, evidence bundles. This module adds
 * an ML-DSA-65 signature over the SAME canonical bytes, so a verifier that
 * knows the post-quantum key gains assurance that outlives Ed25519 while every
 * existing verifier keeps reading the legacy fields untouched.
 *
 * Like `evidence-key.ts` this is node:crypto-based and SYNC (ADR 0080): the
 * evidence call sites — `signAuditAnchor`, `signEvidenceBundle`, the erasure
 * receipt — are synchronous and stay that way. Bun exposes ML-DSA through
 * `createPrivateKey`/`sign`/`verify` with a null algorithm, the same shape the
 * Ed25519 path already uses.
 *
 * Key format follows `RECEIPT_PQ_SIGNING_KEY` (`receipts/scitt.ts`): a
 * base64-encoded 32-byte seed. RFC 9964 §4 mandates the seed as the ONLY
 * private representation, so this is not merely a house convention. The seed
 * is interoperable with the WebCrypto `raw-seed` import that `scitt.ts` uses —
 * one seed, two APIs, identical keys (verified in the WS27-T01 spike).
 *
 * `kid` is the base64url SHA-256 thumbprint of the RAW public key, matching
 * `evidence-key.ts` — NOT the RFC 9964 §6 JWK Thumbprint over alg/kty/pub.
 * That divergence is deliberate and recorded in ADR 0080 so one kid rule
 * covers Ed25519 and ML-DSA across the evidence chain and `--kid` works
 * uniformly. Do not "fix" one side to match the RFC; that splits the rule.
 *
 * No `any` at module boundaries.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

import { base64UrlEncode } from "@atf/security-kit";

import { signEvidenceBytes, verifyEvidenceBytes } from "./evidence-key";

/**
 * PKCS#8 DER prefix for an ML-DSA-65 private key wrapping a raw 32-byte seed:
 * `SEQUENCE { INTEGER 0, SEQUENCE { OID 2.16.840.1.101.3.4.3.18 },
 * OCTET STRING { 0x20 <32 raw bytes> } }`. The OID is ML-DSA-65 (FIPS 204);
 * the trailing `8020` is the seed-length byte that Bun emits before the seed.
 * Mirrors `ED25519_PKCS8_SEED_PREFIX` in `evidence-key.ts`.
 */
const MLDSA65_PKCS8_SEED_PREFIX = "3034020100300b060960864801650304031204228020";

/**
 * SPKI DER prefix for a raw ML-DSA-65 public key: `SEQUENCE { SEQUENCE { OID
 * 2.16.840.1.101.3.4.3.18 }, BIT STRING { <1952 raw bytes> } }`. Used to import
 * a bare public key for verification without a JWKS round-trip.
 */
const MLDSA65_SPKI_PREFIX = "308207b2300b0609608648016503040312038207a100";

/** Raw ML-DSA-65 public key length in bytes (FIPS 204 Table 1). */
export const MLDSA65_PUB_KEY_BYTES = 1952;

/** ML-DSA-65 signature length in bytes (FIPS 204 Table 1). */
export const MLDSA65_SIGNATURE_BYTES = 3309;

/** Ed25519 signature length in bytes, for the envelope size documentation. */
export const ED25519_SIGNATURE_BYTES = 64;

/** The JOSE `alg` name for the post-quantum scheme (RFC 9964 §5). */
export const MLDSA65_ALG = "ML-DSA-65";

/**
 * A public ML-DSA-65 key as it stands in the JWKS (RFC 9964 §3): `kty: "AKP"`,
 * the registered `alg`, and `pub` = base64url of the raw public key.
 * Structurally identical to `MlDsaPublicJwk` in `receipts/scitt.ts`.
 */
export interface MlDsaEvidencePublicJwk {
  readonly kty: "AKP";
  readonly alg: "ML-DSA-65";
  readonly pub: string;
}

/**
 * A parsed ML-DSA-65 evidence signing key: the private half for signing and
 * the public half (raw bytes + JWK + thumbprint `kid`) for publishing and
 * verification. Mirrors `Ed25519EvidenceKey` in `evidence-key.ts`.
 */
export interface MlDsaEvidenceKey {
  /** The private key, ready for `sign(null, bytes, privateKey)`. */
  readonly privateKey: KeyObject;
  /** The 1952-byte raw ML-DSA-65 public key. */
  readonly publicKeyRaw: Uint8Array;
  /** base64url SHA-256 thumbprint of {@link publicKeyRaw}. */
  readonly kid: string;
  /** Public JWK (AKP/ML-DSA-65) including {@link kid} — for the JWKS endpoint. */
  readonly jwk: MlDsaEvidencePublicJwk;
}

/**
 * Parse the configured `EVIDENCE_PQ_SIGNING_KEY`: a base64-encoded 32-byte
 * ML-DSA-65 seed (the only private form RFC 9964 §4 allows). Returns
 * `undefined` for `undefined`/blank input — post-quantum signing is optional
 * and off by default, so an unset key means artefacts keep signing Ed25519
 * only. Throws on malformed input: a misconfigured key must fail loudly, never
 * silently downgrade to Ed25519-only while an operator believes PQ is on.
 */
export function parseEvidencePqSigningKey(
  value: string | undefined,
): MlDsaEvidenceKey | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const seed = Buffer.from(value.trim(), "base64");
  if (seed.length !== 32) {
    throw new Error(
      "EVIDENCE_PQ_SIGNING_KEY must be a base64-encoded 32-byte ML-DSA-65 seed",
    );
  }
  const der = Buffer.from(
    MLDSA65_PKCS8_SEED_PREFIX + seed.toString("hex"),
    "hex",
  );
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } catch {
    throw new Error(
      "EVIDENCE_PQ_SIGNING_KEY must be a base64-encoded 32-byte ML-DSA-65 seed",
    );
  }
  if (privateKey.asymmetricKeyType !== "ml-dsa-65") {
    throw new Error("EVIDENCE_PQ_SIGNING_KEY must be an ML-DSA-65 key");
  }
  const publicKeyRaw = evidencePqPublicKeyRaw(privateKey);
  const kid = base64UrlEncode(
    createHash("sha256").update(publicKeyRaw).digest(),
  );
  return {
    privateKey,
    publicKeyRaw,
    kid,
    jwk: { kty: "AKP", alg: MLDSA65_ALG, pub: base64UrlEncode(publicKeyRaw) },
  };
}

/** Extract the raw 1952-byte public key from an ML-DSA-65 private key. */
function evidencePqPublicKeyRaw(privateKey: KeyObject): Uint8Array {
  const publicKey = createPublicKey(privateKey);
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return new Uint8Array(
    spki.subarray(spki.length - MLDSA65_PUB_KEY_BYTES),
  );
}

/**
 * Import a bare 1952-byte ML-DSA-65 public key (e.g. from a JWKS `pub` value)
 * for verification. Throws on wrong length or malformed key.
 */
export function evidencePqPublicKeyFromRaw(publicKeyRaw: Uint8Array): KeyObject {
  if (publicKeyRaw.length !== MLDSA65_PUB_KEY_BYTES) {
    throw new Error(
      `ML-DSA-65 public key must be ${MLDSA65_PUB_KEY_BYTES} bytes`,
    );
  }
  const der = Buffer.from(
    MLDSA65_SPKI_PREFIX + Buffer.from(publicKeyRaw).toString("hex"),
    "hex",
  );
  try {
    return createPublicKey({ key: der, format: "der", type: "spki" });
  } catch {
    throw new Error("Not a valid ML-DSA-65 public key");
  }
}

/**
 * Sign arbitrary evidence bytes with the post-quantum key. Returns a base64url
 * ML-DSA-65 signature (3309 bytes). The bytes are signed directly — no
 * pre-hashing, empty context — as RFC 9964 §5 requires; a pre-hashed payload
 * would produce a signature no conforming verifier accepts. Accepts any object
 * carrying a private `KeyObject`, not only a full {@link MlDsaEvidenceKey}.
 */
export function signEvidencePqBytes(
  key: { readonly privateKey: KeyObject },
  data: string | Uint8Array,
): string {
  const bytes =
    typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return sign(null, bytes, key.privateKey).toString("base64url");
}

/**
 * Verify an ML-DSA-65 signature over `data` against a raw public key. Never
 * throws — a malformed signature simply verifies as `false`.
 */
export function verifyEvidencePqBytes(
  publicKey: Uint8Array | KeyObject,
  data: string | Uint8Array,
  signatureBase64url: string,
): boolean {
  try {
    const pub =
      publicKey instanceof Uint8Array
        ? evidencePqPublicKeyFromRaw(publicKey)
        : publicKey;
    const bytes =
      typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const signature = Buffer.from(signatureBase64url, "base64url");
    return verify(null, bytes, pub, signature);
  } catch {
    return false;
  }
}

/**
 * One entry of the additive `signatures[]` envelope (ADR 0080). `alg` is a
 * registered JOSE name (`EdDSA`, `ML-DSA-65`) so a verifier picks an entry by
 * name rather than by position; `sig` is base64url of the raw signature.
 */
export interface EvidenceSignature {
  readonly alg: string;
  readonly kid: string;
  readonly sig: string;
}

/**
 * The minimum a hybrid signer needs from a key: a private `KeyObject` for
 * `sign(null, bytes, key)` and the `kid` to record. `Ed25519EvidenceKey` and
 * `MlDsaEvidenceKey` satisfy this structurally, and so do artefacts that keep
 * their own key union (the erasure receipt's `Ed25519`/`HS256` type) — they
 * pass their parsed private key and thumbprint without depending on the
 * evidence-key module's shape.
 */
export interface HybridSignKey {
  readonly privateKey: KeyObject;
  readonly kid: string;
}

/**
 * Build the hybrid `signatures[]` envelope over `data`: EdDSA first, then
 * ML-DSA-65 when a post-quantum key is supplied. Both signatures cover the
 * SAME bytes, which the caller must pass unchanged — re-canonicalising would
 * change the digest the Ed25519 signature covers and invalidate existing
 * artefacts.
 *
 * With no PQ key this returns a single-entry EdDSA array; callers that want
 * byte-identical legacy output (no `signatures` field at all) should check
 * `parseEvidencePqSigningKey` themselves and omit the field — see ADR 0080.
 */
export function signHybrid(
  data: string | Uint8Array,
  keys: {
    readonly ed25519: HybridSignKey;
    readonly pq?: HybridSignKey;
  },
): EvidenceSignature[] {
  const signatures: EvidenceSignature[] = [
    {
      alg: "EdDSA",
      kid: keys.ed25519.kid,
      sig: signEvidenceBytes(keys.ed25519, data),
    },
  ];
  if (keys.pq !== undefined) {
    signatures.push({
      alg: MLDSA65_ALG,
      kid: keys.pq.kid,
      sig: signEvidencePqBytes(keys.pq, data),
    });
  }
  return signatures;
}

/** A public key a hybrid envelope is verified against, with its optional kid. */
export interface HybridVerificationKey {
  readonly publicKey: Uint8Array | KeyObject;
  /** When present, an envelope entry's `kid` must equal this. */
  readonly kid?: string;
}

/** Outcome of {@link verifyHybrid}. */
export interface HybridVerificationResult {
  /** True only when every applicable rule below passed. */
  readonly valid: boolean;
  /** Human-readable reasons for failure; empty when {@link valid}. */
  readonly errors: readonly string[];
  /** Whether a ML-DSA-65 entry was present in the envelope. */
  readonly pqPresent: boolean;
  /** Whether that entry verified. */
  readonly pqValid: boolean;
}

/**
 * Verify a hybrid `signatures[]` envelope (ADR 0080), fail-closed:
 *
 * 1. An `EdDSA` entry, if present, must verify against `ed25519`. (The legacy
 *    top-level Ed25519 field is still verified by the caller — this only adds
 *    the envelope's own EdDSA entry.)
 * 2. A `ML-DSA-65` entry, if present, must verify against `pq`. A
 *    present-but-invalid PQ signature is ALWAYS an error, never a downgrade.
 * 3. With `requirePq`, a valid `ML-DSA-65` entry must also be present.
 * 4. An entry whose `kid` is set must match the expected key's `kid`; an
 *    unknown kid is an error, not a skip, so a rotated-key mismatch surfaces
 *    instead of silently passing on the other entry.
 * 5. Unknown `alg` values are ignored, not rejected — a future third algorithm
 *    must not break today's verifier.
 *
 * A missing/empty `signatures` array is not itself an error (that is a legacy
 * artefact, valid on its Ed25519 field) unless `requirePq` is set.
 */
export function verifyHybrid(
  data: string | Uint8Array,
  signatures: readonly EvidenceSignature[] | undefined,
  keys: {
    readonly ed25519: HybridVerificationKey;
    readonly pq?: HybridVerificationKey;
    readonly requirePq?: boolean;
  },
): HybridVerificationResult {
  const errors: string[] = [];
  let pqPresent = false;
  let pqValid = false;

  for (const entry of signatures ?? []) {
    if (entry.alg === "EdDSA") {
      if (
        keys.ed25519.kid !== undefined &&
        entry.kid !== keys.ed25519.kid
      ) {
        errors.push(`EdDSA signature has unknown kid "${entry.kid}"`);
        continue;
      }
      if (!verifyEvidenceBytes(keys.ed25519.publicKey, data, entry.sig)) {
        errors.push("EdDSA signature in envelope is invalid");
      }
    } else if (entry.alg === MLDSA65_ALG) {
      pqPresent = true;
      if (keys.pq === undefined) {
        errors.push(
          "artefact carries a ML-DSA-65 signature but no post-quantum key is configured",
        );
        continue;
      }
      if (keys.pq.kid !== undefined && entry.kid !== keys.pq.kid) {
        errors.push(`ML-DSA-65 signature has unknown kid "${entry.kid}"`);
        continue;
      }
      pqValid = verifyEvidencePqBytes(keys.pq.publicKey, data, entry.sig);
      if (!pqValid) errors.push("ML-DSA-65 signature in envelope is invalid");
    }
    // Unknown alg: ignored per rule 5.
  }

  if (keys.requirePq === true && !pqValid) {
    errors.push(
      pqPresent
        ? "post-quantum signature required but invalid"
        : "post-quantum signature required but absent",
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    pqPresent,
    pqValid,
  };
}
