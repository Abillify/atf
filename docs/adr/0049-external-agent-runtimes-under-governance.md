<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 49. External agent runtimes under governance

Date: 2026-12-09

## Status

Accepted (2026-12-11). Experimental: implemented behind `EXTERNAL_AGENTS_FILE`, off by default.
Depends on [ADR-0011](0011-declarative-tool-authorization-policy.md)
(declarative tool authorization), [ADR-0029](0029-verifiable-execution-receipts.md)
(receipts), [ADR-0032](0032-search-content-trust-labels-execution-taint.md)
(execution taint) and [ADR-0038](0038-trust-proxy-mode.md) (trust-proxy mode).
What the implementation covers, and what it leaves out, is under
[Implementation](#implementation).

## Context

Coding agents such as Claude Code, Codex CLI or OpenHands bring their own loop, tool set and
file access. Teams run them next to ATF today, so their tool calls, file edits, spend and
prompt content sit outside approvals, budgets, taint tracking and receipts. Two things ATF
already has come close but do not cover this case:

- **Trust-proxy mode (ADR 0038)** governs the *model traffic* of an existing client: the
  client's requests pass through ATF's chat pipeline. It sees prompts and completions, but
  not what the agent does locally. A file write or shell command the model asked for is
  invisible to it unless it appears in a later prompt.
- **The `agent-harness` node** is ATF's *own* planner/worker loop. It delegates to allowlisted
  ATF nodes, so every action is already a governed ATF action. It does not host a foreign
  loop.

The gap is a foreign agent loop whose *actions* (not only its model calls) need ATF's controls.

## Decision

Treat an external agent runtime as a **session hosted behind ATF**, not as a node and not as
a client.

1. **Session, not run.** A session is a long-lived record with an owner, a tenant, a budget
   and a workspace. It is created by an authenticated request and addressed by a
   server-generated id. A session is not a graph execution; it has its own lifecycle
   (created, active, awaiting approval, closed, failed).
2. **Two governed channels, nothing else.** The runtime has no direct network, no direct
   model credentials and no write access to the real workspace:
   - model calls go through the chat pipeline (as in ADR 0038), so guardrails, the PII vault,
     budgets and admission apply;
   - actions (file change, command, tool call) are requested through a narrow action
     interface and evaluated by the tool authorization policy (ADR 0011). A change that
     needs approval waits on the existing approval surfaces and resumes on a decision.
3. **File changes as proposals.** The runtime works in an isolated copy. Changes reach the real
   workspace only as a reviewed set (a diff), applied by ATF after policy and, where required,
   approval. Each applied set yields a receipt entry (ADR 0029) with content hashes, not
   content.
4. **Taint follows the session.** Content from untrusted sources that enters the session raises
   the session's taint (ADR 0032); consequential actions are then evaluated at that taint,
   exactly as in a flow.
5. **Budget is per session.** Model spend counts against the owner's and tenant's budgets. The
   session also has its own caps (tokens, wall time, action count). Reaching a cap closes the
   session as `failed`, not silently continues.
6. **Adapters are small and isolated.** One adapter per runtime translates its protocol to the
   two channels. An adapter contains no policy; it fails closed when a channel is refused.
   Which runtimes are supported is deployment configuration, off by default.
7. **Regulated profiles.** Where the deployment profile forbids local-model-unmediated
   execution, sessions are refused at startup, as adaptive routing is.

## Alternatives considered

- **Extend trust-proxy mode.** Rejected for actions: it can only observe model traffic, and
  inferring actions from prompts is unreliable and after the fact.
- **Wrap the runtime as an `agent-harness` worker.** Rejected: the harness owns the loop; a
  foreign loop would bypass the node allowlist unless every action were re-expressed as a node.
- **Do nothing and document the risk.** Rejected as the default, but remains the outcome if
  the runtimes expose no usable action interface.

## Consequences

- One governance model across three modes: own loop (`agent-harness`), foreign client traffic
  (trust-proxy), foreign loop (session).
- The design is only as strong as the isolation of the runtime. A runtime that can reach the
  network or real workspace directly voids it; the adapter must verify the sandbox, not assume it.
- Many runtimes cannot route actions through an external interface at all; support is
  per-runtime and may remain partial.

## Implementation

`apps/runtime/src/external-agents/`. The open questions of the proposal are answered as follows.

- **The action interface is MCP.** `POST /v1/agent-sessions` opens a session for a profile of
  `EXTERNAL_AGENTS_FILE`; the agent connects to `/v1/agent-sessions/{id}/mcp`. No adapter per
  runtime is needed, because the agents in question speak MCP. The tools of the profile run through
  the path a flow's own model uses, so egress DLP, tool authorization, argument policies, injection
  taint, approvals and external guardrails apply unchanged. An action that takes longer than an MCP
  client waits returns an id; the agent fetches the result with `action_result`.
- **Diffs are approved as they are.** `workspace_propose` carries whole files and the hash each is
  based on. The reviewer sees the complete line diff as the arguments of an ordinary approval, so
  every approval surface works. A change always needs a person, whatever the approval list says.
  The hashes are checked again before writing. The proposal is written file by file; a disk error
  in the middle can leave some files written, and the result says which.
- **Sessions live in the memory of one replica.** A restart ends them without a receipt. Behind
  several replicas the route needs sticky routing. This keeps the feature small until it has users.
- **Receipts:** when a session ends, one receipt of kind `agent_session` covers the session, with
  one linked `tool_call` receipt per action.

Not covered:

- **The sandbox.** ATF does not start the agent and cannot see where it runs. An agent with its own
  shell or network access can act around the session. Whoever runs it must confine it (decision 2);
  ATF does not verify that.
- **Commands.** There is no tool to run one. An agent that needs a build or a test run gets it as an
  MCP tool of the profile.
- **A token limit per session.** Model calls go to the chat API under the caller's budget and are
  not tied to the session. The limits of a session are its actions and its wall time.
- **Isolated copies.** All sessions of a profile read and change the same workspace; the hash check
  is what keeps them apart.
- **What the person asked for.** ATF does not see the agent's conversation, so an argument policy
  that demands a value from the user always asks a person.
