<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 76. Agent and tool spans after the OpenTelemetry GenAI conventions

Date: 2026-12-17

## Status

Accepted. Implemented as WS-22 of the current plan. This ADR renames
existing spans (decision D-15: immediate rename, no transition help) and is
therefore a **breaking change** for dashboards and alerts that filter on span
names (docs/UPGRADE.md, "Unreleased: trace span names follow the
OpenTelemetry GenAI conventions"). Everything else is additive or off by
default.

## Context

The runtime emits two kinds of OpenTelemetry spans today
(`apps/runtime/src/graph/graph-engine/spans.ts`): a root span
`flow <flowId>` per execution and one child `node <nodeId>` per node
transition. GenAI attributes (`gen_ai.provider.name`, request/response
parameters, token usage) sit on the node span
(`graph-engine/handler-factories.ts`). Tool calls, individual LLM provider
calls, and agent-harness delegations produce no spans of their own.

The OpenTelemetry GenAI semantic conventions moved out of
`open-telemetry/semantic-conventions` into a dedicated repository,
`open-telemetry/semantic-conventions-genai`. The first standalone release is
**v0.1.0, published 2026-11-21** (tag `v0.1.0`, commit `d0e74ba`); it builds
on `semantic-conventions` **v1.45.0** and its overall document status is
**Development**. All names below were read from that release; where this ADR
deviates from the work plan's pre-reading sketch, the specification governs.

Verified facts from v0.1.0 that shape this ADR:

- **Span registry types**: `gen_ai.client.inference` (client inference),
  `gen_ai.invoke_agent.internal` (in-process agent/workflow invocation;
  workflow spans were merged into it and `gen_ai.workflow.name` was replaced
  by `gen_ai.agent.name`), `gen_ai.client.invoke_agent` (out-of-process agent
  invocation), `gen_ai.create_agent.client`, `gen_ai.execute_tool`,
  `gen_ai.retrieval` (new internal span; `gen_ai.retrieval.client` is
  deprecated).
- **`gen_ai.invoke_agent.internal`**: span name
  `{gen_ai.operation.name} {gen_ai.agent.name}`, kind `INTERNAL`.
  `gen_ai.operation.name` is `invoke_agent` when an LLM drives the control
  flow through tool calls, `invoke_workflow` when the application defines the
  control flow (the spec's own example is a LangGraph `StateGraph`), and
  `invoke_{framework_entrypoint}` otherwise. `gen_ai.agent.id`,
  `gen_ai.provider.name` and `gen_ai.agent.version` are **not** attributes of
  this span.
- **`gen_ai.agent.name`** MUST have low cardinality; framework defaults and
  bare type names are explicitly discouraged, and when no meaningful name is
  available the attribute MUST NOT be captured.
- **`gen_ai.execute_tool`**: span name `execute_tool {gen_ai.tool.name}`,
  kind `INTERNAL`. `gen_ai.tool.name` Required; `gen_ai.tool.call.id`
  Conditionally Required if and only if the model or provider supplied an
  id; `gen_ai.tool.type` (`function` | `extension` | `datastore`) and
  `gen_ai.tool.description` Recommended; `gen_ai.conversation.id` allowed
  when available. Arguments and results
  (`gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`) are Opt-In and
  flagged sensitive.
- **Agent-as-a-tool refinement** (`gen_ai.execute_tool.transfer`): a tool
  call that transfers work to another agent is recorded as the execute_tool
  span refined with `gen_ai.transfer.mode` (`return_to_caller` |
  `pass_control`) and `gen_ai.transfer.target.name`, and **no additional
  span** is reported for that tool call. Conversely, the internal
  `invoke_agent` span MUST NOT be reported when the invocation is an internal
  implementation detail of another operation (the spec names "a tool that
  spins up a runner/workflow under the hood to delegate to a sub-agent").
- **`gen_ai.retrieval`**: span name `{gen_ai.operation.name}` (i.e.
  `retrieval`), kind `INTERNAL`, `gen_ai.operation.name` = `retrieval`.
  Query text and documents are Opt-In and sensitive.
- **`gen_ai.client.inference`**: span name
  `{gen_ai.operation.name} {gen_ai.request.model}` (for chat: `chat <model>`),
  kind `CLIENT`.
- **`plan` operation**: an agent planning/task-decomposition span, name
  `plan {gen_ai.agent.name}` (or `plan`), kind `INTERNAL`.
- **`error.type`** (Stable, from semconv v1.45.0): Conditionally Required on
  every GenAI span when the operation ended in an error; value is the
  provider/library error code, the canonical exception name, or another
  low-cardinality identifier, with `_OTHER` as fallback — never the message.
- **`gen_ai.conversation.id`**: only from a real conversation identifier that
  is readily available; a new UUID, the trace id, or a hash of request content
  MUST NOT be used as a fallback.
- **MCP has its own conventions in the same repository**
  (`docs/gen-ai/mcp.md`): client spans kind `CLIENT`, server spans kind
  `SERVER`, span name `{mcp.method.name} {target}` (e.g.
  `tools/call get-weather`), attributes `mcp.method.name`,
  `mcp.protocol.version`, `mcp.session.id`, `mcp.resource.uri`,
  `jsonrpc.request.id`, `rpc.status_code` for JSON-RPC errors, and
  `gen_ai.operation.name=execute_tool` on tool-call spans so consumers can
  treat them like other tool spans. Context propagates through the unprefixed
  `params._meta` keys `traceparent`/`tracestate`/`baggage`.
- **Content capture is Opt-In everywhere**: the
  `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` env var defaults to
  `NO_CONTENT`; all message/argument/result/query/document attributes are
  `Opt-In` and marked sensitive.
- **Registry details relevant to our constants**: `gen_ai.system` is no
  longer in the registry (superseded by `gen_ai.provider.name`); the cache
  token attribute is `gen_ai.usage.cache_read.input_tokens` (dotted);
  `gen_ai.usage.cost` is **not** in the spec.

## Decision

### 1. Span tree

The flow engine's control flow is defined by the application (a compiled
LangGraph `StateGraph`), not by an LLM, so the flow span is an
`invoke_workflow` span, not `invoke_agent`. Agent-harness nodes and `llm`
nodes with tools are LLM-driven tool loops and map to `invoke_agent`.
Delegations happen through the harness `delegate` tool call, so per the
agent-as-a-tool refinement they are refined `execute_tool` spans — **not**
the separate `invoke_agent …#<n>` spans the plan sketched before reading the
spec.

```
invoke_workflow <flowId>              kind INTERNAL; operation.name=invoke_workflow;
│                                     agent.name=<flowId>; conversation.id when a session exists
├─ invoke_agent <flowId>/<nodeId>     agent-harness node, llm node with tools; operation.name=invoke_agent
│  ├─ chat <model>                    kind CLIENT; one per provider call; operation.name=chat
│  ├─ execute_tool <server/tool>      one per tool call; tool.name, tool.call.id, tool.type
│  └─ execute_tool delegate           transfer refinement: transfer.mode=return_to_caller,
│     ├─ chat <model>                 transfer.target.name=<target>; the delegated instance's
│     └─ execute_tool …               spans are its children (no extra invoke_agent span)
├─ llm <nodeId> / classifier <nodeId> structural; provider calls are `chat <model>` children
├─ execute_tool <server/tool>         tool node
├─ retrieval                          retrieval node; operation.name=retrieval
├─ plan <nodeId>                      plan node; operation.name=plan
└─ <type> <nodeId>                    router, parallel, transform, memory, trigger, …
```

Node-span names and operations:

| Node type | Span name | `gen_ai.operation.name` | Kind |
| --- | --- | --- | --- |
| `agent-harness`, `llm` with `tools` | `invoke_agent <flowId>/<nodeId>` | `invoke_agent` | INTERNAL |
| `llm` without tools, `classifier` | `llm <nodeId>`, `classifier <nodeId>` | – (structural container; the provider calls are `chat <model>` children) | INTERNAL |
| `tool` | `execute_tool <server/tool>` | `execute_tool` | INTERNAL |
| `retrieval` | `retrieval` | `retrieval` | INTERNAL |
| `plan` | `plan <nodeId>` | `plan` | INTERNAL |
| all others | `<type> <nodeId>` | – | INTERNAL |

Rationale for the two deviations from the plan's sketch:

- A plain `llm`/`classifier` node span named `chat <nodeId>` would carry
  `operation.name=chat` without being a client inference span, which
  GenAI-aware backends count as a model call — double counting. The node span
  stays a structural container (`<type> <nodeId>`, no `gen_ai.operation.name`);
  the real provider calls are the `chat <model>` CLIENT children.
- The spec explicitly forbids a second span for an agent transfer that happens
  through a tool call, and forbids an internal `invoke_agent` span for
  delegations that are implementation details. The refined
  `execute_tool delegate` span is the delegation instance's parent; the
  instance key in `graph-engine/node-instance.ts` binds the nested spans to
  it. `gen_ai.transfer.mode` is `return_to_caller` because the harness waits
  for the delegated result.

`gen_ai.agent.name` values are `<flowId>` (flow span) and
`<flowId>/<nodeId>` (agent nodes): stable, meaningful, low-cardinality, and
unambiguous across flows. `gen_ai.agent.id` is not set — ATF agents have no
provider-assigned stable identifier, and the attribute does not belong on
internal spans anyway. `create_agent` and the client `invoke_agent` span are
not used: ATF neither creates hosted agents via a provider API nor invokes
out-of-process agents.

### 2. Attributes

- `aiperator.flow_id`, `aiperator.node_id`, `aiperator.execution_id`,
  `aiperator.tenant_id` stay exactly as they are. Dashboards that need the
  old grouping filter on `aiperator.node_id`, not on span names.
- `gen_ai.conversation.id` comes from the session header
  (`graph/session-header.ts`, `x-session-id`) onto the flow span and is
  inherited where the spec allows (agent/tool spans). No session → no
  attribute; per spec the execution id is **not** a substitute (it is already
  in `aiperator.execution_id`).
- `error.type` is set on every ATF GenAI span that ends in an error, from the
  error class name or a stable error code — never the error message, which
  can carry user data. `_OTHER` is the fallback.
- Tool outcome is recorded in the ATF-namespaced attribute
  `atf.tool.outcome` (`ok` | `error` | `policy-denied` |
  `approval-pending`); policy denials and pending approvals are not errors
  and do not set `error.type`.
- Dropped-span counter: `atf.spans_dropped` (int) on the flow span.
- Constant hygiene in `observability/gen-ai-semconv.ts`: add the new
  attributes (`gen_ai.agent.name`, `gen_ai.conversation.id`,
  `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.type`,
  `gen_ai.transfer.mode`, `gen_ai.transfer.target.name`, `error.type`);
  stop writing the retired `gen_ai.system` (only `gen_ai.provider.name`);
  align the cache-token attribute to the spec name
  `gen_ai.usage.cache_read.input_tokens` (the current
  `gen_ai.usage.cache_read_input_tokens` is a non-spec spelling); keep
  `gen_ai.usage.cost` and document it as non-spec (no cost attribute exists
  in v0.1.0).

### 3. No content, ever

Prompts, responses, tool arguments and tool results are **never** written to
spans or span events, regardless of configuration (D-15). This matches the
spec's `NO_CONTENT` default and its Opt-In/sensitive marking of every content
attribute, and it keeps traces free of customer data by construction — no
redaction step is needed on the export path. A negative test with a canary
string in prompt, response and tool arguments guards this.

### 4. Span budget and disabled tracing

At most **2000 child spans per execution**. Beyond that, new spans are not
created and `atf.spans_dropped` on the flow span counts the skipped ones; the
tree stays exportable and bounded cost is guaranteed even for runaway tool
loops. When tracing is disabled (no OTLP endpoint configured), the tracer is
a no-op: span helpers must not build attribute objects or allocate — the cost
of tracing-off is zero.

### 5. MCP

MCP tool calls that the runtime makes against MCP servers keep their ATF
`execute_tool` span; where an MCP client instrumentation is active it adds
`tools/call <tool>` CLIENT spans (`mcp.method.name`, `rpc.status_code`,
context via `params._meta`) underneath. If the Search MCP server (T10) gets
server-side spans, they follow `mcp.server` (kind SERVER, name
`tools/call <tool>`), not custom ATF span names.

## Consequences

- **Breaking**: every span name changes (`flow <flowId>` →
  `invoke_workflow <flowId>`, `node <nodeId>` → per-type names above).
  Dashboards, alert rules and saved queries that filter on span names break
  and must be updated; filtering on `aiperator.flow_id` /
  `aiperator.node_id` is rename-stable and is the recommended filter. The old
  names are not kept anywhere: no legacy attribute, no feature flag (D-15).
  `CHANGELOG.md` gets a Breaking table (old → new) and `docs/UPGRADE.md` a
  migration section.
- The deprecated `gen_ai.system` attribute disappears from spans; the
  cache-token attribute changes to the spec spelling. Both are listed in the
  same CHANGELOG entry.
- Traces become usable in GenAI-aware backends (Langfuse, Datadog LLM
  Observability, Grafana AI Observability) without custom mapping: agent,
  workflow, tool, retrieval and inference spans are recognized by their
  `gen_ai.operation.name`.
- Trace volume grows: one child span per LLM call, tool call and delegation,
  bounded by the 2000-span cap.
- Privacy posture is unchanged and now test-locked: content never enters
  spans, `error.type` carries no messages, `gen_ai.conversation.id` is only
  the real session id.
- Because the conventions are at Development status and the repository
  releases independently, a future version bump may rename again; the ADR
  pins v0.1.0 (2026-11-21) as the implemented baseline.
