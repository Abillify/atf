<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 59. Receipts in the IETF's formats

Date: 2026-12-11

## Status

Accepted. Extends [ADR-0029](0029-verifiable-execution-receipts.md) and
[ADR-0039](0039-shared-receipt-transparency-log.md). `RECEIPT_PQ_SIGNING_KEY` is experimental.

## Context

Decision receipts are COSE_Sign1 messages in an RFC 6962 log. Their inclusion proof is JSON of our
own, so only `atf-verify` can check it. In June 2026 the IETF published the formats for exactly
this: RFC 9942 (COSE Receipts) and RFC 9943 (SCITT). Receipts also have to stay credible for longer
than Ed25519 may.

## Decision

1. **`GET /v1/receipts/{id}/scitt`** returns the receipt as a Transparent Statement of RFC 9943:
   one file with the receipt and the proof that the log holds it. `/proof` stays as it is.
2. **New receipts are Signed Statements.** Their protected header carries what RFC 9943 demands: the
   key id as bytes, and the CWT claims `iss` (the key) and `sub` (the execution).
3. **Post-quantum by way of the log.** With `RECEIPT_PQ_SIGNING_KEY` the log also signs its root
   with ML-DSA-65 (RFC 9964). The tree consists of SHA-256 hashes, so this one signature protects
   every receipt below it, also those signed with Ed25519 before. Signing each receipt twice would
   cost 3.3 KB apiece and protect only new ones.

## Consequences

- Positive: a third party can verify a receipt with tools that are not ours.
- The entry of the log is the COSE_Sign1 message **untagged and with an empty unprotected header**.
  RFC 9943 leaves this open, so a foreign verifier has to be told.
- A receipt from before this decision lacks the CWT claims. It is returned in the same form, and its
  proof is valid, but a strict SCITT verifier rejects the statement.
- Limit: we provide the statement and the proof, not SCITT's registration API. The log accepts only
  the receipts of its own deployment.
- Limit: Control's viewer shows the Ed25519 proof only.
