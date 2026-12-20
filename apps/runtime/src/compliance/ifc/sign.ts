// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Signing and content digest for `atf.ifc-proof/1` documents (WS23-T07,
 * ADR 0077 §7). Mirrors the AI-BOM pattern (`compliance/aibom.ts`,
 * ADR-0069 decision 5): the signature covers the canonical JSON of the
 * document without its `signature` member; the stable content digest
 * additionally drops `createdAt`, so re-generating an identical proof later
 * verifies equal while the generation timestamp may differ.
 *
 * With an ML-DSA-65 companion key (ADR 0080, WS27-T08) the proof gains the
 * additive `signatures` envelope (EdDSA first, ML-DSA-65 second) over the
 * same canonical bytes; without the key the document stays byte-identical
 * to the Ed25519-only form. Neither signature field enters the signing
 * bytes or the content digest.
 *
 * Pure: no I/O, no clock. Verification never throws — malformed documents or
 * signatures simply verify as `false`.
 */

import { canonicalizeForBundleHash } from "../../observability/evidence-bundle.js";
import {
  signEvidenceBytes,
  verifyEvidenceBytes,
  type Ed25519EvidenceKey,
} from "../../observability/evidence-key.js";
import {
  signHybrid,
  verifyHybrid,
  type MlDsaEvidenceKey,
} from "../../observability/evidence-key-pq.js";
import { sha256Hex } from "../../receipts/receipt-builder.js";
import type { IfcProof } from "./analyze.js";

/**
 * Canonical bytes covered by the signature: the proof without its
 * `signature` and `signatures` members (mirrors `aibomSigningBytes`).
 */
export function ifcProofSigningBytes(proof: IfcProof): string {
  const { signature: _signature, signatures: _signatures, ...unsigned } = proof;
  return canonicalizeForBundleHash(unsigned);
}

/**
 * Stable content digest (`sha256:<hex>`): canonical JSON without
 * `createdAt`, `signature` and `signatures`. This — not the document hash —
 * is what consumers (AI-BOM reference in WS23-T10, `atf-verify` in WS23-T09)
 * should bind to.
 */
export function ifcProofContentDigest(proof: IfcProof): string {
  const {
    signature: _signature,
    signatures: _signatures,
    createdAt: _createdAt,
    ...unsigned
  } = proof;
  return `sha256:${sha256Hex(canonicalizeForBundleHash(unsigned))}`;
}

/**
 * Sign the proof with the Ed25519 evidence key (ADR 0077 §7). With an
 * ML-DSA-65 companion key the document gains the additive `signatures`
 * envelope of ADR 0080 over the same canonical bytes.
 */
export function signIfcProof(
  proof: IfcProof,
  key: Ed25519EvidenceKey,
  pqKey?: MlDsaEvidenceKey,
): IfcProof {
  const bytes = ifcProofSigningBytes(proof);
  return {
    ...proof,
    signature: {
      alg: "EdDSA",
      kid: key.kid,
      sig: signEvidenceBytes(key, bytes),
    },
    ...(pqKey !== undefined
      ? { signatures: signHybrid(bytes, { ed25519: key, pq: pqKey }) }
      : {}),
  };
}

/**
 * Verify the proof signature against a raw Ed25519 public key. Never throws;
 * a document without a signature verifies as `false`. When `expectedKid` is
 * provided, the signature's `kid` must match it.
 *
 * When the proof carries a hybrid envelope (ADR 0080), every entry must
 * verify too: a present-but-invalid ML-DSA-65 entry, or an envelope without
 * a PQ verification key, fails even if the Ed25519 signature is valid (no
 * downgrade). `requirePq` additionally demands a valid PQ entry.
 */
export function verifyIfcProofSignature(
  proof: IfcProof,
  publicKey: Uint8Array,
  expectedKid?: string,
  options: { pqPublicKey?: Uint8Array; pqKid?: string; requirePq?: boolean } = {},
): boolean {
  try {
    const signature = proof.signature;
    if (signature === undefined) return false;
    if (expectedKid !== undefined && signature.kid !== expectedKid) return false;
    const bytes = ifcProofSigningBytes(proof);
    if (!verifyEvidenceBytes(publicKey, bytes, signature.sig)) return false;
    return verifyHybrid(bytes, proof.signatures, {
      ed25519: { publicKey, kid: signature.kid },
      ...(options.pqPublicKey !== undefined
        ? {
            pq: {
              publicKey: options.pqPublicKey,
              ...(options.pqKid !== undefined ? { kid: options.pqKid } : {}),
            },
          }
        : {}),
      ...(options.requirePq === true ? { requirePq: true } : {}),
    }).valid;
  } catch {
    return false;
  }
}
