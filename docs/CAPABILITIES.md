# Capabilities

A functional reference for what ATF does. This document describes implemented behavior and
the configuration that governs it. It is not a deployment contract: every capability below
still depends on the operator enabling and verifying it. See
[DEPLOYMENT.md](../DEPLOYMENT.md) for the production requirements and
[CONFIGURATION.md](CONFIGURATION.md) for the variables referenced here.

## Contents

- [Orchestration and model access](#orchestration-and-model-access)
- [Document extraction](#document-extraction)
- [Outpost (local ingestion)](#outpost-local-ingestion)
- [Retrieval](#retrieval)
- [Governed tool and data access](#governed-tool-and-data-access)
- [Guardrails and safety](#guardrails-and-safety)
- [Human-in-the-loop approvals](#human-in-the-loop-approvals)
- [Privacy and the PII vault](#privacy-and-the-pii-vault)
- [Compliance and evidence](#compliance-and-evidence)
- [Citation impact (experimental)](#citation-impact-experimental)
- [Quality: evaluation, canary, shadow, replay](#quality-evaluation-canary-shadow-replay)
- [Cost and reliability control](#cost-and-reliability-control)
- [Multi-tenancy and identity](#multi-tenancy-and-identity)
- [Channels](#channels)
- [Observability](#observability)
- [Operator interface](#operator-interface)

---

## Orchestration and model access

Runtime executes AI workflows defined as declarative graphs and exposes OpenAI-compatible
endpoints for chat completions, Responses and model listing, plus the Anthropic Messages API
(`POST /v1/messages`). Compatibility is limited to the
documented routes and fields; clients that rely on other OpenAI API surfaces may need
adaptation. Embeddings, image generation and reranking are offered only as
[governed proxy endpoints](#orchestration-and-model-access) (`PROXY_ENDPOINTS`, off by default).

- **Flows as files.** Workflows are YAML documents validated against
  `apps/runtime/schemas/flow.schema.json` and loaded from `FLOWS_DIR`. Changes are picked up
  without a restart, so a flow is versionable and reviewable like source code. The Studio can
  write a flow back into its own file (operators with `flows:write`, only when `FLOWS_DIR` is
  writable — mount it read-only to disable this). Writes keep the authoring form: model
  shortcuts, `{{vars.*}}` references, prompt includes, sub-flow files and comments stay as
  they are, and a value-only edit changes just those lines. Every field, node type setting and
  expression is listed in the generated [FLOWS.md](FLOWS.md).
- **Flow variables.** `variables` values can reference other variables (`{{vars.x}}`),
  global constants from `FLOWS_DIR/constants.yaml` (`constants: { name: value }`, used as
  `{{const.name}}`), environment values whose name starts with `FLOW_PUBLIC_`
  (`{{env.FLOW_PUBLIC_REGION}}`; no other env is ever exposed to flows), and calculations
  (`{{= round(vars.max_tokens / 2) }}`: arithmetic, comparisons, `a ? b : c` and a fixed set of
  functions, no code execution). The same references work in any node or edge value. They are
  evaluated when the flow loads, in dependency order; cycles, unknown constants and calculation
  errors are validation errors. Variables supplied with a request are literals and are never
  evaluated.
- **Flow templates (experimental, ADR 0075).** A flow family that would
  otherwise be copied per tenant is written once as a template under
  `FLOWS_DIR/templates/` with typed, validated `params`, and instantiated
  per tenant by a short file with `extends` and optional `patches`.
  Parameters are checked at load and cannot be overridden per request; the
  template's id, version and SHA-256 appear in the debug trace and the
  AI-BOM. Prompt text can come from versioned prompt packages under
  `FLOWS_DIR/prompts/`, included with `#[[pkg:<name>@<range>/<file>]]` and
  recorded with name, version and hash the same way. Flow lint rules
  (`repeated-tool-args`, `repeated-literal`, `template-candidate`) point at
  flows that would benefit. See the cookbook recipe "From copied flows to a
  template".
- **Node types.** Thirteen built-ins: `llm` (streaming call with an optional agent tool loop),
  `tool` (deterministic MCP calls), `router` (edge evaluation without a model), `classifier`
  (structured JSON output that routing conditions can read), `parallel` (conditional
  fan-out and merge), `retrieval` (embed, fetch top-K, inject as grounding context and
  citations), `memory` (recall long-term memories for the user or tenant scope),
  `agent-harness` (plans tasks with a model, then delegates each to allowlisted worker nodes
  or subflows; in plannerless coverage queues, optional
  `config.coverageQueue.targets.{summary,discovery,original}` entries route each assignment
  mode to a specific allowlisted worker, while omitted modes use the first valid allowlist
  target), `transform` (derives extra `classification` fields from existing ones via
  lookup tables in the YAML, with no model call), `trigger` (declarative boundary marker for
  webhook- or schedule-started flows; a no-op at execution time), `assistant-context`
  (resolves the per-user assistant and injects its identity, skill index and credential state
  before the answering `llm` node), `plan` (experimental: its model writes the whole tool program
  from the user's request alone, before it has seen any data, ADR 0058), and `assistant-learn` (terminal bookkeeping node that
  records the turn, settles skill canaries, and never fails the turn). Any other node type
  string is resolved through the plugin node-handler registry.
- **Conditional edges.** Edges carry conditions evaluated by a safe expression evaluator
  against run state and classification output, so branching needs no embedded code.
- **Provider abstraction.** Named inference endpoints are declared once in `PROVIDERS`; every
  model setting references a provider instance by `name`, never a protocol. Supported
  protocols cover OpenAI-compatible endpoints, Google, Anthropic, Azure OpenAI, AWS Bedrock,
  and local servers such as Ollama or LM Studio. Provider references are validated at
  startup, not at first use.
- **Streaming and multimodality.** Token streaming over SSE, image and file inputs, and vision
  models. Image generation is available only when an `llm` node declares a `config.mediaTools`
  generation tool (or a configured provider returns native generated media); generated files
  are served through Runtime's transient media route. Runtime itself exposes
  `POST /v1/images/generations` only as a governed proxy endpoint (below). A `mediaTools` entry with `mode: image-generation` or
  `image-edit` *consumes* the OpenAI-compatible images API of an upstream image server
  (`/images/generations`, `/images/edits`), which is how a dedicated generator such as mflux
  (via an LLM gateway) is reached; `mode: chat`, the default, keeps using the chat API.
  A text-only `llm` node can additionally declare `config.imageInspection`: inline images are
  then parked in a run-scoped, byte-owned reference registry and replaced by short `img-N`
  references. A minimal configuration is:

  ```yaml
  config:
    imageInspection:
      llm:
        provider: private-vision
        model: vision-model
        parameters: { visionInput: true, maxTokens: 2048 }
      maxAnswerChars: 4000
  ```

  The registry requires Runtime's in-process media store but does not require `MEDIA_BASE_URL`,
  because inspection bytes are never served publicly. It keeps active bytes independently of the
  transient publication store, bounded to 32 references, 128 MiB per run and 25 MiB per image;
  the oldest references are evicted when a bound is crossed. Empty, oversized, malformed-base64,
  remote or otherwise undecodable images fail closed instead of reaching the text-only host.
  The inspection model must declare vision input support (or be explicitly attested with
  `parameters.visionInput: true`). The node receives an `inspect_image` tool — renamed with a
  suffix if necessary to avoid any configured or caller-tool collision — that asks the vision
  model about one live reference on demand. Its answer, not the pixels, enters the hosting
  model's context. Each inspection is a separate provider call with separately attributed usage,
  cost, metrics and synthetic tool-node trace data; provider failures are returned as bounded
  tool results and recorded as errors. Same-loop tool-result images are offloaded before each
  subsequent provider step, so their bytes are not repeatedly sent to the hosting provider.
  The reverse direction is `config.figureEmbedding`: the node receives a `show_figure` tool
  that takes an `asset:<id>[#bbox]` reference (or a bare asset id) from its own search results,
  fetches the bytes through the MCP `get_asset` tool with the caller's ACL (fail-closed),
  publishes them in the transient media store and returns a markdown image link the model
  pastes into its answer. The bytes never enter the model context, and there is no inline
  data-URI fallback. The tool is exposed only when the deployment sets
  `EMBED_SEARCH_FIGURES=true` and `MEDIA_BASE_URL`, and the node declares an `assetSource`;
  otherwise the node logs a `figure_embedding_unavailable` diagnostic. The media link is a
  capability URL: anyone who knows it can fetch the figure until the media store TTL expires,
  so enable it only where that is acceptable and prefer the `thumb` or `preview` variant.
  Reasoning output from thinking models is surfaced separately from the answer.
- **Agentic tool use.** A flow step can let the model select and call tools over MCP, then
  incorporate the results. `MAX_TOOL_STEPS` bounds the loop.
- **Trust-proxy mode (experimental).** `PROXY_MODELS` maps model names an existing client
  sends (`claude-*`, `gpt-4.1`) to a provider instance and model. Such a request runs a
  built-in pass-through flow (`__proxy__.<n>`) under every engine control — guardrails, the PII
  vault, budgets, admission, receipts — and the client's own tools are passed through. Real flows
  always win over a mapping. `POST /v1/messages` serves Anthropic-API clients (`x-api-key`
  accepted there) over the same pipeline and names the fields it leaves out
  (`thinking`, `cache_control`, …) in the response header `X-ATF-Ignored-Fields`; a field that
  would change what runs (`mcp_servers`, `container`, …) is refused with a 400. Preset `ATF_PRESET=trust-proxy`. See
  [TRUST-PROXY.md](TRUST-PROXY.md).
- **Governed proxy endpoints (experimental).** Trust-proxy mode governs chat. The same
  governance can be extended to the three remaining single-call endpoints a deployment
  usually leaves on its LLM gateway: `POST /v1/embeddings` and `POST /v1/images/generations`
  (OpenAI-compatible) and `POST /v1/rerank` (`model` / `query` / `documents` / `top_n` →
  `results[{index, relevance_score}]`). Enable per kind with
  `PROXY_ENDPOINTS=embeddings,images,rerank` and map the model names a client sends with
  `PROXY_ENDPOINT_MODELS` (same `model=provider/model` syntax as `PROXY_MODELS`, plus
  `upstream: tei` for a TEI reranker). Set neither and the routes are not registered. Each
  call then runs the tenant budget check, PII tokenization of the outbound text, an audit
  entry, cost accounting and a Decision_Receipt (`kind: "proxy_endpoint"`, returned as
  `X-ATF-Receipt`) — the receipt carries hashes and usage, never the content, and image
  bytes are never tokenized or stored. With `C2PA_MODE` enabled, generated images additionally
  carry C2PA Content Credentials (embedded for `b64_json`, an optional `c2pa_manifest` field
  for `url` items; 503 `C2PA_UNAVAILABLE` when signing is unavailable — never a silently
  unsigned answer, [ADR-0071](adr/0071-content-credentials-for-generated-images.md)). Rerank
  upstreams may answer in the OpenAI-compatible
  or the TEI dialect; both are what Search already speaks. Audio endpoints are deliberately
  not offered yet.
- **Flow as MCP server.** A flow can itself be exposed as an MCP tool, which lets one ATF
  deployment compose another.
- **Triggers.** A flow can start from an HMAC-signed webhook or on a schedule, not only from
  a chat request. `TRIGGERS_REQUIRE_SIGNATURE` controls signature enforcement.
- **Asynchronous jobs.** Long runs execute in the background and are polled by job id, with
  optional lease-based recovery after a replica restart. On `/v1/responses` the same submission
  is reachable with the OpenAI field `background: true` (or `metadata.async` / `X-Async`):
  `GET /v1/responses/{id}` then renders the job as a `response` object — `queued`,
  `in_progress` with the latest harness snapshot in `progress`, `failed` with the error — and
  `POST /v1/responses/{id}/cancel` stops it. Cancellation is terminal in the job store (a late
  write of the running attempt cannot resurrect it) and aborts the execution immediately on the
  replica that runs it; a cancel routed to another replica settles cluster-wide through the
  store. Without a job store configured, `background` is ignored and the request answers
  synchronously as before.
- **Flow load failures are visible.** `/health/ready` carries an informational `flow_load`
  check (`degraded` with only the number of failed files in `flow_load_failures`; never a 503;
  file names and reasons are in the flow load log, not in the unauthenticated probe) and the gauge
  `aiperator_flow_load_failures` follows the same ledger. In the production profile a flow
  whose node `config` contains a key the node type does not read is not loaded at all;
  elsewhere the load logs a warning. `cli.ts validate` and `POST /flows/validate` report
  unknown config keys with a "did you mean" suggestion (`x-`-prefixed keys are author
  annotations and never reported).
- **Shadowed flows are reported.** An online (published) flow still overrides a same-id file
  flow, but not silently: startup warns about every shadowed file flow, `GET /flows/:id`
  reports `shadowsFile` plus the file baseline, publish and rollback record it, and a GitOps
  webhook push without runtime effect returns `shadowedFlows`.
- **Wildcard tool arguments.** `config.toolArgs` accepts `"*"` and `"<server>/*"` keys;
  wildcard arguments apply to every tool that declares them, exact references still win.
- **Harness coverage lanes and progress.** The plannerless agent harness can work several
  coverage assignments concurrently (`coverageQueue.lanes`, 1–8, merged in assignment order)
  and emits structured progress — phase, tasks done/total, coverage, elapsed time and ETA —
  as the SSE event `atf.progress`, in the debug trace, and in `GET /v1/jobs/{id}`.

## Document extraction

Extract converts documents into the canonical Markdown defined by `packages/extract-contract`,
which is the form Search indexes. It is an optional service: retrieval works without it for
callers that already hold Markdown.

- **Formats.** PDF, DOC, DOCX, XLS, XLSX, PPTX, VSDX, HTML, PNG, JPEG, GIF, TIFF, BMP and WebP,
  plus BPMN 2.0 XML, e-mail (EML, MSG, mbox) and Markdown on the v2 job path. Office documents and HTML are
  laid out by LibreOffice first, so the rendered formats funnel through one PDF page loop and page
  numbers, page images and text offsets agree across them; BPMN, e-mail and a chart-free XLSX are
  parsed natively (no render, no model call). The v2 path delivers its result to Search as NDJSON
  batches.
- **Structure preserved.** `## Seite N` page markers, `<figure>` entries with normalised
  geometry, per-page `<summary>` blocks, and HTML tables that keep merged cells.
- **Text layer plus vision.** Each page is rendered at `RENDER_DPI` and sent to a vision model
  together with its extracted text layer. The text layer is authoritative for wording, the
  rendered page for structure.
- **Figure crops.** Cut from a separately rendered `FIGURE_DPI` page, so what an operator sees
  in a search result is sharper than the model's input.
- **Two retry axes.** Transport failures retry in place; a truncated completion escalates
  through the `VISION_MAX_TOKEN_VARIANTS` budget ladder and is counted separately in
  `extract_vision_truncations_total`. A page that cannot be completed becomes an empty page
  carrying a warning rather than failing the document.
- **Response modes selected by header.** Async callback (`X-Callback-URL`), streamed pages
  (`Accept: text/event-stream`), plain Markdown (`Accept: text/markdown`), or the default JSON
  envelope carrying figure geometry, warnings, token usage and timing telemetry. SSE reports
  `accepted`, queue/conversion progress, heartbeat, error and completion events in reading order.
  `X-Callback-Events` opts into equivalent serialized, best-effort progress POSTs without retries;
  terminal callbacks retain their configured retry budget.
- **Two Search paths.** `POST /v1/ingest` here converts and indexes including figure crops and
  requires `SEARCH_URL`; `POST /ingest-file` in Search proxies the upload and requires
  `CONVERTER_URL`, indexing figure descriptions but not the images
  (`X-Figure-Assets: not-stored`).
- **Bounded work.** `MAX_PAGES` (default 500), `MAX_UPLOAD_BYTES`, a decoded-pixel ceiling for
  images, `CONVERT_CONCURRENCY`, `PAGE_CONCURRENCY`, a queue that answers 503 with `Retry-After`
  past `QUEUE_MAX_DEPTH`, a per-tenant daily vision-page budget (`VISION_BUDGET_PAGES_PER_DAY`,
  `BUDGET_EXCEEDED`), and large uploads spooled to disk instead of the heap.
- **Page windows.** `pages` on a v2 job selects a window of the source (`"5"`, `"3-10"`,
  `"5-"`, `"-8"`; lists and reversed windows are a 400). Pages keep the source's numbering,
  `MAX_PAGES` counts the window, and Search spans the document unit over it; a native source
  (BPMN, a chart-free XLSX) ignores `pages`.
- **Job lanes.** A worker can run several jobs in parallel via `JOB_CONCURRENCY` (default 1 —
  sequential, range 1–32); the page scheduler refills a freed `PAGE_CONCURRENCY` slot as soon
  as a page settles instead of advancing in lockstep batches.
- **Derived-PDF cache.** Derived PDFs are reused across runs under `TEMP_DIR/derived-pdf`
  (`DERIVED_PDF_CACHE`, default on): a LibreOffice conversion is published once under a key of
  the source hash plus converter identity and hard-linked in on later runs, so retries and
  re-ingestion of an unchanged document skip the conversion. The cache is bounded by
  `DERIVED_PDF_CACHE_MAX_MB` and `DERIVED_PDF_CACHE_MAX_AGE_HOURS`.
- **Retention of derived data.** `JOB_RETENTION_DAYS` (default `0` = keep) sweeps finished
  jobs, `UPLOAD_SESSION_MAX_AGE_HOURS` (default 72) sweeps abandoned resumable uploads, and
  the sweep runs at start and hourly; sources are deliberately not swept by age because
  `/v2/render` renders zoom and tiles from them.
- **Hostile-document hardening.** ZIP containers are checked against `ZIP_MAX_*` before they
  are unpacked (`DOCUMENT_TOO_COMPLEX`), XML entity expansion is off, native parsers run in a
  heap-limited Worker thread, LibreOffice starts with macros and linked-content updates
  disabled, converter calls carry `prlimit` CPU and memory ceilings on Linux, and
  `CONVERTER_MODE=isolated` moves poppler, LibreOffice and Tesseract into a separate
  converter process. An optional Tesseract fallback (`OCR_FALLBACK`) keeps scanned pages
  searchable while the vision model is down.
- **Upload and callback hardening.** Uploads are type-sniffed rather than trusted, filenames
  never reach a process argument, converter subprocesses run without credentials in their
  environment, and callback targets refuse link-local and cloud metadata addresses
  unconditionally. `CALLBACK_ALLOWED_HOSTS` closes the remaining SSRF surface and the production
  readiness gate flags an empty value.
- **Split credentials.** `/v1/*` accepts machine credentials only, `/ui/*` the session cookie
  only. The ingest ACL headers can only narrow the caller's own identity.
- **Degradation is reported, not hidden.** Without LibreOffice the service stays healthy and
  reports `degraded_formats`; without poppler it reports unhealthy.

## Outpost (local ingestion)

The Outpost brings documents to Extract from places a server cannot reach: a local folder
on a workstation or file server, an S3 bucket, a Google Drive share, a Dropbox folder. It
runs **locally** — the cloud never gets pull access to the source; the Outpost pushes.

- **One engine, two runtimes.** The sync logic lives in
  [`packages/outpost-core`](../packages/outpost-core) and is shared verbatim by the Docker
  runtime ([`apps/outpost`](../apps/outpost)) and the desktop application
  ([`apps/outpost-desktop`](../apps/outpost-desktop)); a safety rule fixed once applies to both.
- **Mirror with a brake.** With `mirrorDelete: true`, deletions propagate to the Extract
  collection; a large candidate set pauses until an operator confirms the exact candidate
  hash (`confirm-deletes`), so a mount glitch cannot mass-delete a collection.
- **Least privilege.** Cloud sources use read-only scopes; Extract auth needs only
  `extract.ingest` (plus `extract.delete` when mirroring deletes, and `extract.acl.assign`
  when sources carry an access list). Every secret supports a `_FILE` variant and the
  logger scrubs registered secrets.
- **SharePoint and OneDrive (experimental).** The `sharepoint` source reads a document library through
  Microsoft Graph with client credentials (secret or certificate from a file). It lists with
  the drive delta query, syncs files only and skips folders. With `aclFromPermissions` the
  item permissions become the document access list: users by e-mail or UPN, groups through
  `aclGroupMap`. Sharing links are never adopted, and an item without a mappable user or
  group is skipped (and removed if synced before) instead of being ingested tenant-wide.
- **Outline wiki (experimental).** The `outline` source reads the published pages of an
  Outline wiki with an API token from a file. Collections the whole workspace can read get the
  source's access list, which is mandatory; private collections get the groups they are shared
  with through `aclGroupMap`, and one without a mapped group is skipped (and removed if synced
  before). Every hit links to its page; linked files become documents of their own. With
  `webhook: true` the Outpost registers a webhook in the wiki, and signed change notices start
  the sync within seconds instead of at the next interval.
- **Source access lists.** A source can carry a static `acl` (users and groups), and an
  adapter can supply one per item; the item list wins. Extract applies such a list as sent
  only to a token holding the scope `extract.acl.assign` and reports the outcome in the
  `X-ACL-Applied` response header. Outpost fails an item, and deletes the document again,
  when the list was not applied, so a missing scope never publishes a document tenant-wide.
- **Desktop credential isolation.** The desktop app keeps tokens in the OS keychain
  (`me.abillify.atf-outpost`), bridged to the sidecar over a token-handshake stdio protocol;
  the WebView never sees credentials, and the sidecar's control API binds to loopback only.
  The Tauri updater is currently disabled (see the desktop README and
  [THREAT-MODEL.md](THREAT-MODEL.md)).

## Retrieval

Search provides semantic and hybrid retrieval on PostgreSQL with pgvector, so no separate
vector database is required.

- **Hybrid search.** Dense vector similarity and full-text search fused with Reciprocal Rank
  Fusion (`RRF_K`, `HYBRID_SEARCH`).
- **Reranking.** A second, more precise ordering pass over the candidate set, available
  synchronously or streamed, with an optional fallback reranker. An optional **cascade**
  (`RERANK_CASCADE_MODEL`) lets a fast model score the first `RERANK_CASCADE_TOP_N` candidates
  and sends only the best `RERANK_CASCADE_TOP_M` to the main reranker; the other candidates
  stay behind them in fused order (the result is marked `partial`), and a failing fast stage
  falls back to reranking everything with the main model. `RERANK_TIME_BUDGET_MS` bounds one
  rerank call; past it the fused order stands and `/search` and `/v2/search` answer with
  `rerank_state: "skipped_budget"`. The abandoned upstream request is not cancelled. Neither
  is set by default, and then ranking is unchanged.
- **Retrieval quality techniques.** HyDE, semantic chunking, late chunking, and contextual
  retrieval prefixes, each independently configurable.
- **Answer-ready retrieval.** `retrieve_for_answer` (MCP) and `POST /v2/retrieve` split a question
  into sub-questions by rule, search each, fuse the lists by reciprocal rank, remove duplicates,
  optionally rerank against the original question and pack the passages into a token budget
  (`budget_tokens`), with every passage labelled as untrusted data. With
  `decomposition: "llm"` (experimental) a configured model splits the question instead of
  the rules.
- **Optional sparse vectors.** SPLADE-style sparse retrieval as a third signal.
- **Collections and versioning.** Multiple collections with their own language configuration,
  document versioning, and score-keyset pagination that stays stable across pages.
- **Storage efficiency.** Vector quantization and half-precision storage reduce index size.
- **Binary quantization for existing collections.** `bun run quantization:binary <collection>`
  (Search, pgvector >= 0.7) adds and backfills a bit vector, builds the Hamming indexes without
  blocking writers and then switches the collection to two-stage search. Resumable; the switch
  is the last step. The stored quantization of an existing collection is no longer overwritten by
  the server default on the next ingest.
- **Visual page retrieval (experimental).** With `VISUAL_EMBED_URL` pointing at a ColPali-style
  embedding service, `POST /v2/visual/pages` indexes page images and `POST /v2/visual/search`
  ranks them by late interaction: candidates from a pooled vector (pgvector), then exact MaxSim
  over the stored patch vectors. Off by default; no such service ships with ATF. Pages follow the
  tenant, collection and row ACL and are covered by erasure (ADR 0050).
- **Embedding drift protection.** `EMBED_MODEL_REVISION` and `EMBED_EXPECTED_DIMENSION` make
  an unsafe in-place embedding model change fail fast rather than silently degrade relevance.
- **Bounded query cost.** `SEARCH_MAX_QUERY_CHARS` (default 400) cuts longer queries at the
  last space (reported as `query_truncated`), and the lexical OR list uses at most 32 terms
  (longest first). The lexical list ranks chunks containing all query terms first, then by
  score.
- **Bounded document groups.** `group_by_document` keeps at most
  `SEARCH_GROUP_MAX_CHUNKS_PER_DOCUMENT` (default 8) best-scoring chunks per document and
  marks the result `truncated` with `omitted_chunks`, so one document cannot turn the whole
  candidate pool into context.
- **Capability-gated navigation.** `collection_stats` reports which retrieval features a
  collection supports (`unitRows`, `unitGraph`, `outline`, `pages`), and Runtime hides the
  Search navigation tools a pinned collection cannot serve (cached,
  `COLLECTION_CAPABILITY_TTL_MS`, fail-open).
- **Traceability across time.** `trace` follows an identifier across two points in time
  (added/removed/changed occurrences by document and section), and `document_diff` (MCP and
  `GET /v2/documents/{base_ref}/diff`) compares a document's units between two points in
  time, aligned by section, unit id, then reading order.
- **Access control.** Retrieval is scoped by verified identity and group membership; the
  verified identity is authoritative and is never taken from a client-supplied field.

## Governed tool and data access

Gate is an MCP gateway that turns declarative configuration into governed tools.

- **Sessions for external agents (experimental).** `POST /v1/agent-sessions` gives a coding agent an
  MCP endpoint with the tools its profile in `EXTERNAL_AGENTS_FILE` allows. Its calls pass the same
  policies and approvals as a flow's, file changes are applied only after a person approved the
  diff, and the session ends with a receipt. ATF does not confine the agent itself (ADR 0049).
  Operators see all sessions and their actions in Control or at `GET /admin/agent-sessions` and can
  end one.
- **Agent assessment.** `GET /monitoring/agents` lists every orchestrator, worker and model node with
  tools in the loaded flows, with its limits, tools and the runs in the trace buffer. Fixed rules check
  budget, result verification, approval of writing tools, tool scope, behaviour, evaluation, the last
  red-team run, user feedback and error rates. Control compares the agents and evaluates them on demand
  with the saved cases of their flow (`POST /admin/eval/matrix-runs` with `record: true` adds the result
  to the evaluation history). The assessment points an operator to a configuration; it does not block anything.
- **Tools from configuration.** A YAML description becomes a validated MCP tool. No code is
  required to expose a query or an action.
- **Database coverage.** Knex supports PostgreSQL, MySQL, SQLite, SQL Server, and Oracle
  configurations. This repository installs and validates `pg` and `mysql2`; deployments using
  SQLite, SQL Server, or Oracle must supply a Knex-compatible driver (`sqlite3` or
  `better-sqlite3`, `tedious`, or `oracledb`) in the built artifact and verify it themselves.
  Gate also supports HTTP, MCP proxy, webhook, MQTT, and composite tool types.
- **Parameter binding only.** User input is always bound as a parameter and never
  interpolated into SQL.
- **Identity-aware queries.** The verified caller identity flows into the query, so a tool
  returns only the rows that caller may see.
- **Scope-based conditional behavior.** A tool can expose different fields or different
  statements depending on the caller's scopes.
- **Optional language router.** Natural-language tool selection, separated into read
  (`ask`) and write (`act`) paths so a read intent can never reach a mutating tool.
- **Two MCP transports.** The current streamable transport and the legacy SSE transport, with
  live session monitoring.
- **Monitor tenant scope.** The monitor stream filters events by the OIDC session's tenant
  (`monitoring.tenantScope`, default `session`) and replaces tool results with a SHA-256
  digest and size unless `monitoring.includeToolContent` is true; dashboard logins can be
  restricted to id_token `groups` members (`monitoring.oidc.requiredGroups`).

- **Actions with their proof (experimental).** With `AGENT_TRANSACTION_ACTION_PROOF` the Runtime's
  transaction token states where each argument comes from and whether the flow's information-flow proof
  holds. The Gate rule `requireActionProof` refuses a call whose arguments are not proven, for example
  a recipient taken from a document (ADR 0082).

## Guardrails and safety

- **Behaviour monitor (experimental).** `BEHAVIOUR_MONITOR=observe` learns which tools a flow uses in
  which order and reports runs that differ; `approve` also has their write calls approved. The share of
  false alarms is bounded by `BEHAVIOUR_FALSE_ALARM_RATE`. `GET /monitoring/behaviour` shows what was
  learned, `BEHAVIOUR_BASELINE_FILE` loads a reviewed baseline (ADR 0085).
- **Input guardrails.** Pattern and model-based detection of prompt injection and jailbreak
  attempts before the request reaches the graph (`INPUT_GUARDRAILS_ENABLED`,
  `INPUT_GUARDRAIL_MODE`, `INPUT_GUARDRAIL_THRESHOLD`). When a classifier model is
  configured (`INPUT_GUARDRAIL_MODEL`), `INPUT_GUARDRAIL_MODEL_INVOCATION` chooses when it
  runs: `gray-zone` (default) only on heuristic gray-zone scores, `always` on every request
  so reworded injections the patterns miss still get a model opinion, or `sample` on a
  fraction (`INPUT_GUARDRAIL_MODEL_SAMPLE_RATE`). The combined verdict stays
  `max(heuristic, model)` in every mode.
- **Output guardrails.** Response filtering and PII redaction on the way out
  (`OUTPUT_GUARDRAILS_ENABLED`, `GUARDRAIL_MODE`, `GUARDRAIL_REDACT_PII`).
- **Tool egress control.** Outbound tool traffic is checked against an egress policy, which
  is how data-loss prevention is applied to tool calls (`TOOL_EGRESS_GUARDRAIL`,
  `TOOL_EGRESS_MODE`). This does not intercept direct model-provider calls made by
  `config.imageInspection`; its vision provider must independently satisfy model allowlisting,
  residency and privacy requirements.
- **Tool output validation.** Data returned *by* a tool, and the chunks a `retrieval` node puts
  into the prompt, are inspected for injected instructions before they reach the model. This
  closes the indirect prompt injection path that output-only filtering misses. On by default in
  production (`TOOL_OUTPUT_VALIDATOR_ENABLED`, unset = on in the production profile
  (`ATF_PROFILE=production`, or `APP_ENV=production`)); a finding
  is neutralised (`TOOL_OUTPUT_VALIDATOR_MODE=redact`) and recorded on the consuming node's trace
  as `indirect_prompt_injection` and in `aiperator_indirect_injection_total`.
  Retrieved chunks reach the model as a delimited untrusted-data block (`RETRIEVAL_CONTEXT_MODE`,
  unset = `spotlight` in production), and after a finding any tool not declared `readOnlyHint`
  needs human approval for the rest of the run (`TAINT_WRITE_TOOLS_REQUIRE_APPROVAL`, unset = on
  in production; recorded as `tainted_write_tool_approval`). Search results carry
  `content_trust: untrusted` and an `injection_risk` hint.
- **External guardrail providers.** Third-party guardrail services plug into the existing
  chain over one fixed HTTP protocol (`GUARDRAIL_PROVIDERS`, a JSON list of `name`, `url`,
  `directions`, `failMode`, `timeoutMs`; contract in `docs/openapi/guardrail-api.json`,
  example adapter in `deploy/examples/guardrail-mock/`). The runtime POSTs the text plus
  flow, tenant and metadata for each subscribed direction — `input`, `output`, `tool_input`,
  `tool_output` — and acts on `allow`, `block` or `redact`; redaction applies the provider's
  character spans (default `[REDACTED]`) before the text continues. Providers combine by
  worst decision and maximum score, categories appear as `external:<category>` risk signals,
  and unreachable providers follow the per-provider `failMode` (`open` default, `closed`
  blocks) counted in `aiperator_external_guardrail_error_total`. Calls use the protected
  egress client; the external output check covers the non-streaming path. Unset = no client,
  behaviour unchanged.
- **Script-drift guard.** Some multilingual models slip Chinese words into German or English
  answers. A rule in `guardrails.yaml` with `scriptDrift: { enabled: true }` replaces them before
  the client, the next tool step or the stored history sees them. Clean text streams without
  delay; from the first CJK character the stream waits for the end of the sentence, and a model
  supplies a wording for each fragment (`scriptDrift.llm`, default the model that answered; it
  receives the sentence, the text before it and the start of the user's message). What cannot be
  repaired is removed. Code blocks, JSON and tool arguments are left alone, as are quotes from a
  system prompt or tool result and conversations in which the user writes or asks for Chinese,
  Japanese or Korean. Counted in `aiperator_script_drift_total`. Off by default.
- **Flow topic guard.** An individual flow can restrict itself to its own topics with a
  top-level `topicGuard` block: `allow` and `deny` hold example sentences, and the latest
  user message is classified by cosine similarity (threshold default 0.7) — a deny match
  always violates, and with an `allow` list a message matching nothing above the threshold
  violates too. `onViolation: refuse` (default) answers with `refuseMessage` before any
  node, span or model call runs, so a refusal costs one embedding call; `flag` records the
  verdict (`aiperator_topic_guard_total`) and lets the flow run, which is how a guard is
  tuned against real traffic before switching it to refuse. Example vectors are memoised
  per sentence; the guard needs `EMBEDDING_MODEL` and fails open without it or on any
  embedding error — a flow without the field never calls the embedder. See
  `deploy/examples/flows/09-topic-guard.yaml`.
- **Content trust across services.** The taint signal survives the hop between services:
  Search labels every document-read response (per item and envelope, worst hit wins), the
  Runtime parses the labels into retrieved chunks and taints the execution on a `suspected`
  label, and the Gate marks executed tool results untrusted via MCP
  `_meta["io.atf/content-trust"]`. With `TAINT_MODE=on-untrusted-source` (the
  production-profile default since 0.38; `on-finding` elsewhere) the result of any
  MCP server not marked `contentTrust: trusted` taints the
  execution, so internal curated servers must be labelled explicitly. That mark
  also covers a Gate, which labels all its results; a Search label inside the
  payload and findings of the injection scan still taint. The approval request says which
  of the two it is: content that was only read, or a suspected prompt injection.
- **Memory capture on tainted runs.** A tainted execution can also be made durable: the
  post-execution memory auto-capture (`MEMORY_AUTO_CAPTURE`) and the `assistant-learn`
  node's explicit preference writes extract text from a run whose answer may have been
  steered by injected content. `MEMORY_CAPTURE_ON_TAINT` (default `skip` since
  0.38, ADR 0063; only an explicit `allow` restores the historical behaviour)
  governs this and suppresses every
  automatic durable memory write when the run's taint fired, recording a
  `memory_capture_skipped_taint` debug-trace diagnostic, the
  `atf_memory_capture_skipped_total{reason="taint"}` metric and an info log instead. The
  `memory` node is recall-only, and the explicit `POST /v1/memory` API is a direct user
  action outside any run and stays ungated. Without a taint record (taint tracking off)
  the behaviour is unchanged.
- **Bitemporal memory.** `MEMORY_CONSOLIDATION=on` (experimental, default `off`; ADR 0052)
  gives each stored fact a validity interval and provenance (`validFrom`, `validTo`,
  `recordedAt`, `supersededBy`, `sourceExecutionId`, `sourceTrust` from the run's taint,
  `confidence`), kept in the vector store's metadata so both backends need no migration. Auto-capture
  shows the extraction model the facts already stored and takes `add`, `update` or `invalidate`
  back; the model can name only ids it was shown. A corrected fact is closed and linked to its
  successor, and recall returns only facts valid now. Entries without the attributes stay valid
  without limit. `GET /v1/me/memory` and `DELETE /v1/me/memory/{id}` let the user see (closed
  versions included) and remove their own facts; subject erasure removes every version. With the
  mode off, nothing is written or read differently.
- **AI disclosure.** `AI_DISCLOSURE=off|header|field` (default `header`) marks successful
  completions as AI-generated: `X-AI-Generated: true` on `/v1/chat/completions` and
  `/v1/responses`, or `metadata.ai_generated: "true"` in a JSON body (a stream carries the
  header).
- **Declarative tool authorization.** Which principal may invoke which tool is policy, not
  code: `tool-authz.json` in the flows directory. A broken file denies every call by default
  (`TOOL_AUTHZ_FAIL_CLOSED`). A missing file allows every call, so production refuses to start
  without one and keeps the policy in effect when the file is deleted; elsewhere it warns. Calls no
  rule covers follow `defaultAction` (`allow` unless set to `deny`). The policy binds `tool` nodes, the
  calls a model makes in an `llm` node and tool programs alike. With
  `TOOL_AUTHZ_ENGINE=cedar` (experimental) the same `tool-authz.json` is translated to Cedar at
  load and Cedar takes every decision; a parity test holds it to the native engine's answers.
  Cedar not loading stops the start; a policy it cannot express exactly (a bound with more than
  four decimal places, more than 200 rules) is handled like a malformed one (ADR 0051).
- **Groundedness checking.** Answers are scored against the retrieved sources to detect
  claims the sources do not support — lexically (the default heuristic), semantically by
  embeddings, by judge model, or per claim against the cited passages
  (`GROUNDEDNESS_ENABLED`, `GROUNDEDNESS_MODE`, `GROUNDEDNESS_TYPE`,
  `GROUNDEDNESS_PASS_THRESHOLD`). In the claims type the mode `abstain` can replace an
  under-supported answer with a stated abstention instead of a footer
  (`GROUNDEDNESS_ABSTAIN_THRESHOLD`, `GROUNDEDNESS_ABSTAIN_RESPONSE`). With labelled answers of your
  own, `eval:grounding-calibration` computes a threshold that keeps the share of delivered wrong
  answers below a chosen bound (`GROUNDEDNESS_CALIBRATION_FILE`, experimental, ADR 0083).
- **Continuous red teaming.** A scheduled attack suite probes configured flows, scores the
  results with a judge model, and tracks a security posture value over time
  (`RED_TEAM_ENABLED`, `RED_TEAM_INTERVAL_MS`).
- **Plugin isolation.** With `PLUGINS_SANDBOX=true`, a node-type plugin runs in its own Bun
  Worker that inherits no `process.env` and receives a read-only snapshot of the state plus an
  execution timeout. Which plugins load at all is a separate control — a name allowlist
  (`PLUGINS_ALLOWLIST`) or a hash manifest (`plugins.manifest.json`), and in production a plugin
  with neither is refused. The default sandbox is off, so in-process plugins keep full
  privileges, and a Worker is a thread rather than a process or container: defence-in-depth, not
  a hard security boundary (ADR 0006).
- **Code sandbox.** Generated or tool-provided code executes in a resource-bounded container
  with network access off by default (`SANDBOX_ENABLED`, `SANDBOX_NETWORK_ENABLED`).
  `SANDBOX_ISOLATION` raises the tier to `gvisor` or `kata` (the named OCI runtime, probed at
  startup and required in production); in production the container reaches the daemon only
  through the runner sidecar over a Unix socket (`SANDBOX_MODE=runner`, ADR 0064), so the
  Runtime process itself holds no daemon access.
- **Code mode (tool programs).** An `llm` node with `config.codeMode` gains one extra tool,
  `run_tool_program`: the model writes a short JavaScript program that calls an allow-listed
  set of MCP tools in sequence inside the sandbox, so a multi-step job costs one conversation
  turn instead of one per call. Every bridged call passes the same approval, authorization,
  taint, egress and guardrail chain as a direct tool call — a program cannot bypass them —
  and only the program's final `emit(value)` reaches the model. The run pins the network off
  and needs an assistant-bound session (ADR 0048). With `engine: dataflow` (experimental) the
  program runs in an interpreter of the Runtime instead, without a container, and every value
  carries where it came from; argument policies then follow the value itself rather than
  comparing texts (ADR 0054). With `SANDBOX_CODE_MODE=wasm` (the production default) the
  program instead runs in a Wasm JavaScript engine (QuickJS) in the Runtime process — no
  container, no daemon, no filesystem — behind the same frame protocol and the same limits
  as the container path (ADR 0064).

## Human-in-the-loop approvals

Consequential actions can require a human decision before they execute.

- **Configurable scope.** Approval requirements are set per flow step or globally, with
  wildcard and glob patterns such as every write tool of a given system (`crm/*`,
  `crm/update_*`) (`APPROVAL_GATE_ENABLED`, `APPROVAL_REQUIRE_TOOLS`). They apply to `tool`
  nodes and to the MCP tools an `llm` node calls.
- **Per-tool approver rules.** A declaration says not only THAT a call needs approval but WHO
  may decide: `self`, `other` (a principal other than the requester), or a quorum
  `{ min: n }` of 2-5 distinct verified principals, optionally behind an extra authority
  `scope`. A flow node declares this in `config.requiresApproval` with the rule form
  `{ tool, approval: { approvers, scope } }`; the Gate declares the same on
  `policies.rules[].approval`. When several declarations match one call, the strictest
  `approvers` wins and all matching `scope`s are required together; without any declaration
  the service default applies (`requireDifferentApprover`). A quorum counts each verified
  principal once and any denial settles the request immediately (deny-wins). A startup scan
  refuses `{ min: n }` while the approval gate is off, and in production when replicas cannot
  share the approval store — a per-replica quorum is not a quorum — and flags `self` on a tool
  downstream of untrusted retrieval (a warning, fatal in `strict` enforcement) (ADR 0060).
- **One question per call.** When several rules ask for the same call, the reviewer sees one request
  with all reasons. The approval lets exactly that call run, once.
- **Approvals that outlast a restart (experimental).** With `DURABLE_RUNS_ENABLED`, an async job of
  a flow with `recovery.retry` releases its slot while it waits, for up to
  `DURABLE_APPROVAL_TTL_MS` (24 h). After an approval or a crash it continues from a journal: model
  calls are not paid for twice and a write is never repeated (ADR 0056).
- **Server-driven and local approval together.** An MCP 2026 server can ask for approval
  itself (`input_required`); a tool that also matches the local patterns is confirmed before
  the call, so a server that forgets to gate a write tool cannot act unconfirmed. When both
  ask for the same call, the local decision answers the server's first request instead of
  asking the reviewer twice, also when the taint rule or an argument policy asked (`APPROVAL_RELAY_LOCAL_DECISION`, default on;
  `aiperator_approvals_relayed_total`).
- **Pause instead of execute.** When the model wants a tool that requires approval, execution
  pauses and reports a pending approval with the tool name, the tenant, and the planned
  arguments. Credentials are never included in that payload.
- **Two decision surfaces.** An embedded approve/reject element in the chat response for
  compatible frontends, and a reviewer inbox in Control protected by RBAC.
- **Two-step link confirmation.** Chat and mail clients fetch links on their own (link
  previews, prefetchers, security scanners), so the in-chat approve/deny links never resolve
  an approval in one step. The first click renders a confirmation page; only the second,
  signed click (`confirm`, an HMAC bound to the approval id, the decision and 120 s of
  validity) resolves it. The confirmation is signed with the link secret, or with a random
  per-process key when none is configured, so it also holds on a deployment without capability
  links; a confirmation issued by another replica is then refused and the reviewer opens the
  approval again. Set `APPROVAL_LINK_CONFIRM=false` to restore the one-click links.
  Control is unaffected: its inbox resolves through `POST /monitoring/approvals/:id`.
- **Fail closed.** If nobody decides within `APPROVAL_TIMEOUT_MS` the request is rejected.
  Silence never results in an action.
- **Cluster-wide visibility.** With Redis configured, pending approvals are visible across
  replicas so any reviewer can decide. If Redis is unavailable the system degrades to
  per-replica scope rather than blocking. The Gate's 2026 endpoint keeps its pending
  approvals in Redis too, so request and resolve may hit different replicas.
- **Approver separation.** The resolver of an approval comes from the verified identity,
  never from a client-supplied label. `policies.approval.requireDifferentApprover` (default
  `off`) makes self-resolution a 403 without consuming the request: the resolver must be a
  different principal of the same tenant holding `policies.approval.approverScope`. The
  Gate's 2026 endpoint adds `approvals/list` (own requests, or the tenant's for scope
  holders) and `approvals/get` (status and, once approved, the one-shot token for the
  requester). `policies.approval.enforcementLevel: strict` turns a missing separation into
  a fatal production-gate finding instead of a warning. On the Runtime, the analogous
  `APPROVAL_REQUIRE_DIFFERENT_APPROVER` (default `off`, `true` in the regulated profile)
  closes the caller-scoped queue: an approve via `/v1/approvals/mine` — where the
  owner-key match proves the decider is the bearer that triggered the execution — answers
  403, and on the control plane an approve requires a verified operator identity other than
  the requester while the
  open plane and the in-chat capability link keep the fail-closed path (denying).
- **Signed approvals (experimental).** With `APPROVAL_WEBAUTHN_FILE` an approval counts only with a
  signature from an enrolled security key over exactly this call; the signature is kept in the
  audit log. Links, chat and other channels can then only deny (ADR 0055).
- **Audited.** Every decision, including timeouts, is written to the audit log and counted as
  a metric.

## Privacy and the PII vault

When enabled, the PII vault replaces values detected by its configured detectors with
meaningless placeholders before a model-provider call and restores mapped values in the
response. This is a conditional control, not a system-wide default: `PII_VAULT_ENABLED` is off
unless configured, detector failures default to `open`, and multimodal handling defaults to
`off`. Deployments that require a no-plaintext-egress guarantee must select the detector set,
use `PII_DETECTOR_FAIL_MODE=closed`, choose an explicit multimodal policy, and verify coverage
for their data. Only the request-scoped mapping is stored, encrypted, for restoration.

- **Structured detection.** Pattern and checksum detection for email addresses, phone
  numbers, IBANs, tax identifiers, and similar formats.
- **Unstructured detection.** An in-process NER model covers person names, locations, and
  organizations. An external detection service can be added
  (`PII_DETECTORS`, `PII_NER_MODEL`, `PII_REMOTE_ENDPOINT`). `PII_NER_MODEL` accepts several models,
  separated by commas; a value that any of them finds is replaced. That costs CPU time per model, so
  check `PII_DETECTOR_TIMEOUT_MS`. Measure your setup with `eval:pii-leaks` on
  the hardware you deploy to, because 8-bit weights (`:q8`) give other results on other CPUs; the default model misses
  names written in lower case ([results](BENCHMARKS.md#results-leaked-personal-data)).
- **Multimodal.** Images can be routed through a describe-and-detect path before they are
  forwarded (`PII_VAULT_MULTIMODAL_MODE`). With the default multimodal mode `off`, an
  `inspect_image` call sends the original image bytes to its configured vision provider; its
  textual answer then enters the hosting model context. Deployments requiring no-plaintext
  image egress must choose and fail-closed-test an explicit multimodal policy for this path.
- **Per-flow configuration.** Which detectors run and which types a flow tokenizes is set per
  flow, not only globally (`PII_VAULT_TYPES`, `PII_DETECTOR_FAIL_MODE`).
- **Reversible by design.** For values a configured detector successfully identifies, this is
  stronger than output-only redaction because those detected values are replaced before the
  provider call. It is not a blanket guarantee for undetected types, detector failures, or
  unconfigured multimodal inputs.

- **Typed, consistent placeholders.** A placeholder names the kind of value it replaces
  (`[[PII:EMAIL:…]]`, `[[PII:IBAN:…]]`), and within one execution a repeated value keeps the
  same placeholder, so the model can tell an address from a name and two mentions of one person
  from two people (`PII_VAULT_TYPED_TOKENS`, `PII_VAULT_CONSISTENT_TOKENS`, both on by default;
  [ADR 0036](adr/0036-pii-vault-typed-tokens-and-tool-boundary.md)). Reuse never crosses
  executions or tenants. Both the typed and the older untyped form are restored in the response,
  and only the 16-hex id selects the stored value — a garbled type tag cannot redirect it.
- **Short and full names.** With `PII_VAULT_SCOPE=messages+context`, "Müller" in a question is linked
  to "Hans Müller" in a tool result: the model is told which placeholders may be the same person, and
  to ask when several match. It never sees a part of a name.
- **Tool boundary.** Tools receive placeholders by default. For tools listed in
  `PII_VAULT_DETOKENIZE_TOOLS` (same patterns as `APPROVAL_REQUIRE_TOOLS`) the real values are
  put back into the arguments immediately before the call, after egress DLP, taint and approval
  checks. Approval prompts, audit records, debug traces, the tool journal and receipts keep the
  placeholder form. A listed tool and whatever it talks to receive personal data, so the list is
  the security boundary; it is empty by default.
- **Explained to the model.** `llm` nodes, classifiers and the harness planner of a flow that uses
  the vault are told what placeholders are and how to pass them on, so a prompt of yours does not
  have to.
- **Tool results and retrieved content.** With `PII_VAULT_SCOPE=messages+context` the vault also
  tokenizes tool results (LLM tool loop and `tool` nodes) and the chunks a `retrieval` node
  injects, after the injection scan and citation registration and before the text enters the
  model context. Personal data from your own systems then reaches the provider as placeholders
  too; the answer is restored as usual, and citations streamed to the caller keep the real
  text. A detector failure under `PII_DETECTOR_FAIL_MODE=closed` fails the tool call or
  retrieval rather than sending plaintext. Default `messages`.

**Boundaries — what the vault covers today.** The vault is a decorator around the engine's
model-facing I/O, and its reach is exactly that boundary
([ADR 0007](adr/0007-reversible-pii-vault-decorator.md)). Stating it precisely matters, because
the security value of the control depends on knowing which paths it does not cover:

- **Tokenized: inbound message text.** `withPiiVault`
  (`apps/runtime/src/graph/pii-vault-engine.ts`) tokenizes the content of every inbound
  `ChatMessage` — string content, text content blocks and the arguments of tool calls in the
  history — before delegating to `executeFlow`, which is why no node handler or provider call
  needs its own vault integration.
- **Restored for the caller: answer, reasoning and client tool calls.** The caller executes the
  tools it declared in `tools`, so their arguments reach it with the real values. The tool
  definitions in `tools` themselves are not tokenized.
- **Tokenized: tool arguments, unless the tool is listed.** A tool call is built from the model's
  output, which only contains placeholders, so arguments reach a tool tokenized — except for the
  tools in `PII_VAULT_DETOKENIZE_TOOLS` (`apps/runtime/src/graph/pii-tool-boundary.ts`).
- **System prompts: only the caller's own data.** With `PII_VAULT_SCOPE=messages+context` and a
  detector that finds names (`ner`, `remote`), the caller's name and e-mail address are filled into
  prompts (`{{context.userName}}`, `{{context.userEmail}}`, name claims) as placeholders. Everything
  else you write into a prompt reaches the provider as written.
- **Tool results and retrieved content: only with `PII_VAULT_SCOPE=messages+context`.** With the
  default scope a tool's return value re-enters the model context as a `role: "tool"` message
  without passing through the vault, and retrieval chunks reach the provider as stored. In that
  case retrieval-side protection has to come from what is indexed and from the per-document ACL
  (`allowed_users` / `allowed_groups` in Search).
- **Mapping lifetime.** The token→value mapping lives only in the request-scoped store and is
  cleared in the `finally` of every execution (`vault.release` → `store.clear`), together with
  the in-process value→token map that makes placeholders consistent. What survives deliberately
  is the action summary — counts of tokenized spans by type and detector, never values — kept in
  a bounded 500-entry ring so the explainability card can report the run after it ended.
- **Unresolvable placeholders are kept.** A placeholder the vault cannot resolve stays in the
  output verbatim instead of being dropped, so a vault miss shows up as a visible token rather
  than silently corrupting an answer.

## Compliance and evidence

- **Erasable receipts.** Hashes and names in a decision receipt are salted. The salt lives outside
  the receipt and is deleted by retention and erasure: the receipt stays valid, but nothing personal
  can be guessed from it any more. `GET /v1/receipts/:id` returns the salt while it exists.
- **Receipts in IETF formats.** `GET /v1/receipts/:id/scitt` returns a receipt with its log proof as
  a Transparent Statement (RFC 9943). With `RECEIPT_PQ_SIGNING_KEY` (experimental) the log is also
  signed with ML-DSA-65, which protects every receipt in it, old ones included (ADR 0059).
- **Agent receipts (experimental).** `GET /v1/receipts/:id/agent-receipts?format=noa|acta` returns the
  tool calls of an execution as a signed chain in the format of two Internet-Drafts, which verifiers
  that are not ours can check. The package `@atf/agent-receipts` issues and verifies them without the
  rest of ATF (ADR 0081).
- **Proof of research.** A coverage-queue research records which documents were used, excluded or
  left open, from observed tool calls rather than the model's word. The counts and a hash of the
  list are sealed in the receipt (ADR 0057).
- **Policy as code, with an explicit activation boundary.** A valid
  `compliance-policy.yaml` in `FLOWS_DIR` can declare model allow/block rules, provider/data
  rules, approval requirements, retention, and audit rules. An unreadable or schema-invalid file
  never disables enforcement: a hot reload keeps the last valid policy, and at startup with no
  valid policy chat and engine admission answer 503 until the file is fixed
  (`GET /admin/compliance-policy` reports `loadError`, `stale` or `blocked`). A *missing* file
  does mean no policy — that is the one loading failure which does not fail closed, and
  `failClosed` covers exceptions during evaluation only.
  `COMPLIANCE_POLICY_REQUIRED=true` is the mode for that case: without a loaded policy the
  Runtime refuses to start in the production profile (a warning elsewhere), and readiness
  reports `compliance_policy: missing` — `degraded`, which by itself keeps the replica in
  rotation. It gates startup and readiness, not the running request path: delete the file from a
  live instance and its watcher treats the removal as "policy disabled", so requests are admitted
  again until readiness or a restart reports it. Start from
  [`deploy/examples/flows/compliance-policy.example.yaml`](../deploy/examples/flows/compliance-policy.example.yaml).
- **Inheritance and scopes.** A policy file may set `extends: <ref>` to inherit a base policy
  (resolved relative to the file, inside `FLOWS_DIR`; transitive chains with cycle detection). The
  child's rules win: data/retention/audit rules replace the base entry for the same key, model
  and approval rules union child-first, and `failClosed`/`scopes` are inherited unless set. A
  policy may also set `scopes:` (tenant / flow / provider / model, `*` wildcards) to govern only
  matching requests; a policy without `scopes` is global, and fields a request does not carry
  count as matching, so scoping never opens a bypass. The loader stores the *resolved* policy, so
  the `complianceHash` in every decision receipt covers the effective merged rules. A file
  without either field parses, evaluates and hashes exactly as before. Neutral starting points
  live in [`deploy/examples/compliance-policies/`](../deploy/examples/compliance-policies/).
- **Enforcement points and limits.** Model/data admission is applied by the centralized
  execution-admission path and chat preflight before graph execution; tool approval rules are
  checked when configured `llm` and deterministic `tool` nodes invoke a tool. Approval rules
  require the human approval gate to be enabled. A provider outside an allowlist or a known
  disallowed region blocks; a required but unknown provider region is advisory rather than
  blocking, so operators must supply region metadata when residency is a hard requirement.
- **Explicit data classes.** A flow declares the data classes it processes. Classification is
  deliberately declarative rather than inferred from request text. Missing or incorrect
  declarations prevent the corresponding data rule from matching, so flow review remains part
  of the control.
- **Tamper-evident audit log.** Audit entries are hash-chained and periodically anchored, so
  later modification is detectable (`AUDIT_ANCHOR_SECRET`, `AUDIT_ANCHOR_INTERVAL_MS`).
- **SIEM forwarding.** With `AUDIT_FORWARD_URL` (HTTPS webhook), a background
  loop pushes the audit trail as NDJSON batches through the Egress_Guard
  (`AUDIT_FORWARD_BATCH_SIZE`, `AUDIT_FORWARD_INTERVAL_MS`, `AUDIT_FORWARD_TOKEN`
  as bearer). The send position persists in `audit_forward_state` and advances
  only after HTTP 2xx, so delivery is at-least-once with no gap across restarts;
  with several replicas exactly one sends (advisory lock). A target that cannot
  be reached becomes lag (`aiperator_audit_forward_lag`), never silent loss.
  Requires the durable (Postgres) audit log.
- **Retention and erasure.** Configurable retention sweeps and targeted erasure support
  right-to-be-forgotten requests (`RETENTION_ENABLED`, `RETENTION_MAX_AGE_DAYS`). Targets:
  `replay_snapshots`, `pii_vault`, `conversation_checkpoints`, `assistant_data`,
  `assistant_workspaces`, `cost_ledger`, `analysis_artifacts`, `rocketchat_connect_requests`,
  `autopilot_runs` (age purge only), `eval_cases` (erasure only), `execution_history` (with the usage log) and
  `long_term_memory`; `RETENTION_MAX_AGE_DAYS` takes these names as keys. A store that holds
  personal data but cannot be erased automatically (in-memory checkpoint and assistant stores
  without `DATABASE_URL`, or a semantic cache on a vector store that cannot delete entries) is
  listed with its gap in `GET /v1/me/data` and the compliance dossier, and makes every erasure
  report `partial` rather than `complete`. The
  audit log and `erasure_requests` are retained as accountability records.
- **Decision receipts.** With `DECISION_RECEIPTS_ENABLED` and `RECEIPT_SIGNING_KEY`, each chat
  completion and tool call yields a signed COSE_Sign1 receipt (`GET /v1/receipts/:id`), appended
  to a transparency log (`receipt_log`); the public key is served at
  `/.well-known/atf-receipt-jwks.json`. With a database the log is shared by all replicas —
  appended under an advisory lock, so every replica proves against the same tree (ADR 0039).
  When the claims grounding stage runs (`GROUNDEDNESS_TYPE=claims`), the chat-completion
  receipt additionally seals a `grounding` attestation: per claim its hash, verdict, score and
  evidence reference with the passage hash — hashes only, never claim or passage text — so a
  holder re-checks every verdict offline with `atf-verify --receipt <file> --jwks <url>
  --check-evidence <file>` (a JSON map of passage text by SHA-256 hex). When a tool-authz
  policy uses `argumentRules`, every evaluated tool call also seals an `information_flow`
  attestation: per call its tool ref and node, per addressed argument its name, origin
  (`trusted`/`untrusted`/`unknown`), the SHA-256 hashes of the source refs it was seen in,
  and the decision the gate reached (`allowed`/`approved`/`denied`/`no_gate`) — argument
  values never appear, only names and hashes — reproducible offline with
  `atf-verify --receipt <file> --jwks <url> --check-sources <file>` (a JSON map of source
  refs by SHA-256 hex). A witness outside the deployment (`scripts/atf-witness.ts`, experimental)
  checks that the log only grows and signs its heads (ADR 0039). Rotation notes:
  `runbooks/key-rotation.md`.
- **Flow identity in traces.** Debug traces carry `flow_version`, `flow_digest` (a hash of the
  executed flow with includes expanded) and `subflow_versions[]`; CI fails a flow change without
  a `metadata.version` bump (`check:flow-versions`).
- **Verifiable evidence bundles.** A signed bundle ties an execution to its inputs, policy
  decisions, sources, and outputs. `EVIDENCE_SIGNING_KEY` (Ed25519, preferred) makes the
  platform sign audit chain anchors, evidence bundles and — as a fallback — erasure receipts
  with one asymmetric identity; its public key is published at
  `GET /.well-known/atf-evidence-jwks.json` (OKP/Ed25519, never the private part), so an
  auditor verifies an artefact offline with no shared secret and no dependency on the
  platform being reachable. `bun run scripts/cli.ts verify-bundle <bundle.json> --jwks
  <url|file>` verifies Ed25519 bundles; the legacy HMAC path (`EVIDENCE_BUNDLE_SECRET`,
  verified with `--secret`) still works but is deprecated in favour of Ed25519. Signed
  envelopes carry an `alg`/`algorithm` field and verification branches on it strictly —
  never a silent fallback between algorithms.
- **Post-quantum evidence (experimental).** With `EVIDENCE_PQ_SIGNING_KEY` (a base64
  ML-DSA-65 seed, FIPS 204; ADR 0080) every artefact the evidence key signs — audit chain
  anchors, Evidence Bundles, Erasure Receipts, per-flow AI-BOMs, release receipts, the
  reference pack, the OSCAL export and the IFC proof — additionally carries an ML-DSA-65
  signature over the same bytes in a hybrid `signatures[]` envelope. The JWKS gains an
  RFC 9964 `AKP`/`ML-DSA-65` entry next to the Ed25519 one; verification never downgrades
  (a PQ entry that is present must verify), and `atf-verify --require-pq` fails an artefact
  that lacks a valid PQ signature. Off by default: without the key, artefacts sign
  Ed25519-only exactly as before, and artefacts signed before it was enabled stay that way.
  Cost: ~0.14–0.22 ms per hybrid sign and +3 309 B per artefact
  ([BENCHMARKS.md](BENCHMARKS.md)); key generation and rotation:
  [runbooks/evidence-pq-key.md](runbooks/evidence-pq-key.md).
- **Compliance dossier.** A single generated document collects the active policy, the audit
  chain verification result, executed erasures, retention windows, evaluation results, and
  the red-team posture score, with references to the architecture decisions behind them.
- **OSCAL export.** The same state leaves the system in NIST OSCAL 1.2.3 JSON for auditors with an
  OSCAL toolchain: `GET /admin/compliance/oscal/component-definition` (one ATF component with
  `control-implementations` per framework) and `GET /admin/compliance/oscal/assessment-results`
  (generated from the current posture report), or `bun run scripts/cli.ts compliance oscal --out
  <dir>` for files. Each file gets a detached Ed25519 signature (`<file>.sig.json`,
  `atf-verify --oscal`) so the documents stay schema-valid against the official schemas; every UUID
  is UUIDv5 under a fixed namespace, so two exports of the same state differ only in timestamps and
  a diff shows real changes. A posture monitor recomputes the report every 15 minutes: a framework
  control whose status changed writes one `compliance.control_status_changed` audit entry and moves
  the `atf_compliance_control_status` gauge; a fall to not-satisfied also emits a
  `control_not_satisfied` alert on `ALERT_SINKS` (ADR 0078).
- **Reference evidence pack.** `bun run reference:pack` collects what a deployment can prove
  about itself at one point in time — the posture report, the compliance dossier, the AI-BOM of
  every loaded flow revision, and the `/health` version/compatibility info — into a directory
  with an Ed25519-signed manifest (`atf.reference-pack/1`, signed with `EVIDENCE_SIGNING_KEY`,
  no new configuration). A part the server does not have is recorded as `missing` rather than
  failing the pack, so a partial pack stays honest and verifiable.
  `atf-verify --reference-pack <dir> --jwks <url|file> --min-score 90` checks it offline: the
  manifest signature, the hash of every file the manifest lists, and the posture-score bar
  (ADR 0074). A pack proves the state at collection time and nothing after it, so a published
  benchmark number names the pack digest it came from
  ([BENCHMARKS.md](BENCHMARKS.md#results-reference-deployment));
  [`deploy/examples/production/atf.yaml`](../deploy/examples/production/atf.yaml) is the
  manifest a reference deployment is expected to render doctor-clean.
- **Decision provenance.** An explainability card reconstructs why a given answer was
  produced: which model, which sources, which policy decisions, which routing choice.

### How independent is my evidence?

Every step below builds on the one above it; the platform works fully at any row, and no row
is required by a preset (ADR 0068). Costs are the operator's to choose — the table names no
provider.

| Setup | Cost | Protection against your own operator | Evidentiary value |
| --- | --- | --- | --- |
| Own signature only (`EVIDENCE_SIGNING_KEY`) | none | none — the operator holds the key and could re-issue every artefact consistently | detects accidental corruption and offline tampering; an auditor verifies the signature, not the history |
| + witness (`scripts/atf-witness.ts`, free; a third party can run it) | none — a small process run off-host, ideally by someone who does not run the platform | the witness signs tree heads outside the deployment, so the operator cannot silently re-fork the transparency log without contradicting a signature they never held | proves the log only grew consistently; the time is only as trustworthy as the witness's clock |
| + your own TSA (`TSA_URLS` + `TSA_TRUST_ANCHORS_FILE` pointed at a service you run) | operating an RFC 3161 service | none — the TSA lives in the same trust domain as the platform | adds a machine-verifiable time to each anchor stamp; useful for retention disputes, but you could backdate your own tokens |
| + a foreign TSA (same variables, service run by someone else; free or paid) | free or paid, per the service | the operator cannot backdate an anchor without breaking a token signed by a CA they do not control | a third party fixes the time of the evidence; verified offline with `atf-verify --tsa --tsa-anchors <file>` |
| + a qualified TSA (same interface; a service with a government-recognised accreditation) | paid | as with a foreign TSA, plus the accreditation regime behind the service | a qualified timestamp carries specific legal effect in jurisdictions that recognise it (in the EU, under eIDAS); ATF treats it as any other RFC 3161 TSA — the value is legal, not technical |

## Citation impact (experimental)

- **Answer citation index.** With `CITATION_INDEX_ENABLED=true` and a PostgreSQL
  connection, the Runtime records the chunks each answer cited in the
  `answer_citations` table: tenant, user, execution, flow, document reference
  (`base_ref`), chunk id, revision and citation position. Opt-in, written
  fire-and-forget, and the rows hold no answer text — only the references.
  Retention sweeps and subject erasure cover the table (`RETENTION_ENABLED`).
- **Change detection in Search.** `POST /v2/citations/check` compares cited chunks
  against the revision visible today and reports `current`, `carried` (content
  unchanged in the current revision, compared in the database with whitespace collapsed),
  `changed`, `removed` or `unknown` per pair, in input order (up to 500 pairs). The
  reserved status `unverified` (a comparison that could not be completed) is counted
  but does not make an execution count as affected; it is currently not produced. The Runtime calls it through
  `CITATION_CHECK_URL` / `CITATION_CHECK_TOKEN`.
- **Impact report.** `GET /monitoring/citation-impact?since=<RFC 3339>` (operator
  plane, `monitoring:read`) groups the cited pairs of recent executions, checks them
  in blocks of up to 500 and lists the executions whose sources changed or
  disappeared, with a per-status summary. A request without `tenant_id` covers all
  tenants and requires an admin actor. With an evidence key (`EVIDENCE_SIGNING_KEY`)
  the report is signed (Ed25519) and verifiable offline with
  `atf-verify --citation-impact <file> --jwks <url|file>`.
- **Automation.** `bun run scripts/cli.ts citations impact [--since 90d] [--base-ref
  <ref>] [--out <file>] [--json]` prints or exports the same report and exits with
  code 2 when executions are affected, so a cron job can raise an alarm. See the
  [citation impact runbook](runbooks/citation-impact.md).

## Quality: evaluation, canary, shadow, replay

- **Evaluation runs.** Datasets, automated judge scoring, and matrix runs across model and
  prompt variants, suitable for use as a regression gate in CI. Eval cases can be collected from
  Studio test runs, each with a reference answer, structured checks (`assert`, for example that a tool is called), or both, and removed again (`DELETE /eval/cases/:id`). They are stored in
  PostgreSQL (`eval_cases`); without `DATABASE_URL` they last until the restart.
- **Structured eval assertions.** Eval cases and matrix tasks accept `contains`, `regex`,
  `jsonPath` (restricted `$.a.b[0]` syntax), `toolCalled` (min/max, `server/tool` or bare
  name), `clientToolCalled` (a client-declared tool the answer handed back as `tool_calls`,
  with optional argument subset), `maxTokens`, `finishReason` (`equals`/`notEquals`) and
  `noDiagnostic` (e.g. `loop_blocked`, which checks the execution trace); a cell passes when
  its reference score and every assertion do. Bench cases can declare the client's `tools`
  and `toolChoice`, so passthrough flows — where a frontend executes UI tools itself — are
  testable like any other flow.
- **Evidence-bound flow releases.** `bun run scripts/cli.ts flows release` (in `apps/runtime`) gates a flow release on a versioned
  bench file (`flows/bench/<flowId>.bench.yaml`): recorded conversations with assertions,
  a required pass rate plus optional thresholds (p50 latency, p50 tokens, cascade escalation
  rate, budget stops, p95 wall time), a SemVer check against a
  base revision, and a baseline comparison that rejects pass-rate regressions. A passing gate
  can emit an Ed25519-signed release receipt (`atf.flow-release-receipt`) over the flow digest,
  bench digest and results, verifiable independently with
  `atf-verify --release-receipt <file> --jwks <url|file>`.
- **Policy proofs (experimental).** `bun run scripts/cli.ts policy prove --invariants <file>` (in
  `apps/runtime`) checks invariants such as "every destructive tool needs approval" or "flows with
  personal data only use local models" over the tool inventory, the flows, the tool-authorization
  policy and the compliance policy, by bounded enumeration, and names a counterexample (tool, flow,
  node, role) when one fails. The report lists its assumptions and can be Ed25519-signed and
  verified offline with `atf-verify --policy-proof <file> --jwks <url|file>`.
- **Symbolic policy verification (experimental).** `bun run scripts/cli.ts policy verify-smt
  --invariants <file>` (in `apps/runtime`) proves invariants about the Cedar tool-authorization
  policy set — cross-tenant isolation, "no write without approval", "a deny rule is never
  overridden" — for **all** well-formed requests, by compiling the exported decision set to SMT
  and running a solver (cvc5 reference, any SMT-LIB-2 process via `ATF_CEDAR_VERIFY_SOLVER`,
  ADR 0067). This is the counterpart to `policy prove`, which stays: enumeration covers flows,
  nodes and the compliance policy — layers SMT does not see — while SMT covers the decision set
  beyond the enumerated universe. Each invariant names the model it is proved against
  (`policy-set` or `analysis-model`); every counterexample is re-checked with the Cedar
  authorizer before it is reported. The `atf-cedar-smt-verify/1` report can be Ed25519-signed
  and is shown in the compliance dossier; examples live in
  `deploy/examples/policy-verification/`, the verifier tool in `tools/cedar-verify/`.
- **Static information-flow proof (experimental).** Where `policy prove` checks invariants over
  the deployment as a whole, the IFC proof (ADR 0077) answers the per-flow question before
  rollout: can a data class that must not leave the controlled boundary (everything but
  `public`/`internal`) reach a tool, provider, memory or agent sink without an effective
  approval? A may-analysis over the flow graph treats undeclared data as top (fail safe) and
  releases classes only through approval rules the deployment actually enforces or the PII
  vault's tokenization. `bun run scripts/cli.ts flows prove-flow <flowId>` (in `apps/runtime`)
  prints the `atf.ifc-proof/1` document — verdict, per-sink reaching classes, witness paths,
  declassifications, assumptions — exit 0 holds / 1 violated. With
  `informationFlow.enforcement: warn|enforce` in the compliance policy the same analysis runs
  at every flow load against the live deployment facts; `enforce` refuses a violating flow
  before it becomes executable. Online flows are refused at publish, rollback and simulation,
  and execution admission refuses any other violating definition (canary and A/B versions,
  Studio test runs). The proof covers every model a flow node can call, including the
  deployment's default and fallback models; models that run next to the flow (input guardrail,
  groundedness judge, memory extraction, image description) are outside it. Three optional fields of
  `informationFlow` tell the proof what the runtime cannot see: `toolAnnotations` (tools of servers
  called with the caller's token, checked against the server on each call), `externalApprovals`
  (tools whose own server asks for approval) and `userMemory` (data classes a flow may store in the
  memory of its user). `GET /admin/flows/:id/ifc-proof` serves the current proof,
  signed with the evidence key when configured; the Control flows page shows it. The analysis
  costs well under a millisecond per flow ([BENCHMARKS.md](BENCHMARKS.md#results-static-information-flow-analysis)).
- **Observe first (experimental).** `"mode": "observe"` in `tool-authz.json` evaluates the policy
  without refusing anything and counts what it would have refused
  (`aiperator_tool_authz_observed_total`). `bun run scripts/cli.ts policy suggest --traces <file|dir>`
  drafts such a policy from exported traces.
- **Bench cases from executions (experimental).** `bun run scripts/cli.ts bench capture` (in `apps/runtime`)
  turns recorded executions (`--execution <id>`, chosen in the Control history) into bench
  cases for `flows release`: the conversation, a `toolCalled` assertion per tool the
  execution called, its finish reason, and token/latency caps with headroom over what was
  observed. Inputs containing personal data abort the capture unless `--allow-raw` is given;
  the result is validated against the bench contract before it is written. With `--rejected
  <flowId>` it captures the answers users rated down instead; such a case blocks `flows release`
  until somebody has written an assertion the rejected answer fails. Bench files are
  committed expectations like any other code under review.
- **Failure attribution (experimental).** `GET /monitoring/failure-attribution` classifies the
  executions in the debug-trace window into ten failure classes (`tool_loop`,
  `context_truncation`, `retrieval_miss`, `tool_error`, `policy_block`, `budget_exhausted`,
  `model_failure`, `hallucination`, `intent_mismatch`, `unknown`) by a deterministic rule engine
  over trace metadata — diagnostics codes, tool-call repetition, finish reasons, ratings — never
  over message content (ADR 0079). Every class comes with evidence (node, signal, detail); an
  attribution without evidence does not exist. `bun run scripts/cli.ts bench capture
  --from-attribution <class>` turns the attributed executions into bench cases (the loop guard
  assertion is set to the observed call count, nothing is invented), and `bun run scripts/cli.ts
  attribution ticket --ticket <file.md>` renders a Markdown work item — classes by frequency,
  affected nodes, evidence, execution ids, and the optimizer fields a fix would touch — which is
  scanned for personal data and refuses to render on a hit. There is no GitHub or Jira
  integration: the ticket is text the operator files where the team tracks work.
- **Extract quality eval.** `bun run eval:extract-quality` scores Extract output against a
  golden set — character error rate, Heading-F1 (text and strict with level) and table TEDS
  (and TEDS-S) — with a gating mode (`--max-cer`, `--min-heading-f1`, `--min-teds`) and a
  documented format for an operator's own sets.
- **Canary promotion.** A flow variant serves a fraction of traffic and is promoted or rolled
  back against configured criteria.
- **Shadow mode.** A sample of production requests (5 % unless an entry in `shadow.yaml` sets
  `samplingRate`, `1` mirrors all traffic) additionally runs against a candidate flow. Both
  answers are judged, and results aggregate per flow pair. The user always receives the
  stable production answer, so a migration can be measured on real traffic without exposing
  anyone to a worse response.
- **Replay.** An earlier execution can be re-run and compared against its original result
  (`REPLAY_ENABLED`).
- **Side effects in shadow and replay runs.** Both re-runs are for comparison only and never
  repeat side effects: only MCP tools that declare `readOnlyHint` are called (any other tool
  call fails and the model sees the error), approval-gated tools are denied without asking a
  reviewer, and assistant nodes skip their transcript, memory and preference writes. A
  candidate flow whose answer depends on a write tool therefore scores lower in shadow mode
  than it would in production.
- **Self-optimizing loop.** The optimizer generates flow variants, evaluates them, and can
  promote a winner behind a canary gate, with cooldowns and a minimum score improvement
  (`OPTIMIZER_ENABLED`, `OPTIMIZER_SCHEDULE_*`). It optimizes flows that exist only as files in
  `FLOWS_DIR` as well; promoting a variant publishes an online version that then takes precedence
  over the file. A run whose baseline or whose every variant could not be scored ends in `error`
  naming the reason instead of reporting a result there is nothing behind. A run can opt into the
  reflective strategy (`strategy: "reflective"` on the run request): the generator model diagnoses
  the run's failed production cases from their trace digests and writes targeted replacement
  prompts, which are scored on every bench case and recorded as a per-case Pareto front before the
  same promotion rules apply. A run can instead opt into bounded field tuning (`fieldSearch: true`):
  a small deterministic grid over whitelisted numeric node knobs (`maxToolSteps`,
  `toolResultBudget.*`, `toolLoopGuard.churn*`, `historyCompression.thresholdRatio`, retrieval
  `topK`) with hard bounds, scored on the same bench without any LLM call; the winner is recorded
  as a `metadata.$include.patches` patch (`fieldPatches`) so applying it keeps the flow file's
  comments and structure. A compound run (`compound: { maxFields: 3 }`, with `fieldSearch`)
  goes one step past single knobs: from the best single-field winners it composes
  multi-node candidates — one whitelisted field per node, at most `maxFields` per candidate —
  evaluates them on the same bench, and records the winner as one patch spanning all its
  nodes. A run can also let the failure attribution (WS-25) pick what to fix:
  `targetFromAttribution: true` reads the dominant failure class of the flow from
  `GET /monitoring/failure-attribution` and restricts the field grid to the fields that
  class maps to, so tuning targets the observed problem instead of every knob.
- **Multi-objective optimization (experimental).** `objectives: ["quality", "cost",
  "latency"]` on an optimizer run (ADR 0012, amendment) scores every candidate — the
  baseline included — on a three-dimensional objective vector (mean judge score, mean cost,
  nearest-rank p95 latency, from the executor's reported cost and latency), records the
  Pareto front (`objectiveFront`) and a full result table (`paretoTable`: candidate, quality,
  cost, latency, dominated yes/no), and selects the front candidate with the highest sum of
  quality gain and relative cost and latency savings against the baseline, instead of the
  scalar score bar. `qualityTolerance` (default 0) drops candidates whose quality falls more than
  the tolerance below the baseline before the front is computed; a candidate may win with
  zero score improvement when it dominates on cost or latency, and `"baseline"` winning
  means "change nothing". With the default `objectives` (quality only) none of this runs and
  the classic selection is untouched.
- **Release-gated canary (experimental).** The optimizer never publishes on its own. With
  `autoPromote` — in a manual run, the scheduler or the autopilot — the winner is stored as an
  unpublished version, and a release gate (ADR 0012, amendment) runs the flow's bench file
  (`flows/bench/<flowId>.bench.yaml`) against it. On a pass it issues an Ed25519-signed release
  receipt under `<FLOWS_DIR>/receipts/` — the same receipt the CLI's `flows release` issues,
  extended with the winner's objective vector, the parent revision digest and the field patch —
  and the candidate gets 10 % of the traffic through `canary.yaml`, which carries the receipt
  id. Publishing is always manual: an operator does it with `promote`, or rolls the canary back; a canary rollback records an
  audit event naming both the reason and the receipt. A canary entry written by hand is never
  replaced. Fail closed: a missing `EVIDENCE_SIGNING_KEY`, a missing or invalid bench file, or a
  failing threshold means no canary and no change for users; the reason is recorded on the run.
  Every run with a winner, with or without a canary, sends the alert `optimizer_recommendation`
  (see Central alerting), so a scheduled recommendation does not go unnoticed.
- **Autopilot governance.** Automatic canary releases are bounded by a drift guard, a per-window
  cap, and an optional approval requirement (`AUTOPILOT_*`).

## Cost and reliability control

- **One budget for a chain of agents (experimental).** With `AGENT_CHAIN_ENABLED` an agent hands a part
  of its remaining budget to the agent it calls and gets the unused rest back, so a chain never spends
  more than its root was given (`AGENT_CHAIN_MAX_TOKENS`, `AGENT_CHAIN_MAX_TOOL_CALLS`,
  `AGENT_CHAIN_MAX_WALL_MS`, `AGENT_CHAIN_MAX_DEPTH`, `AGENT_CHAIN_SHARE`; ADR 0085). MCP servers that
  run agents are marked `agentChain: true`; their issuers are listed in `AGENT_CHAIN_TRUSTED_ISSUERS`.
- **Objective-driven routing.** A solver selects a model per request against a stated
  objective such as lowest cost at a required quality level, using observed quality with a
  configurable half-life (`ROUTER_QUALITY_HALF_LIFE_MS`).
- **Model cascade (experimental).** An `llm` node with `config.cascade` lets a cheap model answer first and
  regenerates the answer once with `cascade.escalateTo` when the evidence is weak: too few
  distinct `[n]` citations (`minCitations`, default 1), a failed `sourcesCheck`, a best
  grounding score below `maxTopScore`, or a length cut-off. The rules need no model; the first
  attempt's text is held back until the decision is made, so a dropped answer never reaches the
  client. The decision is in the debug trace (`cascade`), as the `cascade_escalated` diagnostic
  and in `aiperator_cascade_escalations_total`. Tool calls of the first attempt are not undone,
  so use it on answering nodes whose tools only read.
- **Fallback chains and failover.** `FALLBACK_LLM` and `FALLBACK_CHAIN` switch providers when
  one fails, with a circuit breaker per provider. An unreachable provider (connection refused or
  closed, DNS failure, 5xx/408) fails over to the next candidate at once. While another candidate
  remains, the provider SDK's own retries are disabled so a dead endpoint costs one attempt; the
  last candidate keeps them. The raw provider error is recorded as the `llm_provider_error_detail`
  trace diagnostic, never in the model stream. A step prompt rejected by AI SDK message
  validation is reported separately as `llm_prompt_schema_invalid` with message index, role,
  and schema path but no prompt content, and an MCP error result records its bounded raw cause
  as `tool_result_error`. A deterministic tool node whose call throws reports
  `tool_execution_failed` with only the structural failure class (error name, HTTP status,
  upper-case peer error code); its node result stays anonymized. Warn- and error-level node
  diagnostics are also written to the server log with execution, flow, and node ids.
- **Model pools per shortcut.** A model shortcut in `flows/model-shortcuts.yaml` can name a pool
  of members (engine/model pairs or other shortcuts) with a selection strategy — `fallback`,
  `round-robin`, `weighted-round-robin`, `random`, `weighted-random`, `least-used`,
  `prefix-affinity`, `complexity`, or `adaptive`. The `llm`
  and `classifier` handlers try the resolved candidates in the strategy's order, using each later
  member as a failover, and skip a member whose provider circuit breaker is open. Every pool member
  is included in the flow's model, capability, compliance, and token-limit accounting, so a rotated-
  to or failed-over model is never invisible to those checks.
  `prefix-affinity` is cache-aware routing: it hashes the request's prompt prefix (system prompt
  plus the first four messages) and sends it to the member consistent hashing picks, so a repeating
  conversation keeps landing on the same endpoint and hits that endpoint's prompt cache. A busy
  target moves behind the free members like under the load rules below.
  `complexity` is quality-tier routing: a rule-based classifier (no model call, no request text in
  logs) rates the last user message as `simple`, `medium`, `complex` or `reasoning` from length, code,
  analysis wording, tools and images; a tier table (default 1/2/3/4, override with `complexity.tiers`)
  maps the level to a target tier, and the member with the lowest `qualityTier` that is at least the
  target goes first, the rest follow as failover. Members without `qualityTier` trail; operator
  keywords (`complexity.keywords`) force a level. The decision is in the node diagnostics as
  `llm_pool_complexity`. A sticky pin is ignored for complexity pools.
  `adaptive` is a learning router (a multi-armed bandit): the request is typed locally (code,
  analysis, research, extraction, writing, general); per type and member a Beta posterior of the
  success rate is kept, and Thompson sampling — minus an optional price penalty `costWeight` —
  picks the primary, the rest follow as failovers. Rewards come from user feedback
  (`/v1/feedback`), the groundedness score, and negative signals from tool errors and loop-guard
  blocks, attached by execution id; a changed thumb replaces the earlier one. Sampling may only
  deviate from the best-known member on `adaptive.maxExploreShare` (default 0.1) of the calls per
  type. Every decision is in the node diagnostics as `llm_pool_adaptive`, with the posteriors and
  without request text. With a database the learned counts are shared through the
  `adaptive_routing_cells` table (each process adds its changes, so replicas merge instead of
  overwriting, and re-reads the shared state every 30 s; it starts on the first adaptive call and
  a database failure never stops routing). Without a database the state is per process and a
  restart starts from the uninformed prior. Sticky is ignored. A flow with an `adaptive` pool stops the runtime from starting under
  the `regulated` and `regulated-multitenant` profiles, because the answering model must follow
  from the flow definition there.
- **Sticky pools for prefix caches.** A pool may set `sticky: execution | conversation`
  instead of rotating: a tool-carrying turn stays on the model that started the execution
  (`execution`) or on the model that answered the conversation (`conversation`, across
  executions), which is what a provider's prefix cache rewards. Failover still applies —
  the failed-over model becomes the sticky one.
- **Busy-aware pools for single-slot servers.** A provider with `maxConcurrent` in `PROVIDERS`
  (for example `1` for a llama.cpp server with one slot) only gets a pool call while it has
  capacity. A busy member moves behind the free ones and stays a failover; a sticky pin on a
  busy member moves to the free member that serves the call. The load is what the Runtime
  process has in flight, plus — with `loadProbe: "llama-slots"` — llama.cpp's live `/slots`
  state, which also covers other clients of the same server.
- **Priority queue for a congested endpoint.** A provider with `overloadQueue: { enabled: true }`
  admits every call immediately while it is healthy. When it answers 429 or 503 (or another
  replica announced that through Redis with `loadSharing: "redis"`), later calls wait in a
  queue ordered by the flow's `priority` — higher first, FIFO within a priority, so interactive
  requests overtake background research. One probe after a backoff tests the recovery, then the
  waiters are released in order. A call that waits longer than `maxWaitMs` is sent anyway and
  takes the existing retry/failover/error path, so no new error appears. Pools move a congested
  member behind the healthy ones. Without the field nothing changes, including what `priority`
  means.
- **Cooldown per pool member after a rate limit.** A provider with `cooldown: {}` (optionally
  `onStatus`, `minMs`, `maxMs`) puts the member that answered 429 or 503 to rest for as long as
  the provider asked (`Retry-After-Ms` or `Retry-After`), clamped to a floor and a ceiling.
  Pools and fallback chains try the other members first; a cooling member that is the last one
  left is still tried, so a cooldown alone never fails a request. It is keyed by provider and
  model and shared by all executions of the process, unlike the flow-local circuit breaker,
  which ignores 429 and `Retry-After`. Without the field nothing changes.
- **Provider key pool.** Multiple keys per provider with automatic quarantine on error, which
  spreads provider-side rate limits.
- **Three cache layers.** Response cache, semantic cache for equivalent-meaning requests, and
  embedding cache (`RESPONSE_CACHE_ENABLED`, `SEMANTIC_CACHE_ENABLED`,
  `EMBEDDING_CACHE_ENABLED`). The semantic cache serves only requests with a user ID or an
  e-mail address, so people who share one API key never get each other's answers.
- **Semantic cache lifecycle.** With a database the semantic cache is shared by all replicas.
  Expired entries are removed by a periodic sweep across all namespaces
  (`SEMANTIC_CACHE_PURGE_INTERVAL_SECONDS`, default 300), and erasing a user deletes that
  user's entries in the database, from every replica and from before a restart.
- **Budgets and anomaly detection.** Hard per-tenant daily budgets reject requests once
  exhausted, threshold webhooks fire earlier, and spike detection flags unusual spend
  (`BUDGET_DAILY_PER_TENANT`, `COST_ANOMALY_ENABLED`).
- **Per-run budgets.** A flow declares `budgets` (`maxTokens`, `maxToolCalls`, `maxWallMs`);
  the execution stops before the next model or tool call once a limit is reached and finishes
  with `finishReason: budget_exceeded`.
- **Shared rate-limit budgets.** `RATE_LIMIT_REDIS_URL` moves the Search and Extract HTTP
  rate limiters onto a shared Redis budget, so a multi-replica deployment throttles each
  client once fleet-wide instead of once per pod (the backends fail open on Redis errors);
  the Runtime's webhook router shares its `REDIS_URL`-backed store the same way. With
  `REPLICAS > 1` and no shared store, the production gate fails or warns.
- **Hierarchical budgets and rate limits.** Limit rules cover the scopes `global`, `user`,
  `flow`, `apiKey`, `tenant` and `provider`, cap tokens and cost (`limitCost`), and count
  against a rolling window or a calendar day/week/month anchored in `LIMITS_TIMEZONE`
  (IANA zone, default `UTC`). Per-key and per-provider `limitRpm`/`limitTpm` reject
  over-limit requests with `429` and `Retry-After`; TPM meters actual usage after each
  call. A `provider`-scope budget filters the model pool — an over-budget provider is
  skipped while another member serves the call, and a request is denied only when every
  candidate is exhausted. Counters share Redis at `REDIS_URL` and stay per-replica
  (with a one-time warning) without it. Spend rows record the authenticating key
  (`cost_ledger.api_key_id`); `/monitoring/limits` reports usage per rule.
- **FinOps accounting.** Usage and cost per tenant, day, and model, with forecasting and CO2
  accounting derived from configurable energy and grid-intensity factors.
- **Central alerting.** `ALERT_SINKS` (JSON array) routes operational events to webhooks,
  Slack-compatible incoming webhooks and e-mail: budget thresholds (80 % and 100 % of a token or cost limit,
  plus the tenant cap thresholds of `BUDGET_ALERT_THRESHOLDS`), a provider that rests after a
  rate-limit answer or whose circuit breaker opened, an endpoint that turned congested (overload
  queue), an SLO breach, an approval backlog (20 waiting or one older than 30 minutes), an erasure
  that failed or only partly succeeded, a compliance policy that became invalid, and a framework
  control that fell to not-satisfied during continuous control monitoring (cooldown per
  framework and control; recovery is silent — the `atf_compliance_control_status` gauge shows it), and an optimizer
  recommendation that waits for a human (`optimizer_recommendation`, severity `info`, one per run).
  A sink may
  limit itself to event types and a minimum severity and sets its own cooldown (default 15
  minutes per event type and subject). Payloads carry identifiers and numbers only; content-like
  fields are dropped and the rest is redacted like log output. An e-mail sink sends plain
  text through your SMTP relay:
  `{"type":"email","url":"smtp://user:password@mail.example.org:587","from":"atf@example.org","to":["ops@example.org"],"events":["optimizer_recommendation"]}`.
  `smtp://` upgrades with STARTTLS, `smtps://` uses TLS from the start, and special characters in
  the login are percent-encoded. The certificate is always verified. A relay without TLS needs
  `"allowPlaintext": true` and no login. The relay is subject to the egress policy, so an internal
  one must be listed in `EGRESS_ALLOW_PRIVATE_HOSTS`. A temporary failure is retried after one and
  after ten minutes; pending retries do not survive a restart. `ALERT_SINKS_FILE` keeps the
  password out of the environment. Without `ALERT_SINKS` nothing is sent beyond today's
  `SLO_ALERT_WEBHOOK_URL` and `BUDGET_ALERT_WEBHOOK_URL`, which keep working unchanged.
- **Batch API (experimental).** With `BATCH_API_ENABLED=true` the OpenAI-compatible `/v1/files`
  and `/v1/batches` accept a JSONL file of `POST /v1/chat/completions` requests (up to 1000 lines,
  10 MB, no streaming), run them in the background and return a result file in the OpenAI format
  (`output_file_id`; lines that never got an HTTP answer, and cancelled or expired lines, are in
  `error_file_id`). Every line is a normal chat request with the submitter's identity, so
  authentication, rate limits, guardrails, authorization, compliance, budgets, metering and
  receipts apply per line, and provider load is throttled by the overload queue. Files and batches
  belong to the submitting tenant or credential, expire (files after 7 days) and can be cancelled;
  records live in the central store (durable with Redis or Postgres). The submitter's credential is
  held in memory only, so a batch whose process stops cannot continue: it is reported `failed`
  after ten idle minutes and the client resubmits the lines without a result.
- **Savings against a baseline.** With `FINOPS_BASELINE_MODEL=provider/model`,
  `GET /admin/finops/savings` prices every token the deployment handled on that model and compares
  it with what was spent: the difference splits into routing savings (calls that ran on cheaper
  models, including pools, cascades and local models) and cache savings (a response-cache hit
  counts as its full baseline price, since nothing was billed). The figures come from the
  in-memory metrics of the process, like the CO2 report, and the Control FinOps page shows them
  only when a baseline is set. A provider's own prompt-cache discount is part of the metered
  cost and therefore part of the savings. Without the variable nothing is computed.
- **Model catalog.** `MODEL_CATALOG_FILE` points at an operator JSON file with per-model
  prices (input, output, cache read, cache write), context window, max output and
  capabilities (vision, tools, JSON-schema output, reasoning). The adapter reads the ATF
  native shape and the community per-token catalog format, so operators can bind their own copy of
  that catalog. It feeds cost estimation, context-window resolution and capability checks
  with precedence explicit configuration > catalog > built-in tables; engine-strategy
  fields stay engine-owned. When a price carries cache rates and the provider reports the
  cache breakdown, cached prompt tokens and cache writes bill at their own rates.
  Unset keeps every lookup identical to the built-in tables.
- **Context offload (retrievable relief).** An LLM node with `config.contextOffload`
  parks large tool results and old messages that are least relevant to the current
  question (local Okapi-BM25 ranking, no model call) in a run-scoped store above a
  utilisation threshold, replacing them in the model-facing copy with a short
  `[content offloaded … (key ctx-…)]` placeholder. The node gets a `retrieve_content`
  tool that returns the original byte-for-byte — provenance label included — and
  re-applies the injection marking of the original source, so offloading never launders
  untrusted content. Keys are content hashes (stable prompt prefix), the store is LRU-
  bounded and lives only for the run, and an evicted key reports honestly instead of
  returning wrong bytes. Runs after history compression and before the tool-result
  budget; without the field the prompt is byte-identical to before.
- **Currency labelling.** Every cost display renders in one configured currency
  (`CURRENCY`, default `EUR`; the Control mirrors it via `NEXT_PUBLIC_CURRENCY`, frozen at
  build time). Values are never converted — only the label changes, and internal and wire
  field names (`cost_usd`, `maxCostUsd`, …) stay as they are. An unknown value falls back to
  `EUR` with a warning.
- **Idempotency.** A repeated request with the same idempotency key does not execute a
  consequential action twice (`IDEMPOTENCY_ENABLED`).
- **Limits.** Rate limiting per identity and per user, pre- and post-authentication buckets,
  concurrency caps, queue depth limits, and hard execution timeouts. Under a concurrency cap,
  waiting requests are admitted highest-priority-first (FIFO among equal priorities); a flow's
  effective priority is the maximum of its own `priority` and its LLM/classifier nodes' `priority`
  (integer 0–100, default 50), so a latency-sensitive flow can jump ahead of bulk work. Transient media storage
  additionally rejects empty or individual payloads above 25 MiB and retains at most 128 MiB;
  image-inspection registries apply the same byte ceilings plus a 32-reference LRU bound per
  execution. Evicted references report unavailable rather than resolving to another image.
- **Durable execution.** Optional checkpointing lets a long agent run survive a restart
  (`CHECKPOINTING_ENABLED`).

## Multi-tenancy and identity

- **Tenant isolation.** Separate tenants with their own keys and configuration, enforced in
  the database through row-level security, which the Runtime enables by default
  (`TENANT_ISOLATION_ENABLED`, `TENANT_RLS_ENABLED`, `TENANT_RLS_REQUIRED`).
- **BYOK.** Tenants supply their own provider keys, stored encrypted
  (`BYOK_ENABLED`, `BYOK_MODE`, `BYOK_ENCRYPTION_KEY`).
- **Authentication.** JWT with JWKS verification, multiple issuers, and audience checks; or
  OIDC with a backend-driven session for the operator plane
  (`AUTHN_MODE`, `JWT_*`, `OIDC_*`).
- **Issuer to tenant binding.** With several trusted issuers, `JWT_ISSUER_TENANTS` limits the
  tenants each issuer may claim; other combinations get 401.
- **Content-logging mode.** A tenant (or a single API key, overriding the tenant) can set
  `contentLogging: "metadata-only"` so prompts and answers never persist in operational
  stores: debug traces, replay snapshots, execution history (including the live SSE
  stream), shadow comparisons, and the semantic cache keep metadata, counts, and hashes
  only. Such runs cannot be replayed or optimized — the routes answer with an explicit
  hint instead of an empty result. Default `full`; receipts and the audit chain are
  unaffected (they store hashes anyway). Set via `POST`/`PATCH /admin/tenants` and
  `POST /admin/tenants/:id/keys`.
- **Token and key rotation.** Search and Extract accept `API_TOKEN_NEXT` next to `API_TOKEN`
  during a rotation; API keys can be peppered (`API_KEY_PEPPER`, lazy hash migration).
- **Transport security.** Search and Extract can serve HTTPS and verify client certificates
  (`TLS_CERT_FILE`, `TLS_KEY_FILE`, `TLS_CLIENT_CA_FILE`).
- **RBAC.** Operator roles are mapped from token claims (`OPERATOR_ROLE_CLAIM`,
  `OPERATOR_ROLE_MAP`).
- **Agent identity broker.** Agents receive scoped, revocable identities rather than sharing a
  static credential, with a revocation console.
- **Trusted headers are explicit.** Identity headers are only honored from configured trusted
  sources (`TRUSTED_IDENTITY_HEADERS`, `STRICT_IDENTITY_HEADERS`).
- **One operating profile, one preset.** `ATF_PROFILE` (`development | staging | production`)
  sets the operating profile for all four services at once and wins over the service's own
  variable (`APP_ENV`, `MCPGATE_ENV`, …); an unknown value aborts startup. `ATF_PRESET`
  selects a preset (the old per-service `PROFILE` variable is a deprecated alias that warns,
  and a conflicting value stops startup); regulated presets turn on taint mode, AI
  disclosure and mandatory compliance policies, and in the production profile make a missing
  audit anchor file, an empty egress allowlist or a missing `EVIDENCE_SIGNING_KEY` fatal.

## Channels

The primary interface provides OpenAI-compatible chat, Responses and model-listing endpoints.
Clients using those documented surfaces can often connect without an adapter; this is not a
claim of compatibility with the complete OpenAI API — embeddings in particular are internal and
not exposed as an endpoint. Two additional inbound paths exist.

- **Webhooks.** A `trigger` node accepts a signed inbound call and starts a flow.
- **Rocket.Chat.** A direct-message assistant, off by default (`ROCKETCHAT_ENABLED`).
- **A2A (experimental).** With `A2A_ENABLED=true` the Runtime speaks Agent2Agent 1.0.0 over
  JSON-RPC at `POST /a2a`, with the public card at `/.well-known/agent-card.json`
  ([ADR 0043](adr/0043-a2a-agent-endpoint-mapping-flows.md)). The public card describes the
  deployment and lists no flow; `GetExtendedAgentCard` (authenticated) lists exactly the flows
  the caller may run, by the same filter as `GET /v1/models`. `SendMessage` and
  `SendStreamingMessage` run the chat pipeline with the caller's own credential, so guardrails,
  budgets, approvals, receipts and audit apply unchanged; `returnImmediately` uses the async job
  path and `GetTask` reads the job. A message's `metadata.skillId` selects the flow; without it
  the flow dispatcher decides. A resent `messageId` is deduplicated through the idempotency key
  `a2a:<tenant>:<messageId>`. A policy refusal is `REJECTED`; a budget or execution error is
  `FAILED`. `CancelTask`, `ListTasks`, `SubscribeToTask` and push notifications are not offered,
  and `INPUT_REQUIRED` / `AUTH_REQUIRED` are not produced.

### Rocket.Chat

An outgoing Rocket.Chat integration posts to `POST /integrations/rocketchat/events`. Deliveries
authenticate with a shared token compared in constant time; the bot's own messages are dropped
before any work happens, so an assistant reply cannot trigger itself.

A message from a *bound* conversation starts a durable assistant run keyed on the Rocket.Chat
message id, so a redelivery resumes rather than duplicates. Replies go out through a
**transactional outbox**, not a direct call from the request path:

- Each run owns one deterministic message id, so progress updates edit that message via
  `chat.update` instead of flooding the room. The final answer marks the row `finalized`, after
  which its text is immutable — a late progress update cannot overwrite an answer.
- Delivery holds a row lock across the outbound call, so revoking a binding waits for an
  in-flight send rather than racing it.
- Failures are retried with exponential backoff up to an hour, and rows whose binding has been
  revoked are cancelled rather than delivered.

**Linking is consent, proved twice.** A message from an unknown conversation never reveals
whether it is known — the response is identical either way. When self-service connect is
configured, the user receives a short-lived opaque link and completes a **separate end-user OIDC
flow** that shares nothing with the operator session: its own PKCE exchange, its own signed
cookies, no operator role. Activation requires that the email in the verified ID token matches
the verified primary email the Rocket.Chat server reports for that account, so neither a
user-supplied address nor a chat display name can claim an identity. Ownership of the selected
assistant comes from the signed session cookie, never from a form field. `AIPERATOR-DISCONNECT`
in the conversation revokes the binding and cancels undelivered messages.

**Background authority is delegated, not shared.** The connect flow requires `offline_access`.
The resulting refresh token is encrypted with an AAD bound to the request, then re-encrypted
under an AAD bound to `(tenant, user, assistant, issuer)` when the binding activates; staging
secrets are erased in the same transaction and swept on expiry. Short-lived access tokens are
minted from it per run. Without an issuer, client, and secret the assistant still works
interactively and background runs report that they hold no credentials.

Requirements: PostgreSQL (three dedicated tables, all under row-level security), assistants
enabled, and an assistant encryption key. The connect flow additionally requires that its OIDC
issuer, client id, and client secret are **identical** to the delegation client — otherwise only
the webhook is mounted and unknown conversations get a "contact an administrator" reply. All
settings are listed in [CONFIGURATION.md](CONFIGURATION.md) under `ROCKETCHAT_*`; note that the
`ROCKETCHAT_CONNECT_*` group is read directly and is not validated at startup.

## Observability

- **OpenTelemetry traces** and **Prometheus metrics**, with metrics endpoint authentication
  controlled separately from the API (`METRICS_ENABLED`, `METRICS_AUTH`,
  `OTEL_EXPORTER_OTLP_ENDPOINT`). Traces follow the OpenTelemetry GenAI conventions
  ([ADR 0076](adr/0076-agent-and-tool-spans-after-the-opentelemetry-genai-conventions.md)):
  `invoke_workflow`/`invoke_agent`/`chat`/`execute_tool` on the Runtime, `tools/call` on the
  Search MCP server, with a tool-outcome attribute and no prompt, response or tool content in
  any span — off by default (`TRACING_ENABLED`), zero cost when off.
  [METRICS-AND-RETENTION.md](METRICS-AND-RETENTION.md#traces-in-genai-aware-backends).
- **Structured logs** with redaction of configured fields.
- **Debug traces.** Per-execution traces including the resolved flow version, node timings,
  model calls, and policy decisions, with per-field text budgets so a trace cannot grow
  without bound.
- **Live monitoring.** SSE or WebSocket stream of execution events for the operator UI,
  with a connection cap and ticket-based authorization
  (`MONITORING_TRANSPORT`, `MONITORING_AUTH`, `MONITORING_MAX_CONNECTIONS`).
- **SLO tracking** and alert webhooks.
- **Flow SLOs (experimental).** A flow can declare service objectives under `slo:` (p50 and p95 latency,
  median tokens, maximum error rate) over the last `window` executions. A change from met
  to breached raises `aiperator_flow_slo_breach_total{flow_id, objective}` and logs a
  warning, and `GET /monitoring/flow-health` shows the state. Each replica evaluates its
  own executions.
- **Preflight with `atf-doctor`** (output format experimental). `bun run atf-doctor --service runtime|search|extract|gate`
  checks a service's environment file offline against its production-readiness gate, for the
  Runtime also the governance posture, and for the Gate its configuration directory (permissive
  defaults, approver separation, unpinned imported tools), without starting the service or
  printing a value from the file. It exits non-zero when a check fails.
- **Governance posture report.** `GET /monitoring/posture` (and `cli.ts posture`) list
  which governance controls are active — evidence key, anchors, egress, taint,
  disclosure, policy, receipts, shared state, flow load, audit pseudonym pepper,
  PII vault, approval gate, authentication mode, replicas, RLS, approver rules,
  sandbox, token algorithm, transport, peers — as ok/warn/fail, together with the
  operational profile, the preset, the weighted [governance posture score](#governance-posture-score)
  and the production-gate result, so the configured control set is provable at a point
  in time.

### Governance posture score

The posture report is one number with a written reason. Every active check has a
severity — `critical` (3), `high` (2), `medium` (1), `info` (0) — and every status a
factor — `ok` = 1, `warn` = 0.5, `fail` = 0. The score is

`100 × Σ(weight × factor) / Σ(weight)`

rounded to an integer over the scored checks. `info` checks never move it: ADR 0068
keeps ATF fully operable — and at the maximal score — without a TSA or witness. A report
with no scored checks is 100; nothing active cannot be missing. Severity ranks the damage
a missing control does, not how likely the configuration error is, and an id missing from
the weight table scores as `medium` — a new check is scored conservatively until someone
ranks it deliberately.

One function (`buildPostureReport`) produces the number everywhere it appears —
`GET /monitoring/posture`, `cli.ts posture`, the startup log line
`posture score=NN critical_failures=[…]`, the metrics `atf_posture_score` and
`atf_posture_check{id,status}`, the Control security tile, and `atf-doctor` — there is no
second algorithm to drift. `critical_failures` names the checks with severity `critical`
and status `fail`: tenant isolation, authentication, evidence signatures, taint
enforcement, flow loading. `POSTURE_MIN_SCORE` (0–100, unset by default) turns the score
into a gate — below the threshold the Runtime refuses to start in the production profile
and warns elsewhere. Manifest `overrides` lower the score visibly through the
`manifest_overrides` check (ADR 0065 §5). The Control security tile links each failing
check to its section below by id.

#### Check: evidence_key

`EVIDENCE_SIGNING_KEY` (Ed25519) configured → ok: anchors, evidence bundles and erasure
receipts verify offline via the evidence JWKS. HMAC secret only → warn: third parties
cannot verify independently. Neither → fail: nothing is signed.

#### Check: anchors

`AUDIT_ANCHOR_FILE` set → ok: signed audit-chain checkpoints persist outside the audit
database and survive restarts; unset → warn: checkpoints live in memory only.

#### Check: timestamps

Informational (weight 0). Reports the RFC 3161 setup: no `TSA_URLS` (supported —
independence then comes from a witness), `TSA_URLS` without `TSA_TRUST_ANCHORS_FILE`
(stamping fails closed), or TSAs with a trust-anchor file (every anchor and tree head is
stamped with verified tokens).

#### Check: independent_witness

Informational (weight 0). Ok when a witness signature is younger than three anchor
intervals or a verified timestamp comes from a trust anchor this deployment does not
operate; otherwise reports how to get one (`scripts/atf-witness.ts`, ADR 0068).

#### Check: egress

`EGRESS_ALLOWED_HOSTS` lists destinations → ok; empty → warn: every public host is a
permitted guarded destination (private and metadata ranges stay blocked).

#### Check: taint

`TAINT_WRITE_TOOLS_REQUIRE_APPROVAL` active → ok: tainted executions cannot trigger side
effects unchecked; disabled → fail — write tools run unapproved even when tainted.

#### Check: disclosure

`AI_DISCLOSURE=field|header` → ok: completions carry the machine-readable AI disclosure
(EU AI Act Art. 50); off → warn.

#### Check: policy

A valid `compliance-policy.yaml` loaded → ok; none loaded with
`COMPLIANCE_POLICY_REQUIRED=true` → fail; none loaded without the requirement → warn:
data-class residency and provider rules are not enforced.

#### Check: receipts

`DECISION_RECEIPTS_ENABLED` with `RECEIPT_SIGNING_KEY` → ok; enabled without the key →
fail (receipts cannot carry a verifiable signature); off → warn.

#### Check: shared_state

`REDIS_URL` or `DATABASE_URL` configured → ok: rate limit, semaphore, approval log,
history and semantic cache are shared across replicas; neither → warn: they diverge per
replica.

#### Check: flow_load

All flow files loaded → ok; any failed load → fail: those flows are unavailable and their
controls inactive.

#### Check: audit_pseudonym_pepper

`AUDIT_PSEUDONYM_PEPPER` set → ok: erasure and policy audit entries carry keyed (HMAC)
pseudonyms; unset → warn: unkeyed SHA-256 anyone who guesses an identifier can recompute.

#### Check: pii_vault

`PII_VAULT_ENABLED=true` with `ner` or `remote` in `PII_DETECTORS` → ok: detected personal data is
tokenised before it reaches a provider. With pattern matching only → warn: names, places and street
addresses reach providers in clear text. Off → warn: all of it does. The check reads the global
setting; a flow can select other detectors in `guardrails.yaml`.

#### Check: tool_authz

What `tool-authz.json` amounts to. A policy that decides → ok; an explicit allow-all, observe mode,
or a file that is broken or was deleted while an earlier policy stays in effect → warn; no usable
policy → fail in the production profile, warn elsewhere.

#### Check: approval_gate

`APPROVAL_GATE_ENABLED=true` → ok: tools that require approval wait for a human decision;
off → warn: none does.

#### Check: auth_mode

`AUTHN_MODE=disabled` → fail in the production profile, warn elsewhere: every caller is
accepted without authentication. Any configured mode → ok.

#### Check: replicas

`REPLICAS>1` without `REDIS_URL` → fail: rate limits, semaphores and caches diverge;
with `REDIS_URL` → warn: the media store and the receipts transparency log still exist
per replica; a single replica → ok.

#### Check: transport

Server TLS (`TLS_CERT_FILE`/`TLS_KEY_FILE`) with sender-bound transaction tokens
(`TRANSACTION_TOKEN_BINDING=mtls|dpop`) → ok. TLS without sender binding, sender binding
over plain HTTP, or plain HTTP with no tokens → warn each with the concrete gap (ADR 0070;
ingress/mesh TLS termination stays a valid deployment, so this never fails).

#### Check: peer_versions

Present only when `PEER_HEALTH_URLS` are configured. Ok when every peer is within the
product window and speaks compatible contract wire versions; warn while probing or on a
supported deviation; fail when a peer speaks a wire version this instance cannot (ADR 0066).

#### Check: peer_posture

Present only when `POSTURE_PEER_URLS` are configured. The Runtime polls each peer's
`GET /health/posture` (Bearer `POSTURE_SERVICE_TOKEN`, no details without auth): all
peers clean → ok; unreachable, down, or not wired for posture → warn; a peer reporting a
failing check → fail — its security state is part of this deployment's score.

#### Check: rls

Row level security enabled and required (defaults, ADR 0061) → ok;
`TENANT_RLS_REQUIRED=false` → warn: a superuser connection starts without proving
enforcement; `TENANT_RLS_ENABLED=false` → fail with tenant isolation on (separation then
rests on application code alone), warn for a verified single-tenant database.

#### Check: approver_rules

Present once the approver-rule startup scan has run: it judges every declared approver rule
against this deployment (verifiable approvers, `min>1` without a shared store, …).
All enforceable → ok; findings to review → warn; a rule that cannot be enforced → fail.

#### Check: information_flow

Present once the bootstrap wires the IFC facts (ADR 0077, WS23-T13). Reports the
effective `informationFlow.enforcement` mode of the compliance policy and the
flows the load gate currently refuses: `enforce` with no refusals → ok; `off` or
`warn` → warn (the static information-flow proof is not enforced at load);
refusals under `enforce` → warn naming the count (those flows already fail the
critical `flow_load` check, so this check stays `medium` — one incident moves
the score once, not twice).

#### Check: sandbox

`SANDBOX_ENABLED=false` → ok: no code-execution surface outside a sandbox (tools
requiring one are unavailable). Enabled through the runner sidecar → ok (ADR 0064).
`SANDBOX_MODE=direct` → warn: the Runtime holds the container daemon. Sandbox network
without `SANDBOX_NETWORK_ALLOWLIST` → warn: unrestricted egress from a container holding
a user's workspace.

#### Check: token_algorithm

Transaction tokens signed with EdDSA/ES256 (`TRANSACTION_SIGNING_KEY`) → ok: verifiers
use the published JWKS, no shared secret. `TRANSACTION_SIGNING_ALG`
without a key, or an unknown algorithm → fail: issuance would fail (ADR 0063). No
tokens configured → ok.

#### Check: manifest_overrides

Every `overrides` entry the deployment manifest applied is recorded by the renderer in
`ATF_MANIFEST_OVERRIDES` (comma-separated `target.VAR` keys) and named here → warn until
reviewed; unset → ok: every variable comes from a validated default (ADR 0065 §5).


## Operator interface

Control is a Next.js application for operating the platform.

- Flow registry with per-flow run statistics (runs, average runtime, average and total cost)
  over a selectable window of 1h, 1d, 1w or 1m (`GET /monitoring/flow-stats?since=`), and a
  flow diff page that compares any two flows or drafts (`GET /flows/diff/compare?from=&to=`,
  optional `fromDraft`/`toDraft`).
- **Release check** of a flow: the release passport, the models, tools and scopes it needs, whether
  its draft breaks callers, and a simulation of the draft against stored requests. The simulation
  calls models and tools for real and starts only after a confirmation that names its limits.
- **User feedback** (administrators): ratings per flow with reasons and comments, linked to the trace.
- **Studio** for building and changing flows: a canvas with auto-layout and
  tool links for settings-defined calls (parallel children, harness verifier and delegates) that
  dock right → left, apart from the top → bottom flow, with Start and End showing where a run
  begins and ends and what a request brings in and returns; the nodes of a sub-flow file drawn in
  a labelled box, with a palette to extract a selection into `subflows/<name>.yaml` or place an
  existing file on the canvas; a settings form per node type generated from Runtime's node type
  catalog (`GET /flows/node-types`) with the full node type reference beside it; an editor for the
  prompt file behind a `#[[file:prompts/….md]]` reference, so the prompt text itself is editable
  and not just the reference (`GET /flows/prompts/content`, `POST /flows/prompts/write`, both
  pinned to the flow directory's `prompts/` subtree), which can also save the edit under a new
  file name for this flow only or copy the text into the flow and drop the include; a variables table
  (typed values, usage counts, renaming that rewrites references); an expression builder
  behind every ƒx button with a variable browser, operators, a live result from Runtime, values
  from a pinned run, and a copilot for the field; named drafts — several working copies per
  flow (`GET/PUT/DELETE /flows/:id/drafts[/:draftId]`, the implicit draft route stays the
  `default` draft) with publish selecting a draft via `?draftId=`, and diff against the live
  version; a Copilot that proposes changes, including node settings, as a previewed overlay that
  must be accepted; an Optimize panel with cheaper candidate models for the canvas or the live
  flow; and test runs of the canvas state (an ephemeral test registration, never the live flow)
  or of the live flow, with per-node tokens, cost, and saving a run as an eval case with an
  expected answer. A request picked in the Live Graph can be attached to Run & Trace and
  inspected there.
- Execution history and trace viewer. The history table sorts server-side on its main
  columns (`GET /monitoring/history?sortBy=&sortDir=asc|desc`, whitelisted columns only,
  stable tiebreaker) — started, flow, user, nodes, latency, runtime, and cost. Requests of one
  conversation are grouped under a header row with flow, user, summed runtime and cost, and
  status; History and the Live Graph share a flow include/exclude and searchable user filter.
  The Live Graph enriches failed nodes with the error type, details, diagnostics timeline and
  failing tool result from the execution debug trace (`GET /monitoring/debug/:executionId`)
  while that trace is still held in memory.
- Approval inbox; approve and deny need the operator role. The dashboard is available in German
  and English (cookie `NEXT_LOCALE`). Control can run in BFF mode (`CONTROL_SESSION_MODE=bff`):
  a sealed session cookie (`CONTROL_SESSION_SECRET`), a same-origin guard on the backend proxy
  (`CONTROL_PUBLIC_ORIGIN`), and an allowlist of proxied paths.
- Cost, budget, and FinOps panels.
- Evaluation runs and eval cases (list and delete), canary status, shadow comparisons,
  autopilot state.
- Provider and pool health (reachability, capabilities, call/error/token counters, admission
  queue) and a provider testing bench (live model list, capability auto-test, ad-hoc prompt,
  latency and throughput).
- Tenant, key, and budget administration.
- Compliance dossier and DSAR handling.
- Assistants and skill registry administration.
- Read-only knowledge view (ADR 0037): Runtime's `GET /monitoring/knowledge/*` routes proxy
  collection, document, folder, summary and statistics metadata from Search and the job list,
  queue summary and single jobs from Extract. The boundary: metadata only, no document content
  and no figure crops, no writes, one tenant per read (a verified tenant claim wins, otherwise
  `tenant_id` is required), permission `knowledge:read` (operator and admin), and every
  successful read audited as `knowledge.read`. Search and Extract accept the Runtime's
  `operator-read` transaction token only with `OPERATOR_READ_ENABLED=true` and only on those
  read endpoints. Control shows the view on the page `/knowledge` (area Connections).

Control talks to Runtime over the documented HTTP API only; it holds no private
configuration and imports no Runtime source directly.
