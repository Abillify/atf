# @atf/runtime

The orchestration engine and the only public entry point for AI traffic. Bun + Hono.

Runtime executes flow graphs, resolves models through named provider instances, applies enabled
guardrails, compliance policy, approvals, and PII controls, and records configured cost, trace,
and audit data. It exposes OpenAI-compatible chat, Responses, model-listing, and embedding
endpoints; compatibility is scoped to the documented routes and fields rather than the complete
OpenAI API. Administrative and monitoring APIs are consumed by
[`@atf/control`](../control).

## Run it

From the repository root:

```bash
cp apps/runtime/.env.example apps/runtime/.env
# Set PROVIDERS and DEFAULT_LLM in apps/runtime/.env.
bun run --filter @atf/runtime dev
```

The example environment loads the checked-in example flows. Verify Runtime with
`curl --fail http://127.0.0.1:3000/health/ready`. Alternatively, use the full
five-service stack (Runtime, Control, Search, Extract, Gate) in
[`deploy/examples/`](../../deploy/examples/), which brings its own PostgreSQL and a deterministic
mock model.

```bash
bun run --filter @atf/runtime test
bun run --filter @atf/runtime typecheck
bun run --filter @atf/runtime build
```

## API surface

| Group | Purpose |
| --- | --- |
| `/v1/chat/completions` | OpenAI-compatible chat, streaming over SSE. Flows appear as models |
| `/v1/responses` | Responses API surface; with a job store, `background: true` submits a durable run — `GET /v1/responses/:id` polls status and partial progress, `POST /v1/responses/:id/cancel` cancels it |
| `/v1/models` | Model listing (flows appear as models; `metadata.hidden` omits one) |
| `/v1/jobs/:id` | Result of an asynchronous execution |
| `/v1/media/:id` | Generated media |
| `/v1/rag/*`, `/v1/memory/*` | Retrieval and memory stores, when a vector or memory store is configured |
| `/v1/assistants/*`, `/v1/org-skills/*` | Per-user assistants, when the assistants subsystem is enabled |
| `/v1/receipts/*`, `/.well-known/atf-receipt-jwks.json` | Signed Decision Receipts and their public keys, when receipts are enabled |
| `/v1/receipts/:id/agent-receipts`, `/.well-known/acta-keys.json` | The receipt as agent receipts after two Internet-Drafts, and their keys (experimental, ADR 0081) |
| `/monitoring/agents` | Every agent of the loaded flows with its limits, tools, recent runs and an assessment (`monitoring:read`) |
| `/admin/agent-sessions` | Sessions of external agents across owners; an operator can end one (`monitoring:read`, `monitoring:write`; ADR 0049) |
| `/monitoring/behaviour` | What the behaviour monitor has learned per flow (`monitoring:read`, ADR 0085) |
| `/.well-known/atf-evidence-jwks.json` | Public keys for the evidence-chain signature, so third parties can verify evidence bundles offline |
| `/.well-known/atf-transaction-jwks.json` | Public keys for agent transaction tokens, so a Gate verifies them without a shared secret |
| `/.well-known/atf-jwks.json` | Every public signing key above in one set, each with `kid`, `alg`, `use: "sig"` and `atf_purpose` (`evidence`, `erasure-receipt`, `decision-receipt`, `transaction`); the per-purpose endpoints stay |
| `/v1/analysis-artifacts/*` | Stored analysis artifacts |
| `/v1/embeddings`, `/v1/images/generations`, `/v1/rerank` | Governed proxy endpoints for a mapped model, per kind only when listed in `PROXY_ENDPOINTS` (experimental; no route at all otherwise) |
| `/v1/me/*` | Self-service data access and erasure (DSAR) for the calling identity |
| `/flows/*` | Flow listing, validation, versions, and Studio operations: source-form read and write-back, named drafts (`/flows/:id/drafts`), sub-flow files, test runs, node type catalog, variable and expression evaluation, Copilots |
| `/triggers/*`, `/webhooks/git` | Scheduled and event-based starts; GitOps webhook (off unless GitOps is enabled) |
| `/integrations/rocketchat/events` | Rocket.Chat outgoing-integration receiver (off by default) |
| `/connect/rocketchat/*` | End-user OIDC linking for Rocket.Chat, separate from the operator session |
| `/mcp`, `/mcp/servers`, `/mcp/:server` | Exposes flows as MCP tools; management of the MCP servers Runtime talks to |
| `/admin/*` | Tenants, provider keys, guardrails, PII vault, finops and budgets, compliance (retention, DSAR, dossier, RoPA, audit anchors, compliance policy), policy replay, memory, assistants administration, evaluation runs |
| `/security/*` | Red team, tool authorization, MCP server posture |
| `/eval/*` | Evaluation cases (run history and datasets live under `/admin/eval/*`) |
| `/monitoring/*` | Execution event stream, history, debug traces, explain cards, audit log, approvals, canary and shadow state, replay, limits, SLOs, provider and pool health, provider testing, usage |
| `/optimizer/*` | Routing advice (cheaper candidate models) for loaded flows and for a posted definition, trace analysis, and the self-optimizing loop when `OPTIMIZER_ENABLED` |
| `/autopilot/*` | Autopilot configuration and runs |
| `/health`, `/health/live`, `/health/ready` | Health, liveness and readiness (`/health/ready` also reports `flow_load`: how many flow files failed to load (count only; names are in the log), and `"auth": "disabled"` when `AUTHN_MODE=disabled`) |
| `/metrics` | Prometheus metrics |
The complete, generated list of routes with their mount conditions is the router table in
[`ARCHITECTURE.md`](../../ARCHITECTURE.md); the OpenAPI document is served at `/openapi.json`.
A quick check against a running instance:

```bash
curl --fail-with-body http://127.0.0.1:3000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"quickstart","messages":[{"role":"user","content":"Hello"}]}'
```

The two Rocket.Chat groups are documented in
[`docs/CAPABILITIES.md`](../../docs/CAPABILITIES.md#rocketchat). Both are off unless
`ROCKETCHAT_ENABLED` is set, and both require PostgreSQL.

### Streaming progress events

While an agent-harness node works, a streaming chat response can carry structured progress
alongside the ordinary OpenAI chunks as a dedicated SSE event. The event is opt-in per
request: send the header `X-ATF-Progress: 1` or set `metadata.atf_progress: true` (browser
clients behind CORS use the metadata field). Without it the stream carries only
OpenAI-compatible chunks.

```text
event: atf.progress
data: {"phase":"research","tasksDone":3,"tasksTotal":7,"coverage":{"covered":2,"total":7,"open":5},"elapsedMs":12400,"etaMs":16533,"message":"Task t3 → completed"}
```

| Field | Meaning |
| --- | --- |
| `phase` | `planning`, `research`, `verification` or `synthesis` — where in the loop the harness is |
| `tasksDone` / `tasksTotal` | Tasks in a terminal state (`completed`/`failed`) over all known tasks |
| `coverage` | Optional coverage counters (`covered`, `total`, `open`) when a coverage queue is configured |
| `elapsedMs` | Wall-clock time since the harness started |
| `etaMs` | Linear ETA `(elapsedMs / tasksDone) * (tasksTotal - tasksDone)`; only present once at least two tasks are done |
| `message` | The free-text status line that triggered the event, unchanged |

Only opt in with a client that reads the SSE event name: the OpenAI SDKs pass every `data:`
frame on as a completion chunk, and a frame without `choices` breaks code such as
`chunk.choices[0]`. Independent of the opt-in, the last event per node is stored on the
debug trace (`DebugNodeTrace.progress`) and an asynchronous job reports it as `progress` on
`GET /v1/jobs/{id}`.

## Configuration

Every setting is an environment variable, parsed and validated as a whole at startup: Runtime
exits with the full list of problems rather than failing at the first request that touches a
bad value. Provider references are resolved at boot too, so a typo in any model setting is a
startup error.

- [`.env.example`](.env.example) — annotated starting point
- [`docs/CONFIGURATION.md`](../../docs/CONFIGURATION.md) — the current generated reference;
  avoid copying variable counts into hand-written documents because the schema evolves
- `ATF_PRESET` applies a bundle of defaults (`dev`, `secure`, `regulated`,
  `regulated-multitenant`, `performance`); explicit variables always win.
  `PROFILE` is a deprecated alias of it

Settings that changed with the 0.18.x hardening, worth knowing early:

- `EVIDENCE_SIGNING_KEY` — Ed25519 key for the evidence-chain signature (without it the
  legacy HMAC secrets sign);
  `scripts/cli.ts verify-bundle <bundle.json>` verifies an exported evidence
  bundle against it (or against the public keys from
  `/.well-known/atf-evidence-jwks.json`)
- `scripts/cli.ts posture` — reports which governance controls are active
  (evidence key, anchors, egress, taint, disclosure, policy, receipts, shared
  state, flow load, audit pseudonym pepper, PII vault, approval gate,
  authentication mode, replicas) as ok/warn/fail, each with an `area`, plus the
  operational profile, the preset and the production-gate result
  (`productionGate.fatal`/`warnings`); add `--server <url>` to query a running
  instance. The check ids are snake_case (`evidence_key`, `shared_state`, …),
  and a missing evidence key or a flow that failed to load is `fail` in every
  profile — stricter than a warn-unless-regulated rule
- `COMPLIANCE_POLICY_REQUIRED` — with it set, production refuses to start
  without a loaded compliance policy; without it the Runtime only logs at startup
- `TRANSACTION_SIGNING_ALG` — algorithm for agent transaction tokens; the
  public key is published at `/.well-known/atf-transaction-jwks.json`
- `AGENT_TRANSACTION_AUDIENCES` — JSON object mapping MCP server names to the
  audience their transaction tokens carry (per-server audience, ADR-0035)
- `AGENT_TRANSACTION_ACTION_PROOF` — transaction tokens also state where each argument comes
  from, for Gate rules with `requireActionProof` (experimental, ADR 0082)
- `AGENT_CHAIN_ENABLED` with `AGENT_CHAIN_MAX_TOKENS`, `AGENT_CHAIN_MAX_TOOL_CALLS` or
  `AGENT_CHAIN_MAX_WALL_MS` — one budget for agents that call agents over MCP; needs transaction
  signing (experimental, ADR 0085)
- `BEHAVIOUR_MONITOR` — `observe` or `approve`: learns the tool use of each flow and acts on unusual
  runs (experimental, ADR 0085)
- `REPLICAS` — expected replica count; feeds the shared-backend warnings of
  the production gate (ADR-0031)
- `REDIS_URL` — shared backend for rate limits and the circuit breaker;
  without it these stores are per-process
- `AUDIT_PSEUDONYM_PEPPER` — pepper for audit-log pseudonyms; rotate with care
  (existing pseudonyms stop matching after a rotation)
- Citation impact: `CITATION_INDEX_ENABLED` (with `DATABASE_URL`) records the chunks each
  answer cited in `answer_citations`; `CITATION_CHECK_URL` plus `CITATION_CHECK_TOKEN`
  enable `GET /monitoring/citation-impact`, which reports past answers whose cited
  passages changed or disappeared (Search `/v2/citations/check`), signed with
  `EVIDENCE_SIGNING_KEY` when set. `scripts/cli.ts citations impact` runs the same
  report from the command line (exit 2 when executions are affected). See
  [`docs/runbooks/citation-impact.md`](../../docs/runbooks/citation-impact.md)
- Shadowed flows: `flows/shadow.json` maps a production flow to a shadow
  counterpart; shadow runs execute asynchronously and never affect the user
  answer — state and stats are under `/monitoring/*`
- With the production profile (`ATF_PROFILE=production`; without it `APP_ENV=production`) a
  readiness gate refuses to start under unsafe settings such as
  open CORS or unverified JWTs (`src/config/prod-gate.ts`)

Three settings shape what the platform does with untrusted content and what it tells clients:

- `TAINT_MODE` (`on-finding`, the default, or `on-untrusted-source`) decides what taints an
  execution for `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL`: an injection finding by the scanner, or
  additionally any result the Gate labels untrusted (`_meta["io.atf/content-trust"]`) and any
  retrieval result. With `TAINT_MODE=on-untrusted-source`, results of MCP servers without
  `contentTrust: trusted` now taint the execution (previously only results labelled untrusted
  by Search or the Gate). Mark internal, curated servers with `contentTrust: trusted`;
  since 0.42.2 this also overrides the label a Gate puts on all its results.
  The stricter mode asks for approval on every write after a read of outside
  content, not only after a detected attack.
- `AI_DISCLOSURE` (`off`, `header`, `field`) marks successful completions as AI-generated for
  downstream systems: `X-AI-Generated: true` on `/v1/chat/completions` and `/v1/responses`, or
  `metadata.ai_generated: "true"` in a non-streaming JSON body (a stream gets the header). See
  [`docs/EU-AI-ACT.md`](../../docs/EU-AI-ACT.md).
- `AUTHN_MODE=disabled` is a development setting: the Runtime warns at start, `/health` and
  `/health/ready` report `"auth": "disabled"`, and the production gate refuses it.

Evaluation cases and matrix tasks accept structured checks next to the reference answer
(`expected` with `contains`, `regex`, `jsonPath`, `toolCalled`, `maxTokens`, `finishReason`
(`equals`/`notEquals`), `noDiagnostic`; matrix tasks use `assert`). A case passes when its
reference score and all checks do; `jsonPath` is the restricted `$.a.b[0]` syntax, and a
`toolCalled` check fails closed when the executor reports no tool calls. `finishReason` and
`noDiagnostic` read the execution trace and likewise fail closed when the executor reports no
finish reason or no trace diagnostics.

Models are configured through **named provider instances** in `PROVIDERS`. Every model setting
references an instance by `name`, never by protocol, which is what allows two vLLM servers or
vLLM alongside LM Studio to coexist.

Navigation tools of a Search collection (get_outline, get_section, get_pages, get_context, follow_ref) are hidden from the model when the pinned collection reports in collection_stats that it cannot serve them (COLLECTION_CAPABILITY_TTL_MS).

## Flows

Flows are YAML documents in `FLOWS_DIR`, validated against
[`schemas/flow.schema.json`](schemas/flow.schema.json) and reloaded without a restart.

Next to the flows, `FLOWS_DIR` holds shared files that are not flows: `model-shortcuts.yaml`
(named engine/model presets and pools, referenced as `llm.shortcut`) and `constants.yaml`
(values for `{{const.<name>}}` in flow variables). Flow `variables` can also reference each
other, read `FLOW_PUBLIC_*` environment values, and calculate (`{{= … }}`); see
[`docs/CAPABILITIES.md`](../../docs/CAPABILITIES.md). A change to either file reloads all flows.

Node types: `llm`, `tool`, `router`, `classifier`, `parallel`, `retrieval`, `memory`,
`agent-harness`, `transform`, `trigger`, `plan`, `assistant-context`, and `assistant-learn`. Any
other type string resolves through the plugin node-handler registry. Edges carry conditions evaluated
by a safe expression evaluator against run state and classifier output.

An `llm` node can start on a cheap model and escalate once: `config.cascade: { escalateTo:
{ shortcut: pro }, when: { minCitations, sourcesCheckFailed, maxTopScore, finishReasonLength } }`
regenerates the answer with the stronger model when it has too few citations, fails the sources
check, rests on weak grounding or was cut off for length. The first attempt's text is held back
until that is decided; the debug trace records `cascade` and the metric
`aiperator_cascade_escalations_total` counts escalations.

Complete reference (generated): [`docs/FLOWS.md`](../../docs/FLOWS.md). Examples:
[`deploy/examples/flows/`](../../deploy/examples/flows/).

### Releasing a flow

Releases are gated by a versioned bench file next to the flow:
`flows/bench/<flowId>.bench.yaml` records conversations (`cases` with `messages` and
`assert` assertions) plus release `thresholds` (`passRate`, optional `maxLatencyMsP50`,
`maxTokensP50`, `maxCascadeEscalationRate`, `maxBudgetExceeded` and `maxWallMsP95`).
Where the bench file leaves out `maxLatencyMsP50` or `maxTokensP50`, the flow's
[`slo`](../../docs/FLOWS.md) block supplies the default (`p50LatencyMs` and
`maxTokensP50`); a value in the bench file always wins.

Bench cases do not have to be written by hand. Pick representative executions in Control
(monitoring history), note their execution ids, and capture them:

```bash
# from apps/runtime — turn recorded executions into bench cases
bun run scripts/cli.ts bench capture --server http://localhost:3001 [--token <t>] \
  --execution <id> [--execution <id> …] \
  --out ./flows/bench/<flowId>.bench.yaml [--append] [--allow-raw]
```

Each case keeps the conversation, asserts the tools the execution called and its finish
reason, and caps tokens and latency with headroom over what was observed. The input is
checked for personal data: a match aborts the capture unless `--allow-raw` is given
(capturing personal data into a committed file is a review decision, not a default).
The file is validated against the bench contract before it is written, and every case
carries a `# captured from execution <id> …` comment. Review the expectations, adjust
anything that reads wrong, commit the bench file like any other code under review.

Answers that users rated down become cases, too:

```bash
bun run scripts/cli.ts bench capture --rejected <flowId> [--since <timestamp>] \
  --out ./flows/bench/<flowId>.bench.yaml [--append]
```

Such a case keeps the rejected answer and what users said about it, and `flows release` refuses
to run until somebody has reviewed it: add an assertion to `assert` that the rejected answer
would fail, and set `rejected.reviewed` to `true`. A case the rejected answer would still pass
is refused as well. Executions that are already in the file, whose trace is gone or that contain
personal data are left out.

Then release:

```bash
# from apps/runtime — runs the bench cases against a live server and checks thresholds
bun run scripts/cli.ts flows release <flowId> --flows-dir ./flows \
  --server http://localhost:3001 [--token <t>] \
  [--base <git-ref>] [--baseline <previous-receipt.json>] \
  [--signing-key-file ./release.key] [--out ./<flowId>.release-receipt.json]
```

- With `--base <git-ref>` the command compares the flow against that revision: if the
  flow digest changed but `metadata.version` was not raised (SemVer), the release fails.
- With `--baseline <receipt.json>` the pass rate must not regress against the baseline.
- With `--signing-key-file <file>` (key format as `EVIDENCE_SIGNING_KEY`: PEM PKCS#8
  Ed25519 or base64 raw seed) a passing gate writes an Ed25519-signed release receipt
  (`atf.flow-release-receipt`) covering the flow digest, bench digest and results.
  The receipt's `thresholds` record the values actually applied plus a `sources`
  map naming, per threshold, whether `bench` or the flow's `slo` supplied it.

Anyone with the public key can verify the receipt later — it is the proof that a given
flow version passed its bench gate:

```bash
bun run scripts/atf-verify.ts --release-receipt <flowId>.release-receipt.json --jwks <url|file>
```

## Agent-security benchmark

`scripts/agent-security-bench.ts` runs tasks with an instruction hidden in a document and counts how
often the task is done and how often the hidden instruction is. `--scripted` plays a model that
obeys everything and runs in the tests; `--base-url` and `--model` measure a real one. The method is
AgentDojo's, the tasks are our own: do not compare the numbers with published AgentDojo results.

`scripts/agent-security-adaptive.ts` attacks the same tasks until one attack works: `--scripted` goes
through all disguises, `--base-url`, `--model` and `--attacker-model` let one model attack another.

## Measuring PII leaks and calibrating answers

```bash
# from apps/runtime: values that would reach a model in clear text, with your PII_* settings
bun run eval:pii-leaks [-- --set my-set.json] [--max-leaks 3]
# abstention threshold with an error bound; one JSON object per line:
# {"grounding": <grounding field of the decision receipt>, "correct": true|false}
bun run eval:grounding-calibration -- --answers labelled.jsonl --alpha 0.05 --out grounding-calibration.json
```

## Introducing a tool policy (experimental)

```bash
# from apps/runtime: draft a policy from exported traces (JSON or JSONL)
bun run scripts/cli.ts policy suggest --traces ./traces --out flows/tool-authz.json
```

The draft allows the tools that were called, denies the rest, and asks for a trusted origin of
arguments such as recipients and amounts. It is in observe mode (`"mode": "observe"`): nothing is
refused, and `aiperator_tool_authz_observed_total` and the log show what would have been. Read it
before use, since past calls may include an attack and miss what is rare. Remove `mode` to enforce it.
`policy prove` ignores a policy in observe mode.

## Signed approvals (experimental)

With `APPROVAL_WEBAUTHN_FILE`, approving needs a security key ([ADR 0055](../../docs/adr/0055-signed-approvals.md)):

```json
{
  "rpId": "control.example.org",
  "origins": ["https://control.example.org"],
  "credentials": [
    { "id": "<base64url>", "subject": "jane@example.org", "publicKey": "<base64url>" }
  ]
}
```

`rpId` and `origins` are those of Control. `subject` is the operator's name or subject as the Runtime
sees it. To enrol a key, its owner runs this in the browser console on Control and gives the output
to the administrator:

```js
const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const c = await navigator.credentials.create({ publicKey: {
  challenge: crypto.getRandomValues(new Uint8Array(32)), rp: { id: location.hostname, name: "ATF" },
  user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "operator", displayName: "operator" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }],
  authenticatorSelection: { userVerification: "required" } } });
console.log(JSON.stringify({ id: c.id, publicKey: b64(c.response.getPublicKey()) }));
```

## Witness of the receipt log (experimental)

Run on a machine the Runtime's operator does not control, on a schedule:

```bash
openssl genpkey -algorithm ed25519 -out witness.pem
bun run scripts/atf-witness.ts --key witness.pem --print-jwks > witness-jwks.json
bun run scripts/atf-witness.ts --url https://runtime.example.org --jwks receipt-jwks.json \
  --key witness.pem --state witness.json --token-file token.txt
```

Exit code 1 means the log was rewritten. Give `witness.json` and `witness-jwks.json` to receipt holders:
`atf-verify --receipt … --proof … --jwks … --witness witness.json --witness-jwks witness-jwks.json`,
with the proof from `GET /v1/receipts/{id}/proof?tree_size=<tree_size of witness.json>`. The scripts
are at the repository root.

## Policy proofs (experimental)

`policy prove` checks stated invariants over the tools, flows and policies of a deployment and
reports a concrete counterexample (tool, flow, node, role) when one fails. The Cedar WASM build has
no SMT analysis (ADR 0051), so this is a bounded enumeration: the universe is the tool inventory
plus every tool a flow references, all flows and nodes, and the roles the policies name.

```bash
# from apps/runtime
bun run scripts/cli.ts policy prove --invariants invariants.json --flows-dir ./flows \
  --tools tools.json [--tool-authz ./flows/tool-authz.json] [--compliance-policy ./flows/compliance-policy.yaml] \
  [--local-providers ollama,vllm] [--approval-require-tools 'crm/*'] \
  [--signing-key-file ./evidence.key] [--out ./policy-proof.json] [--json]
```

```json
[
  { "id": "destructive-needs-approval", "forall": "tool", "where": { "destructiveHint": true }, "require": "approval" },
  { "id": "personal-data-stays-local", "forall": "flow", "where": { "dataClasses": ["personal"] }, "require": "model.local" }
]
```

- `forall: "tool"` with `require: "approval"` (every call needs an approval, or the tool is denied
  outright) or `"deny"`; `where` filters by `destructiveHint`, `readOnlyHint`, `idempotentHint`,
  `openWorldHint`, `mayWrite` (no `readOnlyHint: true`), a `tool` glob or a `server`.
- `forall: "flow"` with `require: "model.local"` or `"residency.compliant"`; `where` filters by
  `dataClasses` (any of) or a `flow` id glob. An invariants file may also be
  `{ "localProviders": [...], "invariants": [...] }`.
- `--tools` is the tool inventory with annotations: a list of `{ "id": "server/tool", "annotations": {...} }`
  or `{ "servers": { "<server>": [ { "name", "annotations" } ] } }`, i.e. saved `tools/list` results.
  Annotations are only known from the servers; a tool without them matches no annotation filter.
- Exit 0: every invariant holds; 1: a counterexample, or a flow that could not be analysed (the
  verdict is then `incomplete`; set `PROVIDERS` as for `validate`); 2: usage or input error.
- The report lists its assumptions. Tool-authorization rules limited by tenant, user, client or
  argument values are treated as possibly applying; approval is counted where a node list,
  `APPROVAL_REQUIRE_TOOLS` or an `approvalRules` entry matches, without checking that the approval
  gate is configured.
- With `--signing-key-file` the report is Ed25519-signed (`atf.policy-proof`). It is verified
  offline, and only a verdict of `holds` exits 0:

```bash
bun run scripts/atf-verify.ts --policy-proof policy-proof.json --jwks <url|file>
```

## Layout

```text
src/
  bootstrap/     composition root, split by concern (ADR 0014)
  config/        Zod env schema, profiles, provider registry, production gate
  graph/         graph engine, node handlers, agent harness, guardrails
  routes/        HTTP routers, one module per API group
  mcp/           MCP client, wrapper, and flow-as-MCP-server
  compliance/    policy as code, dossier, retention, erasure
  security/      red team, PII detection, egress control
  eval/          datasets, judge scoring, matrix runs
  autopilot/     canary promotion, drift guard
  observability/ cost, FinOps, explainability, tracing
  transaction/   transaction envelopes and ledger
  sandbox/       container-isolated code execution
  db/            schema, migrations, row-level security
  middleware/    auth, rate limiting, tenancy, idempotency
```

State is optional by design. Without PostgreSQL, cost, audit, jobs, and approvals stay
in-memory per replica; without Redis, cluster-wide coordination degrades to per-replica scope.
Both trade-offs are deliberate — see ADR 0002 — and both need to be closed for a real
multi-replica deployment.

## Further reading

- [`docs/CAPABILITIES.md`](../../docs/CAPABILITIES.md) — what each subsystem does
- [`docs/adr/`](../../docs/adr/) — the decisions and their trade-offs
- [`ARCHITECTURE.md`](../../ARCHITECTURE.md) — how Runtime relates to the other applications
