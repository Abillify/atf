<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 54. Tool programs with a label on every value

Date: 2026-12-10

## Status

Accepted (2026-12-10). Experimental, opt-in per node with `config.codeMode.engine: dataflow`.
Depends on [ADR-0047](0047-value-level-provenance-and-argument-policies.md) (origins and argument
policies) and extends [ADR-0048](0048-tool-programs-in-the-sandbox.md) (tool programs).

## Context

An argument policy asks where an argument comes from. ADR-0047 answers by comparing texts: an
argument that appears in a tool result is `untrusted`, one the user typed is `trusted`, anything
else is `unknown`. That misses values a program reshapes, and calls a value `unknown` that plainly
came from one place. CaMeL (Debenedetti et al., 2025) showed the alternative: let the model write
the plan as a program from the user's request alone, and have an interpreter follow every value.

## Decision

1. **An own interpreter for a small part of JavaScript**, in TypeScript
   (`apps/runtime/src/graph/dataflow/`). Every value carries its origin. The program does not run as
   JavaScript: there is no host object it could reach, and steps, calls, depth and sizes are
   limited.
2. **Why not the sandbox container, or a JavaScript engine in WASM.** Both run the program well, but
   neither can attach a label to a string or number and carry it through a concatenation.
3. **The rules.**
   - A tool result has the origin of its tool, joined with the untrusted values of its call.
   - A value passed on unchanged keeps its origin. A computed value is at best `unknown`, unless the
     user stated exactly that value.
   - A choice made on an untrusted value makes the outcome untrusted: the result of a condition,
     the variables a branch assigns, a filtered list.
   - Whether a call happens is not an origin of its arguments.
4. **Same chain, same policies.** Calls go through the tool bridge of ADR-0048. The only difference
   is where the origin of an argument comes from. Without `argumentRules` nothing uses it.
5. **No container needed.** The engine works without `SANDBOX_ENABLED` and without an assistant.

## Consequences

- Positive: a program that looks up an address in a trusted directory and one in a document are told
  apart, also when the text was reshaped.
- Negative: only part of JavaScript is available. A program outside it gets an error the model can
  correct; small models need more attempts.
- Limit: control flow is covered for values, not for side effects. A document can still decide
  *whether* the user's own address gets a mail.
- Limit: the model writes the program. If it read untrusted text earlier in the conversation, a
  literal in the program may come from there; literals are therefore looked up in the registry of
  ADR-0047 and have its limits.
- Run-level taint (`TAINT_MODE`) still applies on top and can ask for an approval that the origin of
  the arguments alone would not need.
