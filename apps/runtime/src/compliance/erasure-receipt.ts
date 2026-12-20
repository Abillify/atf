// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Erasure_Receipt (Req 2.11): a signed proof of what was forgotten, when and
 * how much of it — without repeating any personal data.
 *
 * The payload follows `@atf/erasure-contract` (`ErasureReceiptPayloadSchema`):
 * the subject appears only as `sha256(tenantId + "|" + identifier)`. The byte
 * source for signing is the canonical JSON form (recursively sorted keys).
 *
 * Signing algorithm (design.md §Erasure): Ed25519, precedence
 * `ERASURE_RECEIPT_SIGNING_KEY` → `EVIDENCE_SIGNING_KEY` → the audit-anchor
 * HMAC secret (`AUDIT_ANCHOR_SECRET`) as documented fallback. The algorithm
 * is recorded in the envelope's `alg` field and, for Ed25519, the key id
 * (`kid`, the SHA-256 thumbprint of the public key) in the envelope's `kid`
 * field — both outside the payload, so the payload stays byte-stable across
 * key rotations.
 */

import {
  createHmac,
  createPublicKey,
  type createPrivateKey,
  sign,
  verify,
  timingSafeEqual,
} from "node:crypto";
import { randomUUID } from "node:crypto";

import {
  canonicalizeJson,
  erasureSubjectHash,
  ERASURE_RECEIPT_TYPE,
  ErasureReceiptPayloadSchema,
  type ErasureReceiptPayload,
} from "@atf/erasure-contract";

import { parseEvidenceSigningKey } from "../observability/evidence-key.js";
import {
  signHybrid,
  verifyHybrid,
  type EvidenceSignature,
  type MlDsaEvidenceKey,
} from "../observability/evidence-key-pq.js";
import type { ErasureOperation } from "./erasure-orchestrator.js";

/** Algorithm recorded in the signed envelope (not in the payload). */
export type ErasureReceiptAlg = "Ed25519" | "HS256";

/** A parsed signing key: Ed25519 private key or the audit-anchor HMAC secret. */
export type ErasureReceiptKey =
  | {
      readonly alg: "Ed25519";
      readonly key: ReturnType<typeof createPrivateKey>;
      /** base64url SHA-256 thumbprint of the public key (the envelope `kid`). */
      readonly kid: string;
    }
  | { readonly alg: "HS256"; readonly secret: string };

/** The signed envelope persisted with the operation and served by the API. */
export interface ErasureReceiptEnvelope {
  readonly typ: typeof ERASURE_RECEIPT_TYPE;
  readonly alg: ErasureReceiptAlg;
  /**
   * Key id (SHA-256 thumbprint) of the Ed25519 signing key, published in the
   * evidence JWKS. Absent for HS256. Outside `payload`, so payload bytes stay
   * stable across key rotations.
   */
  readonly kid?: string;
  readonly payload: ErasureReceiptPayload;
  /** base64url signature over the canonical JSON bytes of `payload`. */
  readonly signature: string;
  /**
   * Hybrid post-quantum envelope (ADR 0080): EdDSA + ML-DSA-65 over the SAME
   * canonical payload bytes as `signature`. Present only when
   * `EVIDENCE_PQ_SIGNING_KEY` is configured and the receipt is Ed25519-signed;
   * absent otherwise, so pre-PQ receipts stay byte-identical. Outside
   * `payload`, like `kid` — payload bytes stay stable.
   */
  readonly signatures?: readonly EvidenceSignature[];
}

/**
 * Parse the configured signing key. Accepts a PEM private key or a raw
 * base64-encoded 32-byte Ed25519 seed — the same formats as
 * `EVIDENCE_SIGNING_KEY`, parsed by the same code so the `kid` thumbprint is
 * computed identically. Returns `undefined` when no key is configured; the
 * caller may then fall back to {@link hmacReceiptKey}.
 */
export function ed25519ReceiptKey(value: string | undefined): ErasureReceiptKey | undefined {
  const parsed = parseEvidenceSigningKey(value);
  if (parsed === undefined) return undefined;
  return { alg: "Ed25519", key: parsed.privateKey, kid: parsed.kid };
}

/** Documented fallback: audit-anchor HMAC (Req 2.11, design.md). */
export function hmacReceiptKey(secret: string | undefined): ErasureReceiptKey | undefined {
  if (secret === undefined || secret.length === 0) return undefined;
  return { alg: "HS256", secret };
}

/**
 * Subject identifiers of an operation: userId, email and every external id —
 * never the tenant-wide scope (whose hashes would be empty by contract).
 */
function subjectHashes(operation: ErasureOperation): string[] {
  if (operation.scope === "tenant") return [];
  const subject = operation.subject;
  if (subject === undefined) return [];
  const identifiers = [
    ...(subject.userId !== undefined ? [subject.userId] : []),
    ...(subject.email !== undefined ? [subject.email] : []),
    ...subject.externalIds,
  ];
  return [
    ...new Set(identifiers.map((id) => erasureSubjectHash(operation.tenantId, id))),
  ];
}

/**
 * Build the receipt payload for a completed operation. Returns `undefined`
 * when there is nothing to attest (no store results) — a receipt always
 * carries at least one per-store result.
 */
export function buildReceiptPayload(
  operation: ErasureOperation,
  completedAt: string = new Date().toISOString(),
): ErasureReceiptPayload | undefined {
  if (operation.results.length === 0) return undefined;
  return ErasureReceiptPayloadSchema.parse({
    receiptId: randomUUID(),
    requestId: operation.requestId,
    tenantId: operation.tenantId,
    scope: operation.scope,
    subjectHashes: subjectHashes(operation),
    completedAt,
    results: operation.results,
    // A failed operation never yields a receipt; `partial` covers both a
    // partial success and (defensively) a total failure.
    status: operation.status === "complete" ? "complete" : "partial",
  });
}

/**
 * Sign the canonical JSON bytes of the payload with the given key.
 *
 * When a post-quantum key is supplied and the receipt is Ed25519-signed, the
 * envelope also carries the additive `signatures[]` array of ADR 0080 — EdDSA
 * and ML-DSA-65 over the SAME canonical bytes as `signature`. Without a PQ key
 * the envelope is byte-identical to before, which is the point: an unset
 * `EVIDENCE_PQ_SIGNING_KEY` must not change any artefact. The HMAC path never
 * gets the array; the hybrid envelope only makes sense for asymmetric keys.
 */
export function signReceipt(
  payload: ErasureReceiptPayload,
  key: ErasureReceiptKey,
  pqKey?: MlDsaEvidenceKey,
): ErasureReceiptEnvelope {
  const bytes = Buffer.from(canonicalizeJson(payload), "utf8");
  const signature =
    key.alg === "Ed25519"
      ? sign(null, bytes, key.key)
      : createHmac("sha256", key.secret).update(bytes).digest();
  return {
    typ: ERASURE_RECEIPT_TYPE,
    alg: key.alg,
    ...(key.alg === "Ed25519" ? { kid: key.kid } : {}),
    payload,
    signature: signature.toString("base64url"),
    ...(key.alg === "Ed25519" && pqKey !== undefined
      ? {
          signatures: signHybrid(bytes, {
            ed25519: { privateKey: key.key, kid: key.kid },
            pq: pqKey,
          }),
        }
      : {}),
  };
}

/**
 * Verify a receipt envelope. Any bit change in the payload or the signature
 * yields `false` (Property 5). The key must match the envelope's `alg`.
 *
 * When the envelope carries the hybrid `signatures[]` array it is verified too,
 * fail-closed: a present-but-invalid ML-DSA-65 entry fails the receipt even
 * though the legacy Ed25519 signature is valid. Pass `pqKey` to verify against
 * a post-quantum key, and `requirePq` to demand one.
 */
export function verifyReceipt(
  envelope: ErasureReceiptEnvelope,
  key: ErasureReceiptKey,
  options: {
    readonly pqKey?: MlDsaEvidenceKey;
    readonly requirePq?: boolean;
  } = {},
): boolean {
  if (envelope.typ !== ERASURE_RECEIPT_TYPE) return false;
  if (envelope.alg !== key.alg) return false;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(canonicalizeJson(envelope.payload), "utf8");
  } catch {
    return false;
  }
  const signature = Buffer.from(envelope.signature, "base64url");
  if (key.alg === "Ed25519") {
    let legacyValid = false;
    try {
      legacyValid = verify(null, bytes, key.key, signature);
    } catch {
      legacyValid = false;
    }
    if (!legacyValid) return false;
    // The hybrid array is optional; when absent the legacy check above is all
    // there is (unless PQ is demanded).
    return verifyHybrid(bytes, envelope.signatures, {
      ed25519: {
        publicKey: createPublicKey(key.key),
        kid: key.kid,
      },
      ...(options.pqKey !== undefined
        ? {
            pq: {
              publicKey: options.pqKey.publicKeyRaw,
              kid: options.pqKey.kid,
            },
          }
        : {}),
      ...(options.requirePq !== undefined
        ? { requirePq: options.requirePq }
        : {}),
    }).valid;
  }
  const expected = createHmac("sha256", key.secret).update(bytes).digest();
  return (
    expected.length === signature.length && timingSafeEqual(expected, signature)
  );
}

/** Build and sign a receipt for a completed operation in one step. */
export function createSignedReceipt(
  operation: ErasureOperation,
  key: ErasureReceiptKey,
  completedAt?: string,
  pqKey?: MlDsaEvidenceKey,
): ErasureReceiptEnvelope | undefined {
  const payload = buildReceiptPayload(operation, completedAt);
  if (payload === undefined) return undefined;
  return signReceipt(payload, key, pqKey);
}
