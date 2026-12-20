// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Detached Ed25519 signatures for OSCAL exports (WS24-T11, ADR 0078
 * decision 6).
 *
 * An OSCAL document must stay consumable by third-party tooling that knows
 * nothing about ATF, so — unlike AI-BOM or the IFC proof, which are
 * ATF-internal formats — the signature does NOT ride inside the JSON. Each
 * export `oscal/<name>.json` gets a sibling `oscal/<name>.json.sig.json`
 * following the reference-pack pattern (ADR 0074, `manifest.sig.json`): the
 * signature member `{ algorithm: "Ed25519", keyId, value }` split out into
 * its own file. Because the signature never enters the document, the OSCAL
 * file stays schema-valid against the official schema with
 * `additionalProperties: false`.
 *
 * The signed bytes are the canonical JSON of the document exactly as
 * serialized (`canonicalizeForBundleHash`, the same canonicalization as
 * AI-BOM and reference pack), so a verifier that re-reads the file from disk
 * covers the same bytes the signer covered — no re-serialization drift.
 * Signing uses the shared Ed25519 evidence key (`observability/evidence-key.ts`,
 * ADR 0030); verification is offline against the published JWKS via
 * `atf-verify --oscal <file> --sig <sig>`.
 *
 * With an ML-DSA-65 companion key (ADR 0080, WS27-T08) the detached signature
 * file gains an additive `signatures` array (EdDSA first, ML-DSA-65 second)
 * over the same canonical bytes; the OSCAL document itself never changes, so
 * third-party schema validation is untouched. Without the companion key the
 * signature file stays byte-identical to the Ed25519-only form.
 */

import { canonicalizeForBundleHash } from "../../observability/evidence-bundle.js";
import {
  type Ed25519EvidenceKey,
  signEvidenceBytes,
  verifyEvidenceBytes,
} from "../../observability/evidence-key.js";
import {
  type EvidenceSignature,
  type MlDsaEvidenceKey,
  signHybrid,
  verifyHybrid,
} from "../../observability/evidence-key-pq.js";

/**
 * File-name convention for the detached signature: the document path with
 * `.sig.json` appended (`oscal/component-definition.json` →
 * `oscal/component-definition.json.sig.json`).
 */
export function oscalSignatureFileName(documentPath: string): string {
  return `${documentPath}.sig.json`;
}

/** The detached signature file shape (same member as the AI-BOM signature). */
export interface OscalDetachedSignature {
  algorithm: "Ed25519";
  keyId?: string;
  /** base64url Ed25519 signature over the canonical JSON of the document. */
  value: string;
  /**
   * Hybrid envelope (ADR 0080): present only when the export ran with an
   * ML-DSA-65 companion key. EdDSA entry first, ML-DSA-65 second, both over
   * the same canonical bytes the `value` member covers. The OSCAL document
   * is never touched, so its official-schema validity is unaffected.
   */
  signatures?: EvidenceSignature[];
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function isEvidenceSignatureEntry(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    Object.keys(entry).every((k) => k === "alg" || k === "kid" || k === "sig") &&
    typeof entry.alg === "string" &&
    entry.alg.length > 0 &&
    typeof entry.kid === "string" &&
    entry.kid.length > 0 &&
    typeof entry.sig === "string" &&
    BASE64URL_RE.test(entry.sig)
  );
}

/**
 * Structural gate for an untrusted signature file: `atf-verify` parses every
 * `.sig.json` through this before trusting any field (mirrors the manifest
 * schemas of the other artifact modes). Unknown members are rejected.
 */
export function isOscalDetachedSignature(
  value: unknown,
): value is OscalDetachedSignature {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.some(
      (k) => k !== "algorithm" && k !== "keyId" && k !== "value" && k !== "signatures",
    )
  ) {
    return false;
  }
  if (obj.algorithm !== "Ed25519") return false;
  if (typeof obj.value !== "string" || !BASE64URL_RE.test(obj.value)) {
    return false;
  }
  if (
    obj.keyId !== undefined &&
    (typeof obj.keyId !== "string" || obj.keyId.length === 0)
  ) {
    return false;
  }
  if (
    obj.signatures !== undefined &&
    !(Array.isArray(obj.signatures) && obj.signatures.length > 0 && obj.signatures.every(isEvidenceSignatureEntry))
  ) {
    return false;
  }
  return true;
}

/** Serialize the signature file the way the export writes it (stable keys). */
export function serializeOscalSignatureFile(
  signature: OscalDetachedSignature,
): string {
  const doc: Record<string, unknown> = { algorithm: signature.algorithm };
  if (signature.keyId !== undefined) doc.keyId = signature.keyId;
  doc.value = signature.value;
  if (signature.signatures !== undefined) doc.signatures = signature.signatures;
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Sign an OSCAL document, detached: returns the signature member to write to
 * `<document>.sig.json`. The document is passed as the exact serialized text
 * that will be published — the signature covers its canonical JSON, so a
 * verifier re-reading the file from disk signs the same bytes.
 *
 * With an ML-DSA-65 companion key the result gains the additive `signatures`
 * envelope of ADR 0080 over the same canonical bytes; without it the file is
 * byte-identical to the Ed25519-only form.
 */
export function signOscalDocument(
  key: Ed25519EvidenceKey,
  documentJson: string,
  pqKey?: MlDsaEvidenceKey,
): OscalDetachedSignature {
  const canonical = canonicalizeForBundleHash(JSON.parse(documentJson));
  return {
    algorithm: "Ed25519",
    keyId: key.kid,
    value: signEvidenceBytes(key, canonical),
    ...(pqKey !== undefined
      ? { signatures: signHybrid(canonical, { ed25519: key, pq: pqKey }) }
      : {}),
  };
}

/**
 * Verify a detached signature over an OSCAL document against a raw Ed25519
 * public key. Never throws — a malformed signature simply verifies as
 * `false`. The document is canonicalized before signing bytes are compared,
 * matching {@link signOscalDocument}.
 *
 * When the signature file carries a hybrid envelope (ADR 0080), every entry
 * must verify too: a present-but-invalid ML-DSA-65 entry, or an envelope
 * without a PQ verification key, fails even if the Ed25519 signature is valid
 * (no downgrade). `requirePq` additionally demands a valid PQ entry.
 */
export function verifyOscalDocumentSignature(
  publicKey: Uint8Array,
  documentJson: string,
  signature: OscalDetachedSignature,
  options: { pqPublicKey?: Uint8Array; pqKid?: string; requirePq?: boolean } = {},
): boolean {
  let canonical: string;
  try {
    canonical = canonicalizeForBundleHash(JSON.parse(documentJson));
  } catch {
    return false;
  }
  if (!verifyEvidenceBytes(publicKey, canonical, signature.value)) {
    return false;
  }
  return verifyHybrid(canonical, signature.signatures, {
    ed25519: {
      publicKey,
      ...(signature.keyId !== undefined ? { kid: signature.keyId } : {}),
    },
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
}
