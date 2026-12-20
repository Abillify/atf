<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 80. Hybrid post-quantum signatures for long-lived evidence

Date: 2026-12-20

## Status

Accepted. The architecture-deciding spike (WS27-T01) and the specification
reading (WS27-T02) are recorded below; the decision text — envelope format,
verification rules, key handling, `kid` rule, artifact order, performance — is
complete as of WS27-T03. Implementation is purely additive
(docs/STABILITY.md): without `EVIDENCE_PQ_SIGNING_KEY` configured, nothing
changes.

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

## Envelope format

Additive only. Every signed artifact keeps its existing top-level
`algorithm`/`kid`/`signature` (Ed25519) so verifiers built before this change
keep working unchanged, and gains a `signatures` array carrying both
algorithms over the **same** canonical bytes that the legacy field covers:

```json
{
  "...": "existing fields unchanged, incl. legacy algorithm/kid/signature (Ed25519)",
  "signatures": [
    { "alg": "EdDSA",     "kid": "<b64url sha256 of Ed25519 pub>", "sig": "<b64url>" },
    { "alg": "ML-DSA-65", "kid": "<b64url sha256 of ML-DSA pub>",  "sig": "<b64url>" }
  ]
}
```

- `alg` uses the RFC 9964 / JOSE names verbatim (`EdDSA`, `ML-DSA-65`), so an
  external verifier picks an entry by a registered name rather than by
  position.
- Entries are ordered EdDSA first, ML-DSA-65 second, and the array is written
  only when the PQ key is configured — an artifact signed without it has no
  `signatures` field at all, which is what older artifacts look like today.
- `sig` is base64url of the raw signature (64 bytes Ed25519, 3309 bytes
  ML-DSA-65): the raw signing output of FIPS 204, as RFC 9964 §5 requires —
  no ASN.1 wrapper.
- The canonical bytes are produced exactly as today; the hybrid step never
  re-canonicalizes an artifact, because that would change the digest the
  legacy Ed25519 signature covers and invalidate existing artifacts.

### Deviation: the AI-BOM uses JSF multisignature, not `signatures[]`

The flow AI-BOM is a CycloneDX 1.6 document, whose root schema is
`additionalProperties: false` — a generic top-level `signatures` array is
invalid there, and its `signature` member is a `$ref` to JSF 0.82, which
allows exactly three shapes: a simple `signer`, a `{ "signers": [...] }`
multisignature, or a `{ "chain": [...] }`. The AI-BOM therefore deviates from
the envelope above in two ways, both forced by the standard rather than
chosen:

- With the PQ key configured the AI-BOM switches from the simple signer to
  the JSF **multisignature**: `signature.signers` holds the Ed25519 signer
  first and the ML-DSA-65 signer second, over the same canonical bytes as
  before (the document minus its `signature` member). This is the one place
  where "legacy fields stay readable" does not hold: a pre-PQ reader that
  reads `signature.value` directly must understand `signers[]` once PQ
  signing is enabled. Without the PQ key the document stays byte-identical
  to the simple-signer form, so the switch only happens together with the
  key rollout.
- The JSF `algorithm` member is a JWA enum or a `format: uri` string, and
  `ML-DSA-65` is neither (RFC 9964 registers the JWK type, not a JWA alg).
  The PQ signer therefore names its algorithm with the URI
  `urn:atf:alg:ml-dsa-65`, validated against the official CycloneDX/JSF
  schema in the tests. Verification applies the same rules as
  `verifyHybrid`: Ed25519 signer required and must verify, a present PQ
  signer must verify (no downgrade), unknown algorithms are ignored.

## Verification rules

`verifyHybrid(bytes, envelope, { requirePq })`, synchronous, fail-closed:

1. The Ed25519 signature must verify — always, exactly as before. The hybrid
   envelope adds assurance; it never removes the existing requirement.
2. If a `ML-DSA-65` entry is **present**, it must verify. A present-but-invalid
   PQ signature is always an error, never a downgrade: an attacker who can
   tamper with signatures must not gain acceptance by replacing a valid PQ one
   with a broken one.
3. If `requirePq` is set, a valid `ML-DSA-65` entry must also be **present**.
   Absence without `requirePq` is accepted — that is the migration window for
   artifacts signed before the key existed and for deployments that never
   enable PQ.
4. A `kid` in an entry must match the key it is verified against; an unknown
   `kid` is an error rather than a skip, so a rotated-key mismatch surfaces
   instead of silently passing on the other entry.
5. Unknown `alg` values in `signatures` are ignored, not rejected — a future
   third algorithm must not break today's verifier.

`scripts/atf-verify.ts` gets `--require-pq` for every artifact option (T09);
that is how an auditor asserts a delivered artifact is post-quantum protected
rather than merely Ed25519-signed.

### Why the posture reports PQ as information, never as a deduction (WS27-T10)

The `evidence_key` posture check reports whether `EVIDENCE_PQ_SIGNING_KEY` is
active — but a deployment without it stays `ok` and keeps its score. Three
reasons, deliberately:

1. **Ed25519-only remains a supported configuration.** This ADR is additive
   (docs/STABILITY.md): flipping the posture to `warn` the moment a key is
   optional would make the "unset = no behavioural change" promise false in
   the one place operators actually look.
2. **The threat is future-dated and operator-owned.** PQ signing defends
   against harvest-now-decrypt-later over a multi-year retention window. How
   much of that risk an operator accepts — and when the second key material
   lands in their secret store — is a deployment decision, not a capability
   gap of the running system. The posture scores what the system does, not
   which future-risk posture the operator chose.
3. **Enforcement already exists where it belongs.** An auditor who needs PQ
   uses `atf-verify --require-pq` (exit 1 on absence) or a delivery gate
   around it; making the generic posture a second, blunt enforcement point
   would penalise every deployment that has not rolled out the key yet
   without giving the auditor anything the flag does not.

The message therefore names PQ as active (hybrid, ADR 0080) or as not enabled
(informational), and notes when `EVIDENCE_PQ_SIGNING_KEY` is set without
`EVIDENCE_SIGNING_KEY` — there the hybrid envelope is never emitted, so the
key silently does nothing.

## Key handling (D-19)

`EVIDENCE_PQ_SIGNING_KEY` / `EVIDENCE_PQ_SIGNING_KEY_FILE`, one key per purpose
(D-19), format identical to `RECEIPT_PQ_SIGNING_KEY`: base64 of the 32-byte
seed, which RFC 9964 §4 mandates as the only private representation. Absent →
no behavioral change anywhere; off by default, listed in the secrets list like
the other key material. Rotation follows the existing evidence-key practice:
publish the new JWK before signing with it, keep the old entry until every
artifact signed with it has aged out of its retention period — for
long-retention evidence those old PQ entries live for years, which is the
whole point of this ADR.

## Artifact order

Rolled out one artifact per commit (T08), most-exposed first, so a problem
surfaces on a small surface before the trust-critical ones change: erasure
receipt → evidence bundle → audit anchor → AI-BOM → release receipt →
reference proof pack (WS-20) → OSCAL export (WS-24) → IFC proof (WS-23). Each
step adds a test asserting both signatures with the key configured and
Ed25519-only without it.

## Performance

ML-DSA-65 is markedly larger than Ed25519 — signature 3309 bytes vs 64, public
key 1952 bytes vs 32 — and slower per operation. Accepted deliberately: these
artifacts are signed rarely (per anchor, per bundle, per release) and verified
rarely, so the cost lands on operations that are not on a request path, while
the protection window is years. The JWKS grows by one entry per evidence key.
Wall-clock numbers (median over 1000 sign/verify runs, both algorithms) are
measured in WS27-T11 and published in `docs/BENCHMARKS.md` rather than
estimated here.

## Consequences

- No async migration of the ~12 call sites of `signEvidenceBytes`
  (audit-anchor, audit-log, evidence-bundle, erasure-receipt, aibom,
  posture, dossier, citation-impact, flow-release, smt-invariants, and the
  evidence-jwks / atf-jwks / explain routes).
- Verification stays fail-closed: a present-but-invalid ML-DSA signature is
  always an error; absence is acceptable until `requirePq` is set.
- Signature size grows from 64 bytes (Ed25519) to 64 + 3309 bytes per
  signed artifact when PQ is enabled; measured in WS27-T11.
