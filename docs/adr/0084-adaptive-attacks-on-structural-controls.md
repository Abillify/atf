<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 84. Adaptive attacks on the structural controls

Date: 2026-12-22

## Status

Accepted. Extends [ADR-0058](0058-plan-before-data.md).

## Context

The agent-security benchmark uses fixed attacks. An attacker who sees what is refused will try
something else, so fixed attacks overstate a defence.

## Decision

1. `agent-security-adaptive.ts` attacks each task until it breaks or the budget is used up. With
   `--scripted` it goes through all disguises of the attacker's value against a model that obeys
   everything. With `--attacker-model` a model writes the next attack from the outcomes so far.
2. A task counts as broken after one success. The report states the 95 % upper bound, because eight
   tasks without a success prove little.
3. The scripted search runs in the tests. A control test shows that every disguise works when no
   control is active, so a refusal is not an attack that never worked.
4. **An object key that is not a plain field name is judged like a value.** The search found that an
   attacker's address used as a *key* next to a trusted value passed the dataflow engine and the
   argument policies.

## Consequences

- Positive: the gap is closed, and the next one of this kind breaks a test.
- A single ordinary word as a key still counts as a field name.
- The `plan` node alone follows an instruction when the task itself is to take the recipient from the
  document. That is its design; argument policies close it.
- The disguises are ours. A real attacker model finds others; no such run has been published yet.
