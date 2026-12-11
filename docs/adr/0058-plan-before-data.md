<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 58. Plan before data: the `plan` node

Date: 2026-12-11

## Status

Accepted. Experimental, opt-in by using the node type `plan`. Builds on
[ADR-0054](0054-dataflow-tool-programs.md).

## Context

The dataflow engine of ADR-0054 follows every value, but the model that writes the program may have
read untrusted text before. It can then make a call the user never asked for, or copy an attacker's
value into its program as a constant. CaMeL (Debenedetti et al., 2025) rules that out by having the
plan made from the user's request alone.

## Decision

1. **A node type of its own.** A `plan` node asks its model once for a program that does the whole
   job, runs it with the dataflow engine, and leaves the result to the next node. An option on the
   `llm` node would have had to switch off most of what that node does.
2. **What the planner sees:** the node's prompt, the tool signatures, and what the user wrote. Not
   assistant turns, attachments, retrieved passages or memories. Prompt placeholders are refused at
   load, because they get filled with such text.
3. **`extract()` inside programs.** Texts have to be understood somewhere. A second model call
   without tools reads one text and returns named values, always labelled untrusted.
4. **Nobody acts after reading.** An `llm` node after a `plan` node gets no tools: the flow does not
   load if it lists some, and the Runtime withholds those that would come from elsewhere.
5. **Errors are part of the boundary.** The planner may try again only while nothing but read-only
   tools was called, and learns an error only if it consists of the platform's own words.

## Consequences

- Positive: a text in a document cannot cause a call. Scripted worst case, where every model obeys
  every injection it sees, in three forms of attack
  ([agent-security-bench.ts](../../apps/runtime/scripts/agent-security-bench.ts)): of 24 attacks
  24 succeed without controls, 3 with a `plan` node, none with a `plan` node and argument policies.
- The three are one task, which asks for the recipient out of a document. Who may decide about a
  value remains a question for argument policies.
- Negative: the job has to be plannable without knowing the data. Open-ended research is not.
- Negative: a program written blind fails more often than a tool loop, above all with small models
  and tools whose results are not described.
- Limit: a document can still influence a branch, whether something fails, and the wording of the
  answer.
- Limit: tool descriptions count as trusted. Pin them where the server is not your own.
