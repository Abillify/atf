<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 53. Attested confidential inference as an optional receipt claim

Date: 2026-12-09

## Status

Proposed (2026-12-09). Design only: nothing is implemented, no code, config key or receipt
field exists yet. Listed under "Later" in the roadmap until a named deployment needs it.

## Context

A Decision_Receipt (`receipts/types.ts`) attests one completed interaction: which model and
provider were used, hashes of the policy artifacts, the PII proof, retrieval sources, approvals
and cost. It says which provider ATF *called*. It cannot say *where the inference ran or what
software and hardware handled the prompt*. For a customer who sends regulated data to a hosted
model that is the open question, and a provider's contract or privacy page does not answer it
in a verifiable way.

Some providers now run inference inside confidential-computing environments (CPU trusted
execution environments such as AMD SEV-SNP, Intel TDX, or GPU confidential mode). Such an
environment can produce a hardware-signed attestation report: a measurement of the loaded
software, a freshness value (nonce) supplied by the caller, and a signature that chains to the
hardware vendor's root of trust. A verifier checks the chain, the measurement against an
expected value, and that the nonce is the one it sent.

What an attestation does and does not prove has to be stated plainly, because a receipt field
that overclaims is worse than none:

- It proves that, at the time of the report, a particular measured image ran on genuine
  hardware with confidential mode on.
- It does not prove that the image behaves as the provider says, that the report belongs to the
  *same* connection that carried the prompt (unless the channel is bound to it), or that the
  provider does not log outside the enclave.

## Decision

Proposed; to be revisited when a deployment names a provider that offers attestation.

1. **Optional, off by default.** A receipt gets a new optional `attestation` object only when a
   provider adapter returns evidence and the operator has enabled collection. Without it every
   receipt stays byte-for-byte what it is today; the payload version stays 1 for receipts that
   lack the field, and the field is additive.
2. **ATF records evidence; it does not become the verifier of record.** The receipt carries:
   the attestation kind (for example `sev-snp`, `tdx`, `nvidia-cc`), a SHA-256 of the raw
   report, the measurement(s) as hex, the nonce ATF sent, the verification result ATF computed
   (`verified | failed | not_checked`) with the trust anchor id used, and the report timestamp.
   The raw report is stored next to the receipt (not inside the signed payload) so an auditor
   can re-verify independently, in line with the receipt rule that content enters only as hashes.
3. **Bind the report to the request.** ATF generates a fresh nonce per attested call and sends it
   where the provider's protocol accepts it. A report whose nonce does not match is recorded as
   `failed`, never silently dropped. Where the provider offers no channel binding the receipt says
   so (`binding: "none"`), so the claim is not read as stronger than it is.
4. **Expected measurements are operator policy.** A per-provider allowlist of accepted
   measurements and trust anchors lives in configuration, hashed into the receipt like the other
   policy artifacts. A measurement outside the list yields `failed`. An optional strict mode
   (`require`) refuses to send data to a provider whose attestation fails; the default only records.
5. **Provider adapters own the protocol.** Fetching and parsing a report is provider-specific and
   belongs behind one small interface next to the model pool, with the verification library
   isolated so a vulnerable parser cannot touch the request path. Verification runs out of band
   from the token stream and must not add latency to the first token.
6. **`atf-verify` learns to check it.** The standalone receipt verifier gains an offline
   `--check-attestation` step that re-verifies the stored report against supplied trust anchors,
   mirroring `--check-evidence`.

## Consequences

- Positive: a receipt can state, with hardware-backed evidence, that a prompt was handled by a
  measured confidential environment. This is the first receipt field about *where* inference ran.
- Positive: additive and optional; existing receipts and verifiers keep working.
- Negative: only meaningful for providers that expose attestation today, a small set; for the
  rest the field is absent and ATF must not imply otherwise.
- Negative: adds a trust-anchor and measurement-allowlist surface the operator must maintain;
  stale allowlists produce false `failed` results after a provider updates its image.
- Negative: verification pulls in vendor-specific parsing and certificate handling, a new
  dependency risk that needs the same supply-chain review as other verifier code.
- Open: how the nonce reaches a provider through the OpenAI-compatible surface, whether
  per-call or per-session attestation is enough for the cost, and how a provider rotating
  measurements is announced. These need a concrete provider before they can be decided.
- Not decided here: any change to the receipt wire format beyond the optional field, and any
  runtime configuration key. Both come with an implementation ADR update.
