<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 83. A calibrated error bound for grounded answers

Date: 2026-12-22

## Status

Accepted. Experimental. Extends [ADR-0046](0046-verifiable-claim-level-grounding.md).

## Context

`GROUNDEDNESS_MODE=abstain` withholds an answer below a threshold. The threshold is a guess: nobody
can say which error rate it stands for.

## Decision

1. `eval:grounding-calibration` takes labelled answers (`{grounding, correct}`) and computes the
   lowest threshold for which conformal risk control guarantees P(delivered and wrong) ≤ alpha.
2. The result is a file with the digests of its input and the names of the verifier and decomposer it
   was made with. `GROUNDEDNESS_CALIBRATION_FILE` replaces the hand-set threshold by it. A file for
   another verifier stops the start.
3. The bound is stated in the decision receipt (`grounding.bound`). An expired calibration keeps its
   threshold but loses the statement.

## Consequences

- Positive: "at most 5 % of the questions get a wrong answer" can be checked, not only claimed.
- It holds on average, for questions like the calibrated ones. It says nothing about one answer, and
  it is not the error rate among delivered answers.
- A changed model, prompt or corpus needs a new calibration. ATF cannot see most of these changes.
- ATF ships no calibration. It needs answers that people have labelled in the deployment.
