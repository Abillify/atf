# AG-UI: the governed event stream for agent frontends

`POST /v1/ag-ui` serves the Runtime's executions in the open
[AG-UI](https://docs.ag-ui.com) event format instead of the OpenAI-compatible
SSE shape. Same engine, same authentication, same controls — a frontend that
speaks AG-UI sees tool calls, reasoning, progress, citations and approval
interrupts as standard events, and needs no ATF-specific fields. The OpenAI
stream stays exactly as it is; AG-UI is additive.

Design and trade-offs: [ADR 0072](adr/0072-ag-ui-event-stream.md). Status:
**experimental** (see [STABILITY.md](STABILITY.md)). A framework-free client —
curl and bun, no SDK — is under
[`deploy/examples/ag-ui-client.sh`](../deploy/examples/ag-ui-client.sh).

## What travels which transport

| You want | Use |
| --- | --- |
| Answer text for a chat UI, OpenAI-compatible | `POST /v1/chat/completions` |
| The full run as typed events (tools, reasoning, state, interrupts) | `POST /v1/ag-ui` |
| To decide an approval | the approval API — never the stream (see below) |

The endpoint rides the same `/v1/*` middleware chain as
`/v1/chat/completions` — authentication, tenant isolation, content-logging
resolution, rate limits — and is translated to the chat pipeline in-process.
There is no second admission path and no copied check: what a flow refuses on
chat, it refuses here.

## Starting a run

AG-UI has no model field, so the flow (or `PROXY_MODELS` pass-through model) is
selected through `forwardedProps.model`, the protocol's extension point:

```bash
curl -N http://localhost:3000/v1/ag-ui \
  -H 'content-type: application/json' \
  -H 'accept: text/event-stream' \
  -d '{
    "threadId": "thread-1",
    "runId": "run-1",
    "protocolVersion": "1.0",
    "messages": [{ "id": "m1", "role": "user", "content": "Summarize the ticket." }],
    "forwardedProps": { "model": "my-flow" }
  }'
```

- `threadId` and `runId` are required and non-empty; `threadId` becomes the
  conversation thread (the server-side checkpoint), `runId` the message id of
  this turn.
- `protocolVersion` is optional; when present it must be a `MAJOR.MINOR` of
  major version 1, or the request is refused with 400 before anything runs.
  The server declares its own version on `RUN_STARTED` and never echoes the
  client's.
- `forwardedProps.model` is required. `forwardedProps.variables` maps to flow
  variables; any other `forwardedProps` keys travel to the pipeline as
  metadata (`atf_forwarded_props`).
- Message roles map directly; AG-UI's `developer` role is the pipeline's system
  channel. `activity` messages are dropped and named in the
  `X-ATF-Ignored-Fields` response header, as are `state` (run state lives in
  the server-side checkpoint, not in the request) and, on a resume, the fields
  a resume ignores. `tools` are forwarded to the model like on chat; `context`
  travels as metadata (`atf_context`).
- A content part the pipeline cannot honour faithfully (for example an
  unsupported multimodal part) is a 400 naming the field — never a silently
  dropped input.

## The event stream

One event JSON per SSE `data:` frame, LF endings, comment lines tolerated.
Every frame also carries an SSE `id:` line (see Replay). The mapping from the
engine's chunk stream:

| Run phase | AG-UI events |
| --- | --- |
| Run accepted | `RUN_STARTED` (`threadId`, `runId`, `protocolVersion: "1.0"`) |
| Answer text | `TEXT_MESSAGE_START` / `_CONTENT` / `_END` |
| Reasoning | `REASONING_MESSAGE_START` / `_CONTENT` / `_END` |
| Tool call | `TOOL_CALL_START` / `_ARGS` / `_END`, then `TOOL_CALL_RESULT` |
| Step boundary | `STEP_STARTED` / `STEP_FINISHED` (`stepName` = node id) |
| Harness progress | `STATE_SNAPSHOT` at run start and interrupt boundaries, `STATE_DELTA` (RFC 6902 patch) for changes |
| Citations | `CUSTOM` name `atf:citations` (value = the sources array) |
| Partial approval quorum | `CUSTOM` name `atf:approval_progress` (`{ id, received, needed }`) |
| Run ends, no approval pending | `RUN_FINISHED` (usage in `result`, no `outcome`) |
| Run ends on a pending approval | `RUN_FINISHED` with `outcome: { type: "interrupt" }` — see below |
| Failure after the stream opened | `RUN_ERROR` (`message`, `code`) |

Two rules from the 1.0 binding are enforced literally:

- **A 200 is not success.** The run succeeded only if a `RUN_FINISHED` arrived;
  a stream that ends any other way — closed connection, `RUN_ERROR` — did not.
- **Errors before the run starts are plain HTTP status codes**, never events:
  a 400 from input translation, or the pipeline's own pre-run refusals (auth,
  admission, budget, unknown flow), answered as
  `{"error": {"message": …, "type": …}}` with the pipeline's status. Rewording
  them into events would hide why no run ever began.

`STATE_*` events carry operational metadata only — node ids, phase, task
counters, ETA — never prompt or document content, so they stay safe under
`contentLogging: metadata-only`. That mode governs what monitoring *stores*;
the authenticated client still receives answer text on the transport it asked
for. ATF extras AG-UI has no standard event for travel as `CUSTOM` events under
the `atf:` prefix, which a stock client ignores without breaking.

## Approvals are interrupts — the decision stays with the approval API

A tool call awaiting human approval ends the run with:

```json
{ "type": "RUN_FINISHED", "outcome": { "type": "interrupt", "interrupts": [{
    "id": "<approval id>", "reason": "tool_call", "toolCallId": "call_1",
    "message": "ticket_create needs approval: …",
    "responseSchema": { "type": "object", "properties": {
        "approved": { "type": "boolean" },
        "editedArgs": { "type": "object", "additionalProperties": true } },
      "required": ["approved"], "additionalProperties": false } }] } }
```

The interrupt `id` **is** the approval id, and `responseSchema` is shaped so a
stock client renders an approve/deny form. Before the terminal event the stream
emits the `STATE_SNAPSHOT`/`MESSAGES_SNAPSHOT` frames the spec requires at an
interrupt boundary.

This is the deliberate deviation from the protocol's intended flow (ADR 0072,
decision 4): **the resume payload never decides the approval.** Decide through
the approval API, where the approver's identity is verified and the ADR 0060
quorum is enforced:

- `POST /v1/approvals/mine/:id/decide` — the caller themself, needs a verified
  caller identity;
- the Control reviewer plane (`/monitoring/approvals/:id`) — a reviewer with
  monitoring access;
- a signed approval or one-click capability link (ADR 0055).

A resume payload of `{"approved": true}` without a matching API decision
changes nothing — it is recorded in the trace as an unverified hint. A client
that only ever renders and resumes therefore cannot approve anything, which is
the point: an SSE request body carries no verified identity, and a quorum of
"2 distinct principals" cannot be expressed through one unauthenticated
payload.

## Resume runs observe, never decide

A resume is the same `threadId` with a fresh `runId` and a `resume` array:

```json
{ "threadId": "thread-1", "runId": "run-2",
  "resume": [{ "interruptId": "<approval id>", "status": "resolved" }] }
```

It re-attaches the stream to the still-pending execution behind that approval —
scoped to the verified caller exactly like `/v1/approvals/mine` — and reports
what happens: a `STATE_SNAPSHOT` per poll (per interrupt: status
`pending`/`approved`/`denied`/`unknown`, tool, args, quorum `needed`/`received`),
`CUSTOM` `atf:approval_progress` as partial quorums arrive, and `RUN_FINISHED`
once the approval settles. It starts no new execution and decides nothing; the
eventual tool result reflects the API decision. `messages`, `state`, `tools`
and `context` on a resume are ignored by name (`X-ATF-Ignored-Fields`).

Status codes on resume, mirroring the mine-rules: 401 without a verified caller
identity, 404 for an unknown or not-owned interrupt (indistinguishable by
design), 409 when the execution has no approval gate to resume against. On a
stack with `AUTHN_MODE=disabled` there is no caller identity, so resume — and
replay, which is keyed by the same identity — is refused rather than letting an
anonymous caller observe someone else's approval. That fail-closed refusal is
the rule working, not a bug.

## Replay (documented extension)

The 1.0 binding defines no resumption: consumers may ignore `id:` and there is
no `Last-Event-ID` handshake. ATF adds one, reusing the OpenAI path's replay
buffer. Every delivered frame carries `id: <seq>` from a per-run buffer keyed by
(caller, `threadId`, `runId`); a reconnect re-POSTs the same `RunAgentInput`
with `Last-Event-ID` (header or `lastEventId` query) and receives the frames
after that point — byte-identical — then tails the live run until it ends. No
second execution starts.

A stock AG-UI client ignores `id:` and simply starts a fresh run, so the
extension is invisible to it. Replay is best-effort and per-replica, same as on
the OpenAI stream (a proxy pins reconnects); durable replay would need the
journal (ADR 0056), not this endpoint. Without a caller identity (see above)
there is no replay key, so reconnects are ordinary fresh runs.

## Conformance

Every emitted event is validated in tests against the published Zod schemas of
`@ag-ui/core` 1.x (MIT) — a dev-dependency only; the shipped artifact emits
plain JSON and carries no runtime dependency on it. Unknown event types from a
newer minor version are forwarded untouched; unknown material in a client's
input is stripped with a warning rather than rejected. When new engine chunk
kinds appear, the mapping table in
[ADR 0072](adr/0072-ag-ui-event-stream.md) and the conformance test are the
checklist for extending the adapter.
