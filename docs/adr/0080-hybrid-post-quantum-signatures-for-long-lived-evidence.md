<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 80. Hybrid post-quantum signatures for long-lived evidence

Date: 2026-12-20

## Status

Proposed. This ADR records the architecture-deciding spike of WS-27
(WS27-T01); the full decision text (envelope format details, verification
rules, key handling, kid rule, artifact order, performance) is completed by
WS27-T03. Implementation is purely additive (docs/STABILITY.md): without
`EVIDENCE_PQ_SIGNING_KEY` configured, nothing changes.

## Context

Long-retention evidence artifacts (erasure receipts, evidence bundles, audit
anchors, AI-BOM, release receipts, the reference proof pack, the OSCAL
export, the IFC proof) are today signed only with Ed25519
(`observability/evidence-key.ts`, synchronous `node:crypto`, `kid` =
base64url SHA-256 of the public key). Only the root of the SCITT receipt log
is post-quantum protected (`receipts/scitt.ts`, WebCrypto, async,
`RECEIPT_PQ_SIGNING_KEY`). An adversary with a future quantum computer could
retroactively forge the Ed25519-only artifacts; signing them additionally
with ML-DSA-65 (FIPS 204) closes that window.

The architecture hinges on one question, answered by a spike (WS27-T01)
outside the repository:

> Can Bun sign ML-DSA-65 **synchronously** through `node:crypto`, so the
> existing synchronous evidence-signing paths stay synchronous?

## Spike findings (WS27-T01)

Verified on **Bun 1.4.4** (macOS, arm64), December 2026:

- `generateKeyPairSync("ml-dsa-65")` works. The PKCS#8 export is 54 bytes
  (a DER wrapper around the 32-byte seed); the SPKI export is 1974 bytes and
  ends with the 1952-byte raw public key.
- `sign(null, data, key)` and `verify(null, data, key, sig)` work
  synchronously with those keys. Signature size 3309 bytes (the expected
  ML-DSA-65 size). A tampered payload fails verification.
- **Interop with the existing WebCrypto path:** the last 32 bytes of the
  PKCS#8 export are exactly the seed that `crypto.subtle.importKey(
  "raw-seed", …, "ML-DSA-65")` accepts (the format `scitt.ts` already uses
  for `RECEIPT_PQ_SIGNING_KEY`). Signatures produced by either API verify
  under the other, so one seed serves both code paths.
- The WebCrypto JWK export (`{ kty: "AKP", alg: "ML-DSA-65", pub }`, RFC
  9964 §3, as used by `scitt.ts`) carries the same 1952-byte raw public key
  that is embedded in the SPKI, so the JWKS entry and a `kid` derived from
  the raw key bytes agree across both APIs.

## Decision

Yes — the synchronous path exists, so the hybrid signature is implemented
**directly in the synchronous evidence-key module** (`evidence-key.ts` or a
sibling `evidence-key-pq.ts`): no call site has to become async, and the
fail-closed synchronous verification paths (including `scripts/atf-verify.ts`)
keep their shape.

- One 32-byte seed (`EVIDENCE_PQ_SIGNING_KEY`, D-19 key handling) is the
  single source of truth; it is imported synchronously via PKCS#8 for
  signing/verifying and exposed in the JWKS in the **same** JWK shape as
  `scitt.ts` (`{ kty: "AKP", alg: "ML-DSA-65", pub }`) — no second key
  format is invented (WS27-T02 confirms against FIPS 204 / current JOSE).
- Artifacts gain an additive `signatures[]` envelope (EdDSA + ML-DSA-65 over
  the same canonical bytes); legacy fields stay readable by old verifiers.
- `RECEIPT_PQ_SIGNING_KEY` (SCITT log root) remains separate: different
  key material, different lifetime, different trust position. Reusing one
  key for both would couple the rotation of the receipt log to every
  evidence artifact.

## Consequences

- No async migration of the ~12 call sites of `signEvidenceBytes`
  (audit-anchor, audit-log, evidence-bundle, erasure-receipt, aibom,
  posture, dossier, citation-impact, flow-release, smt-invariants, and the
  evidence-jwks / atf-jwks / explain routes).
- Verification stays fail-closed: a present-but-invalid ML-DSA signature is
  always an error; absence is acceptable until `requirePq` is set.
- Signature size grows from 64 bytes (Ed25519) to 64 + 3309 bytes per
  signed artifact when PQ is enabled; measured in WS27-T11.
