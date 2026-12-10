<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 48. Tool programs in the sandbox

Date: 2026-12-08

## Status

Accepted (2026-12-09). Implemented as task T5.2 (the `run_tool_program` tool
bridge, opt-in per node via `config.codeMode`) and measured by T5.3; the shape
below is what landed. Depends on [ADR-0011](0011-declarative-tool-authorization-policy.md)
(declarative tool authorization),
[ADR-0032](0032-search-content-trust-labels-execution-taint.md) (execution
taint), [ADR-0029](0029-verifiable-execution-receipts.md) (the receipts every
tool call feeds), and
[ADR-0047](0047-value-level-provenance-and-argument-policies.md) (value-level
provenance and argument policies — code mode is that ADR's largest consumer,
and this one is inert without it for consequential tools). It reuses the
existing assistant sandbox (`apps/runtime/src/sandbox/`), which predates the
ADR corpus.

## Context

The agent loop pays for every tool result twice: once when the model reads it,
and again on every subsequent turn that carries it. A search that returns
thirty thousand characters to narrow down to one number costs that number
several times over, and the cost grows with the square of the number of tool
rounds. The platform's answer so far has been budgeting — `toolResultBudget`,
history compression, ref-handles that mask long references — which trims the
problem but keeps its shape: the model is the interpreter, and every
intermediate value must pass through the context window because the model is
also the control flow.

The sandbox (`apps/runtime/src/sandbox/`) already contains the other half of
the answer. A model-written script runs in a throw-away container: no network,
read-only root filesystem, only the assistant's own workspace mounted, dropped
capabilities, empty environment, bounded CPU, memory, PIDs and wall time
(`docker-backend.ts:buildContainerArgs`). But that execution is isolated from
the platform's security chain in the direction that matters: a script inside
the container cannot call governed tools at all. Anything a script wants to do
with a tool must round-trip through the model — the script writes an
intermediate file, the model reads it, the model calls the tool, the model
feeds the result back. The sandbox can compute; it cannot act.

The pattern this ADR adopts is known as code mode (CodeAct and its successors):
the model writes a program that calls tools as functions, loops and filters in
code, and returns only the final value. The token economics follow
immediately — intermediate results are filtered by code, not by context — and
so does the expressiveness: a loop over forty documents with a per-document
branch is one program, not forty JSON tool-call turns.

The danger is equally concrete, and it is the exact scenario ADR-0047 was
written against: model-authored code that can call consequential tools is the
prompt-injection execution path. If the bridge from program to tool bypassed
the chain — tool authorization, argument policies, taint, approval, egress
DLP, audit — it would open the platform's largest enforcement gap: the LLM
tool loop already does not consult the `toolAuthzEngine` (a residual risk
recorded in `docs/THREAT-MODEL.md`), and a bridge that called the MCP wrapper
directly would repeat that gap with fewer guardrails and a program in the
middle. The two existing mechanisms are each half of what is needed: the
sandbox provides containment without governance, the agent loop provides
governance without containing intermediate results. This ADR joins them
without lowering either.

## Decision

### 1. One new tool, opt-in per node

A node opts in with a new optional field:

```yaml
config:
  codeMode:
    enabled: true
    tools: ["search-mcp/vectorsearch", "crm-mcp/get_customer"]
```

Only then does the node's tool set gain `run_tool_program`, with input
`{ language: "javascript", source }`. `language` is a closed enum with one
value; it exists so a future interpreter is a schema addition rather than a
second tool. Without `codeMode` — every existing flow — the tool does not
exist and behaviour is byte-identical. The tool additionally requires a usable
sandbox on the deployment (`SANDBOX_ENABLED` with a reachable container
runtime) and an assistant binding on the execution, because the assistant
workspace is the mount boundary (§7).

### 2. The RPC bridge is the program's only exit

The program runs in the existing container with `--network none` — the bridge
needs no network because it is the container's own stdio. The runtime writes
`prelude + source` as one script into the workspace and runs it with the
existing `node` interpreter. The prelude defines one async function per
allowed tool plus `emit(value)`, and captures `console` output. The wire
protocol is newline-delimited JSON, one frame per line:

- program → host (stdout): `{ "id": 1, "call": "search-mcp/vectorsearch",
  "args": { ... } }` for a tool call; `{ "log": "...", "level": "info" }` for
  captured output; `{ "result": ... }` or `{ "error": "..." }` as the final
  frame.
- host → program (stdin): a first frame naming the available tools, then
  `{ "id": 1, "ok": true, "result": ... }` or
  `{ "id": 1, "ok": false, "error": "..." }` as answers.

Every inbound frame is size-capped and schema-validated; a malformed frame is
answered with an error frame, and a program that produces unframed output
(e.g. a library writing to stdout directly) has that output treated as a log
line — never as control. The host never parses anything from the program
except through this protocol.

### 3. Every RPC call runs the same chain, in the same order

A bridged call is executed by the same enforcement sequence the deterministic
`tool` node applies (`graph/handlers/tool.ts`): tool authorization →
argument policies (ADR-0047) → execution taint → approval gate → egress DLP →
MCP call → debug trace and audit. The bridge calls the same helpers
(`evaluate`, `enforceArgumentPolicies`, `enforceTaintApproval`, the approval
gate), not copies of their logic. Three properties follow:

- an approval pauses the program naturally, because the tool function is
  awaiting its answer frame; a denial is an error the program can branch on,
  and a timeout is a denial with the existing no-retry wording;
- every bridged call appears in the debug trace as an ordinary tool call, so
  receipts, the `information_flow` attestation (ADR-0047 §4) and the audit
  trail cover code mode without new fields;
- the model-facing result of `run_tool_program` is itself one tool call in the
  trace, with the bridged calls recorded under the same node.

### 4. Provenance is the load-bearing control

Arguments the program passes to a tool are model-adjacent by construction: the
program is model-authored, and the values it routes may have come from tool
results it consumed. The bridge therefore registers every bridged tool result
in the provenance registry exactly as the tool handler does, so
`originOfArgument` sees a value derived from an untrusted result as untrusted
when the program passes it on. A deployment that enables code mode on a node
whose `codeMode.tools` list contains a consequential tool is expected — by the
same recommendation ADR-0047 makes for the agent loop — to carry
`argumentRules` on that tool. The bridge does not invent a new origin model;
it is one more place where the existing one must be fed.

### 5. Allow-list membership is checked before the chain

A call naming a tool outside `codeMode.tools` is refused at the bridge with an
error frame, a diagnostic and a counter
(`aiperator_code_mode_bridge_total`, outcome `not_allowed`). The chain is not
consulted for non-members: the allow-list is a hard boundary, and a program
cannot probe the approval surface of tools it was not given. Membership says
only that the call may enter the chain; it never lets a call past the chain.

### 6. Budgets bound the program, not the policy

Per program run, on top of the existing container limits: at most 32 bridged
tool calls; at most 1 MB per frame; total captured output bounded by the
existing `maxOutputChars`; wall time bounded by the sandbox timeout; memory,
PIDs and CPU by the existing limits. Code mode additionally pins
`network: "none"` even on a deployment that configured egress for `sandbox_run`
— the bridge is stdio and needs nothing else, and a program with both network
and a tool bridge is a data path around every control above. Exceeding a
budget ends the run with a status the model can read, in the same
model-facing style as the existing sandbox summaries.

### 7. Two approval layers stay, and the workspace stays the boundary

The autonomy decision of `policy.ts` (a `supervised` assistant asks a human
before any script runs) applies to the program as a whole, unchanged —
`run_tool_program` goes through `SandboxService.execute` like `sandbox_run`
does. The per-call approvals of §3 apply inside it. Neither replaces the
other: the first is about running model-authored code at all, the second about
each consequential action that code attempts. Because the workspace is the
only mounted path, a flow node without an assistant binding has no workspace
and the tool refuses with an explanation rather than inventing a directory.

### 8. Only the final value reaches the model

The program ends by calling `emit(value)`; the tool result handed back to the
model is the emitted value (bounded by the output budget), the run status, and
the existing short summary — plus captured logs only as far as the budget
allows. Intermediate tool results never enter the model context; they exist in
the program's memory and in the trace. This is the whole token argument for
code mode, and it is also a security property: the model cannot be made to
"helpfully" re-summarise an injected payload it never saw.

## Consequences

- Token cost of multi-tool research drops with the number of intermediate
  results; T5.3 measures the effect on a cookbook flow and documents it
  without publishing a benchmark.
- The security chain gains a third entry point (deterministic node, agent
  loop, code mode) that must stay in sync with the other two. The mitigation
  is structural: the bridge calls the same helpers, and the E2E tests for code
  mode assert the same diagnostics and metrics the direct paths emit.
- Provenance remains best-effort (ADR-0047's stated limit): a program that
  reformats an untrusted value beyond normalized lookup escapes labelling,
  and the trusted-user fiction is unchanged. Code mode widens where that limit
  applies; it does not deepen it.
- The container remains the escape boundary, and the bridge moves the host's
  exposure from "read a file the script wrote" to "read frames the script
  wrote": every frame is validated, size-capped, and only ever triggers a
  governed tool call or ends the run. A container escape remains out of scope
  for any in-band control, as `policy.ts` already states.
- Debugging shifts: the model sees only the final value, so the debug trace
  (which carries every bridged call) becomes the primary diagnostic surface
  for a wrong program result.
- No new environment variable: `config.codeMode` is the opt-in, the sandbox
  configuration is the deployment gate, and the assistant autonomy is the
  human gate. No new Control surface: bridged calls render as ordinary tool
  calls.
- The sandbox image must keep `node`; it already does, and code mode makes
  that a contract rather than an accident.
- Since 2026-12-10 a second engine runs programs without the container and follows where each value
  comes from: [ADR-0054](0054-dataflow-tool-programs.md).
