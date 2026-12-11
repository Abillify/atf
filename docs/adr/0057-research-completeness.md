<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 57. Proof of what a research looked at

Date: 2026-12-11

## Status

Accepted. Applies to every agent harness with a coverage queue; extends
[ADR-0029](0029-verifiable-execution-receipts.md).

## Context

A coverage-queue research goes through every document of a source. Whoever relies on its answer
("there is nothing about this in the file") has to know whether it did. Until now only the model's
own words said so.

## Decision

1. **The Runtime reports, not the model.** At the end of a research the Runtime writes down, for
   each document, whether it was used, excluded or left open, and what that rests on: gap-free reads
   of the full text, the source's summary, or a relevance score only. It comes from observed tool
   calls.
2. **Open is the default.** A document nobody decided about, or that the source counts but never
   named, is `open`. `complete` is true only when nothing is open, every required search was made and
   the reviewer, if there is one, agreed.
3. **It goes into the decision receipt.** The receipt carries the counts and a hash of the document
   list; the list itself is disclosed separately, like every other content
   ([receipts/commitments.ts](../../apps/runtime/src/receipts/commitments.ts)). `atf-verify` checks
   it offline.

## Consequences

- Positive: an answer can be handed to a reviewer together with proof of what was read for it.
- Limit: it proves which documents were read, not that the model understood them.
- Limit: "complete" is relative to what the source listed. A document the caller may not see, or one
  the source does not know, does not appear.
- For tenants without content logging only the counts and the hash are kept.
