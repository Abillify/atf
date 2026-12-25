<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Metrics and retention

One reference for the operational questions of what each service exports on its
`/metrics` endpoint, what it exports as traces and where they land, and where
data is kept, for how long, and under which setting. Metric meanings come from
the registration code; every retention default below was confirmed in the
source. See [CONFIGURATION.md](CONFIGURATION.md) for the full variable reference
and [runbooks/backup-restore.md](runbooks/backup-restore.md) for what to back up.

## Metrics

Prometheus format. Counters only ever increase; gauges reflect the current
value; histograms expose `_bucket`, `_count` and `_sum` series per metric.

"Suggested alert" lists only the metrics worth alerting on out of the box;
`—` means no default alert recommendation.

| Metric | Service | Type | Meaning | Suggested alert |
| --- | --- | --- | --- | --- |
| aiperator_requests_total | runtime | counter | Total HTTP/API requests by route and status. | — |
| aiperator_request_duration_ms | runtime | histogram | Request duration in milliseconds by route. | — |
| aiperator_node_executions_total | runtime | counter | Total workflow-node executions by flow, node, and status. | — |
| aiperator_node_errors_total | runtime | counter | Total workflow-node execution errors. | — |
| aiperator_node_latency_ms | runtime | histogram | Workflow-node latency in milliseconds. | — |
| aiperator_plan_runs_total | runtime | counter | Runs of `plan` nodes by outcome. | — |
| aiperator_agent_session_events_total | runtime | counter | Events of external agent sessions. | — |
| aiperator_llm_calls_total | runtime | counter | Total LLM calls by provider, model, and status. | — |
| aiperator_llm_errors_total | runtime | counter | Total failed LLM calls by provider and model. | — |
| aiperator_llm_tokens_total | runtime | counter | LLM prompt, cached-prompt, and completion tokens. | — |
| aiperator_llm_cost_total | runtime | counter | Accumulated LLM cost by provider and model. | — |
| aiperator_llm_retries_total | runtime | counter | Total LLM retries by provider and model. | — |
| aiperator_llm_fallbacks_total | runtime | counter | Total LLM fallback events by provider and model. | — |
| aiperator_requests_rejected_total | runtime | counter | Requests rejected by reason. | — |
| aiperator_response_cache_total | runtime | counter | Response-cache hits and misses by result. | — |
| aiperator_guardrail_redactions_total | runtime | counter | Guardrail redactions by finding type. | — |
| aiperator_active_executions | runtime | gauge | Number of currently active executions. | — |
| aiperator_queue_depth | runtime | gauge | Current execution queue depth. | warn when steadily increasing |
| aiperator_flow_load_failures | runtime | gauge | Number of flow files currently failing to load. | warn when > 0 |
| aiperator_groundedness_total | runtime | counter | Groundedness-gate outcomes by result. An abstained answer (`GROUNDEDNESS_MODE=abstain`) counts as `failed` here — the draft did not pass. | — |
| aiperator_groundedness_abstain_total | runtime | counter | Answers replaced by the abstention response (`GROUNDEDNESS_MODE=abstain` with `GROUNDEDNESS_TYPE=claims`), labelled `reason`. | — |
| aiperator_approvals_total | runtime | counter | Approval-gate decisions by decision. | — |
| aiperator_approvals_relayed_total | runtime | counter | Local pre-action approvals relayed to an MCP server's own approval request for the same call (`APPROVAL_RELAY_LOCAL_DECISION`), by `tool`. | — |
| aiperator_audit_write_failures_total | runtime | counter | Audit-log write failures. | — |
| aiperator_audit_forward_entries_total | runtime | counter | Audit entries delivered to the SIEM webhook (`AUDIT_FORWARD_URL`), counted per batch after HTTP 2xx. | — |
| aiperator_audit_forward_failures_total | runtime | counter | Failed SIEM forwarding attempts, labelled `reason` (`http_<status>` for a rejection, `transport` for a connection error or timeout). | warn when steadily increasing |
| aiperator_audit_forward_lag | runtime | gauge | Audit-log entries beyond the SIEM forwarding position — how far behind the webhook the Runtime is. | warn when steadily increasing |
| aiperator_degraded_total | runtime | counter | Degraded or fail-open component events. | — |
| aiperator_history_compaction_skipped | runtime | counter | History compaction attempts skipped. | — |
| aiperator_history_compaction_total | runtime | counter | History compaction operations. | — |
| aiperator_history_dedupe_total | runtime | counter | History deduplication operations. | — |
| aiperator_image_offload_bytes_total | runtime | counter | Total image bytes offloaded. | — |
| aiperator_image_offload_total | runtime | counter | Total image offload operations. | — |
| aiperator_indirect_injection_total | runtime | counter | Indirect prompt-injection findings. | — |
| aiperator_input_guardrail_model_total | runtime | counter | Input-guardrail model invocations. | — |
| aiperator_input_guardrail_model_degraded_total | runtime | counter | Input-guardrail model degraded events. | — |
| aiperator_input_guardrail_model_chunked_total | runtime | counter | Input-guardrail model chunked-processing events. | — |
| aiperator_input_guardrail_total | runtime | counter | Input-guardrail outcomes. | — |
| aiperator_llm_output_limit_aborted_total | runtime | counter | LLM outputs aborted because of output limits. | — |
| aiperator_llm_repetition_aborted_total | runtime | counter | LLM outputs aborted because of repetition. | — |
| aiperator_llm_structured_empty_retry_total | runtime | counter | Structured-output retries caused by empty responses. | — |
| aiperator_llm_structured_salvaged_total | runtime | counter | Structured outputs successfully salvaged. | — |
| aiperator_llm_structured_unparsable_total | runtime | counter | Structured outputs that could not be parsed. | — |
| aiperator_objective_solver_total | runtime | counter | Objective-solver events by outcome. | — |
| aiperator_pii_vault_tokens_total | runtime | counter | PII tokens stored in the vault. | — |
| aiperator_pii_vault_tool_detokenized_total | runtime | counter | Tool calls whose arguments got real values back at the PII tool boundary (`PII_VAULT_DETOKENIZE_TOOLS`), labelled `tool`. | review when a tool appears that you did not expect |
| aiperator_policy_stale_total | runtime | counter | Stale-policy detections. | — |
| aiperator_prompt_prefix_chars_total | runtime | counter | Characters processed in prompt prefixes. | — |
| aiperator_prompt_prefix_observations_total | runtime | counter | Prompt-prefix observations. | — |
| aiperator_require_tool_use_total | runtime | counter | Require-tool-use policy outcomes. | — |
| aiperator_stream_fallback_total | runtime | counter | Streaming fallback events. | — |
| aiperator_taint_approvals_total | runtime | counter | Taint-related approval decisions. | — |
| aiperator_argument_policy_total | runtime | counter | Argument-policy (value provenance) decisions, labelled `outcome` (`allowed`, `approved`, `denied`, `no_gate`). | — |
| aiperator_flow_slo_breach_total | runtime | counter | Flow service objectives that changed from met to breached, by flow and objective (`flow_id`, `objective`). Each replica counts its own. | warn when increasing |
| aiperator_cascade_escalations_total | runtime | counter | LLM answers regenerated by the stronger model of `config.cascade`, by flow and node. | — |
| aiperator_script_drift_total | runtime | counter | CJK fragments found in answers of another language, by flow, model and outcome (corrected, removed, ignored). | — |
| aiperator_thread_history_reconciled_total | runtime | counter | Thread-history reconciliation operations. | — |
| aiperator_tool_egress_findings_total | runtime | counter | Tool-egress security findings. | — |
| aiperator_tool_loop_guard_total | runtime | counter | Tool-loop-guard events. | — |
| aiperator_tool_result_budget_total | runtime | counter | Tool-result budget events. | — |
| aiperator_tool_result_chars_saved_total | runtime | counter | Tool-result characters saved by reduction. | — |
| aiperator_tool_selection_total | runtime | counter | Tool-selection events by outcome. | — |
| aiperator_untrusted_source_total | runtime | counter | Untrusted-source detections. | info |
| atf_posture_score | runtime | gauge | Governance posture score, 0–100: weighted over the active posture checks, read fresh on every scrape. | warn below team threshold; `POSTURE_MIN_SCORE` can enforce it at startup |
| atf_posture_check | runtime | gauge | One series per posture check, labelled `id` and current `status`; value is the score factor (ok=1, warn=0.5, fail=0). | `atf_posture_check == 0` on a critical check |
| atf_compliance_control_status | runtime | gauge | Per framework control, labelled `framework` and `control`; 1 = satisfied, 0 = not-satisfied. Derived from the posture report on every monitor round (ADR 0078); not-applicable controls carry no series. | `atf_compliance_control_status == 0` on an in-scope control |
| mcpgate_connections_total | gate | counter | MCP sessions established. | — |
| mcpgate_disconnections_total | gate | counter | MCP sessions closed. | — |
| mcpgate_auth_failures_total | gate | counter | Failed authentication attempts. | — |
| mcpgate_errors_total | gate | counter | Tool or session errors. | — |
| mcpgate_llm_requests_total | gate | counter | LLM routing or interpretation requests. | — |
| mcpgate_tool_calls_total | gate | counter | Tool invocations by tool and status. | — |
| mcpgate_tool_duration_ms | gate | histogram | Tool execution duration in milliseconds. | — |
| vectorsearch_ingest_total | search | counter | Total ingest operations recorded since startup. | — |
| vectorsearch_search_total | search | counter | Total search operations recorded since startup. | — |
| vectorsearch_http_requests_total | search | counter | HTTP requests by route and status class. | — |
| vectorsearch_http_errors_total | search | counter | HTTP server errors by route. | — |
| vectorsearch_http_request_duration_seconds | search | histogram | HTTP request duration in seconds. | — |
| vectorsearch_batch_ticks_total | search | counter | Batch-worker ticks by outcome. | — |
| vectorsearch_batch_duration_seconds | search | histogram | Duration of non-idle batch-worker ticks. | — |
| vectorsearch_batch_units_total | search | counter | Retrieval units upserted by processed batches. | — |
| vectorsearch_batch_pending | search | gauge | Staged batches not yet processed. | — |
| vectorsearch_http_in_flight_requests | search | gauge | Requests currently in flight. | — |
| vectorsearch_nodejs_event_loop_lag_seconds | search | gauge | Mean Node.js event-loop lag. | — |
| vectorsearch_query_embedding_cache_entries | search | gauge | Current number of cached query embeddings. | — |
| vectorsearch_stats_flush_errors_total | search | counter | Failed statistics-flush attempts since startup. | — |
| vectorsearch_circuit_breaker_state | search | gauge | Circuit-breaker state per downstream service. | — |
| vectorsearch_circuit_breaker_failures | search | gauge | Consecutive failures per circuit breaker. | — |
| vectorsearch_process_uptime_seconds | search | gauge | Process uptime in seconds. | — |
| vectorsearch_nodejs_heap_used_bytes | search | gauge | V8 heap memory currently used. | — |
| vectorsearch_nodejs_heap_total_bytes | search | gauge | Total V8 heap memory allocated. | — |
| vectorsearch_nodejs_rss_bytes | search | gauge | Process resident-set memory usage. | — |
| extract_http_requests_total | extract | counter | HTTP requests by route and status class. | — |
| extract_http_errors_total | extract | counter | HTTP server errors by route. | — |
| extract_http_request_duration_seconds | extract | histogram | HTTP request duration in seconds. | — |
| extract_documents_total | extract | counter | Documents converted by source type and outcome. | — |
| extract_documents_deleted_total | extract | counter | Documents removed through the delete endpoint. | — |
| extract_pages_total | extract | counter | Pages converted by source type. | — |
| extract_page_duration_seconds | extract | histogram | End-to-end duration of one page. | — |
| extract_vision_requests_total | extract | counter | Vision-model requests. | — |
| extract_vision_failures_total | extract | counter | Vision requests that ultimately failed. | — |
| extract_vision_truncations_total | extract | counter | Vision responses truncated by the token budget. | — |
| extract_vision_tokens_total | extract | counter | Vision input and output tokens. | — |
| extract_figures_total | extract | counter | Figures processed by stage. | — |
| extract_text_fidelity_checks_total | extract | counter | Pages checked against model-produced text. | — |
| extract_text_fidelity_divergences_total | extract | counter | Pages flagged for excessive text-layer token loss. | — |
| extract_text_fidelity_missing_tokens_total | extract | counter | Risky tokens missing across flagged pages. | — |
| extract_pages_fast_path_total | extract | counter | Pages processed through fast-path or vision routes. | — |
| extract_queue_depth | extract | gauge | Conversions waiting for a processing slot. | — |
| extract_queue_active | extract | gauge | Conversions currently running. | — |
| extract_queue_rejected_total | extract | counter | Uploads rejected because the queue was full. | — |
| extract_emit_outbox_pending | extract | gauge | Emit-outbox rows awaiting Search acknowledgement. | — |
| extract_http_in_flight_requests | extract | gauge | Requests currently in flight. | — |
| extract_nodejs_event_loop_lag_seconds | extract | gauge | Mean Node.js event-loop lag. | — |
| extract_stage_duration_seconds | extract | histogram | Duration of one v2 pipeline-stage execution. | — |
| extract_stage_total | extract | counter | v2 pipeline-stage executions by stage and outcome. | — |
| extract_stage_tokens_total | extract | counter | Model tokens consumed by v2 pipeline stage. | — |

## Traces in GenAI-aware backends

The Runtime, Search and Extract export OpenTelemetry spans over OTLP/HTTP
([ADR 0076](adr/0076-agent-and-tool-spans-after-the-opentelemetry-genai-conventions.md)),
named and attributed after the OpenTelemetry GenAI conventions so an
LLM-aware backend (Grafana Tempo + Explore, Datadog LLM Observability,
Langfuse, Arize Phoenix, …) renders the agent run as a tree of model calls and
tool calls rather than a flat list of HTTP requests.

Tracing is off by default. Three variables per service:

| Variable | Default | Effect |
| --- | --- | --- |
| `TRACING_ENABLED` | `false` | `true`/`1` switches the tracer on. Off = a no-op tracer: the span helpers allocate nothing, the hot path pays nothing. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | The **full** OTLP/HTTP traces URL, e.g. `http://collector:4318/v1/traces`. The services POST to exactly this URL and do not append a path themselves. Enabled with no endpoint is valid: each span is then logged as one compact debug line instead of exported. |
| `OTEL_SERVICE_NAME` | `aiperator` (Runtime), `atf-search`, `atf-extract` | The `service.name` resource attribute on every exported span. |

The Runtime exports through its Egress Guard, so a collector on a private
network must be an exact-host entry in `EGRESS_ALLOW_PRIVATE_HOSTS` —
otherwise the guard blocks the export the same way it blocks any other
private destination.

### What the tree looks like

For a flow execution with an agent node that calls the model and two tools,
against a Search MCP server that is traced too:

```
invoke_workflow billing-import                  Runtime, INTERNAL
├─ invoke_agent billing-import/agent            agent-harness node
│  ├─ chat gpt-4o                               one CLIENT span per provider call
│  ├─ execute_tool vectorsearch/search_documents one per tool call
│  └─ execute_tool delegate                     harness delegation (transfer refinement)
│     └─ chat gpt-4o                            the delegated instance's spans
└─ retrieval                                    retrieval node
                          ↓ W3C traceparent (HTTP header / params._meta)
POST /mcp                                       Search, SERVER (HTTP server span)
└─ tools/call search_documents                  Search, SERVER (mcp.server convention)
```

Two naming rules matter when you build dashboards on this:

- **The Runtime's tool spans are `execute_tool <server>/<tool>`; the Search
  MCP server's own spans are `tools/call <tool>`.** That is deliberate
  (ADR 0076 §5): the Runtime is the MCP *client*, so it names the call after
  the GenAI tool convention; the Search server names it after the MCP server
  convention. A backend that receives both sees one tool call from two sides —
  parent and child — not two tool calls. Filter tool counts on
  `gen_ai.operation.name=execute_tool` (Runtime side) or
  `mcp.method.name=tools/call` (server side), never on both together.
- **Span names changed completely in ADR 0076** (`flow <id>` →
  `invoke_workflow <id>`, `node <id>` → per-type names). Saved queries that
  filter on span names break; filtering on `aiperator.flow_id` /
  `aiperator.node_id` is rename-stable and is the recommended filter. See
  [UPGRADE.md](UPGRADE.md) for the migration table.

The attributes worth grouping on:

| Attribute | Where | Values |
| --- | --- | --- |
| `gen_ai.operation.name` | Runtime GenAI spans | `invoke_workflow`, `invoke_agent`, `chat`, `execute_tool`, `retrieval`, `plan` |
| `gen_ai.tool.name` | Runtime `execute_tool` spans | `<server>/<tool>` (e.g. `vectorsearch/search_documents`) |
| `mcp.method.name`, `mcp.tool.name` | Search MCP spans | `tools/call`, the bare tool name |
| `atf.tool.outcome` | every tool span, both sides | `ok`, `error`, `policy-denied`, `approval-pending` |
| `error.type` | spans that genuinely failed | a stable code or class name (`tool_timeout`, `AccessDeniedError`, …; `_OTHER` fallback) — never the message |
| `gen_ai.usage.input_tokens` / `.output_tokens` / `.cache_read.input_tokens`, `gen_ai.usage.cost` | `chat` spans | per provider call; `cost` is ATF-namespaced practice, not a spec attribute |
| `gen_ai.conversation.id` | flow span (inherited where the spec allows) | only when the request carried a session (`x-session-id` / `conversation_id`); the execution id is **not** a substitute |
| `atf.spans_dropped` | flow span | child spans beyond the 2000-per-execution budget; the run itself is never affected |

A `policy-denied` outcome (a scope refusal, a taint-gate block) is **not** an
error: the span keeps status ok and carries no `error.type`. Only genuine
failures set `error.type` and status error.

### No content, ever

Prompts, responses, tool arguments and tool results are never written to a
span or a span event, regardless of configuration (ADR 0076 §3). This matches
the GenAI conventions' `NO_CONTENT` default and keeps the trace pipeline free
of customer data by construction — no redaction step is needed on the export
path, and a collector you do not control still never sees content. A negative
test with a canary string in prompt, response and tool arguments guards this
on both the Runtime and the Search side.

Retention of the exported spans is the collector's and backend's question, not
ATF's: ATF keeps no copy of them. The `atf-*` spans leave the process and are
gone; what the Runtime and Search keep locally is in the Retention section
below.

### Try it locally

[`deploy/examples/compose.tracing.yaml`](../deploy/examples/compose.tracing.yaml)
is an overlay for the quickstart stack that starts a minimal OpenTelemetry
Collector ([`otel-collector.yaml`](../deploy/examples/otel-collector.yaml),
OTLP/HTTP receiver on 4318, `debug` exporter) and points Runtime, Search and
Extract at it:

```bash
docker compose --env-file deploy/examples/.env.example \
  -f deploy/examples/compose.yaml -f deploy/examples/compose.tracing.yaml \
  up -d --wait
# run a flow (e.g. the tour), then read the span tree:
docker logs atf-quickstart-otel-collector-1
```

Every span arrives as one `debug` line with its attributes — the GenAI
attributes above are what to look for. Replace the `debug` exporter in
`otel-collector.yaml` with `otlp`, `otlphttp` or a vendor exporter to ship the
same tree to a real backend; the services themselves do not change.

## Retention

Every location where ATF keeps data, what bounds it by default, and whether a
cross-service erasure ([adr/0025](adr/0025-cross-service-erasure.md)) removes
it.

| Data | Service | Where | Default retention | Setting | Deleted by erasure |
| --- | --- | --- | --- | --- | --- |
| Extract jobs (terminal) | extract | Job rows (persisted page responses and outboxes) | Forever (`0` = unlimited); finished jobs are swept `JOB_RETENTION_DAYS` after their last change | `JOB_RETENTION_DAYS` (Extract) | Yes |
| Upload sessions | extract | Resumable upload session and its `.part` file on disk | 72 h after the last chunk (`0` = forever) | `UPLOAD_SESSION_MAX_AGE_HOURS` (Extract) | Yes — the sessions of the erased jobs (matched through their references) |
| Derived PDFs | extract | Derived-PDF cache on disk | 168 h since last use and 2048 MB LRU ceiling (`0` = unlimited each) | `DERIVED_PDF_CACHE_MAX_AGE_HOURS`, `DERIVED_PDF_CACHE_MAX_MB` (Extract) | Yes |
| Source blobs | extract | Content-addressed source store | Until the document is deleted (`DELETE /v2/documents`) or an erasure removes the last job referencing the digest | — (no time-based retention) | Yes |
| Search revisions | search | Revision store | 1 209 600 s (14 days), swept hourly | `REVISION_TTL` (seconds), `REVISION_TTL_SWEEP_MS` (Search) | Yes |
| Search statistics | search | `vs_ingest_stats` / `vs_search_stats` tables | 90 days | `STATS_RETENTION_DAYS` (Search) | Yes — tenant scope removes all rows; subject scope only rows whose `query_hash` matches a subject identifier (stats carry no subject column) |
| Evaluation cases | runtime | `eval_cases` table (with `DATABASE_URL`), else process memory | Until deleted; no age purge, a test set does not expire | `DELETE /eval/cases/:id`, Control | Yes: cases saved by the subject (`created_by`) in the tenant. Prompts are free text: check cases that others saved by hand |
| Answer citations | runtime | `answer_citations` table (opt-in, `CITATION_INDEX_ENABLED`) | Until swept; no default age | `RETENTION_MAX_AGE_DAYS` (key `answer_citations`), `RETENTION_ENABLED` (Runtime) | Yes — rows of the subject's user ids; a subject without user ids erases the tenant |
| Semantic cache | runtime | `semantic_cache` table (with `DATABASE_URL`), else process memory | `SEMANTIC_CACHE_TTL_SECONDS` (300 s); expired entries swept every `SEMANTIC_CACHE_PURGE_INTERVAL_SECONDS` (300 s, minimum 30); with a database also by age through `RETENTION_MAX_AGE_DAYS` (key `semantic_cache`) | `SEMANTIC_CACHE_TTL_SECONDS`, `SEMANTIC_CACHE_PURGE_INTERVAL_SECONDS`, `RETENTION_MAX_AGE_DAYS` (Runtime) | Yes — per tenant and user, from every replica; entries written before user scoping are dropped on the first erasure |
| Receipt salts | runtime | `receipt_salts` table (`DECISION_RECEIPTS_ENABLED`): what makes a receipt's hashes checkable against their content | Until swept; no default age. Afterwards the receipt still verifies, but not against its content | `RETENTION_MAX_AGE_DAYS` (key `receipt_salts`) (Runtime) | Yes — the receipts themselves stay |
| Journals of durable runs | runtime | `durable_runs`, `durable_steps`, `durable_approvals` tables (opt-in, `DURABLE_RUNS_ENABLED`); model answers and tool results in clear text | Until the job settles or expires | `JOBS_TTL_SECONDS`, `RETENTION_MAX_AGE_DAYS` (key `durable_runs`) (Runtime) | Yes — the job then fails |
| Visual pages | search | `vs_visual_pages` table (opt-in, `VISUAL_EMBED_URL`) | Until the document is deleted | — | Yes |
| Runtime audit log | runtime | `audit_log` table | Append-only, never deleted or purged ([adr/0025](adr/0025-cross-service-erasure.md)) | — | No (append-only by design) |
| Erasure requests | runtime | `erasure_requests` table | Row kept; the `subject` is set to `NULL` once the erasure completes | — | n/a (the request record itself; subject redacted on completion) |
| Gate audit events | gate | JSONL audit file (`audit.file`) | No expiry — rotation is the operator's job (e.g. `logrotate`) | `audit.enabled`, `audit.file` (Gate) | Rewritten by erasure unless `appendOnly` commits it to retention |

Notes:

- The Extract retention sweep runs every `RETENTION_SWEEP_INTERVAL_MINUTES`
  (default 60) and covers jobs, upload sessions and the derived-PDF cache.
- Source bytes are explicitly **not** subject to `JOB_RETENTION_DAYS`; they
  leave only with a document delete or an erasure.
- The Runtime `RetentionService` additionally age-purges replay snapshots,
  execution history, long-term memory and the PII vault per
  `RETENTION_MAX_AGE_DAYS`; see [CAPABILITIES.md](CAPABILITIES.md) for those
  targets.
