<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 79. Automatic failure attribution

Date: 2026-12-20

## Status

Proposed. Implementation is WS-25 of the current plan. The feature is purely
additive (docs/STABILITY.md): attribution is computed on demand from data ATF
already records, nothing is enforced, and no existing behaviour changes. No new
environment variable and no new database table are introduced.

## Context

When an answer is rejected or an execution fails, finding the cause today is
manual trace forensics: an operator opens `GET /monitoring/debug/:executionId`,
reads the diagnostics timeline by eye, and forms a hypothesis. The reference
deployments did exactly this by hand (the "Trace 605d2777: …" investigations).
The signals that decide the cause are already in the trace — they are just not
classified, counted, or fed back into the bench and the optimizer.

Verified while writing this ADR (WS25-T01):

- `DebugTrace` (`types/debug-trace.ts`) carries `status`
  (`"running" | "completed" | "error"`), per-node `diagnostics`
  (`DebugNodeDiagnostic`: `level`, stable string `code`, `message`, `details`),
  a per-node `groundedness` block (`DebugGroundedness`, present only when the
  gate ran), accumulated `errors`, and `final_response`/`final_node_id`. The
  diagnostics timeline is metadata and is **never** abridged; free text is
  byte-bounded on ingest and may be redacted entirely under
  `content_logging: "metadata-only"`.
- Debug traces live in a bounded in-memory ring buffer and are never written to
  the database (`monitoring/debug-trace-store.ts`). Any attribution therefore
  runs over the currently resident window; there is nothing to migrate and
  nothing to retain.
- Diagnostic codes that exist in the code today (exact strings):
  `tool_loop_blocked` / `tool_loop_warning` (`graph/handlers/llm-tool-loop-guard.ts`),
  `repetition_aborted` (`graph/handlers/llm-attempt-stream.ts`),
  `answer_sources_check` and `llm_output_length_limit` (constants in
  `graph/cascade.ts`), `context_truncated` and `context_length_retry`
  (`graph/handlers/llm-candidate-loop.ts`), `budget_exceeded`
  (`graph/graph-engine/handler-factories.ts`), plus the error-level list in
  `eval/bench-capture.ts` (`KNOWN_ERROR_DIAGNOSTIC_CODES`: `empty_response`,
  `structured_output_failed`, `llm_provider_candidate_failed`,
  `text_tool_call_unrecoverable`, `tool_execution_failed`, `tool_result_error`,
  `harness_budget_limit`, `transaction_budget_exceeded`, …).
  `bench-capture.ts` keeps that list as literals on purpose — a code that no
  longer exists simply never occurs; this ADR adopts the same convention.
- Approval and policy outcomes (verified in WS25-T02, three paths with
  different trace reachability):
  - `tool_denied_by_policy` (`graph/handlers/llm-tool-setup.ts`),
    `tainted_write_tool_approval` (`graph/execution-taint.ts`) and
    `argument_policy_decision` (`graph/provenance/enforce.ts`) are real
    diagnostics-timeline codes; the latter two carry
    `details.outcome: "approved" | "denied" | "no_gate"`, so a denial is
    distinguishable from an approval and survives `metadata-only` logging.
  - `approval_denied`, `approval_timeout` and `policy_denied`
    (`graph/message-mapping.ts`) are engine denial envelopes for the model, not
    diagnostic codes. They reach the trace as
    `nodes[].tool_calls[].result.error.code` (the sanitizer passes the fixed
    envelopes through unchanged) — metadata only under full content logging:
    `stripToolCallContent` drops `result` entirely under `metadata-only`.
    A plain human approval denial/timeout (no taint, no argument policy) emits
    no diagnostic at all; its only trace evidence is that envelope plus the
    free-text `errors[]` message (`"… was not approved …"`, `type:
    "tool_error"`), which is not a stable code and is not matched.
  - External guardrail blocks (`external_guardrail_blocked`,
    `graph/agent-tools.ts`) are NOT attributable from the trace: the result is
    not one of the fixed denial envelopes, so `sanitizeToolResultOutput`
    collapses it to the generic `ToolExecutionError` before it is recorded.
- User feedback (`feedback/execution-feedback.ts`) is keyed on the execution id
  with reason tags `wrong_data`, `incomplete`, `wrong_action`,
  `not_understood`, `too_long`, `wrong_language`, `slow`, `other`. It is
  tenant-scoped (RLS, migration 55) and joinable to a trace by `execution_id`.
- `graph/trace-analyzer.ts` already offers `summarizeTrace` (deterministic
  metrics) and `analyzeTrace` (LLM findings). Its `FindingCategory`
  (`error | performance | efficiency | logic | cost`) classifies *quality
  problems*, not *causes of a failed or rejected run* — the taxonomy below is
  orthogonal to it and does not reuse it.

## Decision

### 1. Taxonomy with a fixed priority order

Every failed, rejected, or weak execution is attributed to exactly one class.
The rules are evaluated **in the order below and the first match wins**, so the
order is normative: a trace with both a tool error and a loop guard firing is
`tool_loop` (rule 3) and not `tool_error` (rule 4), because a loop is the cause
and the failing call is its symptom.

| # | Class | Signals (diagnostic codes / trace facts / feedback reasons) |
| --- | --- | --- |
| 1 | `policy_block` | diagnostics `tool_denied_by_policy`, `tainted_write_tool_approval` / `argument_policy_decision` with `details.outcome` `denied` or `no_gate`; tool-call result envelopes `approval_denied`, `approval_timeout`, `policy_denied` (`nodes[].tool_calls[].result.error.code`, full content logging only) |
| 2 | `budget_exhausted` | `budget_exceeded`, `harness_budget_limit`, `transaction_budget_exceeded` |
| 3 | `tool_loop` | `tool_loop_blocked`, `repetition_aborted`; identical tool call ≥ 3× with byte-identical arguments |
| 4 | `tool_error` | `tool_execution_failed`, `tool_result_error` |
| 5 | `context_truncation` | `llm_output_length_limit`, `context_truncated`, `context_length_retry`; or `history_summarized` (history was compressed) and the answer then rejected `incomplete` |
| 6 | `model_failure` | `empty_response`, `structured_output_failed`, `llm_provider_candidate_failed`, `text_tool_call_unrecoverable` |
| 7 | `hallucination` | node `groundedness.passed === false` (the threshold itself is not in the trace — `passed` is the gate's own verdict); `citation_marker_out_of_range` (cited `[n]` outside the registered range) |
| 8 | `retrieval_miss` | `answer_sources_check` with non-empty `details.unresolved_markers`, or search with no/weak hits (`retrieval/` tool call, full content logging only), combined with feedback `wrong_data`/`incomplete` and no rule 1-6 signal |
| 9 | `intent_mismatch` | feedback `not_understood` or `wrong_language` with no other signal |
| 10 | `unknown` | none of the above |

`too_long`, `slow` and `wrong_action` alone never attribute: length and latency
are quality findings the trace analyzer already covers, and `wrong_action`
without any other signal is not evidence of a cause. They appear as context in
the evidence list, not as a class.

### 2. Evidence duty (Belegpflicht)

An attribution without evidence does not exist. The result shape is

```
attributeExecution(trace, feedback?) →
  { class, ruleId, evidence: Array<{ nodeId?, signal, detail }> }
```

Every entry names the concrete signal (the diagnostic code, the groundedness
score, the feedback reason), the node it was seen on where applicable, and a
one-line detail. `ruleId` identifies which rule fired, so the rule table can
evolve without invalidating old attributions. A class may never be reported
from a hunch: if no rule's signals match, the class is `unknown`.

### 3. Rules are pure functions in one module

`eval/failure-attribution.ts` (new, pure — no I/O, no clock, no LLM) holds the
rule table as one function per class, evaluated in priority order. Pureness is
what makes the determinism test (same trace in, same attribution out, always)
and per-class unit tests with synthetic traces trivial. The module imports the
trace types only; nothing imports the optimizer or the routes.

### 4. The LLM only refines `unknown`

The deterministic rules never call a model. For a trace that ended `unknown`,
the existing `analyzeTrace` may propose a hint (`refinedHint`) — the class
stays `unknown`, the hint is advisory text with the analyzer's own findings as
evidence. This keeps the counted numbers reproducible and audit-stable while
still using the LLM where the deterministic rules are silent. Refinement is
opt-in per request, never part of aggregation.

### 5. No new table; computed over the debug-trace window

Attribution is computed on demand over the executions resident in the debug
trace ring buffer, joined with feedback rows by `execution_id`. There is no
attribution table, no materialisation, and no retention question — when a trace
ages out of the buffer, its attribution ages out with it. Consequence: the
answer to "how often did we see `tool_loop` last quarter?" is only available
while traces are retained; that is the same contract the debug route already
has, and raising it is a debug-store decision, not an attribution one.
WS25-T02 verified every signal against `DebugTrace` (see Context): the rule
table above contains only signals that actually reach the trace, and the
`policy_block` rule was rewritten to the codes and fields that exist — the
plain approval-denial case is deliberately not attributed under
`content_logging: "metadata-only"`, where its only evidence (the tool result
envelope) is stripped.

### 6. Data protection

The attribution record itself contains only ids, codes, node names, scores and
short details — no prompt or answer content. Aggregates (counts per flow/node,
example execution ids) and the generated ticket text reuse the PII rules of
`eval/bench-capture.ts` unchanged: detected personal data aborts the output.
Ticket text and bench cases carry execution ids as pointers, never message
bodies. Under `content_logging: "metadata-only"` the attribution still works —
every signal it uses is metadata. The new route is tenant-separated exactly
like the debug traces it reads.

## Consequences

- Trace forensics become a product: the per-flow/per-node counts answer "where
  do we fail and why" without opening individual traces, and each class feeds a
  targeted bench case (`tool_loop` → tool-call ceiling, `context_truncation` →
  `noDiagnostic: llm_output_length_limit`, `retrieval_miss` → search was
  called) and a mapping to optimizer fields (WS25-T08/T10).
- The priority order is a behavioural contract. Changing it changes counted
  numbers; it may only change with this ADR amended and the priority tests
  updated.
- Stringly-typed diagnostic codes can drift when emitting code is refactored.
  The literal-list convention (a stale code never matches, a renamed code
  silently loses a signal) is accepted knowingly — the same trade
  `bench-capture.ts` made — and the per-class tests pin the current codes.
- `unknown` will be common at first. That is the honest baseline: the LLM hint
  and the evidence list tell a human where to look, and each new confirmed
  cause can become a rule without touching the taxonomy's shape.
- No new dependency, no new environment variable, no schema migration. The
  surface added is one pure module, one read-only route (same guard as the
  debug traces), CLI options on the existing `bench capture` command, and docs.
