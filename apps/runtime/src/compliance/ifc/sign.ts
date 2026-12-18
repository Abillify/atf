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
 * Pure: no I/O, no clock. Verification never throws — malformed documents or
 * signatures simply verify as `false`.
 */

import { canonicalizeForBundleHash } from "../../observability/evidence-bundle.js";
import {
  signEvidenceBytes,
  verifyEvidenceBytes,
  type Ed25519EvidenceKey,
} from "../../observability/evidence-key.js";
import { sha256Hex } from "../../receipts/receipt-builder.js";
import type { IfcProof } from "./analyze.js";

/**
 * Canonical bytes covered by the signature: the proof without its
 * `signature` member (mirrors `aibomSigningBytes`).
 */
export function ifcProofSigningBytes(proof: IfcProof): string {
  const { signature: _signature, ...unsigned } = proof;
  return canonicalizeForBundleHash(unsigned);
}

/**
 * Stable content digest (`sha256:<hex>`): canonical JSON without
 * `createdAt` and without `signature`. This — not the document hash — is
 * what consumers (AI-BOM reference in WS23-T10, `atf-verify` in WS23-T09)
 * should bind to.
 */
export function ifcProofContentDigest(proof: IfcProof): string {
  const { signature: _signature, createdAt: _createdAt, ...unsigned } = proof;
  return `sha256:${sha256Hex(canonicalizeForBundleHash(unsigned))}`;
}

/** Sign the proof with the Ed25519 evidence key (ADR 0077 §7). */
export function signIfcProof(proof: IfcProof, key: Ed25519EvidenceKey): IfcProof {
  return {
    ...proof,
    signature: {
      alg: "EdDSA",
      kid: key.kid,
      sig: signEvidenceBytes(key, ifcProofSigningBytes(proof)),
    },
  };
}

/**
 * Verify the proof signature against a raw Ed25519 public key. Never throws;
 * a document without a signature verifies as `false`. When `expectedKid` is
 * provided, the signature's `kid` must match it.
 */
export function verifyIfcProofSignature(
  proof: IfcProof,
  publicKey: Uint8Array,
  expectedKid?: string,
): boolean {
  try {
    const signature = proof.signature;
    if (signature === undefined) return false;
    if (expectedKid !== undefined && signature.kid !== expectedKid) return false;
    return verifyEvidenceBytes(publicKey, ifcProofSigningBytes(proof), signature.sig);
  } catch {
    return false;
  }
}
