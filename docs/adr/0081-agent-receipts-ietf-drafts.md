<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 81. Agent receipts after two IETF drafts

Date: 2026-12-22

## Status

Accepted. Experimental: both documents are Internet-Drafts and may change. Extends
[ADR-0059](0059-standard-receipts.md).

## Context

A decision receipt is in the format of RFC 9943, but its content is ours: a third party needs our
documentation to read which action an agent took. Two Internet-Drafts define that content:
draft-noa-scitt-ai-agent-receipt-01 (a closed record per action, with a hash chain and checkpoints)
and draft-farley-acta-signed-receipts-04 (signed policy decisions with links). Neither has been
adopted by a working group. The first one documents that no verifier known to its author meets all of
its rules.

## Decision

1. **A package of its own, `@atf/agent-receipts`**, issues and verifies both formats. It knows nothing
   about ATF, so that others can use it and its vectors. It is licensed under Apache-2.0 and
   has its own small CBOR reader, because `@atf/security-kit` stays under the Elastic License.
2. **The decision receipt stays the source.** `GET /v1/receipts/{id}/agent-receipts?format=noa|acta`
   derives the chain of an execution's tool calls from the stored receipt and signs it on request.
   Ed25519 is deterministic, so every request returns the same bytes and nothing has to be stored.
3. **The formats say only what the receipt knows.** ATF has no risk class per tool, so everything but
   retrieval is `HIGH` and not reversible. An approval is left out: the record could carry only a
   name, and the decision receipt has the evidence. `policy_digest` is left out, because the hash in
   our receipt is not built the way the draft demands.
4. **A refused call is recorded as refused** (`tool_calls[].refused`). Until now a call that a policy
   or a person had stopped looked like a call that failed, in our own receipts too.
5. **Keys** are the receipt keys. They are also served at `/.well-known/acta-keys.json`, where the
   ACTA draft looks for them.

## Consequences

- Positive: a verifier that is not ours can check what an agent did.
- An export is made after the execution, by the same issuer. It proves no more than the decision
  receipt; only the transparency log bounds when that one existed.
- The chain covers one execution. Whether executions are missing is a question for the log.
- `principal` is always `SERVICE`: a flow acts, whoever started it.
- When a draft changes its format, the package gets a new version and the route a new `format` value.
