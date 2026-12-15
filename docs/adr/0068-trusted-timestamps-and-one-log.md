<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 68. Trusted timestamps (RFC 3161) and one log for all evidence

Date: 2026-12-14

## Status

Accepted.

## Context

ATF already produces three kinds of tamper-evident artifacts, each anchored in
its own way:

- the **audit hash chain**, periodically signed at its tip and written outside
  the audit database (`AuditAnchorService`, ADR 0026, Ed25519 under ADR 0030);
- the **Decision_Receipt transparency log** (RFC 6962, ADR 0029/0039), whose
  signed tree heads are sealed periodically and can be witnessed by the
  external `atf-witness`;
- **Evidence Bundles** and the compliance **dossier**, which embed the anchor
  status at generation time.

What none of them has is a *trusted timestamp*: a third-party signature proving
that a given hash existed at a given time. An operator's own signature — even
an Ed25519 anchor verified via the published JWKS — proves consistency, not
time: the operator could have produced the whole trail later. RFC 3161
timestamp tokens from a Time Stamping Authority (TSA) close exactly this gap,
and an independent witness closes the weaker "was this tree head published and
seen by someone else" gap.

Two decisions shape this ADR, one of them a hard guardrail:

> ATF must remain fully operable
> without a paid timestamp provider. Timestamps are optional and additive; any
> RFC 3161 TSA works, including free public or self-operated ones; no feature,
> no posture-score maximum, and no production profile requires a TSA — let alone
> a qualified one. The documentation names no provider.

## Decision

### (a) RFC 3161 client in `@atf/security-kit`

A new module `packages/security-kit/src/tsa/` implements the RFC 3161 client:

- **Request**: `TimeStampReq` (v1) with a SHA-256 `messageImprint`, a random
  64-bit `nonce`, and `certReq = true`.
- **Transport**: HTTP `POST` of `application/timestamp-query`, response
  `application/timestamp-reply`, through the shared Egress_Guard (see below).
  No other transport, no provider-specific extensions.
- **Parsing**: ASN.1 via `@peculiar/asn1-schema` (MIT) with the published
  `@peculiar/asn1-x509`, `@peculiar/asn1-cms` and `@peculiar/asn1-x509-attr`
  schemas; `TSTInfo` itself is declared as an asn1-schema class (the schema
  package has no RFC 3161 module). No hand-rolled DER: all encode/decode goes
  through the library. Signatures are verified with WebCrypto, so the module
  runs unchanged under Bun and Node and inside the offline `atf-verify`.
- **Verification (fail closed)**: `status` granted/grantedWithMods; the
  `messageImprint` equals the hash that was sent; the `nonce` equals the one
  generated; `genTime` is plausible (not in the future beyond clock skew, not
  absurdly old); the `SignedData` signer certificate carries the critical EKU
  `id-kp-timeStamping`; the certificate chain validates to a configured trust
  anchor; the token's `encapContentInfo.eContentType` is
  `id-ct-TSTInfo (1.2.840.113549.1.9.16.1.4)`; and the signature covers the
  `TSTInfo` bytes. When `TSA_POLICY_OID` is configured, the token policy must
  equal it. A token that fails any check is discarded — a failed timestamp
  never produces a partial artifact.
- **Two verification moments.** At fetch time (Runtime) every check above
  applies, including the nonce and `genTime` plausibility against the current
  clock. Offline (`atf-verify`) the nonce no longer exists, so it is skipped,
  and `genTime` is only checked for not lying in the future. In both cases the
  signer certificate and every chain certificate are validated **at
  `genTime`**, not at the time of verification: a TSA certificate that expires
  years later does not invalidate an evidence bundle stamped while it was
  valid.
- **Not yet checked:** the `signingCertificate` / `signingCertificateV2`
  signed attribute (RFC 3161 §2.4.1, RFC 5035) that binds the SignerInfo to
  the certificate. The signer certificate is identified from the SignerInfo
  and must chain to a configured trust anchor and verify the signature, so a
  substituted certificate still has to be trusted; checking the attribute
  additionally is a planned hardening, not a precondition of this ADR.

**Egress**: TSA requests go through the process-wide Egress_Guard
(`egressFetch` — never the global fetch, `bun run check:raw-fetch` pins this).
The hosts named in `TSA_URLS` are **not** added to the guard's allowlist
automatically: an operator who restricts `EGRESS_ALLOWED_HOSTS` must list the
TSA hosts there, and a self-operated TSA on a private address needs the same
private-host exception as any other internal destination. At startup the
Runtime checks every `TSA_URLS` entry against the guard and logs one warning
per URL it would refuse, so a missing entry is visible before the first anchor
instead of surfacing as `aiperator_tsa_failures_total{reason="network"}`. DNS
pinning and redirect re-validation apply unchanged.

### (b) One log: audit anchors become entries in the transparency log

Audit anchors are appended as a second entry type to the existing Decision_Receipt
transparency log instead of getting a log of their own. An anchor entry is a
COSE_Sign1 over a CBOR payload `{uptoId, tipHash, anchoredAt}` with content
type `application/atf-audit-chain-anchor`, keyed in the log under the reserved
id namespace `audit-anchor:<uptoId>` (receipt ids never collide with it). The
leaf hash, tree-head encoding, COSE envelope and proof shapes are unchanged,
so `atf-verify` and existing inclusion proofs keep working byte-for-byte;
appending anchor leaves only grows the tree, which never invalidates a proof
issued against an earlier head.

Why one log and not two:

- the witness, the consistency check, the Postgres append lock (ADR 0039) and
  the sealed-head persistence all exist once and then cover both artifact
  kinds;
- a single tree means one head to witness and one head to timestamp, which is
  strictly stronger than two half-covered trees;
- the offline verifier needs one log implementation, not two.

The receipt API (`GET /v1/receipts/:id`, inclusion proofs for receipts) only
resolves non-prefixed ids, so anchor entries are invisible to receipt
consumers. On Postgres the entries live in the same `receipt_log` table —
`receipt_id` is an opaque string, so no schema migration is needed; the
`audit-anchor:` prefix is the discriminator.

### (c) The witness covers both

`atf-witness` signs tree heads, and heads now cover both entry types, so the
witness covers audit anchors without a new protocol. The witness additionally
reports, for the head it last saw, whether the tree contains anchor entries
(the head response gains an `anchor_count`), and its consistency check between
consecutive heads is unchanged — it applies to the mixed tree exactly as it
does to a receipts-only tree.

### (d) Timestamps are optional, vendor-neutral, additive

Configuration (Runtime env, all appended to the existing anchoring block):

| Variable | Meaning | Default |
| --- | --- | --- |
| `TSA_URLS` | Comma-separated RFC 3161 endpoints; empty = feature off | off |
| `TSA_TRUST_ANCHORS_FILE` | PEM bundle of trusted TSA certificates; required for any stamp | none |
| `TSA_POLICY_OID` | Required token policy OID | none |
| `TSA_TIMEOUT_MS` | Per-request timeout | 10000 |
| `TSA_REQUIRED` | Fail-closed mode: anchor production refuses unstamped anchors | `false` |

Behavioral rules, all downstream of that guardrail:

- **Without `TSA_URLS` the platform behaves byte-identically to today.** No
  new fields appear in anchors, tree heads or bundles; a regression test pins
  this. The posture report is the one deliberate exception: it gains the
  informational `timestamps` and `independent_witness` checks, which never
  warn or fail and therefore never change the overall status.
- **What is stamped.** Two hashes, each at **every reachable TSA**: the
  audit anchor's chain-tip hash when the anchor is written, and the SHA-256
  of each sealed signed tree head (the COSE bytes) when the transparency log
  seals a head. Because audit anchors are log entries (b), a stamped tree head
  covers every receipt and every anchor below it; the per-anchor stamp makes
  an individual anchor verifiable without the log. Each valid token is kept
  (a list on the anchor or head). One valid stamp is enough; more is
  redundancy, not a requirement.
- **`TSA_URLS` without `TSA_TRUST_ANCHORS_FILE`** (or with an unreadable file)
  does not stop startup and does not fall back to the system CA store: no
  token could be verified, so stamping is skipped, a warning is logged once
  and `aiperator_tsa_failures_total{reason="no_trust_anchors"}` counts every
  skipped attempt. Anchoring continues unstamped (or pauses under
  `TSA_REQUIRED=true`).
- **Failure never blocks the anchor cadence.** With `TSA_REQUIRED=false`
  (the default) a TSA failure writes the anchor unstamped, increments
  `aiperator_tsa_failures_total{reason}` and logs a warning. A background job
  restamps unstamped anchors once a TSA answers again; a restamp proves the
  *later* time, and verifiers report it as the stamp time, never as the anchor
  time. `TSA_REQUIRED=true` inverts this for deployments that want no
  unstamped anchors at the cost of pausing anchoring while all TSAs are down —
  it is opt-in and no profile sets it.
- Posture: the `timestamps` check is informational (never `fail`), and the
  `independent_witness` check is satisfied by **either** a witness signature
  younger than N anchor intervals **or** a valid TSA stamp whose trust anchor
  is not the operator's own key. A deployment without any TSA — with only the
  free witness — still reaches the maximal posture score (tested).
- The documentation describes how to run your own TSA (OpenSSL `ts` behind a
  small HTTP wrapper, the test-fixture generator as the template) and states
  plainly that a self-operated TSA proves nothing against its own operator —
  for independence you need a witness or a foreign TSA. No provider, free or
  paid, is named anywhere.

### Post-quantum

Anchor entries in the transparency log inherit whatever signs the log root:
with `RECEIPT_PQ_SIGNING_KEY` set, the Signed Statement over the root carries
both an Ed25519 and an ML-DSA-65 signature (ADR 0059), so anchors stored as
log entries get post-quantum coverage through the log without a new knob.
The RFC 3161 token itself is deliberately **not**
given a PQ option: its signature algorithm is the TSA's choice, not ATF's, and
ATF must not pretend to upgrade a third party's signature. The hybrid option
for ATF's own signatures therefore stays the single existing
`RECEIPT_PQ_SIGNING_KEY`; `EVIDENCE_PQ_KEY` is not introduced.

### Feasibility note: blockchain anchoring (no code)

Anchoring the tree root to a public blockchain would give third-party
publication proof without a witness or TSA. Assessed and not adopted: it
imports a chain dependency (node or API) that violates the no-infrastructure-
creep rule more than the optional witness does, its cost and latency are
unbounded, "proof of publication" is exactly what the existing witness
provides for free, and public-chain writes conflict with data-minimisation
review (the root hash is not personal data, but the publication pattern is
metadata). If ever revisited, the entry point is the same tree head the
witness signs — no schema change would be needed.

## Consequences

- New module `packages/security-kit/src/tsa/` plus dependencies
  `@peculiar/asn1-schema`, `@peculiar/asn1-x509`, `@peculiar/asn1-cms`,
  `@peculiar/asn1-x509-attr` (MIT; transitively
  `asn1js` BSD-3-Clause, `pvtsutils` MIT, `tslib` 0BSD — all on the reviewed
  license allowlist).
- `AuditChainAnchor` and the sealed tree head gain an optional `timestamps`
  array (RFC 3161 tokens, base64 DER, with the TSA URL and stamp time). Absent
  without `TSA_URLS`.
- Evidence Bundles and the dossier surface the anchor's timestamp tokens, so a
  bundle reader sees third-party time proof next to the operator's signature.
- `atf-verify --tsa --tsa-anchors <trust-anchors.pem>` verifies tokens offline
  against the trust anchors — no network, no provider SDK.
- The transparency log gains the `audit-anchor:` entry type; the witness and
  `atf-verify` understand it.
- Test fixtures: a checked-in generation script builds a self-made test TSA
  (OpenSSL `ts`) and checked-in positive and manipulated response fixtures, so
  the test suite never needs network access.
