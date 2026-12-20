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

## Specifications (WS27-T02)

Read before writing any code, as required by the plan. Versions verified
against the primary sources in December 2026:

- **FIPS 204** (NIST, *Module-Lattice-Based Digital Signature Standard*,
  published 2024-08-13). ML-DSA-65 is the parameter set of Table 1:
  public key 1952 bytes, private key 4032 bytes **expanded**, signature
  3309 bytes. A private key has two expressions — the 32-byte seed `ξ` and
  the expanded `sk` produced by `KeyGen_internal`. §7.2 defines the key and
  signature encodings (`pkEncode`/`pkDecode`, `skEncode`/`skDecode`), §7.2
  the signing procedure used here.
- **RFC 9964** (IETF, *ML-DSA for JOSE and COSE*, **Proposed Standard,
  published May 2026** — this superseded the draft the earlier note assumed).
  It registers `kty: "AKP"` ("Algorithm Key Pair"), the JOSE `alg` strings
  `ML-DSA-44`/`-65`/`-87` (COSE values -48/-49/-50), and the key parameters
  `pub` (-1) / `priv` (-2).

What the two documents require, and what follows for us:

- **Public JWK (§3, §5).** `alg` is REQUIRED for every AKP key, `pub` is
  REQUIRED and holds the `pkEncode`d public key, `priv` MUST NOT appear in a
  public key; JWK values are base64url. `{ kty: "AKP", alg: "ML-DSA-65",
  pub }` — exactly what `scitt.ts` publishes — is therefore the format to
  reuse, not a second one to invent.
- **Private key (§4).** `priv` MUST be the seed and MUST be 32 bytes; the
  expanded form is deliberately unsupported so that COSE and JOSE share one
  representation. Our config format (base64 32-byte seed in
  `EVIDENCE_PQ_SIGNING_KEY`) is already spec-conformant. Bun's 54-byte
  PKCS#8 export is only an in-memory import form and must never become the
  stored or published encoding.
- **Signing (§5, §7.2).** `ctx` MUST be the empty string, and only pure
  ML-DSA is registered — HashML-DSA is explicitly out of scope, because its
  verify routine differs. So the envelope names `alg: "ML-DSA-65"` and signs
  the canonical bytes directly; a pre-hashed payload or a `ctx` string would
  silently produce a signature no conforming verifier accepts.
- **`kid` (§6) — the one place we knowingly diverge.** RFC 9964 defines the
  thumbprint of an AKP key as the RFC 7638 JWK Thumbprint over `alg`, `kty`,
  `pub`. `scitt.ts` and `evidence-key.ts` instead use base64url SHA-256 over
  the **raw public key bytes**, a house convention chosen so one `kid` rule
  covers Ed25519 and ML-DSA alike and `--kid` works uniformly. The decision
  is to keep the house rule for the hybrid envelope (consistency inside the
  ATF evidence chain beats interop with third-party JOSE tooling here, and
  the divergence is invisible as long as both key types are published in the
  same JWKS). Recorded so nobody later "fixes" one side and splits the
  convention.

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
  format is invented. WS27-T02 confirmed this against FIPS 204 and RFC 9964
  (see above): the seed-only private key and the `AKP`/`pub` public JWK are
  both what the standard mandates.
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
