<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 82. Actions carry their proof

Date: 2026-12-22

## Status

Accepted. Experimental. Extends [ADR-0047](0047-value-level-provenance-and-argument-policies.md) and
[ADR-0077](0077-static-information-flow-verification-of-flows.md).

## Context

The Runtime knows where every argument of a tool call comes from and whether the flow keeps its data
inside the allowed boundary. The Gate, which carries out the action, does not. It has to trust that a
Runtime it may not operate has checked.

## Decision

1. A transaction token can carry an **action proof** (`atf.action-proof/1`): the origin of every
   argument, each bound by a digest to this invocation and value, and the verdict and digests of the
   flow's information-flow proof. `AGENT_TRANSACTION_ACTION_PROOF` switches it on.
2. A Gate policy rule can demand it: `requireActionProof` names the arguments that must be trusted,
   what to do with unproven ones, and whether the information-flow proof must hold, optionally only
   with proofs whose digest is on a list.
3. The Gate checks the digests against the arguments it received, so a proof cannot be used for
   another call. A missing, foreign or changed proof is refused, also when transaction enforcement
   is off.
4. Tool programs (code mode) issue transaction tokens like every other call. Until now they did not.

## Consequences

- Positive: "the recipient comes from the user, not from a document" is enforced where the mail is
  sent.
- The proof is a signed statement of the Runtime. It protects against a manipulated model, a wrong
  policy or a caller that is not the Runtime, not against a compromised Runtime.
- The rule belongs on the outer tool. The steps of a composite tool have other arguments and are
  refused under such a rule.
- An approval in the Runtime does not lift the rule of the Gate. A refused call may have used up a
  one-time approval token.
- `AGENT_TRANSACTION_MAX_TOOL_CALLS` now also counts the calls of tool programs.
