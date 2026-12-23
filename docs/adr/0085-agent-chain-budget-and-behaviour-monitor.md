<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 85. A budget for agent chains, and a behaviour monitor

Date: 2026-12-22

## Status

Accepted. Experimental.

## Context

Two gaps of our OWASP mapping: limits per service multiply when agents call agents (ASI08), and
nothing notices an agent that acts strangely within its rights (ASI10).

## Decision

**Chain budget** (`AGENT_CHAIN_ENABLED`)

1. The calling agent hands a **slice** of its remaining tokens and tool calls to the agent it calls,
   in a signed token that is valid once and for a minute, and books the slice as spent. The answer
   reports the real usage and the rest comes back. Without a report the slice stays spent. The sum is
   bounded without a store that all services share.
2. Time is not split: the deadline applies to the whole chain. `AGENT_CHAIN_MAX_DEPTH` limits how far
   it goes; every service may lower it.
3. MCP servers that run agents are marked `agentChain: true`. `/mcp/flows` admits a chain. A token
   that is invalid, used, or from an issuer outside `AGENT_CHAIN_TRUSTED_ISSUERS` is refused, never
   ignored. A Gate in between passes token and report on where a tool sets `forwardAgentChain`.

**Behaviour monitor** (`BEHAVIOUR_MONITOR=observe|approve`)

4. The monitor learns per flow which tool follows which, and how much a run does. The threshold is a
   split-conformal quantile: runs like the learned ones raise an alarm in at most
   `BEHAVIOUR_FALSE_ALARM_RATE` of the cases (default 2 %, needs 149 runs).
5. `approve` treats a finding like a suspected injection: from the unusual call on, write tools need
   approval. This switches the taint rule on, whatever `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL` says.
6. A baseline is **fixed** once learned, until the flow changes. One that keeps learning can be moved
   by the behaviour it should report. `GET /monitoring/behaviour?baseline=true` returns it for
   review; `BEHAVIOUR_BASELINE_FILE` loads it, for all replicas and across restarts.

## Consequences

- Positive: a fan-out of agents ends at the budget of its root. In the tests a chain of depth three
  that delegates as often as it can uses exactly the root's 1,000 tokens.
- Limits are checked between model steps, so each running agent can overshoot by one step.
- A service that reports too little is believed. The issuers on the list are trusted for that, not for
  more.
- A failed attempt costs its slice, and so does every retry.
- A2A calls and calls without a token start a chain of their own.
- The false-alarm rate is guaranteed on average. How many attacks are found is not: an attack that
  uses the usual tools in the usual order is not seen. The monitor sees tool names, not arguments.
- Without a baseline file every replica learns for itself, and again after a restart. What it learns
  while an attack is running counts as normal, so review the file.
- External agent sessions have no flow and are not monitored.
