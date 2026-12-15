# Trust-proxy mode

Put ATF in front of AI clients your people already use — a coding agent, a desktop assistant, a
chat frontend — without writing a flow per use case. The client changes its base URL and
nothing else. From then on its model traffic runs through the Runtime's controls, and its tool
traffic, if you route it through a Gate, through the Gate's.

Design and trade-offs: [ADR 0038](adr/0038-trust-proxy-mode.md). Status: **experimental**
(see [STABILITY.md](STABILITY.md)).

## What it is

| Part | Where | What it does |
| --- | --- | --- |
| `PROXY_MODELS` | Runtime | Maps model names a client sends (`claude-*`, `gpt-4.1`) to a configured provider instance and upstream model. |
| Pass-through flow | Runtime | A built-in flow per mapping (`__proxy__.<n>`, version `1`): one `llm` node, the client's tools passed through, no system prompt of its own. |
| `POST /v1/messages` | Runtime | The Anthropic Messages API, translated onto the unchanged chat pipeline. `POST /v1/chat/completions` serves OpenAI-compatible clients. |
| `ATF_PRESET=trust-proxy` | Runtime | Defaults for the gateway controls (below). |
| [`gate-mcp-proxy`](../deploy/blueprints/gate-mcp-proxy/) | Gate | An existing MCP server behind the Gate: scoped, policy-checked, approval for writes. |

**Precedence.** A real flow with the requested name always wins over a `PROXY_MODELS` entry. You
can add proxy mappings next to existing flows; no name changes meaning.

## Controls that apply

Proxy traffic is flow traffic, so the engine applies what it applies to every flow:

- input and output guardrails, admission, budgets and rate limits;
- the PII vault: personal data in the conversation becomes typed placeholders
  (`[[PII:EMAIL:…]]`) before the provider call and is restored in the answer;
- decision receipts (with `DECISION_RECEIPTS_ENABLED` and `RECEIPT_SIGNING_KEY`), metering, the
  debug trace — `flow_id` is `__proxy__.<n>`, the join key for "everything that came through the
  gateway";
- the AI disclosure header.

## Controls that do not apply

- **Retrieval and server-side tools.** The pass-through flow has no retrieval node and calls no
  tools of its own. Tools the client declares are passed to the model and handed back to the
  client; the client runs them.
- **Flow-level compliance rules.** The pass-through flow declares no `dataClasses`, so
  data-class rules in `compliance-policy.yaml` do not match it. Provider allow/block rules do.
- **Tool results the client sends back.** They arrive as messages and are tokenized like any
  inbound message. Nothing else of the client's local tool execution is visible to ATF.

## Set it up

### 1. Providers and mappings

```bash
PROVIDERS='[{"name":"anthropic-main","protocol":"anthropic","apiKey":"…"},
            {"name":"openai-main","protocol":"openai","apiKey":"…"}]'
PROXY_MODELS='[{"match":"claude-*","provider":"anthropic-main","model":"claude-sonnet-4-5"},
               {"match":"gpt-4.1","provider":"openai-main","model":"gpt-4.1"}]'
```

`match` is an exact name or a prefix ending in `*`; the first matching entry wins. Each
`provider` must be a `PROVIDERS` name — startup fails otherwise. The client sees the model name
it asked for in every response; the debug trace and receipts carry the real provider and model.

Only exact names appear in `GET /v1/models`; a pattern is not a model.

### 2. Preset

```bash
ATF_PRESET=trust-proxy
```

It sets, for variables you have not set yourself: `PII_VAULT_ENABLED=true`,
`INPUT_GUARDRAILS_ENABLED=true` with `INPUT_GUARDRAIL_MODE=flag` (a heuristic should not stop a
coding agent; the flag lands in the audit trail), `OUTPUT_GUARDRAILS_ENABLED=true`,
`CLIENT_TOOLS_ENABLED=true`, `IDEMPOTENCY_ENABLED=true`, `RETENTION_ENABLED=true` and
`AI_DISCLOSURE=header`. It does not switch the operational profile (`ATF_PROFILE=production`)
and carries no keys; receipts need `DECISION_RECEIPTS_ENABLED=true` plus `RECEIPT_SIGNING_KEY`
(or `RECEIPT_SIGNING_KEY_FILE`).

### 3. Point the client at ATF

Set the client's base URL to the Runtime and give it a credential the Runtime accepts:

- **OpenAI-compatible clients:** base URL `https://<runtime>/v1`, the credential as
  `Authorization: Bearer`.
- **Anthropic-compatible clients:** base URL `https://<runtime>` (the client appends
  `/v1/messages`); the credential as `x-api-key` or `Authorization: Bearer`. Both headers with
  different values are refused.

Which setting or environment variable a particular product reads for its base URL is the
product's documentation, not this one's.

The credential is whatever `AUTHN_MODE` accepts: an OIDC access token, or a managed API key
(`aip-…`, `POST /admin/tenants/:id/keys`) where API keys are allowed.

### 4. Tools (optional)

To govern the client's tools as well, put the MCP servers it uses behind a Gate and point the
client's MCP configuration at the Gate. Start from
[`deploy/blueprints/gate-mcp-proxy/`](../deploy/blueprints/gate-mcp-proxy/).

## `/v1/messages` in detail

Pinned to the Messages API as documented for `anthropic-version: 2023-06-01`.

| Supported | Notes |
| --- | --- |
| `system` (string or text blocks), `messages` | `text`, `image` (base64 or URL), `tool_use`, `tool_result` (text) |
| `max_tokens` (required), `temperature`, `top_p`, `stop_sequences` | |
| `tools`, `tool_choice` (`auto`, `any`, `tool`, `none`) | client tools; passed to the model, returned as `tool_use` |
| `stream` | `message_start`, `ping`, `content_block_start/delta/stop`, `message_delta`, `message_stop`; tool arguments as `input_json_delta` |

Left out, and named in the response header `X-ATF-Ignored-Fields` — never dropped silently:
`thinking` (the parameter and the blocks of earlier turns), `cache_control` (anywhere), `top_k`,
`metadata`, `service_tier`, `output_config`, `tool_choice.disable_parallel_tool_use`, images inside
a `tool_result` (the model reads `[image not available]`), and any field ATF does not know. Without
them an answer may cost more or turn out differently, but nothing else runs.

Refused with a 400 that names the field: `container`, `mcp_servers`, server tools (`tools[].type`
other than `custom`) and structured outputs (`output_format`, `output_config.format`).

`POST /v1/messages/count_tokens` answers with an estimate (about four characters per token, an image
as 1,600), because the tokenizer of the upstream model is not known. It runs no model.

Errors use the Anthropic envelope `{"type":"error","error":{"type","message"}}`; the HTTP status
of the pipeline is kept (`invalid_request_error`, `authentication_error`, `permission_error`,
`not_found_error`, `rate_limit_error`, `overloaded_error`, `api_error`).

`/v1/messages` serves flows as well: a client that names a real flow runs that flow.

## Beyond chat: embeddings, images and rerank

Chat is not the only traffic a deployment leaves on its LLM gateway. Three single-call
endpoints can be brought under the same controls without becoming flows:

| Route | Shape | Upstream dialects |
| --- | --- | --- |
| `POST /v1/embeddings` | OpenAI: `model`, `input` (string or array) → `data[].embedding`, `usage` | OpenAI |
| `POST /v1/images/generations` | OpenAI: `model`, `prompt`, `n`, `size` → `created`, `data[]` | OpenAI, Ollama |
| `POST /v1/rerank` | `model`, `query`, `documents` (or `texts`), `top_n` → `results[{index, relevance_score}]` | OpenAI-compatible, TEI |

```bash
PROXY_ENDPOINTS='embeddings,rerank'
PROXY_ENDPOINT_MODELS='[{"kind":"embeddings","match":"text-embedding-3-*","provider":"openai-main","model":"text-embedding-3-small"},
                        {"kind":"rerank","match":"bge-reranker","provider":"tei-local","model":"reranker","upstream":"tei"}]'
```

`PROXY_ENDPOINTS` lists the kinds to serve; a kind that is not listed answers 404 and does
not appear in the route table. `PROXY_ENDPOINT_MODELS` maps the model names a client sends
with the same `match` / `provider` / `model` syntax as `PROXY_MODELS`; `upstream` selects the
rerank dialect (`openai` is the default, `tei` is valid for rerank only). A model that is not
mapped is refused with a 404 naming it — never forwarded, so the endpoint cannot become an
open proxy.

What applies to every call: the tenant's daily budget (a call over it answers 402 before the
upstream is reached), PII tokenization of the outbound text, an audit entry
(`proxy.<endpoint>`), cost accounting with the `LLM_PRICING` overrides, and a Decision_Receipt
with `kind: "proxy_endpoint"` whose id is returned in `X-ATF-Receipt`. Image bytes are never
tokenized or stored — the receipt records the count and the formats returned. Audio endpoints
are not offered; see [ROADMAP.md](../ROADMAP.md).

With C2PA marking enabled (`C2PA_MODE`, [ADR-0071](adr/0071-content-credentials-for-generated-images.md)),
every image answer additionally carries Content Credentials: in `embed` mode the `b64_json`
items come back with the manifest embedded in the PNG/JPEG/WebP bytes; in `sidecar` mode — and
for `url` items in either mode, whose bytes ATF does not produce — each item gains an optional
`c2pa_manifest` field, the external manifest store (base64, `application/c2pa`). The manifest
links to the `X-ATF-Receipt` id, so a verifier can tie an image back to the governed call. A
deployment with marking enabled never answers unsigned: if signing is unavailable the call fails
with 503 and `code: "C2PA_UNAVAILABLE"` instead. See
[the certificate runbook](runbooks/c2pa-certificates.md) for the URL-item caveat.

Unlike `PROXY_MODELS`, these routes do not run a flow: there is no guardrail pipeline, no
retrieval and no tool loop, because there is no conversation. That is the trade-off for
keeping a client's embedding and rerank calls on their existing request shapes.

## What you can prove afterwards

- Every proxied request has a debug trace with `flow_id: __proxy__.<n>` and the upstream model.
- With receipts on, `GET /v1/receipts?execution_id=…` returns the signed receipt; it records
  the PII tokenization counts, never the values, and verifies offline with `atf-verify`.
- With the PII vault on, the provider only ever saw placeholders for the detected values. Values
  a detector did not recognise were sent as they were — choose the detector set for your data
  (see [CAPABILITIES.md](CAPABILITIES.md#privacy-and-the-pii-vault)).

## Limits

- Experimental: field coverage of `/v1/messages` may change in a minor release.
- No prompt caching and no extended thinking; `count_tokens` is an estimate.
- The client's own model name is echoed; a substitution is visible only in traces and receipts.
