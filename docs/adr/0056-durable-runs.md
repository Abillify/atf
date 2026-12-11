<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 56. Durable runs: a journal instead of a second run

Date: 2026-12-11

## Status

Accepted. Experimental, opt-in with `DURABLE_RUNS_ENABLED`. Extends
[ADR-0023](0023-durable-agent-runtime.md).

## Context

ADR-0023 recovers an async job from a crash by running its flow again from the start. The model is
asked and paid for everything a second time, and a tool that books, sends or deletes does so twice.
An approval has the opposite problem: it holds the run in memory, so it cannot take longer than a
request may, and a restart loses it.

## Decision

1. **Journal and replay, not checkpoints.** Every model answer and tool result is recorded under the
   hash of what was asked. A new attempt runs the same flow from the start and gets the recorded
   answers, until it reaches the point where the first attempt stopped. A LangGraph checkpoint would
   only cover the steps of the graph; the interesting work happens inside one step, in the agent
   loop.
2. **A write happens at most once.** The intent is recorded before the call leaves. A write that was
   started and has no result is not made again: it may have taken effect, and only a person can find
   out. A write worded differently than in the first attempt is stopped once and the model is shown
   what already happened. Tools with `readOnlyHint: true` are repeated freely.
3. **An approval ends the run instead of holding it.** After the usual wait the job becomes
   `waiting_approval` and holds neither lease nor slot. The approval is a database row: any replica
   can decide it, up to `DURABLE_APPROVAL_TTL_MS` (24 h). Then the job runs again and replays to the
   same question, which now has an answer. Nobody answering counts as a denial.
4. **The caller's token is never stored.** The process that suspended the job keeps it in memory and
   continues the job itself if it still runs. Otherwise the job continues without a token, like any
   recovered job: servers that demand the caller's token refuse it.
5. **The journal is short-lived.** It is deleted when the job settles, at the latest when the job
   expires, and by a subject erasure. A tenant whose content logging is `metadata-only` gets none,
   and its jobs start over as before.
6. **Fail closed.** A job whose journal is gone fails. It does not start over.

Scope: async jobs of flows that declare `recovery.retry`. Needs `DATABASE_URL`, `JOBS_ENABLED` and
`JOB_RECOVERY_ENABLED`; without one of them the Runtime does not start. `JOBS_TTL_SECONDS` should
exceed the approval TTL, because a job that expired is not continued.

## Consequences

- Positive: a crash costs one step instead of the whole run, and no longer books twice. A person can
  take a day to decide.
- Negative: model answers and tool results lie in the database in plain text until the job settles.
- Negative: replay depends on the flow asking the same questions again. What changes between attempts
  (the current time in a prompt, a search index) makes the model be asked again from there on. Rule 2
  keeps that safe, not free.
- Limit: plugin tools, sandbox scripts and HTTP nodes are not journaled; they are repeated.
- Limit: a crash exactly between parking the job and the run leaves the job waiting until it expires.
