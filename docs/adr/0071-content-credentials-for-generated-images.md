<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 71. Content credentials for generated images

Date: 2026-12-14

## Status

Proposed. Supports `docs/EU-AI-ACT.md` (Art. 50 Abs. 2 — machine-readable marking
of AI-generated content) and reuses the isolation shape of
[ADR-0028](0028-converter-isolation-sidecar.md). Depends on the proxy receipt
plumbing of `apps/runtime/src/routes/proxy-endpoint-receipt.ts` (approver-rule lineage);
the signing material is configured through `C2PA_SIGNING_KEY` (decision 5).

## Context

`POST /v1/images/generations` (`apps/runtime/src/routes/proxy-endpoints.ts`)
proxies an OpenAI-compatible upstream and returns its `data` items unchanged —
each item carries either `b64_json` or `url`
(`callImagesUpstream`, `apps/runtime/src/routes/proxy-endpoints-upstream.ts`).
Only `prompt`, `n` and `size` are forwarded; `response_format` is deliberately
not a client-controlled parameter, so the item shape is an operator/entry
property, not a request property. The decision receipt records the *shape* of
the answer (`b64_json` vs `url` per item) but never the image bytes.

Art. 50 Abs. 2 AI Act requires machine-readable marking of synthetic audio,
image, video or text content. The interoperable, auditable way to do this for
images is C2PA Content Credentials: a signed manifest embedded in (or shipped
alongside) the asset. This ADR fixes the specification level, the implementation
landscape, the licensing position, and — following ADR-0028 — whether signing
happens in-process or in an isolated sidecar.

### Specification facts (C2PA 2.3, December 2025)

- Current specification version: **2.3**. The claim is `c2pa.claim.v2` (CBOR,
  deterministic encoding); `created_assertions` is required.
- A standard manifest (`c2ma`) requires **exactly one hard binding** of the
  asset bytes (`c2pa.hash.data`, `c2pa.hash.boxes`, `c2pa.hash.collection.data`
  or `c2pa.hash.bmff.v3`). Tampering with the asset fails the binding with the
  validation failure `assertion.dataHash.mismatch`.
- A manifest must contain a `c2pa.created` or `c2pa.opened` action; the current
  actions assertion is `c2pa.actions.v2`. AI-generated content is declared with
  `digitalSourceType =
  http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia`.
- Embedding (spec Appendix A): PNG → ancillary private chunk `caBX` (recommended
  before `IDAT`); JPEG → APP11 segments (JUMBF boxes as in JPEG XT, ISO/IEC 18477-3);
  WebP → RIFF chunk (A.3.7). External (unembedded)
  manifests use the media type `application/c2pa` (the older
  `application/x-c2pa-manifest-store` is deprecated) and are discoverable over
  HTTP via an RFC 8288 `Link` header with `rel=c2pa-manifest`.
- Crypto/trust (since 2.0): **only X.509 end-entity certificates may sign**
  (no raw keys), with the `digitalSignature` key usage and a non-empty EKU
  extension; since 2.2 the C2PA Trust List recognises only the
  `c2pa-kp-claimSigning` EKU. Signatures are COSE `Sig_structure`
  (`COSE_Sign1`, detached) over the CBOR claim; RFC 3161 time-stamps
  (`sigTst2`/CTT) are optional.
- Validation is layered: **Well-Formed** (structure) → **Valid** (signature plus
  certificate validity plus content binding) → **Trusted** (the validator's trust
  list recognises the signing credential). A self-signed certificate can produce
  a *Valid* manifest but never a *Trusted* one — ATF deployments must document
  this and, where trust-list recognition matters, obtain a certificate from a
  C2PA Trust List entry (see decision 5).
- Custom assertion labels must satisfy the spec's `entity-component` ABNF
  (reversed-domain convention); `io.atf.receipt` is valid.

### Implementation landscape

| Option | State | License | Notes |
| --- | --- | --- | --- |
| `c2pa-rs` (reference Rust library) | active | MIT | The spec's reference implementation; everything below wraps it. |
| `c2patool` CLI | active, v0.29.1 | Apache-2.0 / MIT | Prebuilt Linux x86_64 / macOS / Windows binaries; manifest JSON + key material on the command line; `c2patool-service-example` shows the service-wrapper pattern. |
| `@contentauth/c2pa-node` (npm, from `contentauth/c2pa-js` `packages/c2pa-node`) | active | MIT | Neon/N-API native binding over `c2pa-rs`; `engines: node >= 22`; the native binary is fetched/extracted at install time (`cargo-cp-artifact`, `unzipper`), not a plain prebuilt platform package. |
| `c2pa-node` (npm) | archived | MIT | Old binding, superseded. |
| `c2pa-node-v2` | archived | MIT | Superseded. |

### Bun compatibility

`@contentauth/c2pa-node` is a Neon N-API addon. Bun implements N-API, but the
combination is not certified upstream (the package declares `node >= 22` and its
CI runs Node), and the install-time binary download/extraction is exactly the
kind of supply-chain step this repository keeps out of production images. This
lane cannot certify Bun behaviour from the outside; the decision below therefore
does not depend on it. **Assumption:** if a future in-process attempt is made, it
must be proven against the pinned Bun version in CI before it may ship.

### Licensing

The supply-chain allowlist
(`scripts/generate-supply-chain.ts`, `ALLOWED_LICENSE_EXPRESSIONS`) accepts
`MIT` and `Apache-2.0`. Both `@contentauth/c2pa-node` (MIT) and `c2patool`
(Apache-2.0/MIT) are inside the allowlist. Vendored license texts follow
`licenses/README.md` if a dependency is added.

## Decision

1. **Specification level: C2PA 2.3.** Manifests are built to the 2.3 rules above
   (claim v2, `c2pa.actions.v2`, one hard binding, X.509-only signing). The
   version is recorded in the manifest tooling field so future readers can tell
   which profile produced an asset.
2. **Implementation: the reference Rust stack via `c2patool`, not an in-process
   Node binding.** ATF never links a native C2PA library into the runtime.
   Instead the runtime talks to a **sidecar** that wraps `c2patool`
   (pinned version, digest-pinned container image), following the ADR-0028
   converter pattern: Unix-socket request/response, no network for the sidecar,
   read-only rootfs, seccomp; when the sidecar is unavailable the request fails
   visibly (`C2PA_UNAVAILABLE`) — never a silently unsigned image.
   Rationale: (a) Bun compatibility of the Neon binding is unproven and the
   install-time binary fetch conflicts with the supply-chain gates; (b) media
   parsing (PNG/JPEG/WebP) is exactly the attack surface ADR-0028 isolates;
   (c) the CLI is the upstream-tested surface and its JSON validation report is
   the same one the CI reference validator uses (decision 6), so signing and
   verification share one implementation.
   The sidecar contract is minimal: `{ image bytes, manifest JSON, key, cert
   chain } → { signed asset bytes }` plus `{ asset bytes } → validation report`.
   The key travels in each request over the Unix socket, because `c2patool`
   needs it locally to sign; see Consequences for the trade-off.
3. **`C2PA_MODE=off|embed|sidecar` (default `off`).** `embed` requires the
   sidecar and embeds the manifest into `b64_json` items (PNG `caBX`, JPEG APP11,
   WebP RIFF). `sidecar` never touches the bytes: the signed manifest travels as
   a base64 `c2pa_manifest` field (media type `application/c2pa`) next to the
   image reference. Items whose upstream shape is `url` always get the sidecar field: ATF does
   not serve proxy images from its own storage and must not rewrite
   third-party URLs. The hard binding still needs the asset bytes, so the
   Runtime downloads the image once through the Egress_Guard (same host,
   size and redirect rules as every other outbound call, bounded by the
   signing size limit) and hashes what it received. The binding is therefore
   only as good as the provider serving identical bytes at that URL; if the
   download fails, the request fails (`C2PA_UNAVAILABLE`) rather than
   returning an unsigned item. The limitation is documented in
   `docs/runbooks/c2pa-certificates.md`.
4. **Manifest content**: `c2pa.created` action with
   `digitalSourceType = trainedAlgorithmicMedia`, the resolved model id, the
   generation timestamp, and a custom assertion `io.atf.receipt` carrying the
   proxy receipt id and content hash. **No prompt content** — prompts may hold
   PII and are already covered by the vault/receipt separation.
5. **Signing material**: `C2PA_SIGNING_KEY` (PKCS#8/PEM, never
   logged) plus an X.509 end-entity chain with `digitalSignature` KU and the
   `c2pa-kp-claimSigning` EKU. The operator documentation covers both paths:
   self-signed (Valid, not Trusted) and CA-issued for trust-list recognition.
6. **Verification**: CI pins the `c2patool` binary (digest) and
   validates produced manifests, including a negative test (tampered image →
   `assertion.dataHash.mismatch`). `atf-verify --c2pa <image>` checks the
   manifest and its `io.atf.receipt` linkage against the receipt store.

## Consequences

- Art. 50 Abs. 2 marking becomes a deployable platform capability with an
  explicit opt-in; until the mode is enabled, `docs/EU-AI-ACT.md` keeps the
  honest gap statement, worded as content credentials, not an invisible
  watermark: C2PA is provenance metadata, not steganography.
- One more optional container in production topologies (the C2PA sidecar), with
  the same operational contract as the ADR-0028 converter sidecar.
- The sidecar holds the signing key for the duration of each request, so the
  isolation boundary protects the Runtime from the media parsers but not the
  key from a compromised sidecar. This is a deliberate trade-off: the sidecar
  contract hands the key to `c2patool`, which signs locally; moving the key
  behind a separate signing service is possible later without changing the
  manifest format, but is out of scope here. Deployed as
  `docs/runbooks/c2pa-certificates.md` prescribes — its own container without
  network, read-only root filesystem, seccomp — a compromised parser has no
  channel to exfiltrate the key except its signed output; a sidecar that
  shares a network namespace (for example a second container in the Runtime
  pod) loses that property, which is why the runbook asks for its own
  container. Either way, use a dedicated signing certificate for C2PA, never a
  key shared with other signing purposes.
- No new runtime npm dependency in the default build; the only new artifacts
  are the pinned sidecar image and the CI validator binary. A future
  in-process binding stays excluded unless Bun compatibility is proven in CI
  and the install-time fetch is removed from the production path.
- Images served as third-party `url` items cannot carry embedded credentials;
  the sidecar field is the documented fallback, and API clients must be told
  (in `docs/`) that embedding depends on the entry's response shape.
- Self-signed deployments produce Valid-but-not-Trusted manifests; support and
  documentation must set that expectation rather than promise trust-list
  recognition.
