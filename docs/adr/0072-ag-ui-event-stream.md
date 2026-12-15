<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 72. AG-UI: an open event stream for governed agent frontends

Date: 2026-12-15

## Status

Accepted (2026-12-15). Implemented: the AG-UI event stream and resume route below
are in force. Extends [ADR-0008](0008-autopilot-governance-human-approval-and-drift-guard.md),
[ADR-0045](0045-asymmetric-approval-tokens-in-the-gate.md),
[ADR-0055](0055-signed-approvals.md) and [ADR-0060](0060-approver-rule-per-tool.md).

## Context

Frontends — a chat UI, an agent client, a dashboard — need more than the answer text during a
run: which tool is being called with which arguments, how far a multi-task run has come, which
sources were cited, and which tool call is waiting for a human. Today the Runtime delivers all
of this on the OpenAI-compatible SSE stream as non-standard extension fields
(`sources`, `approval_required`, `approval_progress`) and a separate `atf.progress` SSE event.
Every frontend has to learn these ATF-specific shapes, and none of the emerging agent-UI
ecosystem speaks them.

AG-UI (Agent–User Interaction protocol, `docs.ag-ui.com`) is an open, event-based wire format
for exactly this stream: a run is a POST whose response is a sequence of typed events
(lifecycle, text messages, tool calls, reasoning, state, activity, subagents, passthrough)
under a versioned envelope. Version 1.0 defines an HTTP+SSE transport binding and a
human-in-the-loop mechanism (interrupts with a resume run) that maps closely onto ATF's
approval gate.

The specification was read in full at version 1.0 before writing this ADR
(event model, run input, HTTP+SSE binding, versioning, interrupts/resume); the reference
package `@ag-ui/core` is 1.0.5 under MIT.

## Decision

1. **A second transport, not a new engine.** `POST /v1/ag-ui` serves the same executions as
   `POST /v1/chat/completions` in the AG-UI event format. The OpenAI-compatible stream stays
   unchanged; AG-UI is additive. The endpoint sits under the existing `/v1/*` middleware chain
   (authentication, tenant isolation, content-logging resolution, rate limits) — no copied
   middleware, no second admission path. Requests carry the AG-UI `RunAgentInput`
   (`threadId`, `runId`, `messages` required; `tools`, `context`, `state`, `forwardedProps`,
   `protocolVersion`, `resume` optional; an absent optional field stays absent, never `null`).

2. **A pure adapter between engine chunks and AG-UI events.** `apps/runtime/src/streaming/`
   gains an AG-UI adapter that consumes the same chunk stream the OpenAI SSE streamer consumes
   and emits AG-UI events. It holds no state beyond the event sequence and is tested without a
   server. The mapping:

   | ATF engine event (as seen on the chunk stream) | AG-UI 1.0 event(s) |
   | --- | --- |
   | run accepted, stream opened | `RUN_STARTED` (`threadId`, `runId`, `protocolVersion: "1.0"`) |
   | first content delta | `TEXT_MESSAGE_START` |
   | content delta | `TEXT_MESSAGE_CONTENT` |
   | content complete | `TEXT_MESSAGE_END` |
   | `reasoning_content` delta | `REASONING_MESSAGE_START` / `_CONTENT` / `_END` (framed by `REASONING_START`/`_END`) |
   | tool call begins (`delta.tool_calls` with id + name) | `TOOL_CALL_START` |
   | tool argument fragment | `TOOL_CALL_ARGS` |
   | tool call complete | `TOOL_CALL_END` |
   | tool result | `TOOL_CALL_RESULT` |
   | node/step boundaries | `STEP_STARTED` / `STEP_FINISHED` (`stepName` = node id) |
   | harness progress (`atf.progress` payload: phase, tasks done/total, ETA) | `STATE_SNAPSHOT` at run start and interrupt boundaries, `STATE_DELTA` (JSON Patch) for progress changes |
   | citations (`sources` chunk) | `CUSTOM` name `atf:citations` |
   | `approval_required` (ADR 0060) | `RunFinished` with `outcome: { type: "interrupt", interrupts: [...] }` — see 4 |
   | `approval_progress` (partial quorum) | `CUSTOM` name `atf:approval_progress` on the resumed run's stream — informational, never a decision (see 4) |
   | error chunk / thrown error | `RUN_ERROR` (`message`, `code`) |
   | usage / normal end | `RUN_FINISHED` (usage in `result`; `outcome` omitted) |

   Subagent events have no ATF counterpart yet and are out of scope; the reserved
   `subagentRunId` envelope key stays unused. ATF-specific extras that AG-UI has no standard
   event for travel as `CUSTOM` events under the `atf:` name prefix, so a stock AG-UI client
   ignores them without breaking.

3. **Transport per the 1.0 HTTP+SSE binding.** One event JSON per SSE `data:` frame, LF
   endings, comments tolerated, errors before the run starts are plain HTTP status codes,
   errors after the stream opened are `RUN_ERROR` in-stream (a 200 is not success). The
   server declares its own `protocolVersion: "1.0"` on `RUN_STARTED` and never echoes the
   client's. Unknown event types from a newer minor are forwarded untouched; a client's
   unknown material is stripped with a warning rather than rejected.

4. **Approvals are AG-UI interrupts — but the decision stays with the approval API.** A tool
   call awaiting human approval ends the run with `RunFinished{outcome:{type:"interrupt"}}`;
   the interrupt carries `id` (the approval id), `reason: "tool_call"`, `toolCallId`, a human
   `message`, and a `responseSchema` shaped `{ approved: boolean, editedArgs?: object }` so
   stock clients render an approve/deny form. Before that terminal event the stream emits
   `STATE_SNAPSHOT`/`MESSAGES_SNAPSHOT` as the spec requires at an interrupt boundary.

   The deliberate deviation from the protocol's intended flow: **the resume payload never
   decides the approval.** A resume run (new `runId`, same `threadId`,
   `resume: [{ interruptId, status, payload }]`) re-attaches the stream to the still-pending
   execution and records the payload as an unverified hint in the trace. The approval is
   decided only through the existing approval API (or a capability link), where the approver's
   identity is verified and the ADR 0060 quorum is enforced — an SSE request body carries no
   verified identity, and a quorum of "2 distinct principals" cannot be expressed through one
   unauthenticated payload. A payload of `{approved: true}` without a matching API decision
   changes nothing; `approval_progress` events on the resumed stream report quorum state to
   the UI, and the eventual tool result reflects the API decision. Clients that only ever
   render and resume therefore still cannot approve anything — which is the point.

5. **PII restoration happens before the adapter.** The adapter consumes the same post-PII-vault
   chunk stream as the OpenAI SSE streamer (the vault is a `GraphEngineService` decorator per
   ADR 0007), so AG-UI events carry restored values exactly where the OpenAI stream does, and
   placeholders never surface in delivered events. A conformance test pins this position.

6. **`contentLogging: metadata-only` affects storage, not delivery.** The mode governs what
   monitoring persists (tokens, request/response content); the authenticated client still
   receives answer text on any transport it asked for. AG-UI `STATE_*` events carry only
   operational metadata (node ids, phase, task counters, ETA) and never prompt or document
   content, so they are safe under every logging mode; text delivery is unchanged from
   OpenAI-SSE behavior.

7. **Stream replay is a documented extension.** The 1.0 binding defines no resumption: it
   states consumers may ignore `id:` and there is no `Last-Event-ID` handshake. ATF reuses the
   existing replay buffer (`streaming/stream-replay-buffer.ts`): the server emits `id:` frames
   with the buffer's sequence numbers, and a re-POST carrying `Last-Event-ID` (header or
   `lastEventId` query, as on chat today) replays the frames after that point from the buffer.
   This is additive — a stock AG-UI client ignores `id:` and simply starts a fresh run — and it
   stays in-process per replica, same as the OpenAI path (a proxy pins reconnects).

8. **Conformance against the official types.** A dev-dependency on `@ag-ui/core` (1.x, MIT)
   validates every emitted event against the published Zod schemas in tests. The runtime
   adapter itself emits plain JSON and takes no runtime dependency on the package, keeping the
   supply-chain surface of the shipped artifact unchanged.

## Consequences

- Frontends that speak AG-UI (or adopt it) get tool calls, progress, citations and approvals
  without ATF-specific fields; existing OpenAI-compatible clients are unaffected.
- The interrupt/resume flow makes the approval gate visible to stock clients, while the
  "payload never decides" rule keeps the security model of ADR 0045/0055/0060 intact. A UI
  built on AG-UI must send approvers to the approval API (sign-in, signed approval, or the
  one-click capability link) to actually decide — the ADR and `docs/AG-UI.md` say so loudly.
- Two transports for one execution means the adapter must be kept in sync when new engine
  chunk kinds appear; the conformance test and the mapping table above are the checklist.
- Replay remains best-effort and single-replica, consistent with the OpenAI stream; durable
  replay would need the journal (ADR 0056), not this ADR.
- `@ag-ui/core` appears only as a dev-dependency; the supply-chain gates see it, the shipped
  artifact does not.
