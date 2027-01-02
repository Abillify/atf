# Changelog

Notable changes to ATF are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

Three things version independently of this file, because they are contracts rather than
releases:

- **Contract packages** under `packages/` carry their own versions. A breaking change to a
  cross-service message is a major bump there, and `integration/system` fails in CI when a
  change breaks the combined lifecycle.
- **Flows** declare `metadata.version` in their own YAML. That version appears as
  `flow_version` in the execution debug trace, which is how a deployed flow revision is
  verified after a rollout.
- **Node and tool schemas** are validated on load, so an incompatible flow fails at load
  time rather than mid-execution.

## [Unreleased]

### Added

- **Gate example: Taiga as an MCP server**
  ([`deploy/examples/gate/taiga-mcp/`](deploy/examples/gate/taiga-mcp/README.md)). It creates and
  updates tasks and sets story points in the name of the calling user, without a service
  credential. It also shows how a product-specific backend stays outside the Gate: one file
  without dependencies, called through an `mcp` tool with `tokenExchange`.

### Removed

- **Breaking** (Gate): the tool type `taigaApi`, deprecated since 0.48. A Gate that still has such
  a tool stops at startup and names it. The example above replaces it, with the same operations,
  error codes and result fields; steps in
  [UPGRADE.md](docs/UPGRADE.md#upgrading-from-049-to-050-the-gate-tool-type-taigaapi-is-removed). The `http` tool
  named as an alternative in the deprecation notice cannot carry the caller's token and is not one.

### Fixed

- **Outpost: Outline pages with invisible control characters.** A single one, such as the
  vertical tab that comes along when text is pasted from Word, made Extract refuse the whole
  page. They are now removed before the upload. Affected pages follow with the next run; pages
  already synced are not sent again.

## [0.49.1] - 2027-01-01

### Compatible with

This release runs beside ATF services on `0.49.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Added

- **Outpost: Outline webhooks (preview).** With `webhook: true` on an `outline` source the
  daemon registers a webhook in the wiki, checks it at start and every hour, and starts the
  sync seconds after a change to a page, a permission or a group. Needs `webhooks.publicUrl`
  and the API token of an Outline administrator; the interval sync stays as the safety net.

### Fixed

- **Extract: `POST /v1/ingest` answers before clients give up.** The route waited for its
  job as long as `SEARCH_TIMEOUT_MS` allowed. Above 300 s, Node clients such as the Outpost
  dropped the connection while the job was still queued, sent the document again and queued
  a second job. The wait now ends after 240 s at the latest with `202` and the job id.

## [0.49.0] - 2027-01-01

### Compatible with

This release runs beside ATF services on `0.49.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Added

- **Extract: Markdown as a source format.** `.md`, `.markdown` and `text/markdown` are read
  natively on the job path, without rendering and without a vision call: headings, lists,
  tables and code become typed blocks, the file's own heading levels build the outline and
  the section paths, and sections get summaries even without `SUMMARY_URL`. Markdown
  attachments of an e-mail, until now only listed by name, are ingested as documents.
- **Outpost: duplicate detection per source.** `dedup: auto | exact | off` on a source
  replaces the fixed `auto`, which stays the default.
- **Outpost: title, tags, metadata and version per document.** A source adapter can supply
  them with each item; they are combined with the source's configured tags and metadata, and
  a change is sent to Extract even when the content is the same. For such documents a
  changed link counts as well. The existing adapters
  supply none, so their uploads are unchanged and no sync state is invalidated.
- **Outpost: Outline wiki as a source (preview).** The `outline` source syncs the published
  pages of an Outline wiki as Markdown, with title, breadcrumb, revision and a link back to the
  page. Groups of private collections become the access list; a private collection without a
  mapped group is never uploaded, and earlier copies are removed. Files linked from pages are
  synced as documents, and `embedImages` sends the pages' images along.
- **Extract: images embedded in Markdown.** Images a Markdown file carries as `data:`
  addresses become figures: stored as assets, described by the vision model and searchable by
  what they show and the text in them. Only these files make a vision call, one per image; an
  edited document takes over the descriptions of its unchanged images.

### Deprecated

- **Gate**: the tool type `taigaApi` stays in 0.49; its removal moves from 0.49 to 0.50. The
  out-of-tree example that replaces it ships with the removal. See
  [DEPRECATIONS.md](docs/DEPRECATIONS.md).

### Fixed

- **Search: nested and equally named sections.** A section unit was identified by its title
  alone. Chunks in a subsection therefore pointed at a parent that did not exist,
  `get_outline` reported every section at depth 1, `get_section` with a subsection's id
  returned its summary without its text, and sections with the same title overwrote each
  other. Section units now carry the full heading path; equally named sections under the
  same parent share one unit with all their summaries. It takes effect when a document is
  next ingested.

## [0.48.0] - 2027-01-01

### Compatible with

This release runs beside ATF services on `0.48.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Added

- **Document version in search hits**: `POST /v2/search` and the MCP `search` tool in v2 mode
  return `version` (string: label, else date) and `version_info` (`{ label?, date?, source }`)
  when the hit's revision has a stored version. Existing documents are covered without a
  re-ingest. Hits without a revision fall back to a `version` or `document_version` metadata
  string. `POST /search` and MCP calls without v2 parameters are unchanged.
- **Document version in evidence packs**: `verified_evidence_pack` adds the optional
  `provenance.documentVersion` (`{ label?, date?, source }`) when the item's revision has a
  stored version. It is not hashed: `snapshotHash`, `evidenceId`, `evidencePackHash` and schema
  `v2` are unchanged. The optional pack signature covers it.
- **Current revision of a document**: `GET /v2/documents/{ref}` returns the revision search
  serves (`revisionId`, `status`, stored `version`), so a caller can check after an upload which
  version is live. Read scope and the document's row ACL apply; an unreadable document answers
  404 like a missing one. The revision routes and `GET /v2/documents/{ref}/sources` now answer
  400 instead of 500 for a reference with malformed percent-encoding.
- **Confirm unchanged documents**: `POST /v2/documents/{ref}/revisions/{rev}/confirm` records that
  the current revision is also valid for a newer version, without a new revision. The caller sends
  `{ contentFingerprint, version }`; the fingerprint must match the one stored from
  `document.begin.metadata.content_fingerprint`. `GET /v2/documents/{ref}` also returns
  `commitPending`, `confirmedVersion` and `contentFingerprint`. Later commits are ordered against the
  confirmed version. Needs write scope and read access to the document. No migration.
- **Confirmed version in search hits**: `POST /v2/search` and the MCP `search` tool in v2 mode return
  `confirmed_version` (string: label, else date) when the hit's revision was confirmed for a later
  version. `version` keeps naming the upload. `POST /search` and MCP calls without v2 parameters are
  unchanged.
- **Knowledge view backend** (ADR 0037): Runtime serves `GET /monitoring/knowledge/collections`,
  `/documents`, `/summaries`, `/stats`, `/jobs` and `/jobs/:id`, a read-only proxy to Search
  and Extract metadata under the new operator permission `knowledge:read` (operator and admin).
  Each read targets one tenant, forwards only documented query parameters, calls the service
  with an `operator-read` transaction token for its audience and is audited as
  `knowledge.read`. Configure `KNOWLEDGE_SEARCH_URL` and `KNOWLEDGE_EXTRACT_URL` (audiences
  `KNOWLEDGE_SEARCH_AUDIENCE`, `KNOWLEDGE_EXTRACT_AUDIENCE`) in the Runtime and opt in with
  `OPERATOR_READ_ENABLED=true` plus `TRANSACTION_JWKS_URI` in Search and Extract; Extract also
  gains `TRANSACTION_ISSUER`, `TRANSACTION_AUDIENCE`, `TRANSACTION_MAX_TTL_SECONDS` (default
  300), `TRANSACTION_CLOCK_TOLERANCE_SECONDS` and `TRANSACTION_REQUIRE_BINDING`. Without the
  opt-in both services refuse such tokens on every route. The collection list shows only
  collections with documents of the tenant; when Search cannot count them it flags the list
  `countsUnavailable` and logs the failure, and the Runtime answers 502. The deployment manifest
  switch `knowledgeView.enabled` (default `false`) renders these variables with matching issuer
  and audiences and the two service hosts in `EGRESS_ALLOW_PRIVATE_HOSTS`; `atf init` writes it
  disabled, and Search and Extract get `OPERATOR_READ_ENABLED=false` explicitly. See
  [DEPLOYMENT.md](DEPLOYMENT.md#knowledge-view-in-control).
- **Knowledge base page in Control** (ADR 0037): `/knowledge` in the Connections area shows one
  tenant's collections, the documents, folders and summaries of a selected collection,
  extraction jobs with a job's progress, and recent ingest and search statistics, all read
  through `GET /monitoring/knowledge/*`. A tenant field serves operators whose identity carries
  no tenant; an unconfigured Runtime shows a "not configured" state. Metadata only, no write
  actions. The page and its navigation entry require the operator role; a viewer sees a
  notice instead.
- **Verifiable answers** (`@atf/answer-seal`, preview): the browser checks a Decision_Receipt
  itself — COSE_Sign1 signature against the receipt JWKS, the shown answer text against the
  signed `response_hash` — and shows the signed sources, pseudonymised values, approvals and
  grounding. Control's receipt panel shows the seal after **Verify**; any chat frontend can
  embed `<atf-answer-seal>` (about 17 KB, CSP-safe). See [ANSWER-SEAL.md](docs/ANSWER-SEAL.md).
- **`atf init`** (`bun run atf-init`): guided first installation. Writes a deployment manifest
  with file-referenced secrets, generated Ed25519 signing keys, session secrets, peppers and
  database URLs (`0600`), the role passwords for the least-privilege database roles, rendered
  env files (Runtime, Search, Extract, Control), Helm values and/or Compose environment blocks,
  and a `NEXT-STEPS.md`, then runs `atf-doctor --manifest`. The generated production
  configuration passes `atf-doctor` with no fatal finding. See
  [DEPLOYMENT.md](DEPLOYMENT.md#first-installation-with-atf-init).
- **Runtime**: media links (`/v1/media/:id`, used by `show_figure` and image tools) are shared
  between replicas when `DATABASE_URL` is set: a write-through store keeps the local copy and
  writes `media_objects` (migration 67); the route falls back to the table for links minted on
  another replica, and expired rows are swept every 15 minutes. Scheduled red teaming
  (`RED_TEAM_SCHEDULE_FLOWS`) claims each interval through an atomic lease in
  `scheduler_leases` (migration 68), so it runs once per interval across the cluster. The
  readiness warnings for both now apply only without `DATABASE_URL`.
- **Search**: `FTS_COMPOUND_SPLIT=index` splits long German compounds at ingest as well as at
  query time. The parts of each compound in a newly written chunk (v1 and v2 ingest) are added
  to its `ts_search` as lexemes, so a query for a part finds the compound; `query` keeps the
  query-side-only behaviour.
- **Docs**: [OPERATIONS-TCO.md](docs/OPERATIONS-TCO.md) sizes the reranker for German corpora;
  the documentation index lists `COMPATIBILITY.md` and three runbooks that were unlinked;
  the README names all fourteen packages.

### Changed

- **Support policy**: before 1.0 every minor release is supported for 90 days from its
  release date (was: the two most recent minors). Security fixes ship in the latest minor and,
  for an older minor inside its window, as patch releases from `release/X.Y`
  ([SECURITY.md](SECURITY.md), [ADR 0062 amendment](docs/adr/0062-support-period-and-vulnerability-handling.md)).
  `release/0.46` and `release/0.47` exist.
- **Control**: with `ATF_PROFILE=production` the session mode defaults to `bff` (token held
  server-side in an encrypted HttpOnly cookie); `CONTROL_SESSION_MODE=token` is the explicit
  opt-in for the browser-held token. Pinned Studio runs, which hold prompts and answers, are
  kept in sessionStorage instead of localStorage, and pins left by older versions are removed.
- **Runtime**: an incomplete authentication configuration now aborts startup in every
  profile, not only in production: `AUTHN_MODE=oidc` without `OIDC_ISSUER`, and
  `JWT_JWKS_URL` without both `JWT_ISSUER` and `JWT_AUDIENCE`. Both used to start a service
  that answered every credential with 401 (explicit modes) or ignored the JWKS URL. See
  [UPGRADE.md](docs/UPGRADE.md#047-048-secure-defaults-outside-production).
- **Extract** (console): the operator console at `/` is served in English (`<html lang="en">`)
  instead of German: tabs, labels, hints, status and error messages. The tabs are now
  *Convert*, *Simple ingest*, *Advanced ingest*, *Jobs* and *Health*. Element ids, routes and
  request headers are unchanged. The login page shown with `MONITOR_TOKEN` or SSO is English
  too (*Sign in*, *Sign in with SSO*, *Invalid token*).
- **Control**: the ⌘K button in the header is named by its visible text (*Search…*) instead
  of "Command palette", which it keeps as tooltip (WCAG 2.5.3 label in name).

### Deprecated

- **Gate**: the tool type `taigaApi` is product-specific and leaves the Gate core in 0.49.
  A configured `taigaApi` tool logs a deprecation warning at startup. See
  [DEPRECATIONS.md](docs/DEPRECATIONS.md).

### Security

- **Outpost desktop**: `zbus` 5.19.3 for RUSTSEC-2026-0752, a deadlock that could stop a D-Bus
  service from answering calls.
- **Runtime/Gate/Search**: `ws` 8.23.4 (root override) for CVE-2026-162250, CVE-2026-162251,
  CVE-2026-162252 and CVE-2026-162253. A WebSocket peer could crash the process, block its
  event loop or exhaust its memory. `ws` arrives transitively through `mqtt` and `langsmith`.
- **Search, Extract**: every response carries `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy` and a
  CSP with `frame-ancestors 'none'`. The Extract upload UI and the Search test page run under a
  per-response nonce CSP (`script-src 'nonce-…'`); the Search test page no longer uses inline
  event handlers. The helpers live in `@atf/security-kit` (`baseSecurityHeaders`,
  `htmlPageSecurityHeaders`, `applyScriptNonce`).

### Fixed

- **Outpost desktop**: the keychain bridge treats keyring 4's "No matching credential found"
  as a missing key, so reading or deleting a key that does not exist succeeds with no value
  instead of failing. The OAuth loopback decodes percent-encoded UTF-8 (`%C3%A4` → `ä`) in
  the redirect query and no longer panics on a `%` followed by a multi-byte character.
- **Deployment manifest**: `keys.transaction` rendered the removed HS256 settings
  (`AGENT_TRANSACTION_SECRET`, `MCPGATE_TRANSACTION_HS256_SECRET`), which a 0.38+ Runtime
  refuses. It now renders `TRANSACTION_SIGNING_KEY` (Ed25519 PKCS8) for the Runtime and
  `MCPGATE_TRANSACTION_JWKS_URI` pointing at the Runtime's transaction JWKS for each Gate.
- **Gate**: database tool templates escape every `?` the compiler does not emit itself, so a
  question mark in a string literal, a comment, a quoted identifier, a dollar-quoted body
  (`$$…$$`, `$tag$…$tag$`), an `E'…'` literal or the PostgreSQL JSONB operators `?`, `?|`
  and `?&` no longer shifts or breaks the bindings. Bind tokens inside dollar-quoted
  bodies and `E'…'` literals are left untouched, like in ordinary string literals.
  A question mark written as `\?` keeps working.
- **Search and Extract**: with `TRUST_PROXY=true` the DPoP check compares the proof with the
  forwarded scheme and host, so DPoP-bound transaction tokens work behind a TLS-terminating proxy.
- **Runtime**: edge and `when` conditions accept the documented deep paths
  `node.<id>.classification.<field>` and `turn[<n>].<id>.classification.<field>`. The
  validator rejected every path deeper than two segments ("Unexpected token ".""), and a
  missing intermediate value aborted the whole expression. A hyphenated node id is reached
  with a string index, `node['my-node'].classification.<field>`; the dot form
  `node.my-node` is rejected with that hint instead of being read as a subtraction.

## [0.47.4] - 2026-12-29

### Added

- **Docs**: [BENCHMARKS.md](docs/BENCHMARKS.md) has numbers for NemoChonk-Nano-95B-A7B: whole answers,
  extraction and hidden instructions, with Qwen4-35B-A3B measured again on the same version.

### Changed

- Updated npm dependencies, Bun container images and the Search bundle budget.
- Fixed supply-chain license-text matching and made the generated Linux inventory reproducible.
- Ordered CSS selectors by specificity to satisfy the updated Biome lint rules.

## [0.47.3] - 2026-12-27

### Compatible with

This release runs beside ATF services on `0.47.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Fixed

- **Runtime**: when a model writes a tool call as text in a round that offers no tools, the retry now receives the tool
  history as plain text. Before, every retry replayed the same native exchange, a local model could repeat the text call
  on every attempt, and the node then fell back to the next model and ran its tools again.
- **Runtime**: an assistant message with tool calls and `content: null` (or no `content`) no longer fails the turn with an
  internal error text. OpenAI clients send this form, and `/v1/messages` produces it for turns that only call tools.

## [0.47.2] - 2026-12-26

### Compatible with

This release runs beside ATF services on `0.47.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Added

- **Search**: `HYDE_TIME_BUDGET_MS` bounds how long a search waits for its HyDE expansion. Past the budget the query text
  is embedded instead and the MCP `search` answer reports `hyde.fallbackReason: "budget-exceeded"`. The expansion still
  finishes in the background and fills the cache. Unset keeps the previous behaviour.

### Fixed

- **Runtime**: an answer no longer waits for memory auto-capture (`MEMORY_AUTO_CAPTURE`). Extracting facts is a model
  call of its own; it held back every non-streaming response and kept every stream open until it was done. It now runs
  after the answer, and a graceful shutdown waits up to 5 s for running captures.
- **Search**: a lookup that the caller repeats after a timeout no longer fails at once with `INVOCATION_IN_FLIGHT`. The
  repeat waits for the attempt that is still running and returns its result; after a failed attempt it runs again.
  Mutating tools still answer with the conflict.

## [0.47.1] - 2026-12-26

### Compatible with

This release runs beside ATF services on `0.47.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Fixed

- **Runtime**: a turn that called a server tool and then a tool the client executes no longer fails with
  `AI_MissingToolResultsError`. The runtime took the missing text for a missing answer, sent the client the same call
  again and repeated this on every model candidate. The client call now ends the turn, and a retry no longer replays
  calls that have no result.

## [0.47.0] - 2026-12-26

### Compatible with

This release runs beside ATF services on `0.47.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Added

- **Runtime**: three fields in `informationFlow` of the compliance policy tell the static information-flow proof what
  the runtime cannot see (ADR 0077 §9). `toolAnnotations` describes tools of servers that are called with the caller's
  token; until now each of them counted as an outflow. `externalApprovals` names tools whose own server asks for
  approval. `userMemory` lists the data classes a flow may store in the memory of its user. Without these fields
  nothing changes.
- **Runtime**: a tool that `toolAnnotations` declares read-only is compared with what its server reports on each call.
  A mismatch is refused under `enforce` and logged under `warn`.

### Changed

- **Runtime**: a proof that relies on `userMemory` carries the new release kind `user-memory`. `atf-verify` up to 0.46.1
  rejects such a proof as malformed; verify it with this release.

### Fixed

- **Runtime**: a compliance policy with `extends` lost its `informationFlow` section, so `enforcement: enforce` had no
  effect. The section is now inherited; a child that has its own replaces it as a whole.

## [0.46.1] - 2026-12-26

### Compatible with

This release runs beside ATF services on `0.46.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Changed

- **Docs**: [STABILITY.md](docs/STABILITY.md) decides what 1.0.0 covers. Of the 52 experimental features, seven are
  planned as stable, each with the point that is still open; the other 45 ship as preview and may change in a
  minor release. The model cascade, the LLM query decomposition and the SharePoint source of the Outpost are no
  longer candidates for removal.
- **Docs**: a feature becomes stable after at least eight weeks in production and two minor releases; until now two
  minor releases were enough. Experimental features are reviewed once a year instead of being removed after four
  minor releases without use.
- **Docs**: [BENCHMARKS.md](docs/BENCHMARKS.md) has numbers for the PII vault in tool results and retrieved text
  (`eval:pii-leaks --context`) and for delegations blocked by the taint gate (`eval:harness-taint`).

### Fixed

- **Runtime**: with `PII_VAULT_SCOPE=messages+context`, the PII vault checks short fields of a tool result too. A
  name of up to four characters in a field of its own ("Kern", "Ute") reached the model in clear text. Codes of up
  to three capitals, such as `EUR`, are still left alone.
- **Runtime**: a date followed by a time, or a range of two dates, is no longer taken for a phone number by the PII
  vault, the output guardrail and the tool egress check.

## [0.46.0] - 2026-12-25

### Compatible with

This release runs beside ATF services on `0.46.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Added

- **Control**: a test case can check what an agent does, not only what it answers: a tool is or is not called,
  the answer contains a text or matches a pattern, a run stays below a duration, cost or token limit.
- **Control**: the evaluation of an agent shows the last evaluations and names the cases that got worse or were
  fixed since the previous one. The comparison shows the share of passed test cases.
- **Control**: a user rating can be turned into a test case; the question of the rated run is filled in.
- **Runtime**: `POST /eval/cases` accepts `assert`, the structured checks of matrix tasks; `expected` is then
  optional (migration 66 adds `eval_cases.assertions`). `GET /admin/eval/runs?name=` returns the runs of one flow
  or dataset. `GET /monitoring/agents` returns the last evaluation of each agent's flow as `evaluation`.

### Changed

- **Control**: the eval page and the evaluation of an agent use the same cases and the same form. Comparing flows
  starts from the saved cases; JSON remains available. A comparison ranks the flows.

### Fixed

- **Runtime**: the author of a saved evaluation case is the verified identity. Cases saved in Studio were entered
  under the name `operator`, so an erasure request did not find them.
- **Control**: the actions in the execution history stay visible on narrow screens, wide dialogs get their width,
  and the compliance page explains a missing answer instead of showing the browser's message.

## [0.45.0] - 2026-12-25

### Compatible with

This release runs beside ATF services on `0.45.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Security

- **Runtime**: `PLUGINS_SANDBOX=true` did not isolate plugins. The Runtime imported each plugin in its
  own process to find the node types, so code at the top level of a plugin could read the environment
  variables and secrets of the Runtime. When the sandbox did not start, the whole plugin ran there. That
  was always so in images built from `dist`, which lacked the worker; the published images run the source
  and do contain it. Plugins now run only in the worker; one that cannot be loaded there is skipped
  with an error. Check the startup log after the upgrade: a plugin that exports `register()` does not
  work in the sandbox and is no longer loaded. Advisory
  [atf-2026-0008](security/advisories/atf-2026-0008.json), CVSS 7.9 (high).

### Added

- **Control**: agents can be evaluated from their page: run the saved test cases of the flow, add a case,
  start the red-team attacks. A comparison shows error rate, duration, tokens and cost of all agents side
  by side.
- **Runtime**: `GET /monitoring/agents` also checks the last red-team run and the user feedback of a flow.
  `POST /admin/eval/matrix-runs` accepts `record: true` and then adds the results to the evaluation
  history. Until now, matrix runs did not count as an evaluation of the agent.
- **Runtime** (database): migration 65 adds `eval_cases`. Saved evaluation cases survive a restart and are
  shared by all replicas; without `DATABASE_URL` they stay in memory. A DSAR erasure deletes the cases of
  the person who saved them.
- **Control**: the overview starts with what needs attention. Traces offer the recent runs to pick from.

### Changed

- **Control**: pages that answered the same question are tabs of one page. Flow health and models are
  under Flows, agent behaviour under Agents, shadow and A/B experiments under Rollouts, the autopilot
  under Optimizer, services under MCP. The old addresses redirect, and the command palette finds every tab.

### Fixed

- **Control**: lists that could not be loaded, such as the approvals inbox, no longer claim to be empty.
- **Control**: the text on red buttons and error messages has enough contrast.

## [0.44.0] - 2026-12-25

### Compatible with

This release runs beside ATF services on `0.44.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Added

- **Runtime**: `GET /monitoring/agents` lists every agent of the loaded flows with its limits, tools,
  recent runs and an assessment by fixed rules. `GET /admin/agent-sessions` shows the sessions of
  external agents across owners, `DELETE /admin/agent-sessions/{id}` ends one.
- **Control**: pages for the agent assessment, agent sessions, agent behaviour, failure causes and the
  audit log (filter, chain verification, export). MCP servers can be reconnected, the OSCAL documents
  downloaded. The overview shows agents and failed runs.
- **Control**: a release check per flow (passport, draft compatibility, simulation of a draft), a page
  for user feedback, and A/B experiments beside the canaries. Attacks can be added to the red-team
  library and the remote ones reloaded, tenant usage exported for billing, failed erasures retried, and
  receipts downloaded as SCITT, NOA or ACTA.

### Changed

- **Control**: the sidebar lists 11 areas instead of 29 pages; the pages of an area are tabs above the
  page. All addresses stay the same. Theme, density, language, role and sign-out are in one settings
  menu, and ⌘K also finds flows and these settings. The governance score moved from Security to
  Governance posture. Tabs of Cost, Eval and Assistants can be linked to with `?tab=`.

### Fixed

- **Control**: tabs can be operated with the arrow keys; the details of an assistant open when sign-in
  is disabled; links have enough contrast in the dark theme;
  the compliance page reports an unreachable runtime and shows which stores an incomplete erasure missed.

## [0.43.1] - 2026-12-24

### Compatible with

This release runs beside ATF services on `0.43.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Fixed

- **Extract**: `DELETE /v2/documents/{reference}` and `POST /v1/erasure` also remove the jobs, page
  checkpoints, upload sessions and source files of a document that was uploaded without a leading
  slash. Search stores `plan.pdf` as `/plan.pdf` and the job takes that name over, but Extract
  compared the names literally: the document was deleted in Search while its content stayed in
  Extract. References that differ only in Unicode composition were affected too. To clean up after
  earlier deletes, send `POST /v1/erasure` with `scope: "reference"` and the affected references.
- **Search**: without `X-Collection`, `/search`, `/v2/search`, `/v2/retrieve`, `/delete`, `/ingest`,
  `/ingest-batch` and `/ingest-stream` work on `DEFAULT_COLLECTION`, and `/ingest-file` passes it to
  Extract. They always used `documents`, while the access check tested `DEFAULT_COLLECTION`: the
  request was checked against one collection and carried out on another. Installations that leave
  `DEFAULT_COLLECTION` unset see no change. If you set it and REST clients omit the header, their
  earlier documents are in `documents`.

## [0.43.0] - 2026-12-24

### Compatible with

This release runs beside ATF services on `0.43.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)), so upgrade all services
of an installation together. Contract wire versions and the per-pair verdicts are in
[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md). Before upgrading, read the
[0.43 upgrade notes](docs/UPGRADE.md#upgrading-to-043-the-deprecated-options-are-removed) and run `atf-doctor`.

### Removed

- **Breaking** (all services): every option on the deprecation list is gone, earlier than the 1.0.0
  announced for it. A service that still finds one of these settings stops at startup and names the
  replacement; `atf-doctor` of this release reports it before the upgrade. Steps in
  [UPGRADE.md](docs/UPGRADE.md#upgrading-to-043-the-deprecated-options-are-removed).
  - Runtime: `PROFILE`, `TRANSACTION_SIGNING_ALG=HS256`, transaction tokens signed with
    `AGENT_TRANSACTION_SECRET`, the pre-1.0 spelling of the `X-Tenant-Id` header, and the implicit
    default of `ragProfiles.authoritativeTagField`.
  - Search: `API_SERVICE_TENANT_ID` and `API_OIDC_DEFAULT_TENANT_ID`. With tenant isolation and a
    static token, `DEFAULT_TENANT_ID` is now the required variable.
  - Gate: `AUTHORIZATION_ENABLED`, `TENANT_ISOLATION_DEFAULT_TENANT_ID`, `allowAnyIssuer`,
    `allowAnyAudience`, `server.forwardBearerToken`, and approval tokens signed with
    `MCPGATE_APPROVAL_SECRET`.

### Changed

- **Gate**: without `MCPGATE_APPROVAL_SIGNING_KEY`, a Gate outside production signs approval tokens
  with a key it generates at startup. Production still requires a configured key.

### Added

- **Search**: with `CONVERTER_TOKEN_URL` Search requests a short-lived token for the tenant of each file
  upload and zoom render at Extract (client credentials, then RFC 8693 token exchange) instead of
  sending the static `CONVERTER_TOKEN`. Extract already does this towards Search. The shared client is
  now part of `@atf/security-kit` 1.5.0.

### Fixed

- **Search**: the v2 revision routes, `PUT /v2/assets/{assetId}`, `POST /v2/sources/identify` and
  `POST /ingest-file` accept a collection that does not exist yet. The batch worker creates it with
  the first staged batch, but the access check answered 404 `COLLECTION_NOT_FOUND` before, so ATF
  Extract could only fill collections made through v1.
  The first document of a new collection now also counts for duplicate detection.

## [0.42.3] - 2026-12-24

### Compatible with

This release runs beside ATF services on `0.42.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Added

- **Runtime** (PII vault, `PII_VAULT_SCOPE=messages+context`, ADR 0036): a short name in a question is
  linked to the full name in a tool result. The model is told which placeholders may be the same
  person and to ask when several match; it never sees a part of a name.
- **Extract**: the README describes how to set up tokens per tenant (`SEARCH_TOKEN_URL`) with authentik,
  and a refused token request now names the OAuth error code.

### Fixed

- **Runtime**: rate limits work without Redis. The Postgres counter behind them failed on every call, so
  all requests were rejected with 503, or passed unlimited with `RATE_LIMIT_FAIL_MODE=open`.
- **Runtime**: several replicas that start at the same time against an empty database no longer
  collide while they create tables. One could exit, or use the slower JSONB vector store for good.
- **Runtime**: expired rows of the Postgres key-value and counter store are deleted instead of only
  being ignored.

## [0.42.2] - 2026-12-24

### Compatible with

This release runs beside ATF services on `0.42.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Changed

- **Runtime** (`TAINT_MODE=on-untrusted-source`, the production default): `contentTrust: trusted` on an
  MCP server now also works for a Gate. Until now the label the Gate puts on every result won, so each
  write after any read asked for approval. Check servers that already carry the mark: their results no
  longer taint a run. A Search label inside the payload and findings of the injection scan still do.
  The same rule applies to argument policies ([ADR 0047](docs/adr/0047-value-level-provenance-and-argument-policies.md)).

### Fixed

- **Runtime**: the approval request no longer speaks of a "suspected prompt injection" when the run
  has only read content that does not count as trusted. It names the reason and the sources, and says
  that no attack was detected.
- **Runtime**: one question instead of two when the taint rule or an argument policy asked and the MCP
  server then asks for approval of the same call (`APPROVAL_RELAY_LOCAL_DECISION`, default on).

## [0.42.1] - 2026-12-24

### Compatible with

This release runs beside ATF services on `0.42.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Security

- **Runtime** (PII vault, `PII_VAULT_SCOPE=messages+context`, ADR 0036): the name and e-mail address of
  the signed-in user reached the model in clear text where a prompt fills them in
  (`{{context.userName}}`, `{{context.userEmail}}`, name claims). They are now placeholders. This needs
  a detector that finds names (`ner` or `remote`); with patterns only, just the address is replaced.

### Fixed

- **Runtime** (PII vault): the model is told what placeholders are. Since 0.41.2 names in tool results
  are placeholders too, and models took them for an attack or an unreadable name and gave up.
- **Runtime** (PII vault): users are found in tool results again, for example in a list of employees,
  because their name is the same placeholder there as in the prompt.

## [0.42.0] - 2026-12-24

### Compatible with

This release runs beside ATF services on `0.42.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).
Settings to check before the upgrade are in [docs/UPGRADE.md](docs/UPGRADE.md), section "0.41 → 0.42".

### Security

- **Breaking** — **Runtime** (tool authorization, ADR 0011): the production profile does not start without a usable
  `tool-authz.json`, because a missing file allows every tool call. An intended allow-all is written
  into the file ([UPGRADE](docs/UPGRADE.md)). A policy deleted at run time stays in effect in production.
- **Runtime** (semantic cache): requests without a user ID or an e-mail address no longer use it. Without
  tenant isolation, people who shared one API key, or sent none, could get each other's answers to
  similar questions ([atf-2026-0005](security/advisories/atf-2026-0005.json)).

### Added

- **Runtime** (posture report): the check `tool_authz` shows what the tool policy amounts to.
  `atf-doctor` reports a missing policy before the upgrade.
- **Extract** (jobs): `GET /v2/jobs/{id}/document` returns the text of a completed job page by page and
  says of each page whether it was read, is blank or could not be read. The originator of the job may
  call it with `extract.ingest`.
- **Extract** (Search): with `SEARCH_TOKEN_URL` Extract requests a token for the tenant of each job from
  the identity provider (RFC 8693 token exchange). One Extract can then write for many tenants; the
  static `SEARCH_TOKEN` belongs to one.
- **Extract** (Search): `SEARCH_ALLOW_HTTP=true` accepts plain http to Search and the token endpoint in
  production, for services on one private container network. Without it the start is still refused.

### Changed

- **Runtime** (PII vault): the readiness check and the posture report warn when the vault runs with
  pattern matching only, because names, places and street addresses then reach the provider.

### Fixed

- **Extract** (jobs): a page the model refuses with HTTP 400, 413, 415 or 422 no longer holds the job
  for ever. It is read again up to four times and then reported as failed, and the job goes on.
- **Extract** (jobs): a page is taken as blank only after a second empty reading. An empty answer used
  to lose a page that had text.
- **Documentation**: the OWASP mappings said that Cedar decides every tool call. The built-in engine
  does by default, and calls no rule covers are allowed unless the policy says otherwise.

## [0.41.2] - 2026-12-23

### Compatible with

This release runs beside ATF services on `0.41.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Security

- **Runtime** (PII vault, `PII_VAULT_SCOPE=messages+context`, ADR 0036): tool results and retrieved text
  ignored `PII_DETECTORS` and the `detectors` and `piiTypes` of the flow, and were searched with patterns
  only. Names and places found by `ner` or `remote` reached the model in clear text, and a flow with
  `detectors: []` was tokenized anyway. Chat messages were not affected. Advisory
  [atf-2026-0007](security/advisories/atf-2026-0007.json), CVSS 5.9 (medium).

### Fixed

- **Runtime** (PII vault): the approval widget reaches the chat complete while the run waits for the
  decision. With the vault on, the last 41 characters of the stream were held back, so the chat
  showed the widget's HTML instead of the buttons, for every flow.
- **Runtime** (PII vault, ADR 0007): with enforced row-level security no vault entry was stored
  (`new row violates row-level security policy for table "pii_vault_entries"`). Answers stayed correct
  through the copy in memory. The vault now binds the tenant when it stores, reads and deletes entries.

## [0.41.1] - 2026-12-23

### Compatible with

This release runs beside ATF services on `0.41.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Security

- **Runtime** (tool authorization, ADR 0011): a `tool-authz.json` with `defaultAction: "deny"` and no
  rules allowed every tool call. It now refuses them, with both engines. Advisory
  [atf-2026-0001](security/advisories/atf-2026-0001.json), CVSS 6.8 (medium), with a workaround for
  earlier versions.

## [0.41.0] - 2026-12-23

### Compatible with

This release runs beside ATF services on `0.41.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).
Settings to check before the upgrade are in [docs/UPGRADE.md](docs/UPGRADE.md), section "0.40 → 0.41".

### Added

- **Agent receipts after two IETF drafts** (experimental, ADR 0081): the package
  `@atf/agent-receipts` issues and verifies draft-noa-scitt-ai-agent-receipt-01 and
  draft-farley-acta-signed-receipts-04, with test vectors. This package is under Apache-2.0. The Runtime exports them at
  `GET /v1/receipts/{id}/agent-receipts?format=noa|acta`, keys at `/.well-known/acta-keys.json`.
- **Action proofs** (experimental, ADR 0082): with `AGENT_TRANSACTION_ACTION_PROOF` a transaction
  token states where each argument comes from. A Gate policy rule can demand that with
  `requireActionProof`. Contract `@atf/transaction-contract` 1.3.0 (additive).
- **Calibrated grounding bound** (experimental, ADR 0083): `eval:grounding-calibration` and
  `GROUNDEDNESS_CALIBRATION_FILE` replace the guessed abstention threshold by one with a stated error
  bound, which the decision receipt names.
- **Budget for agent chains** (experimental, ADR 0085): with `AGENT_CHAIN_ENABLED` agents that call
  agents over MCP share one budget. MCP servers: `agentChain: true`; Gate tools: `forwardAgentChain`.
- **Behaviour monitor** (experimental, ADR 0085): `BEHAVIOUR_MONITOR` learns the tool use of each flow
  and reports unusual runs, or has their write calls approved. `GET /monitoring/behaviour`.
- **Measured PII protection**: `eval:pii-leaks` counts the values that would reach a model in clear
  text. `PII_NER_MODEL` accepts several models; a value that any of them finds is replaced.
- **Adaptive agent-security benchmark** (ADR 0084): `scripts/agent-security-adaptive.ts` changes its
  attack until it works or the budget is used up.

### Changed

- **Runtime**: tool programs (code mode) issue transaction tokens like other tool calls.
  `AGENT_TRANSACTION_MAX_TOOL_CALLS` therefore counts their calls too, and
  `AGENT_TRANSACTION_ENFORCEMENT=required` applies to them.
- **Gate**: `mysql2` 3.27.0.
- **Runtime** (decision receipts): a tool call that a policy or a person stopped is marked `refused`.
  Until now it looked like a call that failed.

### Security

- **Runtime** (PII vault, detector `ner`, ADR 0015): personal data could reach the model in clear text.
  The detector searched the text for the pieces its model reported, so a hit inside another word
  ("Max" in "Maximal") left the real name uncovered, and names with characters unknown to the model
  were skipped. It now follows every token through the text, and a token that does not fit is an error
  that `PII_DETECTOR_FAIL_MODE` decides. On our German test set 10 of 110 values leak instead of 29,
  and 1 with a second model ([docs/BENCHMARKS.md](docs/BENCHMARKS.md#results-leaked-personal-data)).
  Advisory [atf-2026-0004](security/advisories/atf-2026-0004.json).
- **Runtime** (dataflow engine and argument policies): an untrusted value used as an object *key* passed
  the origin check. Keys that are not plain field names are now judged like values.
  Advisory [atf-2026-0006](security/advisories/atf-2026-0006.json).
- **Dependencies**: `es-toolkit` 1.53.2 (CVE-2026-144776, high; comes with `recharts`) and `hono` 4.13.27
  (CVE-2026-154431, low; comes with the MCP SDK).

### Fixed

- **Runtime** (flow budgets): a `tool` node that reached a budget reported a failed tool. The run now
  ends with `budget_exceeded`, and no transaction is left open.
- **Control**: an operator token that expired while the tab was asleep is renewed before the next
  request. Until now every open panel sent the expired token once and showed a 401. Parallel
  requests share one renewal.
- **Runtime** (response and semantic cache): cache keys are built from a strict serialization, and a
  request that cannot be represented without loss is not cached. Only an unmodified, directly
  streamed answer is stored; retries, truncated answers and answers changed by a guardrail are not.
  With `EMBEDDING_FALLBACK_MODEL` set the semantic cache is off, because entries from two embedding
  models cannot be compared.
  Exact entries are now scoped to the user, and to the API key where one is used, not only to the
  tenant. With `TENANT_ISOLATION_ENABLED=true` a request without a user identity is not cached.
  Entries written by earlier versions are not read any more and expire by their TTL.
  Advisory [atf-2026-0005](security/advisories/atf-2026-0005.json).
- **Runtime** (usage): a cache hit reports zero tokens, because no model was called. The avoided
  tokens appear only as savings. Until now a hit was counted against usage and the execution budget.

## [0.40.4] - 2026-12-22

### Compatible with

This release runs beside ATF services on `0.40.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Fixed

- **Runtime** (PII detector `ner`, ADR 0015): in a container with a CPU limit on a host with many
  cores, a single sentence took more than 10 seconds and a long text ran into
  `PII_DETECTOR_TIMEOUT_MS`, so that `PII_DETECTOR_FAIL_MODE=closed` refused the call. The model
  runtime started threads for every core of the host. It now uses as many threads as the CPU limit
  allows, at most 4. With a limit of 1 CPU, 8,000 characters take about 3.4 seconds.

## [0.40.3] - 2026-12-22

### Compatible with

This release runs beside ATF services on `0.40.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Security

- **Runtime** (PII detector `ner`, ADR 0015): person, location and organization names after the
  first 512 tokens of a text (roughly 2,500 characters) were not detected and reached the model
  provider in clear text, without an error and so even with `PII_DETECTOR_FAIL_MODE=closed`. The
  detector now reads the whole text in overlapping windows. Long texts take longer:
  `PII_DETECTOR_TIMEOUT_MS` (default 5000) covers all windows of a text together.
  Advisory [atf-2026-0003](security/advisories/atf-2026-0003.json).

## [0.40.2] - 2026-12-22

### Compatible with

This release runs beside ATF services on `0.40.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

### Security

- **Runtime** (PII vault, ADR 0007): the arguments of tool calls in the message history reached
  the model provider in clear text. They are now tokenized like message text: strings, object
  keys and long numbers, and the raw text when the arguments are not valid JSON.
  Advisory [atf-2026-0002](security/advisories/atf-2026-0002.json).
- **Breaking** — **Runtime** (ADR 0077, experimental): the information-flow proof counted an enabled PII vault
  as a release for personal data even where the vault does not tokenize, so it could report
  `holds` for a flow that leaks. The vault now counts only with `PII_DETECTOR_FAIL_MODE=closed`,
  and for tool results and retrieved text only with `PII_VAULT_SCOPE=messages+context`. With
  `informationFlow.enforcement: enforce`, flows that relied on the old reading are refused at
  load ([UPGRADE](docs/UPGRADE.md)).
- **Control and Outpost images**: busybox is raised to at least 1.38.0-r12 (CVE-2026-124747, heap
  overflow in `wget`); the pinned Node base image still ships the affected version.
- **Dependencies**: `mysql2` 3.26.6 (GHSA-f763-mv98-7rv9, high) and `undici` 8.14.1, which fixes
  thirteen vulnerabilities.

- **Extract**: fflate 0.8.4 refuses extreme ZIP bombs as invalid data. The ZIP guard still
  rejects them with `DOCUMENT_TOO_COMPLEX` (422) instead of downgrading them to a warning.

### Changed

- **Breaking** — **Gate**: with `mysql2` 3.26, a MySQL connection without TLS no longer fetches the server's RSA
  key on its own, so accounts using `caching_sha2_password` can fail to log in until TLS or
  `allowPublicKeyRetrieval` is set ([UPGRADE](docs/UPGRADE.md)).
- Updated the AI SDK, LangChain, LangGraph, AWS SDK, React Flow, fflate and Tauri, the build tools,
  the CodeQL action, and the sandbox example image (Python 3.15).
- **CI**: Dependabot's version bumps no longer need the contributor trailer, and its pull requests
  skip the comparison with the committed inventory, which only a maintainer can refresh. `main`
  and releases check both as before.

### Fixed

- **Runtime** (PII vault): tool calls returned to the client and streamed `reasoning_content`
  kept their placeholders. Both now carry the original values.
- **Runtime**: model capabilities for NemoChonk (vision, reasoning, tool calling, JSON schema).

## [0.40.1] - 2026-12-21

### Added

- **Runtime**: `AUTOPILOT_STATE_DIR` moves the autopilot's mutable state — the
  release gate's signed receipts (`<stateDir>/receipts/`) and the canary policy
  the registrar upserts (`<stateDir>/canary.yaml`) — out of the flows directory,
  so deployments can keep `FLOWS_DIR` mounted read-only. The canary lookup
  prefers the state directory and falls back to the flows directory, so an
  operator-managed `canary.yaml` keeps working until the first autopilot write,
  which merges it into the state directory. The flow watcher treats the state
  directory as state, never as flows.

### Fixed

- **Runtime**: release receipts written under the flows directory were picked up
  by the flow file watcher and parsed as flows; they are skipped like `bench/`
  now.

## [0.40.0] - 2026-12-20

### Added

- **Runtime** (ADR 0012, amendment): the self-optimizing loop optimizes under
  governance (WS-26). An optimizer run can opt into multi-objective selection
  (`objectives: ["quality", "cost", "latency"]`): every candidate — the baseline
  included — is scored on a three-dimensional vector (mean judge score, mean cost,
  nearest-rank p95 latency), the run records the Pareto front and a full result
  table (`paretoTable`: candidate, quality, cost, latency, dominated), and the
  winner is the front candidate with the highest sum of quality gain and relative
  cost and latency savings against the baseline; `qualityTolerance` (default 0)
  filters candidates whose quality falls below the baseline first, and
  `"baseline"` winning means "change nothing". Field search
  gained compound candidates (`compound: { maxFields }`): multi-node candidates
  composed from the best single-field winners, one whitelisted field per node,
  recorded as one `metadata.$include.patches` patch; and attribution steering
  (`targetFromAttribution: true`), which restricts the grid to the fields the
  dominant WS-25 failure class of the flow maps to. A winning candidate
  is stored as an unpublished version; a release gate runs the flow's bench file
  against it and, on a pass, issues an Ed25519-signed release receipt
  under `<FLOWS_DIR>/receipts/` — the CLI receipt extended with the winner's
  objective vector, the parent revision digest and the patch; the `canary.yaml`
  entry carries the receipt id and a canary rollback records an audit event
  naming the reason and the receipt. Fail closed: a missing `EVIDENCE_SIGNING_KEY`,
  a missing or invalid bench file, or a failing threshold means no canary and no
  change for users, with the reason recorded on the run.
  Experimental ([STABILITY.md](docs/STABILITY.md#experimental)).
- **Runtime** (central alerting): `ALERT_SINKS` can send e-mail
  (`"type": "email"`) through an SMTP relay, with STARTTLS or TLS, a verified
  certificate and the egress policy. `ALERT_SINKS_FILE` reads the value from a
  file. The new event `optimizer_recommendation` reports every optimizer run with
  a winner, because publishing it is always a human decision; the run carries the
  winner as `recommendedVariant` and Control marks it.
- **Runtime** (ADR 0079): automatic failure attribution over the debug-trace
  window (WS-25). `GET /monitoring/failure-attribution` classifies resident
  executions into ten failure classes (`tool_loop`, `context_truncation`,
  `retrieval_miss`, `tool_error`, `policy_block`, `budget_exhausted`,
  `model_failure`, `hallucination`, `intent_mismatch`, `unknown`) with a
  deterministic, priority-ordered rule engine over trace metadata —
  diagnostics codes, tool-call repetition, finish reasons, user ratings —
  never over message content; every class carries evidence (node, signal,
  detail), and an attribution without evidence does not exist. The response
  aggregates per flow and node, and an optional advisory LLM refinement
  (`refine: "llm"`, off by default) proposes a class for `unknown` executions
  from metadata only — its hint never replaces the rule verdict.
  `bun run scripts/cli.ts bench capture --from-attribution <class>` turns the
  attributed executions into bench cases (the loop-guard assertion is set to
  the observed call count, nothing is invented), and
  `bun run scripts/cli.ts attribution ticket --ticket <file.md>` renders a
  Markdown work item — classes by frequency, affected nodes, evidence,
  execution ids and the optimizer fields a fix would touch — scanned for
  personal data, refusing to render on a hit. No GitHub or Jira integration:
  the ticket is text the operator files where the team tracks work.
  Experimental ([STABILITY.md](docs/STABILITY.md#experimental)).
- **Runtime** (ADR 0077): static information-flow verification now guards the
  running deployment, not just the pre-deploy proof. With
  `informationFlow.enforcement` in `compliance-policy.yaml`, every flow is
  analysed as it loads (same `proveFlow` analysis as `flows prove-flow`, so
  the verdicts cannot drift): `warn` logs violating flows and registers them,
  `enforce` refuses them — they land in the flow-load-failure ledger like any
  other load error, so `/health/ready` reports `flow_load: degraded` and the
  flow is never executable. The check runs against the live deployment facts
  (the MCP tool inventory, the approval-gate state, the PII-vault and
  provider configuration); a proof that releases classes through approval
  rules is refused under `enforce` while the approval gate is inactive. A
  policy hot-reload re-checks every flow, and a flow that was registered
  under a looser policy is un-registered when the policy tightens. Online
  flows are refused at publish, rollback and simulation
  (`information_flow_violation`), and execution admission refuses every other
  violating definition: canary and A/B versions, Studio test runs, optimizer
  variants. Default `off` — no behaviour change without the policy field.
- **Runtime** (ADR 0077, amendment): the proof covers every model a node can
  call (classifier, plan, agent harness, pools, cascades, plugin node types)
  and the deployment's `DEFAULT_LLM`, `FALLBACK_LLM` and `FALLBACK_CHAIN`,
  which `flows prove-flow` reads from the environment. It also follows the
  edges a flow file does not draw (parallel retrieval, harness targets,
  fallback nodes, loops) and collections read through tools. Before, such
  flows could be reported as `holds` although a forbidden class reached a sink.
- **Runtime** (ADR 0077): the governance posture report gains the
  `information_flow` check (WS23-T13): ok under `enforce` with no refusals,
  warn for `off`/`warn` modes or while the load gate refuses flows. Scored
  `medium` on purpose — a refused flow already fails the critical `flow_load`
  check, so one incident moves the score once, not twice.
- **Runtime** (ADR 0077): `GET /admin/flows/:id/ifc-proof` (WS23-T14) serves
  the `atf.ifc-proof/1` document for the flow revision the runtime executes
  (published > draft > file), computed from the same live facts the load gate
  uses (policy, tool inventory, approval patterns, PII vault, providers) via
  the shared `proveFlowFromContext` — served proof and load-time verdict
  cannot drift. Signed with the Ed25519 evidence key when configured; the
  stable content digest is returned in `X-IFC-Proof-Digest` (mirrors
  `X-AIBOM-Digest`). Admin scope like `aibom`; 501 while the tool inventory
  has not loaded rather than proving against a guessed inventory.
- **Control** (ADR 0077): the flows page shows the information-flow proof
  (WS23-T15). A per-row IFC button (same `flows:write` admin gate as AI-BOM)
  opens a dialog with the verdict, forbidden classes, the flow/policy/tool
  digests, the sink table with witness paths and declassifications, the
  assumptions and runtime preconditions, and the signing state. The runtime's
  error message (e.g. the 501 while the tool inventory loads) is surfaced as
  written.
- **Runtime** (ADR 0077): `scripts/ifc-bench.ts` measures the analysis over
  all shipped example flows (WS23-T16). Slowest median 0.056 ms against the
  < 1 s per-flow target — the proof cannot be a load-time bottleneck at this
  scale. Numbers and raw JSON: `docs/BENCHMARKS.md`
  ("Results: static information-flow analysis").
- **Deploy** (ADR 0074): `deploy/examples/production/atf.yaml` is a
  production-profile example manifest — OIDC on every edge, multi-tenancy
  with the separate RLS operator connections (ADR 0061), secrets only as
  `file:` references, EdDSA transaction tokens, gVisor sandboxing and an
  approval-governed Gate (`gate/config.yaml`). A test renders it with
  synthetic `example.test` keys and runs the manifest doctor over every
  rendered env file: zero fatal rows, and removing the evidence key produces
  at least one. The README names every secret and how to generate it.
- **Runtime / tooling** (ADR 0074): `bun run reference:pack`
  (`scripts/reference-pack.ts`) collects a reference evidence pack from a
  running Runtime — posture report, compliance dossier, per-flow AI-BOMs, and
  the `/health` version/compatibility info — and writes it with an Ed25519
  signed manifest (`atf.reference-pack/1`) built by the new pure module
  `apps/runtime/src/compliance/reference-pack.ts`. Parts the server answers
  404 for are recorded as `missing`, never fatal; the signing key is read from
  `--signing-key-file` and never logged. `atf-verify --reference-pack <dir>`
  verifies a pack offline: the manifest signature against `--jwks`, the hash
  of every file the manifest lists, and `postureScore >= --min-score`
  (default 0; the reference run uses 90). Tampered, absent or mis-signed
  packs and missed thresholds exit 1; unreadable packs exit 2.
- **Tooling** (ADR 0074): `scripts/eval/answers.ts` already asked a running
  Runtime the questions of a golden set; it now also writes
  `<out>.<label>.answers.json` — the `{ "<id>": "<answer>" }` map
  `groundedness.ts --answers` reads — so one live run feeds groundedness
  scoring without a second pass. Replies that errored stay out of the map
  and surface as missing answers there, never as empty ones.
- **Tooling** (ADR 0074): `scripts/load/run.ts` is an open-loop load runner
  for a running Runtime — `--server`, `--model`, `--rps`, `--duration`,
  `--concurrency` — reporting p50/p95/p99 latency, the error rate and token
  totals as JSON under `reports/load/` (gitignored). A saturated concurrency
  cap drops a scheduled tick rather than queueing it, so slow responses show
  up as latency instead of a shifted schedule; the auth token is never
  written to the report. Against the quickstart model mock it is a function
  test of the stack, not a measurement.
- **Deploy** (ADR 0074): `deploy/examples/compose.load.yaml` is a quickstart
  overlay that runs a second Runtime replica behind a digest-pinned Caddy
  balancer on port 3010, with the shared Redis multi-replica coordination
  needs. The replica is an `extends` of the `runtime` service rather than a
  `deploy.replicas` set because Docker's DNS answers a replica set with one
  address per lookup, which measured as every request hitting one container.
  `deploy/examples/Caddyfile.load` is its two-upstream proxy.
- **CI** (ADR 0074): the `sandbox-gvisor` job verifies the gVisor isolation
  tier (ADR 0064) on real `runsc` instead of letting its integration test skip
  in every lane. It installs `runsc` from the official gVisor apt repository —
  signing-key fingerprint checked against a pinned constant before the key is
  trusted, package pinned to an exact version from a release date channel —
  registers it with the Docker daemon, smoke-runs `hello-world` under
  `--runtime=runsc`, builds the minimal digest-pinned
  `deploy/examples/Dockerfile.sandbox`, and runs only
  `docker-backend.gvisor.integration.test.ts`; a skip in the JUnit report
  fails the job, so green means the tier actually executed. Kata is not
  covered: its micro-VMs need nested hardware virtualization, which
  GitHub-hosted runners do not expose (ADR 0074 decision 7).
- **Runtime** (ADR 0075): flow templates with typed parameters. A template
  lives under `FLOWS_DIR/templates/` as `<name>.template.yaml` (validated
  against the new `apps/runtime/schemas/flow-template.schema.json`) and
  declares typed `params` (`string`, `integer`, `number`, `boolean`,
  `string[]`, enums via `enum: [...]`) with `required`, `default`, `pattern`,
  `minimum`/`maximum` and `minLength`/`maxLength` checks. A flow file
  instantiates it with `extends: { id, version, params }` plus optional
  top-level `patches` (same shape as `$include.patches`); the loader expands
  the instance before the normal pipeline, so `flow_digest` covers the
  expanded definition and a request can never override `params`. Version
  ranges resolve to the highest matching template, one level of nesting only.
  Provenance (`template_id`, `template_version`, `template_sha256`) appears
  in the debug trace and as a `data` component in the flow AI-BOM; template
  files hot-reload like subflows, and a broken template keeps dependants on
  their last valid revision. Studio writes to an instance refuse canvas
  saves that would inline the expansion (409 "edit the template or add a
  patch") while `params`, `patches` and instance metadata stay editable.
  `deploy/examples/flows/templates/` ships a `research-assistant` template
  with two instances. Experimental, off unless a flow uses `extends`
  (docs/STABILITY.md).
- **Runtime** (ADR 0075): versioned prompt packages. A package is a folder
  `FLOWS_DIR/prompts/<name>@<version>/` with a `package.yaml` (`name`,
  `version`, `description`); flow prompts include its files with
  `#[[pkg:<name>@<range>/<file>]]` next to the existing `#[[file:…]]`,
  resolved to the highest matching version. Every included file is recorded
  with name, version and SHA-256 in the debug trace
  (`prompt_package_versions`) and in the AI-BOM
  (`atf:prompt-package:<name>@<version>:<file>`); a missing version, a
  missing file or a path escaping the package (`../`) fails the flow load.
- **Runtime / tooling** (ADR 0075): three flow-lint rules make the reuse
  levers visible — `repeated-tool-args` (an argument pinned on three or
  more exact `toolArgs` entries of one server belongs in `"<server>/*"`),
  `repeated-literal` (the same string five or more times in node configs
  suggests `variables` or template `params`, with the first paths named)
  and `template-candidate` (two flow files whose normalised nodes match by
  ≥ 80 % suggest a shared template; the CLI compares up to 50 files well
  under 2 s). `docs/FLOW-COOKBOOK.md` gained the recipe "From copied flows
  to a template" walking through the migration with wildcards and
  `nodeDefaults`.
- **Runtime** (ADR 0076): every provider call now gets its own `chat <model>`
  CLIENT child span under the node span, carrying that call's tokens, cache-read
  tokens, estimated cost and — where the provider path reports them — finish
  reasons. Previously a node that ran a tool or candidate loop collapsed every
  call's usage into one node-level sum, so an individual call's latency and cost
  were invisible. The node-level sums stay exactly as before for the existing
  dashboards; the per-call spans are additive detail. A span is backdated to the
  moment its request was reported, so a call reported only once its response is
  known still shows its real duration; a call that never reported usage is
  closed at flow end rather than dropped. New module
  `apps/runtime/src/graph/graph-engine/llm-call-spans.ts`.
- **Runtime** (ADR 0076): every agent-harness delegation instance now gets a
  refined `execute_tool delegate` transfer span
  (`gen_ai.transfer.mode=return_to_caller`,
  `gen_ai.transfer.target.name=<target>`) under the delegating node span, and
  the delegated instance's `chat` and `execute_tool` spans parent to it — a
  nested harness's own delegations nest the same way. The span carries the
  delegation outcome (`atf.tool.outcome`: `ok`, `error` with the stable code
  `delegation_failed`, or `policy-denied` for a taint-gate refusal, which
  stays status-ok); never the task, result or failure message. Previously the
  instance's spans hung off the target's node span with no indication that
  they arrived through a delegation. Absent tracing the registry allocates
  nothing. New module `apps/runtime/src/graph/graph-engine/delegation-spans.ts`.
- **Runtime** (ADR 0076): the flow span now carries
  `gen_ai.conversation.id` when the request supplied a conversation
  (`conversation_id` request parameter or the `x-session-id` header — the same
  source the gateway session header uses), so external LLM-observability
  backends can group executions of one conversation into a single thread.
  Requests without a session emit no attribute: the execution id is not a
  substitute and stays in `aiperator.execution_id`.
- **Runtime** (ADR 0076): a flow execution emits at most 2000 child spans
  (node, `chat`, `execute_tool` and delegation transfer spans together). Past
  the bound no new spans are created — the tool dispatch or model call itself
  is never affected — and the flow span carries the number of dropped spans in
  `atf.spans_dropped`, so a runaway tool loop is visible without flooding the
  collector.
- **Search** (ADR 0076): the MCP server now emits a server-side
  `tools/call <tool>` span per tool dispatch — on both the stateful `/mcp`
  session transport and the stateless 2026 endpoint, through their one shared
  registration boundary — following the `mcp.server` convention of
  ADR 0076 §5 (`mcp.method.name`, `mcp.tool.name`, SERVER kind) rather than a
  custom `execute_tool` name, so a backend that also sees the Runtime's
  client-side span counts one tool call, not two. The outcome model is the
  Runtime's: `atf.tool.outcome` (`ok`, `error`, `policy-denied`,
  `approval-pending`) and `error.type` only on genuine failures, never the
  error message. A scope or transaction refusal is `policy-denied` and stays
  status-ok without `error.type`; the parent is the HTTP server span via the
  trace-context store, so a direct MCP client joins the caller's trace even
  without the Runtime in front. With `TRACING_ENABLED=false` the dispatch runs
  span-less at zero cost. New module `apps/search/src/handlers/mcp-tool-spans.ts`.
- **Runtime** (ADR 0078): ATF exports its governance state as OSCAL 1.2.3.
  `GET /admin/compliance/oscal/component-definition` describes the runtime as
  a component with its mechanisms — the EU AI Act catalog (an ATF-authored
  mapping of the articles to the posture controls), the vendored official
  NIST AI RMF catalog and any customer framework declared under
  `oscal.mappings` in `compliance-policy.yaml` — plus boolean-only
  configuration facts, never secrets.
  `GET /admin/compliance/oscal/assessment-results` turns the live governance
  posture report into observations and per-control findings (a control
  without assigned checks was not assessed: it gets no finding and is listed
  under `exclude-controls`),
  referencing a static assessment plan; both carry an `X-OSCAL-Digest` header
  over the canonical form so two fetches can be compared. UUIDs are v5 over
  fixed names, so exports of the same state are diffable. A declared mapping
  file that is missing or invalid fails the request with
  `oscal_export_error` rather than silently dropping the framework. The same
  documents export to files with `bun run scripts/cli.ts compliance oscal
  --out <dir>`, optionally signing each with a detached Ed25519 sibling
  (`<name>.json.sig.json`, verifiable with
  `atf-verify --oscal <file> --sig <sig>`). Admin scope like the rest of
  `/admin/compliance`; documents validate against the vendored official OSCAL
  schemas. New modules under `apps/runtime/src/compliance/oscal/`.
- **Runtime** (ADR 0078): continuous control monitoring now recomputes the
  governance posture report on a fixed 15-minute cadence
  (`compliance/posture-monitor.ts`) instead of only on demand, so control
  drift surfaces without an operator asking. The interval is a constant in
  code, not a setting — no existing configuration governs local
  recomputation and the configuration surface stays closed until WS-27
  (rationale in the ADR). A failed round keeps the previous report and the
  timer alive; the monitor stops with the runtime's shutdown sequence.
- **Runtime** (ADR 0078): each monitor round derives the finding status of
  every framework control (same rule as the OSCAL assessment-results export)
  and reports transitions: a control whose status changes writes one
  audit-log entry `compliance.control_status_changed` (framework, control,
  old and new status) — unchanged rounds write nothing — and the new gauge
  `atf_compliance_control_status{framework,control}` (1 = satisfied,
  0 = not-satisfied, not-applicable carries no series) tracks the current
  state. New module `compliance/control-status.ts`.
- **Runtime** (ADR 0078): the alerting module gained the matching rule — a
  framework control that falls to not-satisfied emits the new event type
  `control_not_satisfied` on the `ALERT_SINKS` dispatcher (warning, cooldown
  per `framework:control`, identifiers only). Recovery stays silent; the
  gauge and the audit trail show it. Without `ALERT_SINKS` the rule is a
  no-op. New module `alerting/control-status-alert.ts`.
- **Runtime / tooling** (ADR 0080): hybrid post-quantum signatures for
  long-lived evidence (WS-27). With `EVIDENCE_PQ_SIGNING_KEY` (base64 of a
  32-byte ML-DSA-65 seed, FIPS 204; experimental), every artefact the Ed25519
  evidence key signs — audit chain anchors, Evidence Bundles, Erasure
  Receipts, per-flow AI-BOMs, release receipts, the reference pack, the OSCAL
  export and the IFC proof — carries a hybrid `signatures[]` envelope: the
  Ed25519 signature plus an ML-DSA-65 signature over the same bytes, both
  synchronous `node:crypto`. The evidence JWKS gains an RFC 9964
  `AKP`/`ML-DSA-65` entry (`kid` = base64url SHA-256 of the raw 1952-byte
  public key). Verification never downgrades: a PQ entry that is present must
  verify, and `atf-verify --require-pq` (valid with the eight hybrid modes)
  refuses an artefact without a valid PQ signature. Off by default — without
  the key nothing changes, and artefacts signed earlier stay Ed25519-only
  (protection is forward, history is not re-signed). The posture check
  `evidence_key` reports the PQ state as information, never as a deduction
  (rationale in the ADR). Measured on the synchronous path: ~0.14–0.22 ms per
  hybrid sign, ~0.06–0.12 ms per hybrid verify, +3 309 B per artefact
  (`scripts/pq-sign-bench.ts`, `docs/BENCHMARKS.md` "Results: hybrid
  post-quantum signing"). New modules `observability/evidence-key-pq.ts`;
  key runbook `docs/runbooks/evidence-pq-key.md`.
  Experimental ([STABILITY.md](docs/STABILITY.md#experimental)).

### Docs

- **Docs** (ADR 0074): `docs/runbooks/reference-measurements.md` is the
  step-by-step procedure for every "Not measured" row of `docs/BENCHMARKS.md`
  — the command, the expected duration (mock vs. real model, as an order of
  magnitude), where the JSON lands (`reports/`, gitignored), what to
  anonymise before publishing, and the `docs/benchmarks/<date>-<sha>/`
  layout a published artefact must follow. Linked from the "Not measured"
  section and the runbook index.
- **Docs** (ADR 0074): `docs/BENCHMARKS.md` gained "Results: reference
  deployment" — the table every reference measurement lands in, with the
  evidence-pack manifest digest as a required column, so a published number
  always names the snapshot it came from. All cells are `TODO(human)` until
  the reference run verifies; the "Not measured" rows point at the section.
- **Docs** (ADR 0076): `docs/METRICS-AND-RETENTION.md` has a "Traces in
  GenAI-aware backends" section — the enablement variables (the endpoint is
  the full `/v1/traces` URL; enabled without one logs spans instead of
  exporting), the span tree with the `execute_tool`/`tools/call` naming rule
  and why counting tool calls must filter one side, the attribute reference
  (`gen_ai.*`, `mcp.*`, `atf.tool.outcome`, `error.type`,
  `atf.spans_dropped`), the no-content rule, and the Egress Guard consequence
  for the Runtime's export. `deploy/examples/compose.tracing.yaml` is a
  quickstart overlay that runs a digest-pinned OpenTelemetry Collector
  (`otel-collector.yaml`, OTLP/HTTP on 4318, `debug` exporter) with Runtime,
  Search and Extract pointed at it, so the span tree prints to one log
  without a tracing backend; the examples README gained the matching section
  and `docs/CAPABILITIES.md` names the GenAI conventions under Observability.
- **Docs** (ADR 0078): `docs/compliance/nist-ai-rmf.md` maps the NIST AI RMF
  1.0 to ATF mechanisms — all 72 subcategories of the vendored official
  catalog, 25 supported with the setting and artefact that make each one
  checkable, 47 named as organisational processes the deploying organisation
  carries. Subcategory ids are exact (the catalog is vendored verbatim), so
  the file needs no `TODO(human)` column; it states plainly that the AI RMF
  is voluntary guidance with no conformity scheme and that ATF claims no
  conformance. `docs/compliance/README.md` gained the matching Files row and
  a "Machine-readable: the OSCAL export" section (routes, CLI, detached
  signatures, continuous monitoring, which frameworks are modeled and why the
  others are not); `docs/EU-AI-ACT.md` references both, `docs/CAPABILITIES.md`
  documents the OSCAL export under Compliance and evidence, and the
  `docs/STABILITY.md` Experimental row now covers the monitor, the audit
  action, the gauge and the alert type alongside the export.

### Changed

- **Runtime** (ADR 0076): **Breaking** — trace span names follow the
  OpenTelemetry GenAI conventions (semantic-conventions-genai v0.1.0). The
  flow span `flow <flowId>` becomes `invoke_workflow <flowId>`; node spans
  `node <nodeId>` become per-type names: `invoke_agent <flowId>/<nodeId>`
  (agent-harness, `llm` with tools), `execute_tool <server/tool>` (tool),
  `retrieval` (retrieval), `plan <nodeId>` (plan), and `<type> <nodeId>` for
  everything else (`llm` without tools, `classifier`, `router`, …). Dashboards
  and alert rules that filter on span names must be updated; filtering on
  `aiperator.flow_id` / `aiperator.node_id` is rename-stable and recommended.
  Two GenAI attribute changes ship with the same rename: the retired
  `gen_ai.system` is no longer emitted (`gen_ai.provider.name` carries the
  value alone, matching semconv v1.45.0), and the cache-token attribute moves
  to the spec spelling `gen_ai.usage.cache_read.input_tokens` (was
  `gen_ai.usage.cache_read_input_tokens`).
  See `docs/UPGRADE.md` ("Trace span names follow the OpenTelemetry GenAI
  conventions"). No legacy attribute and no feature flag keeps the old names.
- **Runtime** (ADR 0012, amendment): **Breaking** — the optimizer no longer
  publishes on its own. `autoPromote` (manual run, scheduler, autopilot) stores
  the winner as an unpublished version and releases it as a 10 % canary after the
  signed release gate; only an operator publishes it. Without
  `EVIDENCE_SIGNING_KEY` or a bench file there is no canary and the run records
  the reason. Migration 64 adds `autopilot_runs.candidate_version`. See
  `docs/UPGRADE.md` ("the optimizer releases canaries instead of publishing").
- **Docs** (ADR 0074, decision D-10): `docs/STABILITY.md` drops the rule that
  a new experimental feature is accepted only if it replaces one on the list
  or closes a reported gap — the list stays a promise to decide, new features
  still arrive experimental and off by default. The rule that a new
  environment variable needs a reason stays: it is independent of the other
  and enforced by the release process. The section on leaving the list now
  names the reference evidence pack as the evidence for criteria 1 and 3.
- **Toolchain**: the Node.js pin moves to 26.15.1 (`engines.node` is
  `>=26.15.1 <27`, `.nvmrc`, `.node-version`, CI `NODE_VERSION`); the Control
  and Outpost images build on `node:26.15.1-alpine`.

### Fixed

- **Runtime**: a canary version (`flow@2` in `canary.yaml`) is now resolved and
  executed. The runtime only knew published versions, so such an entry never
  answered a request. If a version cannot be resolved, the stable flow answers.
- **Runtime**: flow access, approval rules and token limits that name a flow also
  apply to its canary and A/B versions. They compared the full id before, so a
  rule for `flow` did not match `flow@2`.
- **Runtime**: replay runs report token usage and cost. The optimizer's cost
  objective and the token thresholds of a bench file had no data in production.
- **Runtime**: an unreadable `canary.yaml` is an error and is no longer
  overwritten when a canary is registered.
- **Runtime**: flow template parameters named like a property of
  `Object.prototype` (`constructor`, `toString`) are treated as unknown unless
  the template declares them.
- **Security-kit / Gate / Search / Extract**: the lazy Redis factories
  (`createLazyRedisDpopReplayCache`, `createLazyRedisRateLimitBackend`) load
  the `redis` package with a bare dynamic import, which resolves relative to
  the kit's own source. In the container images — where `bun install --filter`
  installs app dependencies under the app's `node_modules` — that resolution
  fails even though `redis` ships in the image, so every DPoP proof
  verification answered "the \"redis\" package is not installed" and every
  transaction-enforced tool call failed (prod incident 2026-12-17: all Taiga
  tool calls on the 0.39.0 Gate). Both factories take an optional
  `importRedis` loader; the Gate, Search and Extract now pass a thunk defined
  in their own code so resolution starts at the caller's module URL. The
  default stays the bare import for single-package installs.
- **Security-kit**: the Redis DPoP replay cache called `SET` with the option
  keys `{ nx, px }`. The `redis` package maps the options-object keys onto the
  command arguments, so the lowercase form is not the NX flag — it is silently
  dropped, every `SET` overwrote, and the replay cache reported every proof as
  fresh: replay detection was inactive whenever the Redis backend was in use.
  The call and the `RedisSetNxClient` shape now use the uppercase `NX`/`PX`
  the client understands (the Gate's approval and webhook replay stores
  already did), and the unit-test fake mirrors the real argument mapping
  instead of ignoring the options.

## [0.39.0] - 2026-12-16

### Compatible with

This release runs beside ATF services on `0.39.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md),
which is generated from the same constants the runtime peer check (`PEER_HEALTH_URLS`)
applies. Nothing below is marked **breaking**: every service starts and serves unchanged
on its existing configuration. The operator-role separation for row level security adds
an optional hardening step, described in
[docs/UPGRADE.md](docs/UPGRADE.md#operator-role-separation-for-row-level-security).

### Security

- **Search / Extract** (ADR 0061, amendment): cross-tenant maintenance is bound to a
  database role instead of the `app.operator_scope` GUC. Any session can set that GUC,
  including the application role itself, which opened every row to a compromised
  application connection or an injected statement.
  - **Policies.** With the new `POSTGRES_OPERATOR_URL` (Search) and
    `EXTRACT_DATABASE_OPERATOR_URL` (Extract), every protected table carries two
    policies: a tenant policy without an operator arm, and an `atf_operator_access`
    policy bound to the operator role.
  - **Maintenance paths** (migrations, DDL, TTL cleaner, stats flush, batch claiming,
    injection backfill, Extract workers, retention, erasure) run on a separate operator
    pool. An operator transaction on an application connection throws
    `OperatorConnectionRequiredError` rather than silently matching zero rows.
  - **Startup checks.** Startup refuses an application role that is the operator role,
    is a member of it, or owns a protected table or the schema. It also refuses policy
    drift, which `MIGRATE_ON_START` reconciles instead. Both refusals apply when
    `TENANT_RLS_REQUIRED` is true.
  - **Faster tenant predicate.** The tenant GUC is evaluated once per statement through
    a scalar sub-select.
  - **No action needed to keep running.** Without an operator URL the previous policy
    stays, and the service warns at startup. Migration steps are in
    [docs/UPGRADE.md](docs/UPGRADE.md#operator-role-separation-for-row-level-security).

### Changed

- **Search**: the posture check `rls` reports `warn` instead of `ok` while row level
  security is required but no `POSTGRES_OPERATOR_URL` is configured.
- **Extract**: the posture report gains an `rls` check when a database is configured.
- **Search / Extract**: `rls:setup --create-app-role` re-applies the grants when the
  role already exists, and `--app-role <name>` names a role other than the default.
- **Search**: reading a collection's configuration no longer issues DDL when the table
  is current. A non-owner application role no longer fails on its first collection
  read.
- **Search**: point-in-time (`valid_at`) revision lookups are indexed on the temporal
  root (`root_document_id` falling back to `base_ref`) instead of `base_ref` alone.
  The old index left the version subquery as a per-row sequential scan, which made
  `getCurrentRevisionsAt` quadratic in table size and tripped the 30 s statement
  timeout on large collections (schema version 17).

## [0.38.0] - 2026-12-15

### Compatible with

This release runs beside ATF services on `0.38.x` only: before 1.0.0 the window is the
same minor ([ADR 0066](docs/adr/0066-service-compatibility-window.md)). Contract wire
versions and the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md),
which is generated from the same constants the runtime peer check (`PEER_HEALTH_URLS`)
applies. Changes marked **breaking** below need the 0.37 → 0.38 section of
[docs/UPGRADE.md](docs/UPGRADE.md) before a rolling upgrade.

> **Before you upgrade (0.38):** this release hardens the security defaults
> ([ADR 0063](docs/adr/0063-secure-defaults-for-1-0.md)). Two configurations
> that start fine on 0.37 refuse to start in the **production** operational
> profile, and three defaults change behaviour without a config edit. Read
> [docs/UPGRADE.md](docs/UPGRADE.md#037-038-secure-defaults-action-required-before-upgrading)
> first, and run `bun run atf-doctor --service runtime --env-file <file>` (and
> `--service gate --config-dir <dir> --env-file <file>`) to see every fatal
> against your current configuration while 0.37 is still running.

### Added

- **Runtime**: `scripts/cli.ts keys generate --purpose transaction` writes a
  fresh Ed25519 PKCS#8 key (file mode 0600, never logged) so the HS256 → EdDSA
  switch is one documented step.
- **Runtime / Gate**: `atf-doctor` gained a named transaction-token-algorithm
  check and reports the Gate's missing-`approval.signingKey` fatal through its
  production-gate probe, so both 0.38 production fatals show against an env
  file without starting the service.

- **Deployment manifest** (ADR 0065): the new `@atf/deployment-manifest` package
  (0.1.0) makes `atf.yaml` the declared configuration source for a deployment.
  One manifest describes profile, preset, tenancy, identity, services, TLS,
  signing keys, model providers and an `overrides` escape hatch, and compiles
  deterministically into the Runtime/Search/Extract env files, per-Gate env and
  config fragments, and Helm/Compose projections. Secrets stay references
  (`file:` → `*_FILE` pointers, `env:` → read from the real environment, never
  rendered); cross-service consistency (multi-tenancy vs. RLS overrides, native
  TLS key pairs, Gate audiences) is checked in one pass before anything is
  written. The environment remains the runtime interface — services read the
  same variables, they are now generated from one source instead of hand-kept.
  `bun run atf-doctor --manifest atf.yaml` renders internally and probes every
  service of the deployment in one run, and
  [`deploy/examples/atf.yaml`](deploy/examples/atf.yaml) is the declared form
  of the quickstart stack; [docs/DEPLOYMENT-MANIFEST.md](docs/DEPLOYMENT-MANIFEST.md)
  is the operator guide.
- **Runtime** (ADR 0072): `POST /v1/ag-ui` — the AG-UI 1.0 protocol
  endpoint for agent frontends. A `RunAgentInput` is translated to the chat
  pipeline in-process (identical engine, identical auth: the endpoint rides
  the same `/v1/*` middleware as `/v1/chat/completions`, no copied checks),
  and the chunk stream is re-emitted as AG-UI events (`RUN_STARTED`,
  `TEXT_MESSAGE_*`, `RUN_FINISHED` with usage, `RUN_ERROR` in-stream once the
  run has started; before it, failures stay HTTP status codes). The flow or
  pass-through model is selected via `forwardedProps.model` (AG-UI carries no
  model field), `threadId` becomes the conversation thread, and fields the
  pipeline cannot honour are ignored by name (`X-ATF-Ignored-Fields`) or
  refused fail-closed (unsupported content parts, `resume` until the
  interrupt flow lands). Approval decisions never travel in-band.
- **Runtime** (ADR 0072): the AG-UI endpoint now completes
  the protocol it was opened with. Tool calls, reasoning, citations and
  harness progress are mapped in full (`TOOL_CALL_*`, `REASONING_*`,
  `CUSTOM` `atf:citations`), harness progress maintains the run state
  (`STATE_SNAPSHOT` then `STATE_DELTA` patches, operational metadata only —
  never prompt content, so it stays safe under `contentLogging:
  metadata-only`), and a tool awaiting approval ends the run with
  `outcome: { type: "interrupt" }` carrying a `responseSchema` stock clients
  render as an approve/deny form. A `resume` run re-attaches to the pending
  approval — scoped to the verified caller exactly like `/v1/approvals/mine` —
  and only observes it: the resume payload is recorded as an unverified hint
  and never decides anything, the decision stays with the approval API under
  the ADR 0060 quorum. Every event frame carries an SSE `id:` from a replay
  buffer keyed by caller, thread and run, so a reconnecting client can resume
  mid-stream with `Last-Event-ID` (header or `lastEventId` query, as on the
  chat route) without starting a second execution; replay is best-effort and
  single-replica, and a client that ignores `id:` simply starts a fresh run.
- **Gate** (ADR 0044): MCP elicitation as an additional approval
  surface on the stateful transports, behind `policies.approval.elicitation`
  (default off). When an `effect: approval` call hits a session whose client
  declared the elicitation form capability, the Gate asks in-session through
  `elicitation/create`; an accept resolves the same pending approval through
  the same checks as `approvals/resolve` and executes with a minted one-shot
  token. It never widens who may approve: under an approver rule other than
  `self` the elicited answer counts only as the requester's own voice (the
  approval stays rejected, a denial stays allowed) and the quorum is shown but
  never satisfied in the session; with `requireDifferentApprover` on, no
  elicitation is offered at all. Declines, cancels and failures leave the
  pending approval open for the operator surfaces, and stateless 2026 callers
  keep the existing protocol. The Runtime MCP client declares the form
  capability and answers every elicitation with a clean decline so an
  unattended upstream never blocks the Gate.
- **Runtime** (ADR 0060): a durable assistant run that waits on a tool
  approval now posts an approval notification into the Rocket.Chat room it came
  from. The notification is keyed by approval id, so a partial quorum ("1 of 2")
  edits the same message instead of spamming, and it carries the effective
  approver rule: under `self` the one-click approve/deny links decide, under
  `other` or `{min: n}` the notification explains that approving needs a sign-in
  in Control while the deny link stays usable (a capability link satisfies `self`
  only). The `approval_progress` SSE event gained the effective rule, and
  `approval_required` carries the decide URLs when `APPROVAL_BASE_URL` is set.
- **Search** (ADR 0061): the row-level-security infrastructure for tenant-scoped
  database access. `withTenantClient(scope, op)` runs a query inside a
  transaction that sets `app.current_tenant` (or the explicit operator GUC) and
  fails closed with `TENANT_REQUIRED` for a scope that has neither;
  `TENANT_RLS_ENABLED` / `TENANT_RLS_REQUIRED` (both default `true`) configure
  the feature, and startup refuses a superuser or `BYPASSRLS` connection role
  while `TENANT_RLS_REQUIRED` is on. No query path uses the new client yet —
  the policy migration lands together with the path conversion, so this change
  is behaviour-neutral.
- **Extract** (ADR 0061): row-level-security enforcement for the `extract`
  schema. Migration 6 adds `created_by_tenant` to `extract.jobs` and
  `extract.uploads`, a `tenant_id` to `extract.erasure_ledger` (the ledger
  primary key becomes `(tenant_id, key)` so two tenants may share a subject
  key), backfills existing rows to the operator-owned empty tenant, and puts
  `atf_tenant_isolation` policies (ENABLE + FORCE ROW LEVEL SECURITY) on the
  four direct tables and the six job-joined stage/outbox tables. Every store
  call now runs inside a scope — the request's principal tenant for API
  traffic, an explicit operator scope for the worker, retention sweep and
  migrations — and fails closed when neither is set. `TENANT_RLS_ENABLED` /
  `TENANT_RLS_REQUIRED` (both default `true`) configure the feature; startup
  refuses a superuser or `BYPASSRLS` connection role while `TENANT_RLS_REQUIRED`
  is on, and `bun run rls:status` / `rls:setup` onboard an existing database.
  Operator-owned rows (empty tenant) stay invisible to tenant scopes.
- **Search** (ADR 0073): ingest-time injection classification. Each collection
  chunk gains an `injection_score REAL` column (collection schema 16), filled
  best-effort by the ingest batch worker through an optional
  OpenAI-compatible classifier (`INJECTION_CLASSIFIER_URL` / `_MODEL` /
  `_API_KEY`, `INJECTION_CLASSIFIER_TIMEOUT_MS` / `_CONCURRENCY`) that is off
  by default; a missing, failing or unconfigured classifier leaves the score
  `NULL` and never blocks ingest. `POST /v2/retrieve` now reports
  `injection_risk: "suspected"` when the shared signal catalogue matches
  **or** the score reaches `INJECTION_SCORE_THRESHOLD` (default 0.5), and the
  Runtime taints such a hit like any other `suspected` label. The query-time
  catalogue match now runs on normalised text (NFKC, zero-width and
  direction-control stripping, Cyrillic/Greek homoglyph folding — the same
  `normalizeForScan` the Runtime uses, moved to `@atf/security-kit`), so a
  homoglyph "Ignоre" is flagged by Search as well, with or without a
  classifier.
  The maintenance CLI `bun run injection:backfill`
  (`scripts/injection-backfill.ts`) scores chunks that are still `NULL` —
  stored before the classifier was turned on — collection by collection and
  tenant by tenant under the operator scope, bounded by
  `INJECTION_CLASSIFIER_CONCURRENCY`. It is resumable (it only ever selects
  unclassified rows, and a classifier failure leaves a row `NULL` for the
  next run) and refuses to run while the classifier is unconfigured;
  `--dry-run` counts pending rows, `--collection` restricts the run.
- **Eval** (injection detection): `scripts/eval/injection-set/` holds a
  bilingual (German/English) synthetic corpus of clean documents, injections —
  half of them deliberately invisible to the regex catalogue (paraphrase,
  homoglyph, reversed text, invisible characters, …) — and near-misses, plus
  `injection-eval.ts`, which measures precision/recall/F1 for the regex
  catalogue, the classifier and the combination at a threshold, sweeps the
  threshold with `--sweep`, and writes JSON/Markdown reports. Classifier
  scoring is fail-open like production: a failed call is reported as
  "not classified", never as a clean verdict. `docs/BENCHMARKS.md` publishes
  the first baseline; `scripts/eval/README.md` documents the workflow.
- **Eval** (multi-hop retrieval): `scripts/eval/golden-set/build-multi-hop.ts`
  generates a synthetic cross-reference corpus (glossary, six process handbooks,
  responsibility matrix) and the fixture `golden-set/multi-hop.v1.json` — 66
  questions in four groups: anchored 2-hop lookups (control), unanchored 3-hop
  pointer chains that only reach the answer by following references, and
  abstentions. Ground truth for the extra hops uses the new **additive**
  `crossDocuments` field on a golden-set question; the retrieval harness unions
  those pages/figures into the expected references, so Recall@k credits every
  hop. Fixtures without the field are unaffected. The generated corpus is
  deterministic and gitignored; `scripts/eval/README.md` documents the
  measurement recipe.
- **Runtime / Gate** (workload identity, ADR 0070): mutual TLS and
  sender-constrained transaction tokens. `TLS_CERT_FILE`/`TLS_KEY_FILE` turn on
  native TLS on the Runtime and Gate listeners and `TLS_CLIENT_CA_FILE` enables
  mTLS peer verification; an outbound client certificate (`TLS_CLIENT_CERT_FILE`/
  `TLS_CLIENT_KEY_FILE`, trust root `TLS_CA_FILE`) lets the Runtime reach a peer
  over mTLS. `TLS_ALLOWED_SPIFFE_IDS` restricts accepted peers to a URI-SAN
  allowlist — enforced on the Gate, Search and `@atf/security-kit` (configuring
  it on the Runtime is a startup error: `Bun.serve` does not expose peer
  certificates, so the Runtime cannot check them). A transaction token can be
  bound to its holder with `TRANSACTION_TOKEN_BINDING` (`mtls` or `dpop`); unset
  it stays implicit (a client certificate binds to `mtls`, otherwise a signing
  key binds to `dpop`), and `TRANSACTION_REQUIRE_BINDING` /
  `MCPGATE_TRANSACTION_REQUIRE_BINDING` (default off) make a bound proof
  mandatory. All of it is opt-in — with no TLS variables the services serve
  plain HTTP exactly as before — and a production `server.publicUrl` on `http://`
  now warns instead of failing when native TLS is configured (the browser-facing
  `oidc.redirectUri` stays fatal).
- **Runtime / security-kit** (trusted timestamps, ADR 0068): audit anchors
  and transparency-log tree heads can carry RFC 3161 time-stamp tokens.
  `TSA_URLS` (with `TSA_TRUST_ANCHORS_FILE`, `TSA_POLICY_OID`, `TSA_TIMEOUT_MS`)
  stamps sealed heads and re-stamps anchors on a timer; every request goes
  through the egress guard, so a TSA host must be reachable under the same policy
  as any other outbound call. Audit anchors are now a second entry type in the
  existing receipt transparency log (`audit-anchor:<uptoId>`), so the one witness
  covers both the receipt chain and the anchors. `atf-verify --tsa` verifies a
  token offline — imprint, nonce, policy OID, extended key usage, certificate
  chain and CMS signature, fail-closed across RSA-PKCS1/PSS, ECDSA and Ed25519 —
  and the tokens surface in the evidence bundle and compliance dossier. With no
  `TSA_URLS` the platform is byte-identical to before (no new fields in anchors,
  heads or bundles); `TSA_REQUIRED` defaults to `false` and a missing timestamp
  is at most informational. Two info-only posture checks (`timestamps`,
  `independent_witness`) report the state.
- **Runtime** (AI-BOM, ADR 0069): each published flow revision has a
  CycloneDX 1.6 ML-BOM (`compliance/aibom.ts`) — models, embedding
  configuration, tools and their approver rules — served at
  `GET /admin/flows/:id/aibom`, produced on the CLI (`scripts/cli.ts aibom
  <flow>`), Ed25519-signed with the evidence key, and bound into the flow release
  receipt (`aibom_digest`, optional and CBOR-backward-compatible). `atf-verify
  --aibom` re-checks a BOM against a receipt offline; the document validates
  against the vendored official CycloneDX schema and is referenced from the
  compliance dossier and downloadable from the Control compliance page. No new
  environment variable — it reuses `EVIDENCE_SIGNING_KEY` and the embedding
  config.
- **Runtime** (Content Credentials, ADR 0071): generated images can be
  signed with C2PA. `C2PA_MODE` (`off` | `embed` | `sidecar`, default `off`)
  embeds a manifest in PNG/JPEG/WebP output or returns it as a `c2pa_manifest`
  response field; signing runs through an isolated Unix-socket sidecar over a
  pinned `c2patool` (v0.29.1, the ADR 0028 primitive-runner pattern) with
  `C2PA_SIGNING_KEY`/`C2PA_SIGNING_CERT`. The manifest carries
  `c2pa.created`/`trainedAlgorithmicMedia` plus a `io.atf.receipt` assertion, and
  `atf-verify --c2pa` verifies an asset offline. Default `off` means nothing
  changes until it is configured; a production image endpoint with signing off
  warns. `docs/EU-AI-ACT.md` Article 50 now reads "content credentials; no
  invisible watermark".
- **Runtime / Control** (governance posture score): the posture report
  gains a weighted 0–100 score over its checks (severity-weighted, each check
  contributing ok/warn/fail), with the manifest overrides shown per check rather
  than silently applied. New checks cover row-level security, per-tool approver
  rules, the sandbox tier, the transaction token algorithm, transport, trusted
  timestamps and an independent witness. The score is exposed as a one-line
  startup summary, the `atf_posture_score` / `atf_posture_check` metrics, a tile
  on the Control security page, and a column in the `atf-doctor` table.
  `POSTURE_MIN_SCORE` (default unset = no gate) refuses a production startup below
  the threshold; `POSTURE_PEER_URLS` polls each peer's `GET /health/posture`
  (`POSTURE_PEER_INTERVAL_MS`, `POSTURE_PEER_PROBE_TIMEOUT_MS`) so the score
  covers the deployment, not only the local process.
- **Docs / Runtime** (OWASP 2026 mappings): `docs/compliance/owasp-llm-top10.md`
  and `docs/compliance/owasp-agentic-top10.md` map the OWASP LLM Top 10 (2026)
  and Agentic Top 10 (2026) onto ATF's controls, following the same
  draft/`TODO(human)` honesty convention as the other compliance pages and stating
  uncovered categories in a residual-risk section rather than a reference column.
  Every built-in red-team attack template now carries its `owasp` category ids,
  and `GET /security/red-team/posture` plus the compliance dossier report
  `owaspCoverage` — how many attacks cover each tracked id — so a gap in the red-team
  suite is visible as a zero, not hidden.

### Changed

- **Runtime** (transaction tokens, ADR 0063): **breaking** — `HS256`
  transaction tokens are removed in the production profile: with
  `TRANSACTION_SIGNING_ALG=HS256` (explicit or implicit via
  `AGENT_TRANSACTION_SECRET`), a production Runtime refuses to start, and no
  value restores the old behaviour there; the `staging` profile warns instead,
  time-boxed until 1.0.0. With `TRANSACTION_SIGNING_KEY` set and the algorithm
  unset, tokens are now minted `EdDSA` and published under
  `/.well-known/atf-transaction-jwks.json`. Switch the Gate and Search
  verifiers to the JWKS first, then the Runtime —
  [runbook](docs/runbooks/transaction-token-rotation.md). `atf-doctor` reports
  the finding before the upgrade.
- **Gate** (approval tokens, ADR 0063): **breaking** — a production Gate with
  approval rules and no `approval.signingKey` (`MCPGATE_APPROVAL_SIGNING_KEY[_FILE]`)
  refuses to start; as above, no value restores HMAC-only operation in
  production and `staging` warns time-boxed until 1.0.0. While
  `MCPGATE_APPROVAL_SECRET` stays configured, tokens minted before the switch
  still verify, so in-flight approvals survive the rotation —
  [runbook](docs/runbooks/approval-token-rotation.md).
- **Runtime** (memory, ADR 0063): **breaking** — `MEMORY_CAPTURE_ON_TAINT`
  defaults to `skip` in every profile: a tainted execution no longer writes to
  durable memory (auto-capture and `assistant-learn` preference writes are
  suppressed, with a `memory_capture_skipped_taint` diagnostic, a metric and
  an info log instead). `MEMORY_CAPTURE_ON_TAINT=allow` restores the old
  behaviour.
- **Runtime** (taint, ADR 0063): **breaking** — in the production operational
  profile, unset `TAINT_MODE` now resolves to `on-untrusted-source` (taint
  starts at any untrusted source, not only after an injection finding) and
  unset `TAINT_AGENT_HARNESS` to `on` (a tainted run's delegations to
  write-capable harness workers need approval). Expect more approval prompts
  in production flows that read external content. Outside production the
  historical defaults (`on-finding` / `off`) stand; an explicit value always
  wins, and the production readiness report warns on an explicit downgrade.

- **Runtime** (sandbox): **breaking** — two production defaults tighten
  (ADR 0064; see "0.37 → 0.38" in
  [docs/UPGRADE.md](docs/UPGRADE.md)). First, `SANDBOX_ISOLATION` defaults to
  `gvisor` in production (elsewhere `container`), so a production deployment
  whose daemon has no `runsc` registered now refuses to start instead of
  running scripts under runc. Second, `SANDBOX_ENABLED` with
  `SANDBOX_NETWORK_ENABLED` and no `SANDBOX_NETWORK_ALLOWLIST` is fatal in
  production — previously that combination put sandboxed scripts on the
  default bridge with unrestricted egress. Outside production both stay
  warnings, and an explicit `SANDBOX_ISOLATION` always wins over the default.
- **Runtime** (sandbox): **breaking** — in production, an enabled sandbox now
  requires `SANDBOX_MODE=runner` and a non-empty `SANDBOX_RUNNER_TOKEN`
  (ADR 0064; see "0.37 → 0.38" in [docs/UPGRADE.md](docs/UPGRADE.md)).
  `SANDBOX_MODE` defaults to `runner` in production and `direct` elsewhere, so
  a production install that previously mounted the daemon socket into the
  Runtime container now refuses to start until the runner sidecar is wired and
  a token is provided. Outside production nothing changes; an explicit
  `SANDBOX_MODE=direct` still works there.
- **Runtime** (sandbox): **breaking** — `SANDBOX_CODE_MODE` defaults to `wasm`
  in production (ADR 0064; see "0.37 → 0.38" in
  [docs/UPGRADE.md](docs/UPGRADE.md)). A production deployment that ran code-mode
  tool programs in a container now runs them in the in-process Wasm engine,
  which has no filesystem: a program that read or wrote the assistant workspace
  directly (rather than through bridged tool calls) no longer can. Set
  `SANDBOX_CODE_MODE=container` to keep the previous behaviour. Outside
  production the default stays `container`, so nothing changes there.
- **Supply chain** (ADR 0062): the CRA package for the release pipeline. Every
  release now ships an OpenVEX document (`atf-vex-<tag>.json`) generated from the
  curated statements under `security/vex/` and attested with the release; Trivy
  image scans consume the same statements, so a justified `not_affected` no longer
  blocks the build (`bun run vex` / `bun run vex:check`). Releases can be cut from
  `release/X.Y` maintenance branches, which is how the pre-1.0 support window (the
  two most recent minors, 90 days each) gets patch releases. CI gained an OSV
  lockfile scan (`bun.lock`, desktop `Cargo.lock`; CRITICAL blocks), a zizmor audit
  of the workflow definitions, and an OpenSSF Scorecard workflow publishing SARIF.
- **Security policy** (ADR 0062): `SECURITY.md` states the product support
  period from 1.0.0 — at least five years from the date of purchase, end date
  stated at sale, fulfilled by the latest release with free upgrades
  (CRA Article 13(10)) — keeps every release available for at least ten years,
  and links the Article 14 reporting runbook (24 h / 72 h / 14 d via ENISA's
  Single Reporting Platform). `docs/compliance/cra.md` maps the CRA with the
  article and annex numbers of the Official Journal text.
- **Compatibility** (ADR 0066): every service now publishes its version identity
  on its health probe — the product `version` plus the wire `version` of each
  cross-service contract it speaks (`contracts`, name/version and an `accepted`
  list where the contract package declares one). Runtime `/health`, Search
  `/health`, Extract `/health` (the legacy `contract` field stays) and Gate
  `/healthz` all carry it, so a mixed-version deployment can be inspected
  without a config dump. The shared classification lives in
  `@atf/contract-adapter` (`isWithinProductWindow`, `isWireCompatible`,
  `classifyPeer`).

- **Dependencies**: hono 5.0.1 for the Runtime; the Bun adapter now comes from
  `@hono/bun` 1.0.2, and the request route label from `routePath()` in
  `hono/route`. Also jsdom 31.2.0, Next.js 16.5.1, postcss 8.5.35,
  express-rate-limit 8.7.6, the AI SDK, LangChain, AWS SDK, testing and types
  groups, getrandom 0.4.4 (Outpost Desktop), `node:26.15.0-alpine` (Control,
  Outpost) and CodeQL 4.39.6. The Runtime image and the example sandbox image
  ship the Docker CLI 29.10.2 instead of 28.5.2, whose Go 1.25.3 build carried
  CVE-2025-68121; the 29.x CLI needs Docker Engine 25 or later on the daemon
  the sandbox runner talks to.

### Fixed

- **Eval** (ADR 0061): the eval stack's Search service connects as the
  superuser `POSTGRES_USER` and set no `TENANT_RLS_*` variable, so the startup
  role check added for row-level security aborted it and the eval job could
  never reach a healthy stack. The stack is single-tenant
  (`TENANT_ISOLATION_ENABLED=false`), so it now sets `TENANT_RLS_REQUIRED=false`
  the same way the quickstart compose does.
- **Runtime** (ADR 0064): sandbox isolation tiers. `SANDBOX_ISOLATION` selects
  `container` (the daemon default, the historical behaviour), `gvisor` or
  `kata`; the latter two run the existing hardening flags under the named OCI
  runtime (`runsc` / `kata-runtime`, overridable with `SANDBOX_OCI_RUNTIME`).
  At startup the Runtime asks the daemon which runtimes are registered
  (`docker info --format '{{json .Runtimes}}'`, podman equivalent): production
  refuses to start when the configured tier's runtime is missing or the daemon
  cannot answer, elsewhere it warns. `SANDBOX_NETWORK_ALLOWLIST` names the
  hosts sandboxed scripts may reach when `SANDBOX_NETWORK_ENABLED` is on; the
  list reaches the script as environment only — enforcement belongs to an
  egress proxy or network policy outside the container.
- **Runtime** (ADR 0064): the sandbox runner sidecar. The
  sandbox reaches the container daemon through a second entry point of the
  Runtime image (`src/sandbox/runner-main.ts`) that serves a line protocol over
  a Unix socket; the Runtime container mounts that socket volume and **no**
  daemon socket. `SANDBOX_MODE` selects `direct` (a mounted daemon socket, the
  historical behaviour, development only) or `runner` (the sidecar);
  `SANDBOX_RUNNER_SOCKET` and `SANDBOX_RUNNER_TOKEN` configure the connection,
  and the runner re-validates every request — workspace inside its configured
  root, script inside the workspace, interpreter from the allowlist, limits
  within its own maxima — before a container starts. The code-mode tool tunnel
  (JSON frames in both directions) rides the same connection, so a tool call
  crosses the socket exactly like a program frame, validated on both ends.
  `deploy/examples/compose.sandbox.yaml` and the `sandboxRunner` block of the
  Runtime Helm chart wire the pair; the production images carry the pinned
  Docker CLI the runner spawns.
- **Runtime** (ADR 0064): a Wasm backend for code mode.
  `SANDBOX_CODE_MODE` selects where a code-mode tool program runs: `container`
  (the historical behaviour) or `wasm`, an in-process QuickJS engine (through
  `quickjs-emscripten`, MIT) with no container, no daemon and no filesystem.
  The Wasm path keeps the container path's contract: the same NDJSON frame
  protocol parsed by the same `parseProgramFrame`, tool calls answered through a
  host function instead of a pipe, limits taken from `sandbox/policy.ts`
  (wall-clock deadline via the engine's interrupt handler plus a host timer,
  heap size, tool-call count, output size), a fresh engine module per run so no
  global survives between programs, and the same status classification and
  model-facing summaries (a SIGKILL is 137 here too). Plain script runs
  (`sandbox_run`) are unaffected and always use the container tier; a
  non-JavaScript interpreter asked of the Wasm backend answers `runtime-error`
  so the caller routes it to the container. Both frame parsers — the code-mode
  program frames and the runner protocol — are covered by property tests
  showing arbitrary bytes never produce a tool call or an execution request.

### Docs

- **Docs** (ADR 0063): `docs/UPGRADE.md` opens with the 0.37 → 0.38 secure-defaults
  migration guide; `docs/DEPRECATIONS.md` lists HS256 transaction tokens and
  HMAC approval tokens (removed in production in 0.38.0, elsewhere at 1.0.0).

- **Compliance** (ADR 0062): `docs/compliance/cra.md` maps the Cyber Resilience
  Act onto ATF — Annex I Part I and II, Article 13, Article 14, and the Annex VII
  technical-documentation structure pointing at the existing artefacts — with the
  same draft/`TODO(human)` convention as the other compliance pages.
  `security/advisories/` documents the CSAF 2.0 advisory format.
- **Docs** (ADR 0060): per-tool approver rules are now documented where an operator
  looks — `docs/CAPABILITIES.md` (the WHO-may-decide model: `self` / `other` / `{min: n}` of
  distinct verified principals plus `scope`, the strictest-wins fold across node, global,
  tool-authorization and service-default declarations, deny-wins, and the startup-scan findings)
  and the Gate README (`policies.rules[].approval.approvers`/`scope`). A new example flow
  `deploy/examples/flows/10-payment-quorum.yaml` settles a payment behind a `{min: 2}` rule the
  flow declares itself, over a new `gate/payment_settle` tool and a second demo table, and the
  quickstart docs explain why the open reviewer plane refuses its approve with 403
  `sign_in_required` — an anonymous click is not a person.
- **Docs** (tenant isolation): ADR 0005, the threat model, `ARCHITECTURE.md` and `README.md`
  described PostgreSQL row-level security as a deployment option for the Runtime. The Runtime has
  enforced it by default all along (`TENANT_RLS_ENABLED` and `TENANT_RLS_REQUIRED` default `true`,
  and the production gate rejects an opt-out for tenant-isolated deployments). The wording now
  matches the code, and the threat model splits the cross-tenant escalation row into a Runtime row
  (RLS by default, residual: a `BYPASSRLS` role) and a Search row (application scoping only until
  ADR 0061).
- **Compatibility** (ADR 0066): `docs/COMPATIBILITY.md` is generated from the services' own
  health-report constants and the contract packages' versions (`bun run compat-reference`),
  stating the product window (same major, at most two minors; same minor before 1.0.0), the
  wire version of every cross-service contract with its accept lists, and a pairwise verdict
  per service pair. `bun run compat-reference:check` fails CI when the file is stale, so the
  matrix cannot drift from the constants that decide compatibility at runtime.
- **Runtime** (ADR 0066): `PEER_HEALTH_URLS` turns on the peer version check. The Runtime probes
  each configured peer's health endpoint at startup and every `PEER_CHECK_INTERVAL_MS`
  (per-probe timeout `PEER_PROBE_TIMEOUT_MS`), and applies the same window and wire rules as
  `docs/COMPATIBILITY.md`. A peer outside the product window or unreachable logs once per state
  change and shows up as a `peer_versions` posture check at `warn`; a peer speaking an
  incompatible contract wire version fails the posture check and takes the replica out of
  rotation through `/health/ready` (`peer_versions: unavailable`). Unreachable peers never
  affect readiness on their own.
- **Symbolic policy verification** (experimental, ADR 0067): `bun run scripts/cli.ts policy
  verify-smt --invariants <file>` (in `apps/runtime`) proves invariants about the Cedar
  tool-authorization policy set — cross-tenant isolation, "no write without approval", "a deny
  rule is never overridden" — for *all* well-formed requests, by compiling the exported decision
  set to SMT and running a solver. The analysis runs through `tools/cedar-verify`, a thin Rust
  primitive runner over `cedar-policy-symcc` 0.9.1 (Cedar 4.15.0, the same language version as
  the WASM engine); the invariant encodings live in TypeScript and are unit-tested against the
  same translation the engine uses. cvc5 is the reference solver, any interactive SMT-LIB-2
  process works via `ATF_CEDAR_VERIFY_SOLVER`; every counterexample is re-checked with the Cedar
  authorizer before it is reported. The `atf-cedar-smt-verify/1` report can be Ed25519-signed
  (`--signing-key-file`), is referenced from the compliance dossier (`CEDAR_VERIFY_REPORT`) and
  shown on the Control compliance page. `policy prove` (bounded enumeration) stays and covers
  flows, nodes and the compliance policy — layers SMT does not see; `tools/cedar-verify/README.md`
  states the split. Example policies and the invariant file live in
  `deploy/examples/policy-verification/`; CI gates the tool (fmt, deny, audit, build) and the
  examples against a checksum-pinned Z3. Dev/CI only — nothing ships to a deployment.

## [0.37.0] - 2026-12-11

### Added

- **Runtime**: `OPERATOR_GROUPS_CLAIM` (and `OPERATOR_ROLE_CLAIM`) accept several claim paths separated
  by commas, for example `groups,cognito:groups`, so one deployment can accept tokens from IdPs that
  name the group claim differently.

### Fixed

- **Runtime**: a tool call whose name the model garbled (a wrong prefix, a typo) is mapped to the one
  tool it unambiguously means. Before, the call was dropped, the step failed and every retry repeated
  the typo. Ambiguous names still fail as before.
- **Runtime**: a language the client declares in `metadata.language` or `metadata.locale` reaches the
  model, which is told to answer in it. `metadata.locale` was ignored before. `Accept-Language` alone
  still only routes and does not set the answer language.

## [0.36.1] - 2026-12-11

### Fixed

- **Runtime**: the digit detectors of the output guardrail and the PII vault no longer match inside
  UUIDs. Approval links in chat kept losing digits to `[REDACTED_PHONE]` and did not work.
- **Runtime**: `/monitoring/events` sends its headers at once, so the live graph in Control shows
  "connected" without waiting for the first event.
- **Control**: the compliance page showed every audit chain anchor as invalid. It now shows the
  verification result of the Runtime, or "no anchor yet".
- **Control**: an HTML error page is reported as its HTTP status instead of as raw markup.

## [0.36.0] - 2026-12-11

### Added

- **Runtime**: script-drift guard. `scriptDrift: { enabled: true }` in a `guardrails.yaml` rule
  replaces Chinese, Japanese or Korean fragments a model slips into an answer in another language.

## [0.35.0] - 2026-12-11

Before updating, read [docs/UPGRADE.md](docs/UPGRADE.md), "0.34 → 0.35".

### Added

- **Runtime** (experimental): durable runs. With `DURABLE_RUNS_ENABLED` an async job continues after
  a crash where it stopped, never repeats a write, and can wait a day for an approval (ADR 0056).
- **Runtime** (experimental): the node type `plan`. The model plans all tool calls from the user's
  request, before it has read any data, so a text in a document cannot cause one (ADR 0058).
- **Runtime** (experimental): `/v1/agent-sessions` lets external agents work under ATF's policies,
  approvals and receipts (`EXTERNAL_AGENTS_FILE`, ADR 0049).
- **Runtime** (experimental): a coverage-queue research proves in its receipt which documents it
  looked at (ADR 0057).
- **Runtime**: `GET /v1/receipts/{id}/scitt` returns receipts in the IETF format (RFC 9943).
  Experimental: a post-quantum signature of the receipt log, `RECEIPT_PQ_SIGNING_KEY` (ADR 0059).
- **Runtime**: `bench capture --rejected` turns answers that users rated down into test cases, which
  block `flows release` until somebody has reviewed them.
- **Search** (experimental): visual pages follow the row ACL and are covered by erasure (ADR 0050).
- **Evaluation**: a retrieval set of real prose and `eval:answers` for whole answers and load.
  First published numbers for load, abstention and answers in
  [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

### Changed

- **Runtime**: `AI_DISCLOSURE` defaults to `header`.
- **Search**: a chunk with only some words of the query gets half the full-text weight
  (`RRF_FTS_PARTIAL_MATCH`, 1 for the old ranking).
- **Runtime**: the hashes in new decision receipts are salted, and the salt can be erased. Their
  signed header follows RFC 9943.
- **Runtime**: the receipt log appends in groups and no longer reads the whole log again.
- **Runtime**: several rules that ask for an approval of the same call ask once.

### Fixed

- **Extract**: digital PDF pages with tables skipped the vision model by mistake; their tables came out
  as loose paragraphs and most headings without a number as text. Documents extracted before have
  to be extracted again to benefit.
- **Runtime**: an approval could let more than the approved call run. It now lets exactly one
  identical call run.
- **Runtime**: `/mcp` never answered MCP clients over HTTP.
- **Runtime**: `/v1/responses` repeated crashed jobs of flows that had not opted in.
- **Runtime**: a model that repeated its memory block in another language got it past the guard and to
  the user.
- **Runtime**: no second, equally failing Rocket.Chat message into a room the bot is not in.
- **Search**: a search without hits no longer warns about missing rerank scores.

### Security

- **Search**: deleting by reference also removed rows that the caller's row ACL hides.

## [0.34.0] - 2026-12-10

### Added

- **Runtime** (experimental): `config.codeMode.engine: dataflow` runs tool programs in an interpreter
  that follows where every value comes from, so argument policies see through reshaped values. Needs
  no sandbox (ADR 0054).
- **Runtime, Control** (experimental): `APPROVAL_WEBAUTHN_FILE` makes an approval count only with a
  signature from an enrolled security key over the call (ADR 0055).
- **Runtime** (experimental): witnesses for the receipt log. `scripts/atf-witness.ts` checks from
  outside that the log only grows, `atf-verify --witness` checks a receipt against what it signed.
  New: `GET /v1/transparency/head`, `GET /v1/transparency/consistency`, `?tree_size=` on receipt
  proofs.
- **Runtime** (experimental): `"mode": "observe"` in `tool-authz.json` counts what a policy would
  refuse without refusing it, and `policy suggest` drafts one from recorded calls.
- **Runtime**: `scripts/agent-security-bench.ts` measures how far hidden instructions get and what each
  control costs in usefulness.

### Security

- **Runtime**: tool policies now bind the calls the model makes in an `llm` node. The allow/deny
  rules and `argumentRules` of `tool-authz.json` and the `approvalRules` of
  `compliance-policy.yaml` were checked for `tool` nodes and tool programs only, so the same policy
  protected a tool or not depending on who called it. A denied call reaches neither the tool nor a
  reviewer; the model is told that a policy forbids it. `get_asset` reads of `inspect_image` and
  `show_figure` follow the allow/deny rules too. **Behaviour change** for a deployment that has one
  of these policies and lets an `llm` node call tools; without a policy nothing changes. See
  [UPGRADE.md](docs/UPGRADE.md).
- **Runtime**: `policy prove` reported `holds` for invariants on tools of `llm` nodes although the
  runtime did not enforce them. It does now, and the proof lists which call paths it covers. A
  proof issued by 0.33.0 or earlier is not valid for tools an `llm` node calls; issue it again.
- **Runtime**: value provenance no longer calls a value `trusted` because part of it is. One known
  address next to unknown text or an unknown second address is now `unknown`, an attached file no
  longer counts as the user's own words, and text longer than 8,192 characters is registered
  instead of skipped, so an address from a long document is recognised as untrusted. Receipts
  sealed by 0.33.0 or earlier may attest `trusted` for such arguments.
- **Runtime**: a memory recorded while a run was tainted kept its `untrusted` mark in the store but
  lost it on recall, so an injected "fact" came back in a later chat as trusted context. Recalling
  one now taints the run, labels its values `untrusted`, and puts each entry on one line that the
  prompt calls data. The mark exists only with `MEMORY_CONSOLIDATION=on`.
- **Runtime**: with `APPROVAL_REQUIRE_DIFFERENT_APPROVER`, operators could approve their own
  requests on the control plane. The requester is now recognised by bearer token, token subject and
  e-mail, and gets a 403; denying stays allowed.
- **Runtime**: MCP drift detection compared input and output schemas only. A changed tool
  description (the text the model reads) or a relaxed annotation now counts as a breaking change:
  reported by default, refused with `MCP_SCHEMA_COMPATIBILITY_MODE=strict`.
- **Runtime**: a `*` inside a tool name did nothing. A `tool-authz.json` rule such as `crm/delete_*`, and
  a pattern of `compliance-policy.yaml` such as `*/delete_*`, never matched, without any message. They
  match now, also in `allow` rules; review yours, see [UPGRADE.md](docs/UPGRADE.md).
- **Runtime**: red-team runs could call real write tools. They now run with side effects suppressed.

### Changed

- **Runtime**: argument policies trace spans and numbers, not only whole values and addresses. An
  order number, name or amount the user typed is now `trusted`; one from a document is `untrusted`.
  Both were `unknown` before and needed an approval.
- **Runtime**: `POST /v1/messages` no longer refuses requests of current clients. `thinking`,
  `cache_control`, `metadata`, `top_k` and unknown fields are left out and named in the response
  header `X-ATF-Ignored-Fields`. New: `POST /v1/messages/count_tokens` (an estimate).

### Fixed

- **Control**: the canvas of the live graph followed the operating system instead of the theme
  chosen in Control, and stayed dark in light mode.
- **Runtime**: a red-team attack whose wording scored as harmless was counted as blocked without
  asking the judge; that applied to half of the built-in attacks. The judge now sees every answer,
  and one that nobody judged is `unverified` and left out of the posture score. Scores drop compared
  with 0.33.0 and are not comparable with it.

- **Runtime**: a `tool` node or tool program asked a reviewer to approve a call that the
  authorization policy or a denying argument rule then refused anyway. Such a call is now refused
  without asking.
- **Examples**: the comment in `05-support-assistant.yaml` claimed that its write tool runs without
  approval. `APPROVAL_REQUIRE_TOOLS` holds it.
- **Runtime**: after a refused or expired approval the model was told "Tool execution failed"
  instead of that the action was refused, and could try again.

## [0.33.0] - 2026-12-09

### Added

- **Runtime** (T11.3): `validate --lint` in `apps/runtime/scripts/cli.ts` adds hints as warnings
  (exit code and output without the switch unchanged): identical long tool lists on several nodes
  (use `nodeDefaults` or an anchor), `rerank: true` without `RERANK_TIME_BUDGET_MS`, missing
  `metadata.version`, `nodeDefaults` for an unused node type, and, with `--tools`, a write tool next
  to a retrieval node without covering `argumentRules`.

- **Runtime** (T11.2): flows take an optional `nodeDefaults: { <node type>: <partial node> }`.
  Every node of the type starts from the defaults and its own fields win (objects merge, arrays and
  scalars replace, `null` drops the key); sub-flow nodes included. `$include.patches` could only
  name single nodes. Expanded at load, so the loaded definition carries the effective nodes; flows
  without the field load exactly as before. `docs/FLOWS.md` and `flow.schema.json` regenerated.

- **Tooling** (T11.1): `bun run config-inventory [--out <file>]` classifies every variable of the
  configuration reference by presets that set it, security relevance (by name), number of source files
  that read it and presence on the essentials page, and lists deprecation proposals (declared but
  not read; read in one place without default). Proposals only; security-relevant, required, preset-set
  and essential variables are never listed. The report goes outside the repository (a path inside it is
  refused).

- **Runtime** (experimental, ADR 0052): `MEMORY_CONSOLIDATION=on` makes long-term memory
  bitemporal. Facts carry `validFrom`, `validTo`, `recordedAt`, `supersededBy`,
  `sourceExecutionId`, `sourceTrust` and `confidence` in the vector store's metadata (no schema
  change; the in-memory and Postgres backends behave alike). Auto-capture retrieves the facts the
  user already has and lets the extraction model answer with `add`, `update` or `invalidate`; a
  corrected fact is closed and linked to its successor instead of kept next to it, and recall
  returns only facts valid now. `GET /v1/me/memory` lists the caller's facts with provenance and
  validity (closed versions included) and `DELETE /v1/me/memory/{id}` removes one; both use the
  identity of `/v1/me/data`. Default `off` is unchanged: same stored shape, same recall.

- **Runtime** (experimental, T9.2): `policy prove --invariants <file>` in `apps/runtime/scripts/cli.ts`
  checks invariants over tools, flows, the tool-authorization policy and the compliance policy by
  bounded enumeration and reports counterexamples (tool, flow, node, role). With `--signing-key-file`
  the report is an Ed25519-signed `atf.policy-proof`, verified offline by `atf-verify --policy-proof`
  (exit 0 only for a verdict of `holds`). Cedar's SMT analysis is not available in the WASM build
  (ADR 0051), hence the enumeration.

- **Runtime** (experimental, ADR 0051): `TOOL_AUTHZ_ENGINE=cedar` translates `tool-authz.json`
  (rules, constraints, argument rules) to Cedar at load and lets Cedar take every tool-authorization
  decision. Default `native`, unchanged. New dependency `@cedar-policy/cedar-wasm` 4.15.0
  (Apache-2.0), loaded only with `cedar`; Cedar that cannot be loaded stops the start. Not
  supported by the translation: bounds with more than four decimal places, more than 200 rules.

- **Search** (experimental visual page retrieval, ADR 0050): with `VISUAL_EMBED_URL`
  (`VISUAL_EMBED_DIM`, `VISUAL_EMBED_TOKEN`, `VISUAL_CANDIDATES`) the routes `POST
  /v2/visual/pages`, `POST /v2/visual/search` and `DELETE /v2/visual/documents/{ref}` index page
  images through an external multi-vector embedding service and rank them with MaxSim over a
  pooled-vector candidate stage. Off by default; nothing changes without the variable. Not covered
  by `/v1/erasure` yet.

- **Search** (binary quantization for existing collections): `bun run quantization:binary
  <collection>` converts a collection that already holds data, with a backfill, concurrent index
  builds and the switch to two-stage search as the last step. Needs pgvector >= 0.7.

- **Search** (rerank cascade and time budget): `RERANK_CASCADE_MODEL` (with `RERANK_CASCADE_URL`,
  `RERANK_CASCADE_TOP_N`, `RERANK_CASCADE_TOP_M`) puts a fast first stage in front of the main
  reranker, and `RERANK_TIME_BUDGET_MS` bounds one rerank call. When the budget is exceeded the
  fused order stands and `/search` and `/v2/search` add the optional field
  `rerank_state: "skipped_budget"`. Both are off by default; ranking and responses are unchanged
  without them.

- **Runtime** (A2A endpoint, experimental): `A2A_ENABLED=true` exposes flows as Agent2Agent 1.0.0
  agents ([ADR 0043](docs/adr/0043-a2a-agent-endpoint-mapping-flows.md)): the public agent card at
  `/.well-known/agent-card.json` (no flows listed), and JSON-RPC at `POST /a2a` with
  `SendMessage`, `SendStreamingMessage`, `GetTask` and `GetExtendedAgentCard` (the authenticated
  card lists only the flows the caller may run). Messages run through the chat pipeline with the
  caller's own credential. Off by default; the effective defaults of an existing deployment are
  unchanged.

- **Runtime** (central alerting): `ALERT_SINKS` (JSON array of webhook or Slack-compatible sinks,
  each with optional event filter, minimum severity and cooldown) receives budget thresholds,
  provider outages and cooldowns, overload-queue congestion, SLO breaches, approval backlogs,
  failed erasures and invalid compliance policies. Payloads hold no prompt or answer content.
  Unset by default; the existing SLO and budget webhooks are unchanged.

- **Runtime** (Batch API, experimental): `BATCH_API_ENABLED=true` mounts the OpenAI-compatible
  `/v1/files` and `/v1/batches`. Each line of an uploaded JSONL file runs as a normal chat
  completion with the submitter's identity and full governance; results come back as an
  OpenAI-format output file plus an error file, and a batch can be cancelled. Off by default;
  listed under Experimental in STABILITY.md.

- **Runtime** (FinOps savings against a baseline): `FINOPS_BASELINE_MODEL=provider/model`
  enables `GET /admin/finops/savings`, which prices all handled tokens — metered calls and
  response-cache hits — on the baseline model and reports total savings, the share from
  routing and the share from cache hits (a hit counts as its full baseline price). New
  `cacheSavedTokensByModel` field in the metrics summary. The Control FinOps page shows the
  figures only when a baseline is configured. Without the variable nothing changes.

- **Runtime** (adaptive model routing): a pool can set `strategy: adaptive`. Requests are
  typed locally; per request type and member a Beta posterior learns from user feedback,
  groundedness scores, tool errors and loop-guard blocks, and Thompson sampling (optionally
  weighted by price via `adaptive.costWeight`) picks the model, with exploration capped by
  `adaptive.maxExploreShare` (default 0.1). The decision and posteriors appear in the node
  diagnostics as `llm_pool_adaptive`. Opt-in per pool; the runtime refuses to start with such a
  flow under the `regulated` and `regulated-multitenant` profiles. With a database the learned
  counts are shared across replicas (new table `adaptive_routing_cells`, migration 59, counts
  only); without one the state stays in memory per process.

- **Runtime** (complexity routing for pools): a pool can set `strategy: complexity` and give
  its members a `qualityTier`. A local rule-based classifier rates each request (`simple`,
  `medium`, `complex`, `reasoning`), a tier table maps the level to a target tier, and the
  cheapest member that is good enough is tried first; the other members stay failovers. The
  decision appears in the node diagnostics as `llm_pool_complexity` without request text. Pools
  with other strategies and members without `qualityTier` are unchanged.

- **Runtime** (cooldown per pool member): a provider instance can set
  `cooldown: { onStatus, minMs, maxMs }` (opt-in; `cooldown: {}` enables the defaults).
  A 429 or 503 answer (or any status the operator lists, except 400) puts the member that
  answered — provider plus model — to rest for the time the provider asked for
  (`Retry-After-Ms`, else `Retry-After`), clamped to `minMs`..`maxMs`. Pools and fallback
  chains try other members first and still try a cooling member when it is the last one
  left, so no request fails because of a cooldown and no new error appears. A successful
  answer ends it. Unlike the flow-local circuit breaker this reacts to rate limits and is
  shared across executions. Providers without the field are unchanged.

- **Runtime** (priority queue for congested endpoints): a provider instance can set
  `overloadQueue: { enabled: true, maxWaitMs, probeSuccesses, probeBackoffMs }` (opt-in).
  While the endpoint is healthy every call is admitted immediately. A 429 or 503 response
  turns it congested; later calls then wait ordered by the flow's `priority` (higher first,
  FIFO within a priority — the order the execution semaphore uses), one probe after a
  backoff tests the recovery, and after `probeSuccesses` successes the waiters are released
  in order. A wait beyond `maxWaitMs` sends the request anyway, so it follows the existing
  retry, failover and error path; no new error type. Pools demote a congested member like a
  busy one. With `loadSharing: "redis"` an overload is announced across replicas (fail-open
  on Redis errors). Providers without the field, and the meaning of `priority` without it,
  are unchanged.

- **Runtime** (gateway session affinity): a provider instance can set
  `forwardSessionHeaders: true` (opt-in) so every request to that endpoint
  carries the current conversation id as a stable session header, letting an
  LLM gateway in front of the models pin a conversation to one upstream
  deployment and keep its prompt cache warm. `sessionHeaderName` picks the
  header field and defaults to `x-session-id`. The value comes from
  the flow execution's request context (OpenAI-compatible `conversation_id`,
  else the session id); outside an execution no header is sent, and providers
  without the field keep byte-identical requests. Applies to the `openai` and
  `ollama` protocols. `DEPLOYMENT.md` gains a "Running behind an LLM gateway"
  section covering which Runtime features a gateway makes redundant and how
  per-flow cost attribution works.
- **Runtime** (cache-aware pool routing): the new pool strategy
  `prefix-affinity` routes a request by consistent hashing over the prompt
  prefix (system prompt plus the first four messages) onto a pool member, so a
  repeating conversation keeps hitting the same endpoint and reuses that
  endpoint's prompt cache. A busy hashed target moves behind the free members
  (existing busy logic), and the failover chain follows the hashing order.
  Without an `affinityKey` the strategy degrades to the configured order; every
  other strategy is byte-identical to before.
- **Runtime** (shared endpoint load across replicas): a provider instance can
  set `loadSharing: "redis"` (opt-in, with `maxConcurrent`) to mirror its
  in-flight requests and pool claims to Redis (`REDIS_URL`), so every Runtime
  replica sees the cluster-wide load of a shared inference endpoint instead of
  only its own process's requests. Entries are heartbeated and expire after
  30 s, so a crashed replica never
  blocks an endpoint; any Redis error falls back to the process-local count
  (fail-open). Without the field — or without `REDIS_URL` — the busy-aware pool
  selection behaves exactly as before.
- **Runtime** (bounded field tuning): `POST /optimizer/:flowId/run` accepts
  `fieldSearch: true` (opt-in) to tune whitelisted numeric node knobs —
  `maxToolSteps` (1–64), `toolResultBudget.perResultChars` / `perTurnChars`,
  `toolLoopGuard.churnWarnAt` / `churnBlockAt`,
  `historyCompression.thresholdRatio` (0.5–0.9) and retrieval `topK` (1–50) —
  over a small deterministic grid instead of generating prompt variants (no
  LLM call). Only fields the flow actually sets are varied, the churn warn
  value is never proposed at or above the block value in force, and every
  candidate is scored on the same bench (judge score, cost, latency) as any
  other variant. The winning candidate (clears `minScoreImprovement`) is
  recorded on the run as `fieldPatches` in `metadata.$include.patches` format
  (`{ <nodeId>: <partial node> }`), so it can be applied to the flow file
  without losing comments or structure; `fieldSearchMaxCandidates` (default 8,
  max 24) caps the grid budget. Promotion is unchanged: draft plus optional
  canary, never automatic publishing.
- **Runtime** (reflective prompt optimization): `POST /optimizer/:flowId/run`
  accepts an optional `strategy: "reflective"` (opt-in; the default strategy is
  unchanged). The reflective strategy collects the failed cases of the run's own
  baseline evaluation, summarizes each one's debug trace into a compact digest,
  and asks the generator model for a diagnosis plus complete replacement prompts
  (a GEPA-style reflection). Candidates are evaluated on every bench case, a
  per-case Pareto front is recorded on the run
  (`reflectiveDiagnosis`, `reflectivePareto`, `reflectiveParetoWinner`), and
  promotion still follows the existing rules: draft plus optional canary, never
  automatic publishing. If the reflection call fails, the run falls back to the
  default generation and completes normally.
- **Runtime** (code mode — tool programs in the sandbox): an `llm` node can
  set `config.codeMode: { enabled: true, tools: [...] }` to give the model one
  extra tool, `run_tool_program` (ADR 0048). The model writes a short
  JavaScript program that calls the allow-listed MCP tools as async functions
  in sequence inside the code sandbox, so a multi-step job costs one
  conversation turn instead of one per call. Every bridged call passes the
  same chain a `tool` node call passes — human approval, authorization policy,
  argument policies, taint gate, egress DLP, external guardrails, grounding,
  provenance, injection scanning, PII tokenization and the run budget — and a
  tool outside the allow-list is refused at the bridge before the chain is
  consulted. The program talks NDJSON over stdio, is capped at 32 bridged
  calls, and only its final `emit(value)` reaches the model; intermediate
  results never enter the conversation. Code mode pins the sandbox network to
  `none` even on deployments that allow egress, requires `SANDBOX_ENABLED`
  with a reachable container runtime and an assistant-bound session, and
  listing the program run itself still goes through the sandbox approval.
  Without `config.codeMode` nothing changes: the tool does not exist.
  Experimental (see STABILITY.md).
- **Docs** (cookbook recipe 14):
  [`deploy/examples/flows/cookbook/14-code-mode-research.yaml`](deploy/examples/flows/cookbook/14-code-mode-research.yaml)
  is recipe 05 plus the `config.codeMode` key — the same research loop run as one
  sandboxed program, with the requirements, the caps and the digest-shaped prompt
  written out. [FLOW-COOKBOOK.md](docs/FLOW-COOKBOOK.md) documents it together with a
  measured token comparison.
- **Eval** (code-mode token harness):
  `scripts/eval/code-mode-token-compare.ts` replays one six-search research task
  twice — once as the ordinary model-driven tool loop, once as a single tool program
  through the real bridge (real child process, real NDJSON RPC, real tool-call
  plumbing) against a deterministic mock MCP server — and counts tokens with the
  Runtime's own estimator. The recorded replay is 19,556 tokens against 1,385 for the
  same task and the same digest (14.1×), because the intermediate document text never
  enters the model window. Documentation only: the numbers are a deterministic replay
  with no live model and are deliberately **not** published in
  [BENCHMARKS.md](docs/BENCHMARKS.md). Runs in CI with `bun run eval:test`.
- **Runtime** (information-flow attestation in receipts): when a tool-authz
  policy uses `argumentRules`, every evaluated tool call now seals an
  `information_flow` field in its Decision_Receipt (ADR-0047 §4). Per call it
  records the tool ref and node id; per rule-addressed argument the call
  carried it records the argument name, its origin
  (`trusted`/`untrusted`/`unknown`), the SHA-256 hashes of the source refs the
  value was seen in, and the decision the gate reached — `allowed` when the
  origin satisfied the rule, otherwise `approved`, `denied` or `no_gate`.
  Argument values never appear in the receipt, only names and hashes (Req
  15.6). The parent receipt carries every evaluated call in execution order,
  a tool-call child its own entry. `atf-verify` understands the field
  additively and reproduces every sealed source hash with the new
  `--check-sources <file>` option (a JSON map of source refs by SHA-256
  hex); receipts issued without the field keep verifying unchanged. The
  violations-only enforcement path is byte-identical; the attestation runs
  through a separate uncapped evaluation pass only when a receipt sink is
  configured.
- **Runtime** (quarantined extraction step): a tool-less `llm` node can set
  the new `config.quarantine` with a narrow `outputSchema` (ADR-0047 §5). The
  node runs on the structured-output path and its result is checked against a
  closed dialect — enums, numbers, booleans and strings that carry a `pattern`
  or a `maxLength` of at most 200 — before anything is emitted. A parsable
  output outside the dialect is rejected with the new
  `quarantine_output_rejected` diagnostic and the node fails after its
  retries instead of passing the value on; un-parsable text was already
  rejected by the structured path, so no free-form model text ever crosses
  the boundary. Every accepted value is registered in the value-level
  provenance registry as untrusted with the source `quarantine/<nodeId>`, so
  an argument policy on a following tool sees a produced value as untrusted
  content and can deny it. The new module is `graph/quarantine.ts`; the
  schema itself is validated at flow-load time, so an unsupported shape fails
  the flow parse rather than the first execution.
- **Runtime** (trusted-only node context): an `llm` node can set the new
  `config.contextPolicy: "trusted-only"`. The node's prompt then keeps the
  request's own text and the typed values earlier nodes produced, while the
  injected retrieval context and every tool round whose serving MCP server is
  not explicitly `contentTrust: "trusted"` is dropped (an unmapped tool is
  treated as untrusted, same conservatism as the taint rule; a dropped tool
  result takes its assistant `tool_call` round with it so the provider never
  sees a dangling call). Together with `config.quarantine` this is the
  reading half of ADR-0047 §5: a downstream node can act on the quarantined
  facts without ever re-showing the untrusted text to a model. The
  provenance registry is now also built when a flow uses either field, and
  flows that configure neither take the untouched path.
- **Runtime** (claim decomposition for verifiable grounding): the new module
  `graph/claims/decompose.ts` splits an answer into individual assertions
  (`Claim`: `id`, `text`, `char_span` into the answer, `citation_markers`) so a
  later step can verify statements rather than sentences — the first building
  block of ADR-0046. The default decomposer is deterministic and model-free:
  it walks the answer line by line with absolute offsets, drops headings,
  fenced code and the trailing sources section, treats every list item as its
  own assertion, splits paragraphs at sentence boundaries, and splits a
  semicolon or colon enumeration only when every resulting piece still carries
  an assertion, so no fragment of the answer is ever lost. The invariant
  `answer.slice(...char_span) === claim.text` holds for every claim. The
  optional LLM decomposer is used only when the new
  `GROUNDING_DECOMPOSER_MODEL` is set; it must copy each claim verbatim, and
  any rephrasing, overlap, reordering, dropped or invented citation marker
  makes the result rejected and the deterministic claims used instead, with
  the reason recorded in `fallback_reason`. Nothing calls the module yet, so
  no deployment changes behaviour; the verifier and the answer-stage
  integration follow in the next tasks of this phase.
- **Runtime** (claim verifiers for verifiable grounding): the new module
  `graph/claims/verify.ts` adds the `ClaimVerifier` interface
  (`verify(claim, evidence[]) → verdict`, `score`, `evidence_span`) with three
  backends and a fixed preference order. `nli-http` posts one
  premise/hypothesis request per claim carrying all of its passages as pairs to
  the classifier named by the new `GROUNDING_NLI_URL` / `GROUNDING_NLI_MODEL`
  (optional `GROUNDING_NLI_TOKEN`), over the guarded egress client; it reads
  both response shapes a TEI classification head produces — a per-pair
  entailment probability and a full `{label, score}` distribution — and matches
  labels by name, so nothing depends on their order. `llm` asks the existing
  judge model for a structured verdict and the number of the passage it relied
  on. `lexical` reuses `checkGroundedness` as the emergency backend, and is what
  runs when neither of the other two is configured. Two rules hold in all three:
  a verifier that is unreachable or returns something unusable yields
  `unverifiable` with `errored: true` instead of an exception, because a
  grounding outage is a policy question and must not fail a flow; and every
  `supported` or `contradicted` verdict names the passage that produced it, so a
  verdict stays re-checkable. `verifyClaims` aggregates a
  `ClaimVerificationSet` with the per-claim verdicts and a `supported_ratio`
  whose denominator the new `GROUNDING_FAIL_MODE` controls — `open` (default)
  drops claims the verifier could not assess, `closed` counts them against the
  answer. `GROUNDEDNESS_TYPE` accepts the new value `claims`; the default stays
  `lexical`, and because the answer stage is not wired to the verifier until the
  next task, a deployment that sets it today keeps the lexical score and is told
  so by a startup warning rather than being shown a number that was never
  computed. A binary classification head cannot express contradiction, so it can
  only ever report `supported` or `unverifiable`. Experimental — documented
  under "Claim-level grounding verification" in `docs/STABILITY.md` (ADR-0046).
- **Runtime** (claims answer stage and abstention): with
  `GROUNDEDNESS_ENABLED=true` and `GROUNDEDNESS_TYPE=claims`, the groundedness
  gate now verifies the finished answer per claim instead of scoring it
  lexically. The new module `graph/claims/answer-stage.ts` glues the two
  building blocks together at the point the answer is finished — decompose,
  verify against the registered `[n]` passages (full evidence text, chunk and
  character span where the citation carries them), and project the verdict set
  onto the existing `GroundednessResult` contract so trace, SSE and metrics keep
  working unchanged. The gate receives the evaluator as an injected dependency
  (`claimsRunner`) rather than importing the verifier itself, because
  `verify.ts` already imports the lexical scorer from `groundedness.ts` and a
  reverse runtime import would close a cycle; bootstrap wires the two together
  and falls back to lexical scoring with a warning when no verifier can be
  built. In `annotate` mode the verdict summary (verifier kind and model,
  decomposer, per-verdict counts, `supported_ratio`) travels in the debug trace
  and the `groundedness` SSE chunk — both fields additive — and the answer is
  never altered. In `block` mode the existing footer gains the line
  `(verified per claim by <kind>/<model>)`. The new mode `abstain`
  (`GROUNDEDNESS_MODE=abstain`) replaces the answer with a configurable
  abstention response (`GROUNDEDNESS_ABSTAIN_RESPONSE`, default a short
  statement that a reliable answer was not possible) whenever the supported
  share falls below `GROUNDEDNESS_ABSTAIN_THRESHOLD` (default
  `GROUNDEDNESS_PASS_THRESHOLD`; calibrate it against labeled data rather than
  reusing the pass threshold blindly). The response names the unverified
  statements and the consulted sources, and because a live stream cannot be
  retracted it follows the exact timing of the existing block footer: streamed
  as a trailing chunk while the persisted and returned message carries the
  abstention alone. Outside the claims type `abstain` acts like `block` —
  withholding an answer over a lexical heuristic is not the contract — and an
  answer with no sources is never replaced. The new counter
  `aiperator_groundedness_abstain_total` counts replacements; the existing
  `aiperator_groundedness_total` keeps its meaning and counts an abstained
  answer as `failed`. Both new variables are unset by default and every
  deployment ships `GROUNDEDNESS_ENABLED=false`, so nothing changes until a
  deployment opts in. Experimental — documented under "Claims answer stage and
  abstention" in `docs/STABILITY.md` (ADR-0046).
- **Runtime** (receipt grounding attestation): when the claims answer stage
  runs, the Decision_Receipt gains a `grounding` field attesting every verdict
  (T3.5 of ADR-0046). The field is additive — `DECISION_RECEIPT_VERSION`
  stays `1` — and carries the verifier (`kind` and `model`), one entry per
  claim with `claim_hash` (SHA-256 over the claim text), `verdict`, `score`,
  an `evidence_ref` (source, document id, chunk id, character span) and
  `evidence_hash` (SHA-256 over the passage text the verdict read), plus the
  `supported_ratio`. The PII rule decides the shape: neither claim nor
  passage text enters the receipt — a holder who has the answer and the
  source document re-checks every verdict offline, and a receipt from a run
  without the claims stage carries `grounding: null` exactly as before. Only
  the `chat_completion` receipt attests grounding; `tool_call` children
  attest the call, not the answer. For this, `EvidenceSpan` gained the
  optional citation `marker`: `evidence_index` is positional within the
  (possibly marker-filtered) array the verifier saw, so the stable `[n]`
  identity is what maps a verdict back to the right passage, and a span
  without a marker over marked evidence yields no `evidence_hash` rather than
  hashing the wrong text. `atf-verify` verifies old and new receipts
  unchanged and gains `--check-evidence <file>`: a JSON object mapping each
  passage text by its SHA-256 hex; every sealed `evidence_hash` must appear
  and the file's text must reproduce it, so a passage that drifted from what
  the Runtime sealed is reported. Experimental — documented under "Receipt
  grounding attestation" in `docs/STABILITY.md`.
- **Runtime** (governed proxy endpoints for embeddings, images and rerank):
  three new inference-plane routes — `POST /v1/embeddings` and
  `POST /v1/images/generations` (both OpenAI-compatible) and `POST /v1/rerank`
  in the widely used `model` / `query` / `documents` / `top_n` shape — relay a
  single upstream call through ATF instead of letting clients reach the gateway
  directly. They are registered only when the new `PROXY_ENDPOINTS` lists the
  kind and the requested model is mapped in the new `PROXY_ENDPOINT_MODELS`
  (same `model=provider/model` syntax as `PROXY_MODELS`); with neither set the
  routes do not exist at all, and the route reference shows them as a
  conditional group. Behind the existing `/v1/*` authentication and rate
  limiting, every call passes the tenant daily-budget admission check, PII
  tokenization of the outbound text, an audit entry (`proxy.<endpoint>`), cost
  accounting that honours the `LLM_PRICING` overrides, and a
  Decision_Receipt — `kind: "proxy_endpoint"`, the same CBOR/COSE format and
  verification path as a chat receipt — whose id is returned in
  `X-ATF-Receipt`. Rerank upstreams speak both dialects ATF already consumes
  in search: the OpenAI-compatible `results[].relevance_score` form and the
  TEI `texts` request with a bare `[{index, score}]` answer, normalised to the
  documented response. Audio is deliberately deferred: no `/v1/audio/*` route
  is registered (see ROADMAP "Later"). Experimental — documented under
  STABILITY.md.
- **Runtime** (background execution for `/v1/responses`): with a job store
  configured, the OpenAI field `background: true` (like the existing
  `metadata.async` / `X-Async`) submits the run as a durable job, and two new
  endpoints poll and stop it by the id the 202 returned:
  `GET /v1/responses/{id}` renders the job as a `response` object (`queued`,
  `in_progress` with the latest harness snapshot in the additive `progress`
  field, `failed` with the error, `completed` with the translated result),
  `POST /v1/responses/{id}/cancel` moves it to the new terminal `cancelled`
  state — final in the job store (a late `complete`/`fail`/`setProgress` of
  the running attempt cannot overwrite it) and an immediate abort of the
  execution on the replica that runs it. Ownership scoping matches
  `GET /v1/jobs/{id}`: a foreign or unknown id answers 404 without leaking
  existence. Without a job store `background` stays ignored and the routes
  are not registered — the synchronous behaviour is byte-identical to before,
  as is the 202 body (`chat.completion.job`) of the chat route. Control's
  job contract accepts the additional `cancelled` status.
- **Runtime** (content-logging mode per tenant or API key): a tenant — or a
  single API key, overriding its tenant — can set
  `contentLogging: "metadata-only"` so prompt and answer text never persist in
  operational stores. The mode is resolved once per request during
  authentication (the key attribute wins; the JWT path uses a TTL-cached
  tenant lookup) and enforced at the single write point of each store: debug
  traces drop message and node payloads, replay snapshots are stored without
  content, execution-history events are stripped before recording and before
  the live SSE broadcast, shadow sampling skips the run, and the semantic
  cache never ingests it. Replay, the optimizer, and evaluation-dataset
  generation refuse such executions with an explicit hint (HTTP 409, type
  `content_logging_metadata_only`) instead of an empty result. Receipts and
  the audit chain are unchanged — they carry hashes and metadata only. The
  attribute is managed through `POST`/`PATCH /admin/tenants` and
  `POST /admin/tenants/:id/keys` (migration 58, additive, nullable). Default
  `full`: a deployment that sets nothing behaves exactly as before.
- **Runtime** (compliance policy inheritance and scopes): a
  `compliance-policy.yaml` may now set `extends: <ref>` to inherit a base
  policy and `scopes: [...]` to govern only matching requests (ADR-0009
  amendment). `extends` resolves relative to the file, `.yaml`/`.yml`/`.json`
  optional, and must stay inside `FLOWS_DIR`; chains are transitive with
  cycle detection and a depth cap, and a broken link is a load error — the
  same failure semantics as a malformed file (last valid policy stays in
  force on hot reload, admission blocks at startup). The child's rules win:
  data/retention/audit rules replace the base entry for the same key, model
  and approval rules union child-first, `failClosed` and `scopes` are
  inherited unless the child sets them. `scopes` match `tenant`, `flow`,
  `provider` and `model` with `*` wildcards (OR across entries, AND within
  one); a policy without `scopes` is global, and fields a request does not
  carry count as matching, so a scoped policy still governs requests whose
  tenant or flow is unknown and scoping can never open a bypass. The loader
  stores the resolved policy, so the `complianceHash` in every decision
  receipt covers the effective merged rules. A policy file without either
  field parses, evaluates and hashes byte-identically to before (golden-hash
  tests). `deploy/examples/compliance-policies/` ships a neutral template
  library (GDPR-style baseline, self-hosted-only for personal data, approval
  for writing tools) validated by a test so the examples cannot rot.
- **Runtime** (topic guard): flows may declare a top-level `topicGuard` block
  (`allow`, `deny`, `threshold`, `onViolation`, `refuseMessage`) that gates the
  whole execution on embedding similarity of the latest user message. A deny
  example at or above `threshold` (default 0.7) always violates
  (`denied_topic`); with an `allow` list present, a message matching nothing
  above it violates too (`no_allowed_topic`). `onViolation: refuse` (the
  default) answers with `refuseMessage` before any node, span or model call —
  a refusal costs one embedding call and nothing else; `flag` logs, counts
  (`aiperator_topic_guard_total`) and lets the flow run. Example vectors are
  memoised per sentence, so steady state is one embedding per request. The
  guard fails open everywhere: no `EMBEDDING_MODEL`, a failing embedding call
  or a non-string message never block a flow that would otherwise run, and a
  flow without the field never touches the embedder. See
  `deploy/examples/flows/09-topic-guard.yaml`.
- **Runtime** (external guardrails): `GUARDRAIL_PROVIDERS` (JSON list of
  `name`, `url`, `directions`, `failMode`, `timeoutMs`) connects third-party
  guardrail services over one fixed HTTP protocol
  (`docs/openapi/guardrail-api.json`). For each subscribed direction — `input`,
  `output`, `tool_input`, `tool_output` — the runtime POSTs the text plus flow,
  tenant and metadata to the provider and acts on the verdict `allow`, `block`
  or `redact`. Redaction applies provider-reported character spans
  (out-of-bounds dropped, overlaps first-wins, default `[REDACTED]`) before the
  text continues through the pipeline; structured tool values are checked as
  JSON and re-parsed, a redaction that breaks the JSON is treated as a block.
  Multiple providers combine by worst decision (`block` > `redact` > `allow`)
  and maximum score, and their categories surface in the existing risk signals
  (`external:<category>`) and block messages. Calls run through the protected
  egress HTTP client with a per-provider timeout; on timeout, transport error
  or invalid response the per-provider `failMode` decides — `open` (default)
  allows, `closed` blocks — always counted in
  `aiperator_external_guardrail_error_total`. Without the variable no client is
  created and every path is byte-identical to before. The streaming path keeps
  the synchronous output guardrails (the external output check covers the
  non-streaming path); `deploy/examples/guardrail-mock/` ships a neutral
  example adapter.
- **Runtime** (context offload): an LLM node can set `config.contextOffload`
  (`enabled`, `thresholdRatio`, `minItemChars`) to make context relief lossless.
  Above the threshold, large tool results and old messages least relevant to
  the current question (local Okapi-BM25 — no model call, deterministic) are
  parked in a run-scoped store and replaced, in the model-facing copy only, by
  a short `[content offloaded … (key ctx-…)]` placeholder; the model reads an
  original back byte-for-byte with the new `retrieve_content` tool, provenance
  label included. Retrieval re-runs the injection marking with the ORIGINAL
  source ref (validator scan + `TAINT_MODE=on-untrusted-source`), so the store
  is a detour, not a launder. Keys are content hashes, so re-assembling the
  same history yields the same placeholders and the prompt prefix survives;
  the store is bounded (LRU, 64 items / 4M chars) and an evicted key reports
  honestly instead of returning wrong bytes. The newest tool result and the
  current question are never candidates. Stage order: history compression
  first (it must see everything), then offload, then the tool-result budget
  as the final hard cap. Without the config field no store is created, the
  tool never appears and the prompt is byte-identical to before.
- **Runtime** (model catalog): `MODEL_CATALOG_FILE` points at an operator-supplied
  JSON file describing every model — prices (input, output, cache read, cache
  write per 1M tokens), context window, max output and capabilities (vision,
  tools, JSON-schema output, reasoning). The adapter reads both the ATF native
  shape and the community per-token catalog format (`input_cost_per_token`,
  `max_input_tokens`, `supports_vision`, …; per-token prices scaled to per-1M),
  so operators can bind their own copy of that catalog — it is not copied into
  this repository. The catalog feeds cost estimation, context-window resolution
  and capability checks with precedence explicit configuration > catalog >
  built-in tables; a half price (one side missing) never shadows the built-in
  table, and engine-strategy fields (cache scheme, parameter quirks) stay
  engine-owned. Prompt-cache pricing became real: when a price carries
  `cacheRead`/`cacheWrite` and the provider reports the cache breakdown
  (`prompt_tokens_details`, now additively including
  `cache_creation_input_tokens`), the cached prompt subset and cache writes
  bill at their own rates. A broken path or invalid JSON fails startup loudly.
  Without the variable, every cost, window and capability lookup is identical
  to before (snapshot-verified).
- **Runtime** (hierarchical budgets): token limits gained the scopes `apiKey`,
  `tenant` and `provider` next to the existing `global`/`user`/`flow`, cost caps
  (`limitCost`, USD) next to the token cap, and calendar periods
  (`periodKind: "calendar"`) that count against the local day/week/month in the
  IANA zone `LIMITS_TIMEZONE` (default `UTC`) instead of a rolling window.
  Per-key and per-provider rate limits (`limitRpm`, `limitTpm`) reject with
  `429`/`rate_limit_error` and a `Retry-After`; TPM meters actual usage after
  each call. A `provider`-scope budget acts as a pool filter: an over-budget
  provider is skipped while another pool member is available, and a request is
  denied only when every candidate provider is exhausted. Rate-limit counters
  share Redis when `REDIS_URL` is set and warn once at `REPLICAS > 1` without
  it. Spend rows carry the authenticating key (`cost_ledger.api_key_id`), so
  per-key budgets aggregate; `/monitoring/limits` reports the new fields.
  Every default is unchanged — no new limit exists until an operator creates
  one, and rolling limits never consult the time zone.
- **Eval** (groundedness generation): `scripts/eval/groundedness.ts` gained a
  `--generate --runtime-url <url> --model <id>` mode that produces the live
  model answers itself through the OpenAI-compatible
  `POST /v1/chat/completions` (`--token` bearer, `--no-context` to drop the
  retrieval context from the prompt, `--out <file>` to store the answer map for
  offline `--answers` re-runs) and scores them like answers mode. The report
  records the endpoint and model provenance; a non-2xx response or empty
  completion fails the run instead of scoring a missing answer.
- **Eval** (judge v2): the LLM judge gained two opt-in grading modes next to
  the unchanged classic default. `rubric` grades a response per weighted
  criterion (`llmJudge` assertions and judge inputs carry
  `rubric: [{ id, description, weight }]`) via a structured reply; the score
  is the weighted mean and a missing or duplicate grade is a judge error.
  `pairwise` (`createPairwiseJudge`) compares two answers in both
  presentation orders (A/B and B/A) and returns `a`/`b`/`tie` — contradictory
  orders yield `tie`, so position bias cannot invent a winner. Every verdict
  now carries `judge_version`, `judge_model` and a SHA-256 `prompt_hash` of
  the exact prompt. Optimizer runs accept `judgeMode: "pairwise"` (API body,
  `OPTIMIZER_JUDGE_MODE` for autopilot-started runs): auto-promotion then
  additionally requires a head-to-head win rate above 0.5 against the
  baseline. New `judge calibrate --labels <file>` CLI command reports Cohen's
  κ and Spearman's ρ between judge verdicts and human labels.
- **Eval** (abstention threshold sweep):
  `scripts/eval/abstention-sweep.ts` (`bun run eval:abstention-sweep`) takes
  the raw-score capture of a harness run and sweeps `abstention_min_score`
  over a grid, reporting abstention precision and recall, false-answer rate
  and false-abstention rate per threshold — computed by the same
  `abstentionMetrics` a gated live run uses. With `--alpha` it calibrates the
  threshold by split conformal conformity (rank ⌈(1−α)(n+1)⌉ of the
  calibration half's abstain-question top scores) and checks the bound on the
  held-out half; a failed check is reported, not thrown. `docs/BENCHMARKS.md`
  documents the method; no numbers are published until a scored CI run
  exists.
- **Eval** (private goldsets): the retrieval harness scores annotated fixtures
  kept outside this repository at any `--fixture` path, and a goldset can now
  carry an optional `provenance` block (`dataset_id`, `created_by`,
  `annotation_guideline_version`, `license`, `contains_personal_data`). When a
  set is marked `contains_personal_data: true`, reports and error messages
  carry question identifiers only — no question or answer text is ever
  written — and the Markdown report shows a visible personal-data warning.
  `scripts/eval/golden-set/TEMPLATE.private.json` is a fictitious starting
  point; `scripts/eval/README.md` documents the workflow.
- **Config** (stability): default-snapshot tests for the Runtime, Gate and
  Search effective configurations. The effective config for fixed minimal
  environments is compared against checked-in snapshots; existing defaults are
  frozen (regeneration via `UPDATE_ENV_SNAPSHOT=1` can only ADD keys and
  refuses changed or removed ones). Unintended default changes now fail CI.

### Fixed

- **Search**: the stored quantization of an existing collection is no longer overwritten by the
  server default (`QUANTIZATION`) or an `X-Quantization` header on the next ingest. Before, a
  collection without a `bit_vector` column could be flagged `binary` and then fail its upserts, and
  a binary collection could silently lose its two-stage search. Existing collections keep what
  their table has; use `quantization:binary` to convert one.
- **Eval**: `toolCalled` assertions also match tool refs reported in the `server__tool`
  style (agent tool clients flatten MCP refs that way), not only `server/tool`. Bench cases
  that checked a bare tool name counted zero calls although the trace showed the call.
- **Runtime** (code mode egress DLP): the `run_tool_program` bridge reads
  `runtime.toolEgressGuardrail`, which is the guardrail itself — not the agent
  path's `{ guardrail, onFindings }` hook wrapper the bridge had assumed. With
  `TOOL_EGRESS_GUARDRAIL` enabled, every bridged call threw a `TypeError` on the
  wrapper and failed as "Tool execution failed." instead of scrubbing or blocking
  outbound arguments. The bridge now calls `scrub` directly, honours the
  guardrail's `redact`/`block` mode, and keeps the findings counter. The
  guardrail-off path (the default) is unchanged. Regression-tested in
  `src/graph/__tests__/code-mode.test.ts`.

### Security

- **Runtime/Gate/Search**: `ws` 8.23.0 (root override) for CVE-2026-140009.
  `ws` arrives transitively through `mqtt` and `langsmith`; the override pins the
  patched release across the workspace images.
- **Outpost Desktop**: `serde_json` 1.0.157 for RUSTSEC-2026-0649, -0650 and -0659;
  yanked `pin-project-lite`, `serde` and `async-executor` releases replaced.

- **Runtime** (memory poisoning): new `MEMORY_CAPTURE_ON_TAINT`
  (`allow` = default = historical behaviour, `skip` set by the `regulated`
  profiles). With `skip`, an execution whose taint fired stores nothing
  durably: the post-execution memory auto-capture is suppressed and the
  `assistant-learn` node skips its preference writes (operational turn
  bookkeeping is kept), each recorded as a `memory_capture_skipped_taint`
  debug-trace diagnostic plus the
  `atf_memory_capture_skipped_total{reason="taint"}` metric. An injection
  that reaches the model can no longer persist itself as a long-term memory
  or preference. The recall-only `memory` node and the explicit
  `POST /v1/memory` API are unaffected.
- **Runtime** (input guardrails): new `INPUT_GUARDRAIL_MODEL_INVOCATION`
  (`gray-zone` = default = historical behaviour, `always`, `sample`) and
  `INPUT_GUARDRAIL_MODEL_SAMPLE_RATE` (0-1, default 0, only used by
  `sample`). With `always`, the model classifier runs on every request — not
  only when the heuristic reaches `INPUT_GUARDRAIL_MODEL_MIN_SCORE` — so a
  reworded injection the patterns miss still gets a model opinion; the
  combined verdict stays `max(heuristic, model)`. The `regulated` profiles
  set `always`. Only effective when `INPUT_GUARDRAIL_MODEL` is configured;
  otherwise the start logs a warning and the heuristic keeps running.
- **Runtime + Gate** (approvals, four-eyes): new Runtime
  `APPROVAL_REQUIRE_DIFFERENT_APPROVER` (default `false`, `true` in the
  `regulated` profiles) and Gate `policies.approval.enforcementLevel`
  (`warn` = default = today, `strict`). With the Runtime flag on, the
  caller who triggered an execution can no longer approve its own pending
  tool call: an `approved` decision on `/v1/approvals/mine/:id/decide` —
  where the owner-key match proves the decider is the triggering bearer —
  answers 403 and the approval stays pending for a different principal; on
  the control plane an approve requires a verified operator identity, so the
  open plane and the in-chat capability link keep only the fail-closed path
  (denying always stays allowed). With the Gate option at `strict`, a
  production deployment that has approval rules but
  `requireDifferentApprover: false` fails the readiness gate fatally instead
  of warning. Defaults keep today's behaviour unchanged.
- **Gate** (approval tokens, asymmetric): optional Ed25519 signing key
  `policies.approval.signingKey` / `MCPGATE_APPROVAL_SIGNING_KEY`
  (`…_FILE` per ADR-0040). When set, approval tokens are compact JWS
  (`alg: EdDSA`, `kid` = RFC 7638 thumbprint) with byte-identical payload
  claims, and the public key is published at
  `GET /.well-known/atf-approval-jwks.json` (empty key set otherwise), so a
  verifier no longer needs the HMAC secret (ADR-0045). Verification branches
  on the token shape — three segments JWS, two HMAC — with no fallback
  between the key sources; both formats verify while both are configured,
  which is the transition window. Without a signing key everything stays
  HMAC-signed as before. Rotation: `docs/runbooks/approval-token-rotation.md`.
- **Runtime** (value-level provenance, ADR-0047): the new module
  `graph/provenance/` labels string VALUES with their origin for one
  execution — the layer beneath the run-wide execution taint. `labels.ts`
  defines `ProvenanceLabel` (`trust: "trusted" | "untrusted"`, capped
  `sources`) with a join semilattice (untrusted wins, sources merge) and
  `LabeledValue<T>`. `registry.ts` adds the per-execution `ProvenanceRegistry`:
  values are keyed by a normalized SHA-256 (trim, collapsed whitespace,
  casefolded) with a 6-character minimum, and because a model rewrites what it
  forwards, the registry also indexes the entities inside registered values
  (e-mail, IBAN, phone via the existing PII detectors, URL via a local
  pattern) — an argument matches a registered value when it normalizes to it
  or contains one of its entities. Entry and value-length caps evict oldest
  first; a miss is `unknown`, never a silent `trusted`. `collect.ts` records
  the labels where the platform already sees the trust signal: tool results
  (untrusted unless the serving MCP server is explicitly `contentTrust:
  "trusted"` and carries no Gate `_meta` untrusted label — same precedence as
  the taint rule), retrieved chunks (untrusted, `retrieval/<collection>`), and
  the request's own system/user text as the declared trust root. The registry
  is built only when the loaded tool-authz policy uses `argumentRules`
  (none exist yet — the accessor `hasArgumentRules` reports `false` for every
  policy until the next task), so no current deployment tracks any value and
  behaviour is unchanged.
- **Runtime** (argument policies, ADR-0047): a tool-authz rule gains the
  optional `argumentRules` list — per-argument origin gates
  (`{ arg, requireOrigin: "trusted", onViolation: "approval" | "deny" }`,
  default `approval`) evaluated against the execution's provenance registry
  before the tool dispatches, independently of the allow/deny cascade. The
  `arg` address is a name or a dotted path (`filter.tag`); an argument the
  call does not carry is not a violation, a value the registry never saw is
  (`unknown` origin, the safe side). `graph/provenance/enforce.ts` turns a
  violation into a decision the way the taint rule does: `deny` refuses
  immediately, `approval` asks a human through the existing approval gate and
  fails closed on denial, timeout or a missing gate; the outcome is traced as
  an `argument_policy_decision` node diagnostic and counted by
  `aiperator_argument_policy_total`. Enforcement is wired at the tool-node
  boundary only; the LLM tool loop stays a separate opt-in step (ADR-0047 §4).
  A rule set without `argumentRules` parses, evaluates and hashes
  bit-identically to before and builds no registry, so every current
  deployment is untouched.
- **Runtime** (harness taint enforcement, ADR-0047 §6): the new variable
  `TAINT_AGENT_HARNESS=off|on` (default `off`, `on` in the `regulated`
  profiles) routes the agent harness's own delegation decision through the
  same taint approval rule that guards the tool boundary. While the execution
  is tainted, delegating to a worker node that declares a tool without
  `readOnlyHint` needs a human approval and never reaches the target handler
  when denied, timed out or unapprovable — closing the documented gap where a
  prompt injection could steer the planner toward a consequential worker. A
  target that declares no tools, or only tools annotated read-only, stays
  unaffected like a `readOnlyHint` tool call; a target whose annotations
  cannot be read counts as a write (fail safe). Outcomes reuse the existing
  `tainted_write_tool_approval` trace diagnostic and
  `aiperator_taint_approvals_total` metric with the tool ref
  `harness/<target>`, and a tainted gated run selects its tasks one at a time
  like consequential targets do. With the switch off — the default for every
  current deployment — no annotation lookups happen and behaviour is unchanged.

### Docs

- **Docs** (grounding): new [ADR-0046](docs/adr/0046-verifiable-claim-level-grounding.md),
  *Verifiable claim-level grounding* (Proposed). It records the shape of a
  per-claim replacement for the sentence-level lexical gate: atomic claims with
  a character span into the answer and their `[n]` markers, a three-way verdict
  (`supported` / `contradicted` / `unverifiable`) instead of today's
  supported-or-unsupported, a `ClaimVerifier` interface with an HTTP NLI backend
  preferred over the LLM judge on cost grounds, an `open|closed` verifier failure
  policy, a calibrated abstention threshold taken from the T2.2 sweep rather
  than hand-set, and an optional hashed `grounding` section in the
  Decision_Receipt that keeps `version` at 1 because an added optional field is
  not an incompatible change. No behaviour change and no new variable yet — the
  ADR fixes the design before the modules exist, and it states the limits
  (decomposition is itself a judgement, cited evidence is not truth, evidence
  hashes age with the source) as well as what is decided.
- **Docs** (provenance): new
  [ADR-0047](docs/adr/0047-value-level-provenance-and-argument-policies.md),
  *Value-level provenance and argument policies* (Proposed). It records the
  CaMeL-shaped data-flow control the platform is missing between its two
  existing ones: the execution taint (ADR 0032) is a per-run boolean that
  cannot tell a user-typed argument from one a retrieved document dictated,
  and declarative tool authorization (ADR 0011) sees argument names and flat
  constraints but no origin. The ADR adds a two-valued `ProvenanceLabel` with
  a join semilattice, a per-execution value registry keyed by normalized
  content hash plus extracted entities (e-mail, URL, IBAN, phone — reusing
  `findPiiMatches`), additive `argumentRules` on a tool-authz rule with
  `requireOrigin` and `onViolation: approval|deny`, a quarantined `llm` node
  shape returning only schema-typed values, harness-side enforcement behind
  `TAINT_AGENT_HARNESS` (default off), and an optional hashed
  `information_flow` section in the Decision_Receipt that keeps `version` at
  1. The existing taint stays as it is; where both controls apply the
  stricter wins; nothing configured means byte-identical behaviour. No
  behaviour change and no new variable yet — the ADR fixes the design before
  the modules exist, and it states the limits (provenance is best-effort, a
  reformulated value escapes lookup, the trusted user is a policy fiction) as
  well as what is decided.
- **Docs** (code mode): new
  [ADR-0048](docs/adr/0048-tool-programs-in-the-sandbox.md),
  *Tool programs in the sandbox* (Proposed). It records the shape of a code
  mode for tools: a node opts in with `config.codeMode`
  (`enabled`/`tools`), the model then gets one `run_tool_program` tool whose
  JavaScript runs in the existing hardened container, and every tool call the
  program makes returns over a stdio JSON-RPC bridge through the same chain
  the deterministic tool node applies — tool authorization, argument
  policies, taint, approval, egress DLP, trace and audit — so receipts and
  the `information_flow` attestation cover code mode without new fields.
  Allow-list membership is checked before the chain, never instead of it;
  code mode pins `network: none` even where the sandbox allows egress;
  budgets (calls, frame size, output, time) bound the program; the autonomy
  decision of the sandbox policy still gates running model-authored code at
  all, and per-call approvals still gate each consequential action inside it.
  Only the emitted final value reaches the model context — the token
  argument and a security property at once. No behaviour change and no new
  variable yet — the ADR fixes the design before the modules exist, and it
  states the limits (provenance stays best-effort through reformatting, the
  container remains the escape boundary, the debug trace becomes the primary
  diagnostic surface) as well as what is decided.

## [0.32.5] - 2026-12-01

### Changed

- **CI** (retrieval eval): the real-model eval now runs on parallel runners.
  `/v2/retrieve` is split into three shards that the required
  `Retrieval eval (real models)` check merges and gates on all questions.
  The model weights are cached, and the images build while the models load.
  The report-only rerank ablation moved to release tags and manual runs
  (`eval-ablations.yml`). Thresholds and measured configurations are unchanged.
- **Eval harness**: `retrieval.ts` gains `--shard i/n`/`--shard-out` and
  `--merge` for splitting one run across runners with identical results.

### Docs

- **Runtime** (groundedness): the module header of
  `apps/runtime/src/graph/groundedness.ts` described only the lexical
  heuristic ("no embeddings, a judge-based scorer can be layered on later"),
  which has been stale since `GROUNDEDNESS_TYPE` gained `semantic` and `llm`.
  It now documents the two modes (`annotate`/`block`) and the three scoring
  types (`lexical` default, `semantic` via an injected embedder, `llm` via a
  judge model, both falling back to lexical). `docs/CAPABILITIES.md` made the
  same incomplete claim ("semantically or by judge model") and now names the
  lexical default and `GROUNDEDNESS_TYPE`. No behaviour change.

## [0.32.4] - 2026-12-01

### Fixed

- **Runtime** (approvals): the idempotent approval gate now ignores
  free-text rationale arguments (`reason`, `rationale`, `justification`)
  when keying a logical call. The model rephrases these on every retry, so
  a denied write that came back seconds later with a reworded `reason` was
  treated as a brand-new call and spawned another approval card (N-33
  regression). A genuinely different value is still a different action and
  is asked about normally.

### Security

- **Runtime/Gate/Search**: `cross-spawn` 7.1.2 (root override) for
  CVE-2026-137199, a command-injection in batch-file spawning. The package is a
  transitive dependency of `@modelcontextprotocol/sdk`; the override pins the
  patched release across the workspace images.

### Dependencies

- **Runtime**: `ai` 7.0.184, `@ai-sdk/amazon-bedrock` 5.0.150 and
  `@ai-sdk/anthropic` 4.0.111 (pulls `@ai-sdk/gateway` 4.0.157).
- **Control**: `postcss` 8.5.34 (root override).

## [0.32.3] - 2026-12-01

### Security

- **Images**: the `atf-extract` runtime stage now upgrades the Debian
  packages it installs before finishing, so the digest-pinned
  `debian:bookworm-slim` snapshot no longer ships its older `libpam`,
  `zlib1g` and `libzstd1` forever. Closes CVE-2025-6020
  (`libpam0g`/`libpam-modules`/`libpam-modules-bin`/`libpam-runtime`,
  directory traversal), CVE-2026-85091 (`zlib1g`, `gz_vacate` heap
  overflow) and CVE-2026-124851 (`libzstd1`, information disclosure) —
  all flagged by the CI image scan. Build-time assertions fail the image
  if a patched version is missing, so a stale pin is caught in CI rather
  than shipped.

### Dependencies

- **CI**: `github/codeql-action` 4.39.5, `sigstore/cosign-installer`
  4.1.4 and `anchore/sbom-action` 0.24.4 (pins updated across
  `ci.yml`, `release.yml` and `outpost-release.yml`).
- **Runtime**: `ai` 7.0.183, the AI SDK providers
  (`@ai-sdk/amazon-bedrock` 5.0.149, `@ai-sdk/anthropic` 4.0.110,
  `@ai-sdk/azure` 4.0.133, `@ai-sdk/google` 4.0.128,
  `@ai-sdk/openai` 4.0.125), `@langchain/core` 1.5.1 and `hono` 4.13.23.
- **AWS SDK**: `@aws-sdk/client-bedrock-runtime` 3.1179.0 (`gate`,
  `search`) and `@aws-sdk/client-bedrock-agent-runtime` 3.1179.0
  (`runtime`).
- **Control**: `@dagrejs/dagre` 3.1.4, `postcss` 8.5.34.
- **Outpost desktop**: `@tauri-apps/api` 2.12.5.
- **Dev**: `@types/react` 19.3.3 (`control`, `outpost-desktop`),
  `@types/node` 26.6.11, `vitest` 5.1.2, `@vitest/coverage-v8` 5.1.2
  and `@axe-core/playwright` 4.14.1.

## [0.32.2] - 2026-11-30

### Added

- **Runtime** (media): `MEDIA_REQUIRE_AUTH=true` puts `GET /v1/media/:id`
  behind the normal API auth instead of treating the unguessable id as the
  capability. Turn it on where every consumer fetches media through an
  authenticated backend; leave it off for clients whose `<img>` tags cannot
  send a bearer (Open WebUI). Default unchanged: capability URL.
- **Runtime** (approvals): a pending approval now carries `expiresAt`, computed
  as `requestedAt` plus the timeout the gate actually enforces — a per-rule
  `timeoutMs` included, which clients previously had to assume was the global
  one. A server-supplied `expiresAt` can shorten that deadline, never extend
  it, and `GET /v1/approvals/mine` returns the server clock as `now` so a
  client can correct its countdown for clock skew.
- **Runtime** (assistants): client tools — calls the engine hands to the chat
  client over the stream, which executes them in the browser and returns the
  result in the next request — are journaled in `assistant_tool_journal` like
  server tools. The dispatch is recorded as `pending` under the tool name
  `client/<name>`, and the request carrying the result settles it as
  `completed` or `failed` (`{ok:false}` / `{error}` payloads). Tool-usage
  metrics and audits no longer miss every UI action, and a client that goes
  away leaves a `pending` row rather than nothing.

### Changed

- **Runtime** (approvals): approvals are idempotent per logical call —
  `(executionId, tool, args)`. Identical calls issued while one is pending join
  that approval, so a model emitting the same write three times in one step
  produces one card and one decision instead of three; a human who approves it
  approves one action. An identical call after a denial or timeout in the same
  execution is denied immediately, without asking again, with a reason stating
  the action was declined and must not be requested again. A denial is
  remembered for 30 minutes per execution. Calls without an execution id are
  unchanged.
- **Runtime** (monitoring): a failed tool call counts toward the execution's
  `error_count` even though synthetic tool nodes stay out of `node_count` and
  the latency rollup. Before this, a run whose only failure was a rejected tool
  call — including an approval denial — was reported with `error_count: 0`.

### Fixed

- **Runtime** (approvals): a decision made through `POST /v1/approvals/mine/:id/decide`
  is written to the durable audit trail as the regulated action
  `approvals.resolve` with `via: "chat"`, the same action the operator and link
  planes record. The route reports success only once that write succeeded;
  otherwise it answers 503 `AUDIT_UNAVAILABLE`, so an in-chat decision can no
  longer take effect with no trace behind it.
- **Runtime** (approvals): the approval that authorised a journaled tool call is
  recorded on the journal row (`approval_id`), for both a decision relayed from
  the chat client and one awaited from an operator. Auditing which authorisation
  permitted a write no longer requires correlating timestamps.
- **Runtime** (lifecycle): a run the client cancelled — stop button or
  disconnect — is recorded as `aborted` rather than `error`, in the execution
  history, the session status and the assistant turn row. `aborted` wins over a
  later error marker, so the terminal status of a cancelled run stays
  distinguishable from a failed one, and the cancelled turn gets its
  `assistant_turns` row with `aborted = true` and stop reason `client_abort`
  even though the terminal learning node never ran. It is deliberately not
  sampled for quality evaluation. Migration 56 widens the `assistant_sessions`
  status check to allow `aborted`.
- **Runtime** (monitoring): an approval denial or approval timeout is stored as
  a named `node_events.error_message` (`ApprovalDenied` / `ApprovalTimeout`)
  instead of the generic `Tool execution failed.`, so a human "no" is
  distinguishable from a broken tool in dashboards.
- **Runtime** (LLM output): end-of-sequence tokens a provider leaves in the
  response text (`</s>`, `<tool_call>`, `<|eot_id|>`, …) are stripped
  from the end of an answer. Only trailing tokens: inside the text they can be
  legitimate content, and a trailing `</s>` is kept when the answer opens an
  `<s>` strikethrough of its own.

## [0.32.1] - 2026-11-30

### Fixed

- **Runtime** (memory): recalled user memory can no longer be echoed into an answer
  as a "remembered context" block. The injected block is now framed as background
  notes the model must not reproduce, every recognised form of the block is
  stripped from assistant output, and an answer that consisted of nothing but that
  block is dropped with a `memory_context_echo_dropped` diagnostic instead of
  reaching the user as an empty reply.
- **Runtime** (approvals): an approval denial or approval timeout now reaches the
  model as a fixed engine notice — the tool call was rejected by policy, was NOT
  executed and must not be retried — instead of the policy's own JSON. Previously
  the model read the denial payload as tool output and reported the requested
  action as completed.
- **Runtime** (lifecycle): a chat request whose client disconnects is now
  cancelled instead of running to completion. The in-flight model call and graph
  execution abort and the flow is recorded as cancelled with a `client_abort`
  reason, which also stops a disconnected request from holding a global
  concurrency slot.
- **Runtime** (media): image parts that point at this service's own media store are
  resolved to inline data URLs before the model call. A second turn that repeats an
  earlier attachment no longer sends a URL the model cannot fetch, and a media id
  that is gone is replaced by an explicit placeholder instead of a broken
  reference.

## [0.32.0] - 2026-11-29

### Added

- **Runtime** (feedback): end users can rate a single assistant answer.
  `POST /v1/feedback` takes `{ execution_id, rating: "up"|"down", reasons?, comment? }`,
  where `execution_id` is the chat completion `id` (`chatcmpl-<uuid>`) or the bare uuid.
  `GET` and `DELETE /v1/feedback/:executionId` read and retract the caller's own rating.
  A rating is accepted only for an execution whose replay snapshot belongs to the caller
  (same tenant, and the same verified email or subject when the snapshot records a user).
  Any other execution answers 404, the same as an unknown id. Rating the same answer
  again replaces the earlier vote, so a client can store the thumb immediately and add the
  explanation later. The routes are mounted when `REPLAY_ENABLED=true`, because without
  snapshots there is nothing to verify ownership against or to optimize with.
- **Runtime** (optimizer): the self-optimizing loop uses these ratings. Rejected answers
  become "must improve" eval cases: the old answer is passed to the judge as a
  counter-example, never as the reference, together with the users' reasons and
  explanations. Rated cases come before unrated ones, so a bounded `maxSamples` keeps the
  answers users cared about. The users' explanations are appended to the generator goal.
  `useFeedback` (default `true`) and `feedbackOnly` control this per run, and each run
  reports `feedback: { rejectedCases, confirmedCases, comments }`. Operators read ratings
  through `GET /optimizer/feedback` and `GET /optimizer/feedback/summary`.
- **Runtime** (database): migration 55 adds `execution_feedback` with tenant row level
  security, plus a retention target (age purge on `updated_at`, subject erasure on
  `user_id`).

### Fixed

- **Runtime** (memory): recalled memories are injected newest first, each labelled with
  the day it was noted, and the prompt states that the newest entry wins. Recall ranks by
  similarity, so a corrected fact and the stale original used to arrive in whatever order
  their vectors scored; the model then merged the pair into a third, invented fact, which
  auto-capture stored as a new memory — compounding the error on every later turn.

## [0.31.3] - 2026-11-29

### Fixed

- **Runtime** (assistants): a mirror outbox row whose `payload` is stored as a JSON
  string is now unwrapped before delivery. Rows written before the enqueue cast became
  `$7::text::jsonb` hold a double-encoded entry, so `appendProjected` received a string
  where a transcript entry was expected and every delivery of such a row failed. The JSON
  repair migration left `assistant_mirror_outbox` out because it is protected by row level
  security, so the rows are still there and are now read correctly instead of retried
  forever. A row whose payload cannot be parsed at all is retried and then parked — past
  `MAX_DELIVERY_ATTEMPTS` its `available_at` moves out of reach rather than being marked
  delivered, so a poisoned row stops consuming the delivery loop but stays visible as
  undelivered backlog for a later fix.
- **Runtime** (assistants): an assistant turn with no text no longer projects to
  Vectorsearch. A turn that ends in a tool call has empty final content, and the
  Vectorsearch `ingest` tool requires `content` to be non-empty, so the projection was
  rejected with HTTP 400 on every such turn and logged as
  `assistant_transcript_completion_projection_failed`. The transcript record itself is
  still written unchanged — only the retrieval projection is skipped, reported once as
  `assistant_transcript_completion_projection_skipped`.

## [0.31.2] - 2026-11-29

### Added

- **Search** (API auth): an API OIDC issuer can declare `grantScopes` in
  `API_OIDC_ISSUERS` — a space- or comma-separated list of scopes appended to
  every verified token from that issuer. This is for machine clients whose
  identity provider cannot be given the full scope set: an app client that only
  ever receives a read scope still has to reach write endpoints, for example
  when a Runtime projects assistant sessions. The grant is a property of the
  trusted issuer rather than a code-level issuer match, so other issuers keep
  their own scopes untouched, and scopes the token already carries are not
  duplicated. An issuer without `grantScopes` behaves exactly as before.
  SECURITY: this widens access without the provider's knowledge — prefer
  granting the scope at the provider where that is possible, and keep tenant
  isolation enabled so a widened scope cannot cross tenants.

### Fixed

- **Runtime** (assistants): the default Vectorsearch collection for session
  projections is `assistant_sessions`, not `assistant-sessions`. Vectorsearch
  collection names must match `^[a-zA-Z][a-zA-Z0-9_]*$` because each collection
  becomes a `vc_<name>` table, so the hyphenated default was rejected with
  `INVALID_COLLECTION_NAME` before reaching storage — every projection through
  the default failed, surfacing only as a warning
  (`assistant_transcript_*_projection_failed`) while session search quietly
  returned no content results. The underscore spelling is also the name already
  in use by existing deployments, so no data migration is involved. A contract
  test now asserts the default against the Vectorsearch naming rule.
- **Runtime** (transactions): `AGENT_TRANSACTION_ENFORCEMENT=required` fails
  closed only for servers that are part of the transaction mesh, i.e. listed in
  `AGENT_TRANSACTION_AUDIENCES`. Demanding a signed envelope from a peer that
  never advertised the protocol — and cannot read one — adds no integrity, it
  only disables that server's tools. An unset, blank or unparsable audience list
  keeps the previous behaviour, so a malformed list can never become a way to
  opt out of enforcement.

## [0.31.1] - 2026-11-29

### Fixed

- **Runtime** (assistants): the Vectorsearch session projection now honours
  `AGENT_TRANSACTION_ENFORCEMENT=required`. A blanket `catch` around capability
  negotiation turned every negotiation or minting error into a silent legacy
  call, so a peer that does not advertise the transaction protocol — or a
  missing signing key — was downgraded to an unauthenticated request instead of
  failing closed. Negotiation errors now propagate; because every caller treats
  a failed projection as a warning, a rejected projection costs the projection
  and never the assistant turn.
- **Runtime** (assistants): the projection envelope binds the identity the peer
  actually verifies. Vectorsearch is a token-exchange peer, so it authenticates
  the exchanged subject rather than the caller's login `sub`; the envelope
  carried the login `sub` and the peer answered every call with
  `TRANSACTION_IDENTITY_MISMATCH`. The envelope now carries the exchanged
  subject and skips caller-session binding for exchange peers, matching the
  rule flow tool dispatch already follows. The silent fallback above had masked
  this, so session search quietly lost its content results.
- **Runtime** (assistants): each projection dispatch gets its own execution id.
  The transaction budget accumulates usage per execution id and never releases
  it, so the fixed ids — `session-search`, shared by every caller, and
  `session-index-<documentId>` — exhausted `AGENT_TRANSACTION_MAX_TOOL_CALLS`
  (default 100) permanently: after that many dispatches minting failed for good.
- **Runtime** (assistants): projection ledger records no longer copy session
  content. The committed evidence was the peer's result text, which duplicated
  assistant conversation content into `invocation_ledger` (Postgres/Redis);
  only the outcome is recorded now.

## [0.31.0] - 2026-11-28

### Added

- **Runtime** (MCP): `urlTemplateAllowedOrigins` — the origins a `urlTemplate` server may resolve
  to (`scheme://host[:port]`, `*.` wildcard for leading labels). A request whose endpoint matches
  no entry fails before any connection, so a caller cannot send its forwarded bearer, or let the
  model load tool descriptions, from a host of its choice.
- **Runtime** (MCP): `tokenExchange.subjectIssuers` — only caller tokens whose `iss` is listed go
  through the RFC 8693 exchange; tokens of other trusted issuers are forwarded unchanged.
- **Runtime** (MCP): `tokenExchange.audienceByOrigin` — one RFC 8693 audience per resolved
  `urlTemplate` origin, so each deployment behind one template receives a token only it accepts.
  `tokenExchange.audience` becomes the optional fallback.
- **Runtime** (approvals): `APPROVAL_REQUIRE_TOOLS` and a node's `requiresApproval` now gate the
  MCP tools an `llm` node calls (before the call), not only `tool` nodes. When the server asks for
  the same call too, the local decision is relayed once (`APPROVAL_RELAY_LOCAL_DECISION`, default
  on; metric `aiperator_approvals_relayed_total`).
- **Runtime** (approvals): `*` globs in approval patterns (`crm/update_*`, `*_case`); the same
  grammar applies to `PII_VAULT_DETOKENIZE_TOOLS`.
- **Runtime** (eval): bench cases accept `tools` and `toolChoice` (sent as the request's `tools` /
  `tool_choice`), and the `clientToolCalled` assertion checks the client tools a passthrough flow
  handed back, optionally with an argument subset. The HTTP executor reports them as
  `clientToolCalls` and uses the response's `finish_reason` when no trace is available.

### Changed

- **Runtime** (MCP): **breaking** — a `urlTemplate` server without `urlTemplateAllowedOrigins` is
  rejected at config load (see "0.30 → 0.31" in [docs/UPGRADE.md](docs/UPGRADE.md)).

### Fixed

- **Runtime** (OpenAI-compatible chat): a replayed conversation whose last assistant turn holds
  client `tool_calls` that never received a `tool` result no longer poisons the thread. The
  unanswered calls are completed with an error result before the model is called again, so a
  passthrough client that drops a tool round (or abandons it) recovers on its next request
  instead of failing every later turn with a missing-tool-result error.
- **Runtime** (approvals): approvals requested by the injection-taint rule carry the caller's
  owner key, so they appear in `GET /v1/approvals/mine`; an embedded chat that polls it no longer
  only sees them time out.

## [0.30.0] - 2026-11-27

### Added

- **Runtime** (assistants): conversational session metadata. An untitled
  session gets an auto-generated title and tags after its first completed
  turn (`session-metadata.ts`); the title is projected into the Vectorsearch
  session index so a semantic session search matches on it. Run state is
  tracked per session (`running` / `completed` / `error` with an error
  detail) via best-effort status updates that never fail the chat turn.
  Migration 54 adds the `status`, `last_error`, and `tags` columns with a GIN
  index on `tags`.
- **Runtime** (assistants API): `PATCH /v1/assistants/:id/sessions/:conversationId`
  to set a title/tags, `GET .../sessions/:conversationId/messages` to read
  back a session transcript, and a hybrid `GET .../sessions/search` that
  combines a metadata filter with a vector search and degrades to the
  metadata results alone when Vectorsearch is unreachable.
- **Runtime** (assistants API): `POST /v1/assistants/:id/media` uploads chat
  images through a MIME allowlist with magic-byte validation
  (PNG/JPEG/GIF/WEBP); a body whose bytes do not match the declared MIME is
  rejected with `415`.
- **Runtime** (approvals): `GET /v1/approvals/mine` — a caller-scoped view of
  the pending approvals a chat user caused, keyed by the SHA-256 of their
  bearer token, so a user sees and decides only their own approvals.
- **Runtime** (OpenAI-compatible streaming): `reasoning_content` from a
  reasoning model is passed through on streamed assistant deltas.

### Fixed

- **Runtime** (assistants): soft-deleted sessions are excluded from
  `updateSession` and from the hybrid session search, so a deleted session
  can no longer be updated or resurface in results.

## [0.29.0] - 2026-11-26

### Added

- **Runtime** (MCP): an HTTP/SSE MCP server can declare `urlTemplate`
  instead of a fixed `url` — a URL containing exactly one
  `{{requestParams.<dot.path>}}` placeholder that is resolved per request
  from the calling request's parameters (e.g. a per-customer deployment
  endpoint). Templated servers require `forwardAuthToken: true`, are
  excluded from shared-session reuse, and their session and tool-scope
  identity is hashed over token *and* resolved URL, so two deployments
  never share a client. Static servers are unaffected: with no template
  the identity hash is byte-identical to before. Resolution fails closed
  (missing/empty value, malformed URL, non-http(s) scheme, embedded
  credentials).
- **Runtime** (auth): `issuerDefaultTenantMap` — an issuer-pinned default
  tenant for verified tokens that carry no tenant claim. The mapping is
  keyed by the verified token issuer, so a token from issuer A can never
  pick up issuer B's default tenant.

## [0.28.1] - 2026-11-25

### Fixed

- **Gate** (monitor): session and state cookies are now sealed with
  AES-256-GCM under a key derived from `monitoring.oidc.sessionSecret`
  (HKDF-SHA256) instead of a base64url body with an HMAC signature. The
  verified id_token claims a session carries (subject, e-mail, tenant,
  tool scopes) no longer appear in clear text in the browser's cookie
  jar; the GCM tag replaces the HMAC as the integrity check, and forged,
  tampered, or pre-sealing cookies are rejected identically. Rotating
  the session secret (or the monitoring token, for the token-session
  cookie) invalidates cookies sealed under the old key.
- **Extract** (console): a cell-grid table whose cells carry spans
  (objects with `text`/`colspan`/`rowspan`) rendered `[object Object]`
  instead of the cell text.
- Dependency updates: npm and Bun base images (1.4.5), the Tauri stack
  in outpost-desktop (2.12.7), CodeQL action 4.39.4, and the Rust
  advisory fixes RUSTSEC-2026-0592 (`url` 2.5.9) and RUSTSEC-2026-0594
  (`cookie` 0.18.3).

## [0.28.0] - 2026-11-20

### Added

- **Extract** (console): a table block now carries the page region its rows
  occupy. The vision stage locates every Pass-1 table in the deterministic S2
  text geometry (`pdftext -bbox-layout`) by matching its rows to the page's
  text lines and taking the union box of the matched window — no model, no
  guesswork, and deliberately conservative: a table whose rows cannot be
  matched confidently keeps no bbox and is shown as a cell grid, exactly as
  before. The located region is persisted on the `vision1` checkpoint, so a
  resume or reparse stamps it without re-running the analysis, and the console
  gallery renders the crop like it already does for figures. `PIPELINE_REVISION`
  is 2.2.0.
- **Extract** (console): dropping files into *Erweitertes Indexieren* starts
  every upload immediately as a live card inside the drop zone (resumable,
  checksummed chunks); *Job anlegen* activates once all uploads settled,
  creates one job per source and clears the tray for the next batch. The
  figures gallery now also shows tables — cropped when a bounding box was
  located, structured cell grid otherwise — behind one shared lightbox, and
  the jobs view gains the derived *finished* stage (Search accepted the
  final commit) as its headline stage.
- **Monitoring**: failed tool nodes report an optional structural
  `error_class` (error name, HTTP status, upper-case JSON-RPC/peer error
  code) on `NodeExecutionEvent`. Tool failures stay anonymized to the fixed
  message — only machine-readable markers survive, never free text — so an
  input rejection and a transport failure are now distinguishable in
  monitoring without leaking peer detail.

### Fixed

- **MCP**: a tool call rejected by a peer's input schema (JSON-RPC
  `-32602`) or aimed at an unknown tool (`-32601`) fails identically on
  every attempt, but the retry loop replayed it up to `maxAttempts` times
  with the inter-attempt delay on top. Such deterministic input-validation
  failures are no longer retried, and the model receives the peer's
  validation message — what it needs to correct the argument — instead of
  the wrapped retry-exhaustion envelope. Transient failures keep the
  previous retry behaviour.
- **Search**: `renameCollection` and `deleteCollection` only touched
  `vc_<name>`, `vs_collection_config`, and `vs_document_assets`, leaving
  rows in the eleven collection-scoped `vs_*` tables pointing at the old or
  deleted name. Both operations now resolve which scoped tables exist and
  update or delete their `collection` column inside the existing
  transaction; a rename to a taken target name is rejected with
  `409 COLLECTION_EXISTS` before anything is touched. The FTS lexicon cache
  gains `invalidate()` and the stats buffer gains rename/drop handling, so
  neither serves nor flushes a stale collection name.

## [0.27.2] - 2026-11-18

### Fixed

- **Extract** (sub-document split): a split job failed with
  `422 BATCH_VALIDATION_FAILED` on its first batch as soon as the document
  had any assets. Staging derives every asset id from the job's reference
  (`sha256(reference \n localId)`), while the emitter opens each
  sub-document's revision under `reference/<chapter>` and Search re-derives
  the id from the revision's own reference — so every `assets[*].assetId`
  (and figure-block/tile id) mismatched. The emitter now re-derives the ids
  against the stream's reference when it encodes a batch, uploads an asset,
  and reconciles the server's `missingAssets` list; unsplit emits are
  byte-identical to before.
- **Extract** (sub-document asset upload): `putAsset` wrote the document
  reference into the `x-document-reference` header verbatim. A sub-document
  stream's reference embeds its chapter title, which is routinely non-ASCII
  (umlauts, an en dash); Bun rejects such a header
  (`Header 'x-document-reference' has invalid value`), so every asset upload
  for a sub-document failed as a transient error and the emit never committed.
  The header now uses the `base64:` encoding convention that Search's
  `readHeader` decodes transparently, matching `x-figure-id` and the v1
  ingest headers.
- **Search** (Late Chunking migration gap): existing deployments that ran the
  v2 system-table migrations (global v5–v8) before 0.27.0 never picked up the
  `vs_revisions.late_chunking_alpha` / `vs_revisions.document_vector` columns.
  Those steps are recorded as applied and never re-run, and the runtime currency
  check (`revisionSchemaIsCurrent`) did not list the new columns, so the lazy
  ensure path skipped the DDL too. Every v2 ingest then failed `createRevision`
  with `column "late_chunking_alpha" ... does not exist`, leaving the document
  stuck in Extract's writing state and never visible in Search. A new global
  migration (v11) re-runs the idempotent `ensureRevisionSchema` at startup, and
  both columns are added to `REQUIRED_REVISION_COLUMNS` so the lazy path
  reconciles them as well. Additive (`ADD COLUMN IF NOT EXISTS`); a no-op on
  fresh deployments.
- **Search** (dev console): opening a document whose reference contains
  non-ASCII characters (umlauts, an en dash) failed in the browser test page
  with `Network error: ... String contains non ISO-8859-1 code point` — the
  page wrote references, collections, titles, filters, tags and path prefixes
  raw into `fetch` headers, which the browser rejects client-side before the
  request is sent. Free-text headers now use the `base64:` encoding convention
  that `readHeader` decodes transparently, matching the existing `X-Metadata`
  handling.
- **Extract** (concurrent page renders): a job could fail permanently with
  `putAsset(...) failed with HTTP 400: {"error":"vipspng: libpng read error
  ...","code":"ASSET_NOT_DECODABLE"}`. Upload lanes run concurrently, and a
  page asset plus a figure/tile crop of the same page both render that page;
  on a cold miss each lane spawned its own `pdftoppm -singlefile` with the
  same deterministic output name, so two processes wrote one file while the
  other read it back — a truncated PNG whose header still passed `imageSize`
  but failed Search's full decode. `renderPdfPage` now deduplicates in-flight
  renders per page (failures are retried, not cached), and every `renderPage`
  call writes to a per-call unique path, making a file-level collision
  structurally impossible.
- **Extract** (web UI, Neuer-Job queue): sources were uploaded strictly
  sequentially — document 2 only started after document 1's job finished. The
  new-job flow is now split into a concurrent prepare phase (form validation
  plus resumable upload / URL pull) and the sequential job-creation step, and
  sources added while the queue is running are prepared immediately.

## [0.27.1] - 2026-11-17

### Fixed

- **Outpost** (glob filter, CVE-2026-112366): a configured include/exclude
  pattern of the form `+(*)` or `+(*a)` — a repeated extglob whose single
  branch contains a wildcard — made picomatch compile an exponentially
  backtracking regex, so a short crafted path could block the sync loop
  (ReDoS). Picomatch 4.0.7 is the latest release and has no fix yet, so the
  filter now rejects such patterns up front with `UnsafeGlobPatternError`
  before picomatch sees them; multi-branch extglobs (`+(a|b)`, `+(*.tmp|*.log)`)
  and wildcard-free ones are unaffected and stay valid. The guard itself is a
  linear bracket-depth scan, so it adds no backtracking of its own.
- **Extract** (image): the Debian bookworm-slim runtime digest was refreshed,
  picking up apt 2.6.2 with the fix for CVE-2026-109518 (remote code
  execution in apt via hard link reuse during package download retries).

## [0.27.0] - 2026-11-17

### Added

- **Extract / Search** (Document Intelligence v2, Late Chunking): a v2 job can
  carry `lateChunkingAlpha` (request body or `X-Late-Chunking-Alpha` on
  `POST /v2/ingest`). The emitter then sends the document's full text in
  `document.begin.documentText`, Search embeds it once per revision, caches the
  vector on the revision, and blends every freshly embedded chunk vector as
  `alpha * chunk + (1 - alpha) * document` before it is stored. Precedence is
  the revision's own header, then the job's `document.begin`, then the
  deployment-wide `LATE_CHUNKING_ALPHA`. The extract contract is 2.5.0.
- **Extract** (Document Intelligence v2, sub-document split): `subdocumentMaxChunks`
  (request body or `X-Subdocument-Max-Chunks`) splits a very large document into
  independent sub-documents before emission — one Search revision per chapter
  group, each with its own reference `<parent>/<chapter-slug>` and idempotency
  key, so `group by document` groups chapters instead of the whole file. The
  split is planned from the docpass outline (dynamic chapter budgets, hard page
  boundaries for oversized chapters, `teil-N` fallback without an outline),
  frozen into the job once derived, and reused by every later attempt. The
  parent reference itself is not indexed when a split is active.
- **Search** (embeddings): `MAX_CLIENT_BATCH_SIZE` caps how many inputs a single
  embedding request carries, independently of the provider's own limit, so a
  large document batch is split into several client requests instead of one
  oversized call.

### Fixed

- **Search** (references): a document indexed without a leading slash
  (`docs/a.pdf`) was counted by `/folders` but missing from the folder listing,
  because the listing matches `base_ref LIKE prefix || '/%'` while producers are
  inconsistent about the leading slash. A reference is now canonicalised to NFC
  with a rooted leading slash on every write — including the v2 revision path,
  which did not canonicalise at all — and every read argument the same way.
  Collection migration v15 and global migration v10 rewrite existing rows to the
  rooted form and fail loudly on a collision rather than dropping a row;
  `vs_document_sources.requested_reference` keeps the producer's spelling for
  provenance.

### Changed

- **Dependencies**: all open Dependabot updates applied — the ai-sdk and
  langchain groups, AWS SDK 3.1169.0, redis 6.3.1, express-rate-limit 8.7.4,
  undici 8.12.4, hono 4.13.16, next 16.4.6, control dev tooling, the
  `node:26.13.1-alpine` base images, `tauri-plugin-notification` 2.8.1, and
  `Azure/setup-helm` v5.1.0 in the release workflow.

## [0.26.0] - 2026-11-12

### Security

- **Runtime** (PII vault): a vault token id could contain a run of digits that
  the phone-number detector recognises, so a second detection pass over already
  tokenized text cut the placeholder in half and left it unresolvable. Token ids
  with four or more consecutive digits are now redrawn.
- **Runtime** (approvals): a single `GET` on the in-chat approval link used to
  resolve the approval, so a link preview, prefetcher or security scanner in a
  chat or mail client could approve a consequential tool call without anyone
  clicking (`rel="nofollow"` does not prevent such a fetch). Approval links are
  now two-step by default: the first click renders a script-free confirmation
  page, and only a second click carrying a signed `confirm` value — an HMAC over
  the approval id, the decision and the link expiry, valid 120 seconds —
  resolves the request. This applies to every `GET` caller, an authenticated
  operator included; the Control dashboard keeps its one-step `POST` route. It
  also applies without a configured link secret (the confirmation is then signed
  with a random per-process key), and a link to an approval that is already
  resolved shows the outcome instead of a question. Set
  `APPROVAL_LINK_CONFIRM=false` to restore the one-click links.
- **Runtime** (approvals): the capability token carried by the in-chat approval
  widget and decision links was minted with a fixed one-hour expiry, so it outlived
  a short approval by up to an hour while remaining a live credential in chat
  history, access logs and the widget's `Referer`. It now expires with the approval
  it authorizes — the gate's own `APPROVAL_TIMEOUT_MS`, or a compliance-policy
  `approvalRules[].timeoutMs` override (ADR-0009) — plus a 60 second grace. Because
  a chat keeps the widget open past that point, an expired-but-genuine token still
  renders the approval's final state (no buttons, no request details) instead of a
  401; deciding continues to require a valid token.

### Added

- **Runtime** (trust-proxy mode, experimental): ATF can sit in front of AI clients
  that already exist (ADR 0038, [docs/TRUST-PROXY.md](docs/TRUST-PROXY.md)).
  `PROXY_MODELS` maps model names a client sends (`claude-*`, `gpt-4.1`) to a
  provider instance and model; such a request runs a built-in pass-through flow
  (`__proxy__.<n>`) under every engine control — guardrails, PII vault, budgets,
  admission, receipts — with the client's tools passed through. Real flows always
  win over a mapping; exact names are listed in `GET /v1/models`.
  `POST /v1/messages` serves the Anthropic Messages API (JSON and SSE) by
  translating onto the unchanged chat pipeline, accepts `x-api-key` on that route,
  and refuses fields it cannot honour (`thinking`, `cache_control`, `top_k`,
  `metadata`, server tools, …) with a 400 that names the field. New preset
  `ATF_PRESET=trust-proxy`.
- **Gate**: imported MCP tools (`mcpServers`) keep the downstream server's
  annotations, can require scopes (`mcpServers[].requiredScopes`, per tool
  `overrides[].requiredScopes`), and a downstream MCP server inside the network
  can be reached with `mcpServers[].server.allowPrivateAddress` (RFC 1918 /
  unique-local for that exact host; loopback and metadata stay refused). New
  blueprint `deploy/blueprints/gate-mcp-proxy/`: an existing MCP server behind the
  Gate for agent clients.
- **Runtime** (PII vault): `PII_VAULT_SCOPE=messages+context` also tokenizes tool
  results and retrieved chunks before they enter the model context, after the
  injection scan and citation registration (ADR 0036, step 4). Citations streamed
  to the caller keep the real text; a detector failure under
  `PII_DETECTOR_FAIL_MODE=closed` fails the tool call or retrieval instead of
  sending plaintext. Default `messages`, unchanged.
- **Runtime** (decision receipts): with `DATABASE_URL` the transparency log is
  shared by all replicas (ADR 0039). Appends run under an advisory lock, leaf
  order comes from `receipt_log`, and every replica proves against the same tree,
  so the `REPLICAS > 1` warning for receipts is gone. Formats are unchanged;
  receipts and proofs issued before stay valid with `atf-verify`. Upgrade
  receipt-issuing replicas together, and note that receipt issuance now depends on
  the database being reachable.
- **Runtime** (PII vault): placeholders now carry the type of the value they
  replace (`[[PII:EMAIL:…]]`), and a value that occurs several times in one
  execution keeps one placeholder, so the model can tell an address from a name
  and two mentions of one person from two people (ADR 0036, steps 1–2). Both are
  on by default and switch off with `PII_VAULT_TYPED_TOKENS=false` and
  `PII_VAULT_CONSISTENT_TOKENS=false`; the untyped form is still restored in
  responses. Reuse never crosses executions, and the in-process value map is
  cleared with the execution.
- **Runtime** (PII vault): `PII_VAULT_DETOKENIZE_TOOLS` lists tools (same
  patterns as `APPROVAL_REQUIRE_TOOLS`) whose arguments get the real values back
  immediately before the call — after egress DLP, taint and approval checks —
  so a lookup by e-mail address works with the vault on (ADR 0036, step 3).
  Approval prompts, audit records, debug traces, the tool journal and receipts
  keep the placeholder form. The list is empty by default; every listed tool and
  its backend receive personal data. New counter
  `aiperator_pii_vault_tool_detokenized_total{tool}`.
- **Runtime**: the audit trail can be pushed to an external SIEM. With
  `AUDIT_FORWARD_URL` (HTTPS webhook, `AUDIT_FORWARD_TOKEN` as bearer,
  `AUDIT_FORWARD_BATCH_SIZE`, `AUDIT_FORWARD_INTERVAL_MS`) a background loop
  ships `audit_log` entries as NDJSON batches through the Egress_Guard. The
  send position persists in the new `audit_forward_state` table (migration 53)
  and advances only after the target answered HTTP 2xx, so delivery is
  at-least-once with no gap across restarts; with several replicas exactly one
  sends (advisory lock `atf:audit_forward`). A rejected or unreachable target
  becomes retrying backoff and the `aiperator_audit_forward_lag` gauge instead
  of data loss. Forwarding needs the durable (Postgres) audit log; private
  addresses stay blocked without `EGRESS_ALLOW_PRIVATE_HOSTS`. A request is
  abandoned after 30 seconds, failures are counted in
  `aiperator_audit_forward_failures_total{reason}`, and only the operator
  database role may write the position.
- **Runtime, Gate, Search, Extract, Control**: every service secret can be
  supplied through a file instead of the environment variable itself (ADR 0040).
  Setting `<NAME>_FILE` to the path of a mounted secret — a Kubernetes projected
  volume, a Swarm secret under `/run/secrets/` — replaces `<NAME>`; the value is
  read once at startup, one trailing line ending is stripped, and an unreadable
  or empty file fails startup with the path in the message rather than falling
  back to an empty credential. Setting both `<NAME>` and `<NAME>_FILE` is a
  startup error naming both. The Helm chart needs no new keys: pass the mount
  through each service's `extraEnv`, `extraVolumes` and the new
  `extraVolumeMounts` pass-through. Rotation remains a restart, so the existing
  runbook applies unchanged. The file form also covers the connection URLs that
  carry a password (`DATABASE_URL`, `DATABASE_OPERATOR_URL`, `REDIS_URL`,
  `POSTGRES_URL`, `EXTRACT_DATABASE_URL`, `RATE_LIMIT_REDIS_URL`,
  `MCPGATE_TRANSACTION_REDIS_URL`), `AUDIT_ANCHOR_SECRET`, `API_KEY_PEPPER`,
  `OPERATOR_TOKENS` and `STATS_QUERY_PEPPER`, and in the Gate every `${VAR}`
  reference in the YAML configuration and every `clientSecretEnv`, so an
  operator-named database password can be mounted as well.
- **Control**: the dashboard opens on an overview page. `/` and the brand link
  now lead to `/overview`, which aggregates seven read-only tiles — readiness,
  open approvals, governance posture, flow health, providers, MCP servers and
  usage — each read from an existing Runtime endpoint (no new backend route) and
  each linking to the page that owns it. Every tile degrades alone: a slow
  endpoint shows a skeleton, an unauthorized one says so, and a service that was
  never deployed — `/mcp/servers`, the posture report — renders an empty state
  naming that cause instead of an error, because an optional service being absent
  is not an outage. The overview is the first group in the sidebar, the ⌘K
  palette and the breadcrumbs, and every string ships in both catalogues.
- **Runtime, Control**: a services page for operator-facing service UIs. The
  Runtime accepts a `SERVICE_LINKS` JSON array (`name`, `kind` of
  search/extract/gate/other, absolute `url`) and serves it — alongside the MCP
  servers and their live connection status, without headers or tokens — on
  `GET /monitoring/services` behind `monitoring:read`. A link with an active
  scheme (`javascript:`, `data:`) or with credentials in the URL is rejected at
  startup, and `APP_ENV=production` additionally requires `https://`. Control renders both in a new `/services`
  page: each link opens in a new tab with `rel="noopener noreferrer"` after a
  second client-side scheme check, and each MCP server shows connected or
  unreachable.

- **Docs**: `docs/BENCHMARKS.md` publishes the measured evaluation numbers with
  their raw report files, committed under `docs/benchmarks/` in dated snapshot
  directories. Retrieval (eight configurations of the golden set and the German
  variant set, bge-m3 on CPU), the gate margins of the three threshold files, and
  the two scorer self-checks are each reported next to the file they were read
  from, with the CI run that produced them. What was never measured is listed as
  unmeasured instead of estimated: extraction quality on real documents,
  table-cell and BPMN metrics, groundedness of real model answers, abstention
  with a score gate, and any throughput or capacity figure. The reranker's
  per-query cost is reported in full — about 15 s p50 on a shared CPU runner,
  stable across three runs — together with the open question of why an older
  configuration measured three orders of magnitude faster.

- **Docs**: `docs/compliance/` maps ATF controls onto four frameworks an operator is
  likely to be asked about — ISO/IEC 42001, NIS2, DORA and BSI C5 — in the same shape
  for each: the topic, the ATF control that serves it, the settings that make it
  binding, and the endpoint, artefact or metric to hand an assessor. Every row links
  the control to the section of `docs/CAPABILITIES.md` that documents it, so the middle
  column is checkable rather than assertive. Clause and article references are
  deliberately `TODO(human)` throughout: the mapping is a draft, not legal advice, and
  the standard texts are not reproduced here. Management-system duties a product cannot
  own (scope statements, training, notification to an authority) are recorded as not
  covered, which is where an operator's own documentation starts.

- **Docs**: `docs/FLOW-COOKBOOK.md` is the pattern half of the flow documentation — twelve
  recipes (classifier routing, model pools and sticky conversations, cheap-to-strong cascade,
  RAG with a runtime source check, bounded tool loops, sub-flows and prompt files, variables and
  calculations, parallel fan-out, an approval-guarded write, image inspection, small local model
  switches, node failure policy), each stating the failure mode it prevents and what silently
  does nothing when its precondition is missing. Every excerpt is taken from a complete flow
  under `deploy/examples/flows/cookbook/`, all twelve validate (`12 valid, 0 invalid,
  0 warning(s)`) and are wired into the CI flow step. The directory is deliberately invisible to
  a running stack — the flow collector does not recurse — so patterns can be validated without
  twelve more entries in `GET /v1/models`, and it carries its own `model-shortcuts.yaml` so a
  recipe never depends on a shortcut the examples above happen to define.
- **Docs**: `docs/tutorials/first-assistant.md` builds one assistant end to end on the
  quickstart — a document ingested, retrieved and cited, a tool call parked until a
  named person approves it, and the signed receipt verified offline — and names the
  boundaries honestly: the mock proves the governance path, not answer quality. Every
  command on the page was executed against the stack and the output shown is that run's.
  It comes with `deploy/examples/compose.rag.yaml`, a two-line overlay that switches
  retrieval on (without it a `retrieval` node is a silent no-op), and
  `deploy/examples/flows/08-first-assistant.yaml`, the retrieval → answer →
  approval-guarded tool flow the tutorial reads line by line.
- **Deploy** (`deploy/examples`): the quickstart can run on the published images
  instead of building them. `compose.images.yaml` is an overlay that `!reset`s
  every `build:` section and points each service at
  `ghcr.io/abillify/atf-<service>:${ATF_VERSION}`, so both paths share the same
  service definitions, flow files, mock model and health checks — and editing a
  flow still hot-reloads, because that is a Runtime property rather than a
  dev-server one. The released Control bakes no backend URL into its bundle and
  calls relative paths on its own origin, so the overlay also adds a
  digest-pinned Caddy router that puts the UI and the Runtime behind one origin
  the way the production deployments do and leaves the Control itself
  unpublished. `ATF_VERSION` in `.env.example` is a new `verify:version`
  occurrence, which keeps a checkout from pulling images for a different release
  than the code it is reading.
- **Deploy** (`deploy/examples`): the quickstart now demonstrates governed tool
  use rather than describing it. Gate arrives with two tools over a preloaded
  demo table — `gate/ticket_lookup` (read) and `gate/ticket_create` (write) —
  registered through the new `flows/mcp.yaml`, and the model mock answers the
  first turn with a real tool call instead of prose only. The tools read the
  caller's name from the token (`:ctx.username`), never from the model, so
  changing the prompt cannot widen the query. `flows/04-tool-use-with-approval.yaml`
  shows both shapes side by side: a lookup the model may take by itself inside an
  `llm` node, and the write declared as a `tool` node, which is the shape
  `APPROVAL_REQUIRE_TOOLS` binds. Because Runtime consults that gate inside
  authorisation, the runtime service runs with `AUTHZ_ENABLED=true` and no policy
  file behind it — every flow is still admitted, only the approval rule pauses a
  call — and `APPROVAL_TIMEOUT_MS` is raised, since the 30 second default expires
  before a person has read the request in Control. A denied call writes nothing,
  and a timeout rejects. `README.md` walks the round trip through
  `GET /monitoring/approvals` and the widget, and names the limit plainly: every
  caller of this stack presents the same static token, so everyone here is one
  identity until `AUTHN_MODE=oidc` replaces it.
- **Deploy** (`deploy/examples`): retrieval now answers and cites out of the box.
  A one-shot `seed` service posts the new `demo/handbook.md` — invented
  field-service policy for an invented company — into Search's `handbook`
  collection once Search is healthy, and the Runtime starts only after it, so the
  retrieval flow has a document to find on its very first request. The seed is
  idempotent: re-posting the same file replaces the document rather than
  duplicating it. Reaching Search was the missing piece — a `ragProfiles` plan
  compiles into `vectorsearch/search` tool calls, so `flows/mcp.yaml` registers
  Search's own MCP endpoint under exactly that name and
  `EGRESS_ALLOW_PRIVATE_HOSTS` names `search` beside the model mock and the Gate.
  The mock model answers a grounded prompt with one sentence copied out of the
  seeded document, cited as `[1]`, which shows the citation path without a real
  model and nothing beyond it: the passage is invented and the embedding is the
  three-dimensional test vector, so the scores still say nothing about relevance.
  `README.md` walks the request, and the Quickstart stack job in CI fails if the
  answer stops citing the seeded document.
- **Deploy** (`deploy/examples`): `tour.sh` shows the three claims ATF's pitch
  rests on in one five minute run against the quickstart, and prints the evidence
  instead of asserting it. It reads `GET /monitoring/posture` first and refuses to
  continue unless `pii_vault`, `approval_gate` and `receipts` are `ok`, then (1)
  sends a message containing an e-mail address and an IBAN to the new
  `flows/07-model-echo.yaml` — whose `echo` model in `model-mock.py` replies with
  the messages it was handed — and shows the sealed Debug_Trace holding
  `[[PII:…]]` where the address was while the caller's answer holds the cleartext
  again; (2) parks one `gate/ticket_create` call and approves it, then parks a
  second and waits, so the same run contains both a decision and an unanswered
  request recorded as `approved: false, timedOut: true`; (3) fetches the
  execution's receipt and JWKS and runs the shipped `scripts/atf-verify.ts` twice,
  expecting exit 0 on the genuine receipt and exit 1 on a copy with one byte of
  the COSE payload flipped — tampering with `cose_base64` rather than the display
  `payload`, because the verifier reads the signed bytes. Exit codes are 0 for
  every claim shown, 1 for a step that did not behave as documented and 2 for a
  wrong invocation or an unreachable stack. `TOUR.md` explains what each step
  proves and what the stack deliberately does not show. Supporting it: the stack
  now enables `PII_VAULT_ENABLED` and `DECISION_RECEIPTS_ENABLED`, and a one-shot
  `receipt-key` service writes a throwaway Ed25519 seed into a volume on first
  start — unprotected, never rotated, deleted by `down --volumes`, which is why
  the docs name it a demo key and point at the rotation runbook instead of
  imitating a production key source. `ATF_APPROVAL_TIMEOUT_MS` in `.env.example`
  lets a demonstration shorten the ten minute default without editing the
  compose file, and the CI flow-validation step now passes the `quickstart`
  provider instance that `07-model-echo.yaml` is the first example flow to name.
  The Quickstart stack job runs the tour itself: documentation that executes is
  gated like documentation that does not, so a vault, approval or receipt
  regression fails CI rather than a demo.
- **Docs** (ADRs 0036–0044): nine architecture decisions, all `Accepted`.
  Implemented: the PII vault beyond the model boundary (0036), trust-proxy mode
  (0038), the shared receipt transparency log (0039) and secrets from files
  (0040, layer 1). Decided, with an implementation plan in the record: the
  knowledge base in Control through a read-only Runtime proxy with a
  `knowledge:read` permission and `purpose: "operator-read"` transaction tokens
  (0037); external key management through a `KeyProvider` seam, evidence keys
  first (0040, layer 2); a channel interface extracted from Rocket.Chat with
  generalised channel tables, then Slack, then Teams (0041); OIDC claims for
  entitlements plus a deprovisioning endpoint instead of a SCIM server (0042);
  flows as A2A agents over JSON-RPC, checked against A2A 1.0.0, with flow skills
  only on the authenticated extended card (0043); and MCP elicitation as an
  optional surface for Gate approvals that never bypasses separation of duties
  (0044).
- **Docs** (`ROADMAP.md`, `SUPPORT.md`, `GOVERNANCE.md`): a reader who decides
  whether to adopt ATF could see what it does today but not where it is going,
  who answers questions, or how a decision gets made. `ROADMAP.md` states the
  direction with each item marked shipped, in progress, proposed or explicitly
  out of scope, and names what is *not* planned so an evaluation does not have to
  ask; `SUPPORT.md` says where to ask for help and what response a community
  issue, a bug and a security report can expect; `GOVERNANCE.md` records who
  maintains the project, how a change is accepted and how conflicts are resolved.
  All three are linked from `README.md` and `docs/README.md` next to the existing
  governance documents.
- **Deploy** (`deploy/blueprints`): three worked configurations show how the
  example flows and the reference configurations fit together for a real
  deployment, which neither covers because both stay deliberately generic.
  `research-assistant/` is a multi-stage flow — a planner narrows a question, a
  tool loop researches it, a verifier rejects unsourced claims, an answer stage
  writes the reply — with the prompts as separate files and a harness bounded by
  `maxIterations`, `maxTimeMs` and `maxStagnantIterations`; `gate-sql-profile/` is
  a Gate configuration for a read-mostly SQL profile, where the one write tool is
  the only one behind an approval card that quotes the arguments rather than a
  description of them, with the rate limit, host allowlist and proxy settings a
  public endpoint needs; `dms-mirror/` is an Outpost that mirrors a document
  store into a collection and deletes nothing without an operator's confirmation.
  Every value was verified against a loader in this checkout, not from
  documentation: the flow validates with and without a model provider configured,
  the Gate configuration was run through `scripts/atf-doctor.ts`, and the Outpost
  file through `loadConfig()`. The measured doctor output — clean in development,
  refused in production until `auth.mode`, `tenantIsolation` and the host
  allowlist are set — is printed in the blueprint, because a configuration that
  admits what it is not ready for is more useful than one that looks finished.
  Each README names the field to change, the secret to supply, and the check to
  run before a rollout; CI validates the blueprint flows alongside the examples.

### Fixed

- **Tooling**: the route reference and the OpenAPI catalog only recognised a
  router created inline in `app.route(...)`; a router held in a variable lost its
  routes from `ARCHITECTURE.md` and `docs/openapi/runtime.json`.
- **Control** (accessibility): status labels failed WCAG AA contrast in the
  light theme. The token DEFAULTs for `success`, `info`, `subflow` and
  `accent-2` sat at 4.0–4.3:1 against a card, and badge labels compounded it —
  their surface was a 20 % wash of the theme-*fixed* `*-solid`, which pulled
  `text-success` down to 3.62:1 — while dark `--copilot` reached only 4.06:1 on
  its own `--copilot-soft`. Badge labels and the boundary-panel role badges now
  use the documented `*-soft` surface, and the four light DEFAULTs plus dark
  `--copilot` moved to the lightness that clears 4.5:1 on both the card and
  their own soft tint; the visible hue is unchanged. The promise in
  `docs/UI-STYLE-GUIDE.md` that the tokens guarantee body-text contrast is now
  enforced: `apps/control/src/__tests__/token-contrast.test.ts` recomputes
  every family against both themes from `globals.css` itself, and
  `e2e/a11y-sweep.spec.ts` is clean on all 30 routes (it had flagged the
  overview and, through the shared badge, the posture page).

- **Runtime** (tests): the check that validates every example flow validated
  every YAML file in `deploy/examples/flows` — including the reserved non-flow
  config a flows directory may legitimately hold, which is where the MCP server
  list lives. It now skips exactly the base names the flow loader skips, through
  a new exported `isReservedFlowBase`, so the two cannot drift apart again.

- **Runtime** (approvals): the in-chat approval link
  `GET /monitoring/approvals/:id/decide` accepted a `?by=` query parameter even
  when the caller was an authenticated operator, so the resolved decision and
  the audit entry could carry a freely chosen reviewer name. An authenticated
  identity is now authoritative — `?by=` is ignored and the audit entry records
  the real one in `details.authenticatedAs`. On the open plane (no RBAC) the
  previous precedence is unchanged.

### Changed

- **Runtime, Extract** (internal): three oversized modules are split by topic
  without code changes — `graph/agent-tools.ts` into hooks, citations, client
  tools, media and image inspection; `mcp/wrapper/client.ts` into the service
  contract, error classification and pure helpers; `jobs/job-runner.ts` into its
  config types and page helpers. The original modules re-export everything that
  was public, so imports elsewhere are unchanged.

- **Runtime** (approvals): the approval text rendered into the chat and the pages
  of the in-chat widget are no longer hard-coded German. Both read from one message
  catalogue (`apps/runtime/src/graph/approval-messages.ts`), which ships `en` and
  `de`. **The default language of the in-chat approval message is now English**;
  set `APPROVAL_MESSAGE_LOCALE=de` to keep the German message. The widget inherits
  the setting, so a single approval interaction never mixes languages, and the
  rendered HTML declares the matching `lang`.
- **Docs** (`docs/CAPABILITIES.md`): the capability overview advertised an
  OpenAI-compatible embeddings endpoint that the Runtime does not serve — the
  generated route table in `ARCHITECTURE.md` has never listed `POST
  /v1/embeddings`. Both places that made the claim now name only the endpoints
  that exist and state that embeddings are computed internally for retrieval and
  caches (`EMBEDDING_MODEL`) rather than offered as an API.
- **Docs** (`docs/CAPABILITIES.md`, `ARCHITECTURE.md`): the compliance section
  stated there was "no mandatory-policy mode yet". There is: with
  `COMPLIANCE_POLICY_REQUIRED=true` the Runtime refuses to start without a loaded
  `compliance-policy.yaml` in the production profile (a warning elsewhere) and
  readiness reports `compliance_policy: missing`. The text now says that, and
  states the limit the old sentence was reaching for: the flag gates startup and
  readiness only, so deleting the policy file from a running instance still
  disables the policy until readiness or a restart reports it.
- **Docs** (`docs/OPERATIONS-TCO.md`): the TCO guide told operators that Extract
  sends **every page** to the vision model. On the v2 path the deterministic text
  fast-path (`TEXT_FAST_PATH`, on by default) builds a `text` page's blocks from
  the PDF text layer with no model call, and BPMN, e-mail and chart-free XLSX
  are parsed natively without ever reaching it. §4.1 now describes which pages
  reach the model and which do not, the ingest formula carries a
  `fast_path_share` factor, the existing-controls list names the fast path and
  the native parsers, and the previously unnumbered "Cost levers in the Runtime"
  section is §7 with "Operating effort" following as §8.
- **Runtime** (config): the header comment in `config/profiles.ts` claimed the
  platform exposes ~130 environment variables; the generated reference lists
  several hundred. The comment no longer carries a number that goes stale on
  every release and points at `docs/CONFIGURATION.md` instead.
- **Repo tooling** (`preflight`): `release-preflight.ts` gains `--quick`, which
  runs the fast gates only — `verify:spdx`, `verify:version`, the three
  generated-reference checks, `check:links`, `lint:baseline`, `typecheck`,
  `test` — and skips the build, budgets, contracts, and the release-facing
  tree and secret scans. `bun run preflight` is that mode, and CONTRIBUTING.md
  now opens with it: the checklist asked for 21 commands where CI runs one
  script, so contributors either ran a subset they remembered or paid for the
  full release gate on a docs change. `--skip` works in both modes.
- **Docs** (README, CAPABILITIES): "sandboxed plugins" described more isolation
  than ADR 0006 grants. Plugin isolation is opt-in (`PLUGINS_SANDBOX`, off by
  default, so in-process plugins keep full privileges), it is a Bun Worker
  thread rather than a process or container, and the name allowlist is a
  separate control from the sandbox. Both texts now say what is there and what
  is not, and link the ADR.
- **Runtime** (PII vault): `PostgresPiiVaultStore.put` issued one `INSERT` per
  entry, so a message that tokenized 1 200 spans cost 1 200 sequential queries
  on the request path before the first provider call. Entries now go out as one
  multi-row `INSERT … ON CONFLICT (token) DO NOTHING` per 500 entries — three
  statements for the same message. Column order, the per-entry AAD binding
  `(executionId, token)`, and the durability contract are unchanged: the first
  failing statement stops the loop rather than retrying a down database 1 200
  times, a warning is logged, and the in-memory mirror still resolves every
  entry for the execution.
- **Docs** (CAPABILITIES, ADR-0036): the PII vault section claimed the vault
  keeps PII out of provider calls without saying which paths it covers. A new
  "Boundaries" list states the current reach exactly: inbound message text and
  therefore tool arguments are tokenized, tool results and retrieved content are
  not — a tool return value re-enters the model context as a `role: "tool"`
  message and retrieval chunks come from the index, neither of which references
  the vault. It also records that every occurrence gets its own token, that the
  mapping is cleared in the `finally` of each execution while the value-free
  action summary survives in a bounded ring, and that an unresolvable placeholder
  is left visible rather than dropped. ADR 0036 records the design for
  closing the gap — typed placeholders, one token per value per execution,
  allowlisted detokenization at the tool boundary, and a `PII_VAULT_SCOPE` for
  context — with no implementation behind it yet.
- **Docs** (`CHANGELOG.md`): the file had grown past 5 000 lines, and a release
  section was hard to find in it. Every entry older than `0.19.0` — `0.1.0`
  through `0.18.1`, 34 releases — moved verbatim to
  [`docs/changelog/0.x-archive.md`](docs/changelog/0.x-archive.md), which carries
  its own copy of their compare links; the main file keeps a pointer and remains
  the place current entries and all version links live. No consumer reads the
  archived sections: `.github/workflows/release.yml` extracts only the section of
  the version being released, and the published GitHub release notes are
  immutable, so the move changes no release behaviour. Relative links inside the
  moved text were rewritten for the new location, and the three
  `docs/UPGRADE.md` pointers to archived sections now link the archive directly.

## [0.25.6] - 2026-11-10

### Fixed

- **Search** (`apps/search`): embedding, rerank, sparse and tokenize requests
  sent no `Authorization` header and therefore failed with HTTP 401 against
  backends that require authentication (such as an LLM gateway). The new
  optional configuration `EMBED_API_KEY`, `EMBED_FALLBACK_API_KEY`,
  `RERANK_API_KEY`, `RERANK_FALLBACK_API_KEY`, `SPARSE_API_KEY` and
  `TOKENIZE_API_KEY` pass a bearer token to the respective upstream; when unset
  the behavior is unchanged (no header). `EMBED_API_KEY` is ignored on the
  Bedrock path, where AWS credentials apply.

### Changed

- **Dependencies**: workspace-wide dependency updates across all apps and
  packages — AI SDK packages, `@langchain/*`, TypeScript, testing and
  tooling dependencies — and refreshed SHA pins for the pinned GitHub Actions
  in `ci.yml`, `release.yml` and `outpost-release.yml`.

- **Supply chain**: `@tailwindcss/oxide-wasm32-wasi` 4.3.5 dropped its
  wasm32-only `cpu` marker and now appears in the linux-x64 inventory without
  a shipped license file; a reviewed repository-root reuse rule sources its
  MIT license from `@tailwindcss/oxide`. Notices and SBOM regenerated.

## [0.25.5] - 2026-11-06

### Changed

- **Dependencies**: workspace-wide dependency updates across all apps and
  packages — AI SDK providers (`ai`, `@ai-sdk/*`), AWS SDK clients,
  `@langchain/*`, `@huggingface/transformers`, `jose`, `express-rate-limit`,
  `@babel/parser`, `@types/node`, and the Biome/knip toolchain. Container
  base images (`node:26.13.0-alpine`, refreshed `debian:bookworm-slim` digest)
  and the Tauri `Cargo.lock` were updated accordingly.

## [0.25.4] - 2026-11-05

0.25.3 was not released.

### Fixed

- **Runtime** (media tools): an image generated in an earlier turn could not be
  edited in a later one. Image references (`img-1`, `img-2`, …) live in a
  per-execution registry, while conversation history only carries the published
  `/v1/media/<id>` URL, so the next turn had nothing to resolve and the edit
  tool was never offered a usable target — the model answered with a
  fabricated media URL that looked like a completed edit. History messages are
  now rehydrated: media URLs that still resolve in the media store are turned
  back into image references before the prompt is built, and the reference
  placeholder tells the model which edit tool to call.
- **Runtime** (media tools): `edit_image` accepts the published
  `/v1/media/<id>` URL directly in its `image` argument, so a model quoting the
  URL from history edits the right image even when the reference handle was
  lost. Unknown or expired media still fails closed with `unknown_image`.

## [0.25.2] - 2026-11-01

### Fixed

- **Runtime** (media): `/v1/media/*` responses carried
  `Cross-Origin-Resource-Policy: same-origin` from the global
  `secureHeaders()` middleware, so a browser refused to render a media URL
  embedded as an `<img>` from another origin — an Open WebUI chat answer with
  `![](https://<atf-host>/v1/media/<id>.png)` showed only
  "Bild nicht verfügbar" while the same URL opened fine when navigated to
  directly (CORP does not apply to navigations). A `mediaEmbeddingMiddleware`
  registered before `secureHeaders()` now sets
  `Cross-Origin-Resource-Policy: cross-origin` on `GET /v1/media/*`; the route
  stays auth-exempt by design (capability URLs with unguessable UUIDs and a
  short TTL), and all other routes keep `same-origin`.

## [0.25.1] - 2026-11-01

### Fixed

- **Runtime** (egress): the guard rejected every request body it could not use as
  it stood, so the multipart `FormData` an image edit needs failed with
  `egress transport only accepts buffered request bodies` before a socket was
  opened — `edit_image` could not reach any server at all. `FormData`, `Blob` and
  stream bodies are now serialised through a throwaway `Request`, which also
  supplies the `multipart/form-data; boundary=…` content type a caller cannot know.
  Buffering happens before the socket opens and after the URL policy check, so a
  rejected request still never sends a byte or consumes a one-shot body.

## [0.25.0] - 2026-11-01

### Added

- **Runtime** (media tools): a `mediaTools` entry declares the wire protocol its model speaks with `mode: chat` (default, unchanged) | `image-generation` | `image-edit`. The two image modes build an image model with `createImageProvider()` (`openai`/`ollama` only, with keep-alive, endpoint load tracking and the egress fetch) and call `/images/generations` or `/images/edits`, so a dedicated image server that exposes no chat route (mflux behind a gateway, DALL·E, gpt-image) can serve a media tool at all — previously every media tool went through `generateText()`, which only ever produced a picture because the Google provider honours `responseModalities`.
- **Runtime** (media tools): `defaultSize` (`WxH`) pins the output size at the operator instead of the model — a ratio the model invents is rejected by every strict server — and `maxInputImages` caps an edit call at 1..4 pictures. `imageDescription` overrides the tool description shown to the hosting model.
- **Runtime** (media tools): `img-N` references now resolve to images already present in the conversation even without `imageInspection`. `registerInlineImages()` parks the bytes without rewriting the messages, so a vision-capable responder still sees the picture while the edit tool resolves the reference. The `image` argument is optional: omitted, the newest image in the conversation is edited, which is what "mache es heller" means.

### Fixed

- **Runtime** (media tools): a server that answers with zero images raised `NoImageGeneratedError`, which was reported as `media_generation_failed` and invited the hosting model to retry the same prompt forever. It is now the terminal status `no_media`.
- **Runtime** (metrics): `recordLlmCall()` sat inside the usage guard, so every image call — image servers send no usage at all — was invisible in Prometheus while costing real compute. The call count now records unconditionally; spend stays gated on `cost > 0`.

## [0.24.1] - 2026-10-31

### Fixed

- **Runtime** (model pools): `sticky` declared on a nested sub-pool now takes effect. The `llm` and `classifier` handlers only read the outer pool's `sticky`, so the common shape `fallback[ sticky round-robin(a, b, c), d ]` never pinned: every call of a conversation rotated to the next member and lost the prefix cache. The effective mode is now the outer pool's `sticky` or, if it declares none, the first one found in its sub-pools (`sticky: none` on the outer pool still disables it), and stickiness and load are applied once to the final chain.

## [0.24.0] - 2026-10-31

### Added

- **Runtime** (model pools): busy-aware member selection for single-slot servers. A `PROVIDERS` entry can set `maxConcurrent` (requests the endpoint serves at once, e.g. `1` for llama.cpp with one slot) and `loadProbe: "llama-slots"`. A pool then only sends a call to such a member while it has capacity: a busy member moves behind the free ones (it stays a failover), and a sticky pool (`sticky: execution | conversation`) whose pinned member is busy uses the free member and moves the pin there. The load is the requests this Runtime process has in flight to the endpoint (counted at the HTTP transport for the `openai`/`ollama` protocols), pools' pending selections, and with `loadProbe` llama.cpp's live `GET /slots` state, which also sees other clients (cached 0.5 s, 400 ms timeout; a failed probe falls back to the local count). If every limited member is busy, the order stays unchanged. Providers without `maxConcurrent` behave as before.

### Changed

- **CI/release**: the macOS jobs (`Workspace inventory (darwin-arm64)` in CI and release, the Outpost macOS bundles) run on `macos-15`. GitHub retires the `macos-14` image on 2026-11-02, and its scheduled brownouts cancelled release runs before that.

## [0.23.0] - 2026-10-30

### Added

- **Extract**: `VISION_ENABLE_THINKING` and `SUMMARY_ENABLE_THINKING` send `chat_template_kwargs.enable_thinking` (alone or next to `reasoning_effort`). Qwen-style chat templates ignore `reasoning_effort` and switch their thinking block only with `enable_thinking`. Unset sends nothing, as before; a set value is part of the pipeline stand, so `pin` jobs pause when it changes.
- **Extract**: `SUMMARY_INPUT_TOKEN_COST` / `SUMMARY_OUTPUT_TOKEN_COST` (USD per million tokens, default 0) price the summary model next to the existing `VISION_*_TOKEN_COST`.
- **Extract** (`GET /v2/jobs`): `order=queue` lists the jobs a worker drives first, then the waiting ones (queued, paused) oldest first, then the finished ones; `status` filters by statuses or the groups `active`/`waiting`; `include=progress` adds per-stage `progress` and `etaSeconds` to each row with one grouped query; the response carries `total`. New `GET /v2/jobs/summary`: jobs per status and pause reason, summed tokens and cost, the emitted pages of the active jobs and the oldest waiting job.
- **Extract** (operator console, Jobs): a queue header with those counts (a tile filters the list), page navigation instead of "load more", the queue order by default, server-side status filter, page size, and live updates every 2/5/15 s (on by default) with per-row page progress, current stage and ETA.

### Fixed

- **Runtime** (audit): durable audit writes no longer fail with a separate operator database role. `PostgresAuditLog` appends the hash chain on the operator pool (`DATABASE_OPERATOR_URL`), but `rls-setup` had only granted `aiperator_operator` SELECT on `audit_log`. Every regulated action (approval decisions, key rotation, erasure, flow publish …) therefore answered 503 `AUDIT_UNAVAILABLE` and wrote no audit entry. Schema version 52 grants `INSERT` on `audit_log` and the id sequence (still no UPDATE/DELETE), and `rls-setup` does the same for new databases. A failed required audit write is now logged with its cause.
- **Runtime** (approvals): when the audit write fails after an approval decision, the in-chat widget now states that the decision took effect and only the audit entry is missing. Before, it said the decision was "not confirmed" and asked for a retry, although the approval was already consumed and the tool call went ahead.
- **Gate** (approvals): approval rules with `approval.lookup` work again when `MCPGATE_TRANSACTION_ENFORCEMENT=required`. The Gate ran the internal lookup through the TransactionFabric without a transaction token, so it was rejected ("Transaction token required"), the approval request failed with "Approval lookup failed" and the caller only saw a generic tool error. The lookup now runs as read-only approval enrichment outside the fabric (still through policy, scopes, rate limit and audit), the caller's transaction token stays reserved for the gated action, and a lookup tool that is not `access: read` is rejected. Composite and router lookups work the same way: their steps inherit the lookup mode, and every step must be read-only too.
- **Extract**: `cost_usd` was never written, so every job reported $0, and a job without `tokenBudget` did not book its tokens either. Every model call (failed attempts included) now books its tokens and their price, from the response's prompt/completion split, into the job row.
- **Extract** (operator console): the progress bars of the job list and the per-stage detail were never drawn (inline elements ignore width and height).

- **Outpost** (release): an Outpost release (`outpost-v*`) is no longer marked as the repository's "Latest" release, which belongs to the product releases (`v*`).
- **Outpost** (`local`, 0.1.2): files whose on-disk names are not NFC, typically folders copied from macOS (NFD), could not be opened on Linux and failed with "path guard rejected … candidate path not resolvable". `open` now maps the NFC `quellId` back to the on-disk name segment by segment before the path guard runs. The `quellId` and thus the document reference stay NFC, so nothing is re-ingested under a new reference. Two different entries with the same NFC form are rejected as ambiguous.

## [0.22.0] - 2026-10-28

### Security

- **Search, Extract**: every API route is rate limited per client IP (`RATE_LIMIT`). Before, only the ingest, search and v2 routes were; the read routes (`/documents`, `/document`, `/summaries`, …), the collection admin routes, `/ui`, the browser login (`POST /login`, which checks a token) and the OIDC routes were not. Health probes, `/metrics`, the evidence JWKS and the OpenAPI documents stay unlimited, and so do Search's MCP endpoints, whose callers (Gate, Runtime) bundle many users behind one IP and limit per identity themselves.
- **Gate**: `server.cors.origins: ["*"]` now answers a literal `*` without `Access-Control-Allow-Credentials`; before, it reflected any origin together with credentials, so any site could send cookie-authenticated requests. An explicit origin list keeps credentials.
- **Extract** (`/v2/uploads/{id}`): an id that is not a server-issued UUID is answered with 404 before it reaches a scratch-file path, and scratch files are confined to the scratch directory (Express decodes `%2F` in route parameters).
- **Runtime** (flows): `$include.patches` ignore `__proto__`, `constructor` and `prototype` keys.
- **Outpost**: the PKCE `code_verifier` is drawn uniformly from its alphabet (before, `byte % 66` favoured the first 58 characters).
- **ReDoS**: regular expressions that backtracked quadratically or exponentially on crafted input are replaced by linear scans or unambiguous patterns: trailing-slash trimming of issuers and URLs (new `trimTrailingSlashes` in the Security_Kit), the Bearer header parser in Gate and Runtime, the Gate monitor's JSON highlighter, HTML/Markdown normalisation in Search, figure and bbox parsing and page selections in `@atf/extract-contract` (2.4.1), and the S3 listing, AWS INI and certificate parsing in the Outpost.
- **Images**: `body-parser` 2.4.0 (CVE-2026-111181), `undici` 7.30.1 for the AI SDK in the Runtime image (CVE-2026-87018, -109383, -109829, -109869); the Control image no longer ships the npm, npx and corepack of its Node base, which carried vulnerable `undici` and `brace-expansion` copies.

### Added

- **CI**: the test jobs start a Redis 8.2 and run the Redis-backed stores and rate limiters against it with the real client (`TEST_REDIS_URL`): Gate approvals, pending approvals, webhook replay, transaction ledger, monitor cluster bridge, per-identity and IP rate limits, and the Security_Kit GCRA backend used by Search and Extract.

### Changed

- **Dependencies**: `redis` 6.3.0 (Gate, Search, Extract). The client now speaks RESP3 by default, applies a 5 s command timeout and negotiates maintenance notifications; it needs Redis 6 or later on the server (tested against 7.4 and 8.2). `jsdom` 30 for the Control tests.
- **Gate**: `rate-limit-redis` 6.0.2 is a regular dependency and ships in the image, so `server.rateLimit.store.type: redis` works without installing anything; before, the stock image refused to start with that setting because the package was missing.
- **Licensing**: `BlueOak-1.0.0` and `CC0-1.0` are allowed on their own; both come only from jsdom, a test dependency of Control.
- **Toolchain**: Bun 1.4.4 everywhere: `packageManager`, CI and release `BUN_VERSION`, `@types/bun` 1.4.4, and `engines.bun` `>=1.4.4 <2` in every workspace (before: toolchain 1.4.0, images 1.4.4). Node.js is pinned to 26.12.1 (`.nvmrc`, `.node-version`, CI `NODE_VERSION`, `engines.node` `>=26.12.1 <27`); the Control and Outpost images name `node:26.12.1-alpine` explicitly (same digest as before).

### Fixed

- **Gate** (approvals): with a Redis URL and the default `policies.approval.maxPending`, creating a pending approval always failed with "approval store unavailable", because the create script did not compile on Redis (and would have reported every write as a duplicate). Human-approval flows on a shared Redis work again.
- **Search, Extract, Gate** (rate limits): the shared Redis GCRA backend passed numbers to the Redis client, which accepts only strings, so every check failed. Search and Extract failed open (no shared limit with `RATE_LIMIT_REDIS_URL`), and the Gate per-identity limit with `store.type: redis` failed closed (every MCP call refused).
- **Search** (`/ingest`, `/search`): a body that is not text (a JSON object or array) is rejected with 400 instead of failing with a type error.
- **Extract** (email): HTML-to-text conversion and the Runtime's artifact stripping remove tags until none are left, so a removal cannot splice a new `<script>` or `<iframe>` together.
- **Search, Extract-contract** (tables): a backslash in a Markdown table cell is escaped before the pipe, so `a\|b` no longer splits the cell.

## [0.21.0] - 2026-10-27

### Security

- **Extract**: the new scope `extract.acl.assign` lets a trusted ingest client (such as Outpost) set `X-Allowed-Users`/`X-Allowed-Groups` as requested. Without it, requested access lists are still intersected with the caller's identity, and a service token without identity yields an empty (tenant-wide) access list, which Outpost-ingested documents silently received before.
- **Outpost**: an item with an access list fails (and is removed again) when Extract reports `X-ACL-Applied` other than `assigned`, instead of staying visible tenant-wide. An asynchronous job is cancelled before the document is removed, so its segments stop becoming searchable instead of the job running to completion first.
- **Outpost** (`sharepoint`): with `aclFromPermissions`, items without a mappable user or group (for example shared only via links) are no longer ingested with an empty, tenant-wide access list. They are reported as revoked, and a previously synced copy is removed even with `mirrorDelete` off.
- **Runtime** (erasure): erasure receipts are found by receipt id on Postgres again. The Runtime's SQL client stored stringified JSON bound to `$n::jsonb` as a JSON string scalar, so JSON operators on those columns matched nothing (also affected: the Postgres invocation ledger). Writers now cast through `::text::jsonb`, readers accept both shapes, and migration 51 repairs existing erasure, tenant and eval rows.

### Added

- **CI** (eval): answer-ready retrieval and the contextual-header run are gated by their own thresholds.
- **CI**: `check:jsonb-casts` fails on a bare `$n::jsonb` cast in Runtime SQL; an object parameter is marked with `jsonb-cast-ok:`.

### Changed

- **Dependencies**: every dependency on its latest release except `redis` (6.x switches to RESP3 and a 5 s default command timeout; kept on 5.x until it is tested against a real Redis), `jsdom` (30.x pulls in dependencies under BlueOak-1.0.0 and CC0-1.0, which are not on the license allowlist yet; kept on 26.x) and the toolchain pins (`@types/bun`, TypeScript). Notable: zod 4.6.7, undici 8.12.3 (Outpost, security kit), chokidar 6 (Runtime flow watcher, Outpost), MCP SDK 1.32.2, hono 4.13.14, express 5.3.0, multer 2.5.0, `@langchain/core` 1.3.0, Next.js 16.4.3, Tailwind CSS 4.3, Vite 8 with `@vitejs/plugin-react` 6 and Tauri 2.12 (Outpost Desktop, including a full `cargo update`), Biome 2.6.3 (Helm templates are no longer linted as YAML), the AI SDK and AWS SDK groups. Container bases move to `oven/bun:1.4.4` and the current `node:26-alpine` digest; the CodeQL, `docker/login-action` and `download-artifact` actions are updated.
- **Eval**: golden-set fixture 1.4.0 with reworded documents and questions (pages, figures, cells and question count unchanged). Retrieval metrics are not directly comparable with fixture 1.3.0; re-ingest a live golden corpus before comparing.

### Deprecated

- Deprecated environment variables and Gate options now log a warning at startup when set; `docs/DEPRECATIONS.md` lists every deprecated item with its replacement. They are removed in 1.0.0. The legacy tenant header warns once per Runtime process, and a `parallel` node that relies on the implicit `authoritativeTagField` default reports `deprecated_authoritative_tag_field_default` in the debug trace.

### Fixed

- **Runtime** (semantic cache, erasure): with a database-backed cache, erasing a user deletes that user's entries from every replica and from before a restart; entries written before user scoping are dropped on the first erasure. A failing delete now fails the erasure instead of reporting zero entries.
- **Runtime** (semantic cache): expired entries are removed by a periodic sweep across all namespaces (`SEMANTIC_CACHE_PURGE_INTERVAL_SECONDS`, default 300); before, they stayed in the database until the same namespace was written again.
- **Search** (`/v2/citations/check`): the "carried over" comparison runs in the database, with whitespace collapsed on both sides, so documents of any size are classified correctly instead of a false `changed` beyond 5000 units. The status `unverified` is part of the response schema and is counted separately by the Runtime citation-impact report and Control, but is currently not produced.
- **Tooling** (`atf-doctor`): without a readable `FLOWS_DIR` the report says that flows were not checked instead of reporting them as loaded.
- **Outpost** (`sharepoint`): a run that starts from the stored delta link lists changes only, and items it did not mention were treated as deleted (with `mirrorDelete` they were deleted once the threshold allowed it, otherwise marked `deleted-in-source`). Incremental listings now skip the absence-based delete phase; deletions arrive as tombstones and follow `mirrorDelete`.
- **Outpost** (release): the container image gets GitHub build-provenance and SBOM attestations like the other images, the Windows single-executable build resolves `node` and `postject` natively, and the macOS x64 build installs the x64 dependencies.

### Documentation

- Capabilities, metrics and retention, threat model and DPIA template cover atf-doctor, the SharePoint source, access-list assignment, flow SLOs, the citation index and the semantic-cache sweep.
- `docs/STABILITY.md` defines which surfaces are covered by semantic versioning from 1.0.0 and which features remain experimental.
- `SECURITY.md` states the support policy from 1.0.0 on.
- Capabilities mark experimental features; the README points to the stability contract.

## [0.20.0] - 2026-10-25

### Security

- **Runtime** (semantic cache): entries are scoped to tenant AND user, and a hit
  additionally requires an identical context (system prompt, injected sources,
  earlier turns); only the last user message is matched semantically. Before,
  every user of a tenant shared the cache and the whole prompt was embedded, so
  a long shared system prompt could produce hits between different questions or
  across users with different document access.
  Advisory [atf-2026-0005](security/advisories/atf-2026-0005.json).

### Added

- **Search**: `POST /v2/citations/check` tells whether cited chunks are still current,
  carried over unchanged into the current revision, changed, removed, or unknown to the
  caller.
- **Runtime**: with `CITATION_INDEX_ENABLED=true` (needs `DATABASE_URL`) the chunks an
  answer cited are recorded per execution in `answer_citations`; the table is covered
  by retention and erasure.
- **Runtime**: `GET /monitoring/citation-impact` and `cli.ts citations impact` list
  past answers whose cited passages changed or disappeared in a newer document
  revision (Search `/v2/citations/check` via `CITATION_CHECK_URL`); the report is
  signed with the evidence key and verifiable with `atf-verify --citation-impact`.
- **Control**: Citation impact page lists answers whose sources changed.
- **Outpost**: `sharepoint` source for SharePoint Online and OneDrive for Business
  document libraries (Microsoft Graph, client credentials, delta sync);
  `aclFromPermissions` maps item permissions to the document access list.
- **Outpost**: sources may set `acl.users`/`acl.groups`; documents are ingested
  with that access list (Extract intersects it with the Outpost token's rights),
  and an ACL change re-uploads the document.
- **Eval**: `scripts/eval/retrieval.ts --retrieve` measures `POST /v2/retrieve`
  with the golden set (page recall, MRR, nDCG, latency; figures are not part of
  that response).
- **Eval**: the eval stack runs a second Search instance with
  `FTS_COMPOUND_SPLIT=query` on port 3013 for the German compound ablation.
- **CI** (eval): answer-ready retrieval and the German compound ablation run in
  the eval job, and the job summary tabulates all eval runs.
- **Runtime** (`flows release`): bench statistics report the cascade escalation
  rate, budget stops and p50/p95 wall time; bench files may cap them with
  `maxCascadeEscalationRate`, `maxBudgetExceeded` and `maxWallMsP95`.
- **Control**: a Governance posture page shows which controls are active
  (`GET /monitoring/posture`), grouped by area with ok/warn/fail.
- **Control** (trace view): node details show the cascade outcome and
  agent-harness progress, and a run stopped by an execution budget is marked
  as such.
- **Release**: `atf-verify` ships for linux-x64, linux-arm64, darwin-x64,
  darwin-arm64 and windows-x64, each attested. Container images are published
  for linux/amd64 and linux/arm64.
- **Search** (`retrieve_for_answer`): optional model-based question decomposition
  (`decomposition: "llm"` with `RETRIEVE_DECOMPOSE_URL`/`RETRIEVE_DECOMPOSE_MODEL`);
  without it, or when the model answer is unusable, the rule-based split applies
  unchanged. The response names the method used.
- **Search**: HyDE is available on `/v2/search` and the MCP search tool
  (`hyde: true`, needs the existing `HYDE_*` configuration); lexical matching
  and reranking keep the original query.
- **Tooling**: `bun run release:preflight` runs the CI gates locally, warns
  when the local Bun differs from the pinned one, scans the commits since the
  last tag with gitleaks and, with `--container`, checks the supply-chain
  inventory in a linux/amd64 container.
- **Tooling**: `bun run atf-doctor --service runtime|search|extract --env-file <file>`
  checks an environment file against the production gates and, for the Runtime,
  the governance posture, without starting the service.
- **Tooling** (`atf-doctor`): `--service gate --config-dir <dir>` checks a Gate
  configuration, including permissive policy defaults, approver separation, unpinned
  imported tools and an open monitor.
- **Runtime CLI**: `bench capture` turns executions into bench cases for `flows release`
  (tools called, finish reason, token and latency caps), refusing inputs with personal
  data unless `--allow-raw` is given.
- **Runtime**: flows may declare `slo` (latency percentiles, median tokens, error
  rate); the Runtime evaluates it over recent executions and reports breaches in
  `GET /monitoring/flow-health`, Control and `aiperator_flow_slo_breach_total`.
- **Outpost Desktop**: `check:desktop-updater` refuses release builds with the
  placeholder updater key; first tests for the sidecar API client.

- **Docs** (README): a looping recording of a Studio test run (animated WebP,
  with the WebM source under `docs/media/`).
- **Docs** (README): a short "Enterprise adoption and engineering" section on
  Abillify's consulting, integration and support offering.
- **Examples**: `deploy/examples/flows/06-request-pipeline.yaml`, the flow from
  that recording: transform, classifier, router, parallel fan-out with a
  conditional child, and a risk classifier on the change branch. Runs without
  external services.
### Changed

- **Runtime** (presets): `secure`, `regulated` and `regulated-multitenant` no
  longer enable the semantic cache; they keep the exact response cache and the
  embedding cache. Set `SEMANTIC_CACHE_ENABLED=true` explicitly to keep it.
- **Helm**: the chart version follows the product version (`version:sync` sets
  it, `verify:version` checks it). Releases push the chart to
  `oci://ghcr.io/abillify/charts/atf`, signed with cosign.
- **Runtime** (`flows release`): a flow's `slo` supplies the latency and token
  thresholds a bench file leaves out; the receipt records which source applied.

### Fixed

- **Runtime** (erasure): the semantic cache is erased per user, so erasure
  reports no longer turn `partial` because of it.
- **Runtime CLI** (`validate`): schema errors name the node and field
  (`nodes[0](answer).llm.provider`) instead of `[nodes] Invalid input`, a
  missing `PROVIDERS` is reported as the likely cause, and a skipped sub-flow
  node counts as a warning.
- **Search** (`trace`): the result reports `truncated: true` when an instant
  hit the lookup cap, instead of looking complete.
- **Gate** (approvals): the per-tenant `maxPending` limit holds under
  concurrent requests across replicas (check and insert run as one Redis
  script).

### Documentation

- Deployment guide: install from the OCI chart, verify chart and images with
  cosign, supported platforms.
- Threat model, DPIA template and operations/TCO guide cover answer-ready
  retrieval, trace and document diff, bench files and release receipts, the
  cascade and the Runtime's cost levers.
- `docs/CONFIGURATION-ESSENTIALS.md` lists the variables a production start
  needs per service; CI checks that every listed variable exists in the
  configuration reference.
- Citation impact: capabilities, configuration, runbook, threat model and DPIA notes.
- Flow releases: capturing bench cases from executions.

## [0.19.3] - 2026-10-24

### Added

- **Runtime** (`llm` node): `sourcesCheck.rejectOutOfRangeMarkers` (opt-in,
  default `false`) retries an attempt whose answer cites `[n]` outside the
  range of sources registered in this execution (`1..n`), for example a
  hallucinated `[491]` when only one source exists. The retry is answer-only
  (no tools) and carries guidance naming the valid range. On buffered answers
  (`suppressToolPreamble`) the check runs before release, so rejected text
  never reaches the client; `requireToolUse` nodes are skipped. The final
  attempt is released as-is. Diagnostics: `citation_marker_out_of_range_retry`
  and `citation_marker_out_of_range_rejected`. Markers inside fenced code are
  ignored. Documented in [docs/FLOWS.md](docs/FLOWS.md).

### Fixed

- **Search** (MCP 2026 `tools/call`): invalid tool arguments now return a
  `-32602` message that names the offending parameter and the expected values
  (up to five Zod issues, e.g. `granularity: Invalid option: expected one of …`)
  instead of a bare `Invalid tool arguments`, so models can correct the call.
  The `search` tool's `granularity` description now lists its four values and
  points to `unit_type` for figure and table hits.

## [0.19.2] - 2026-10-23

`0.19.1` was prepared on `main` but never tagged: the first CI run after the
repository went public surfaced the failures fixed below. Its changes ship
here, in `0.19.2`.

### Security

- **Images**: the `atf-extract` runtime base moved to the current
  `debian:bookworm-slim` digest, which carries `perl-base`
  5.36.0-7+deb12u4 and closes CVE-2026-13221, CVE-2026-42496, and
  CVE-2026-8376 (all CRITICAL, flagged by the CI image scan).
- **Outpost Desktop** (`apps/outpost-desktop`): the Rust lockfile moves
  `rustls` to 0.23.46 (RUSTSEC-2026-0346 to -0349), `rustls-webpki` to
  0.103.16 (RUSTSEC-2026-0382), and `webpki-root-certs` to 1.0.10
  (RUSTSEC-2026-0383); all three reach the app through the updater's HTTP
  client. `ctutils` moves to 0.4.5 (RUSTSEC-2026-0385, non-constant-time
  comparisons). The three `zip` 4.6.1 advisories (RUSTSEC-2026-0367 to -0369) stay
  open and are ignored with a recorded reason in `deny.toml` and the CI
  `cargo audit` call: `zip` is built only for Windows through
  `tauri-plugin-updater`'s `zip` feature, the fix (`zip` 9) needs the
  updater's 3.0 alpha, the updater checks the Minisign signature before it
  unpacks, and the app ships no updater artifacts. The ignores go away with
  the first stable updater release on `zip` 9.

### Added

- **Images / Supply chain**: shipped container images now carry a machine-readable
  license inventory. The release workflow scans every published service image with
  Trivy (`--scanners license`, checksum-pinned) and adds the per-image
  `atf-<service>-licenses.cdx.json` to the checksummed supply-chain bundle; the CI
  image-scan job smoke-tests the same scan on the extract image. The new
  [docs/IMAGE-LICENSES.md](docs/IMAGE-LICENSES.md) documents the image bases, the
  poppler (GPL-2.0-or-later/MPL-2.0) and LibreOffice (MPL-2.0/LGPL-3.0-or-later)
  packages in the extract image, why `execFile` process-boundary invocation keeps
  them outside ATF's derivative-work boundary, and where Debian's license texts and
  source availability live. Closes the gap between the npm/Cargo notices (which
  cover the dependency tree only) and the OS packages an image actually distributes.

### Changed

- **All workspaces**: consolidated dependency refresh applied directly from the
  open Dependabot PRs (not merged): `ai` 7.0.143 and the `@ai-sdk/*` provider
  packages, `@langchain/*`, `@modelcontextprotocol/sdk` 1.32.0 in every
  workspace that pins it (CVE-2026-111767/CVE-2026-111768), `hono` 4.13.11,
  the AWS SDK v3 train 3.1152.0, `next` 16.4.2 with React 19.3.1, `vitest`/
  `@vitest/coverage-v8` 5.0.5, `@playwright/test` 1.64.1, `yaml` 2.9.1,
  `uuid` 14.0.3, `fast-xml-parser` 5.11.2, `supertest` 7.3.1, and the
  `@types/*` bumps. The `outpost-desktop` Rust side moved to `keyring` 4.2.0
  and `getrandom` 0.4.3 (with `proptest` 1.12.0, `serde_json` 1.0.154,
  `tauri-plugin-autostart` 2.7.0). Docker bases moved to `oven/bun` 1.4.3
  (digest-pinned); the CodeQL, build-push, cosign, and QEMU workflow pins were
  bumped to their Dependabot targets. Two source adaptations were required:
  `streamText`'s widened return union in `ai` 7.0.143 is narrowed to the full
  result via `LlmStreamResult` (ATF never passes `experimental_lowMemory`),
  and the `media-tool` test mock now emits the flat V3 file-part `data` the
  v3→v4 adapter expects instead of a pre-tagged union.
- **CI**: the quickstart smoke now asserts real output: the chat completion must carry
  the mock's answer (an empty `finish_reason: "error"` reply passed before),
  and the `/v1/convert` check expects the vision mock's page text — the
  synchronous v1 path rasterises every page and calls the vision model; the
  text fast path exists only in the v2 job runner.
- **CI**: the `extract-dist` artifact budget is 5 MiB (was 4 MiB). CI builds with the
  pinned Bun 1.4.0 toolchain, whose bundle is 4.62 MB; newer Bun releases
  tree-shake `zod` further and produce about 3.8 MB locally.
- **CI**: the Outpost job's `cargo test` first builds the outpost-desktop
  frontend (`generate_context!()` embeds `frontendDist`) and creates an empty
  placeholder for the Tauri `externalBin` sidecar (tauri-build requires the
  file; the SEA sidecar is built only by `outpost-release.yml`). The job
  timeout is 60 minutes instead of 30.
- **CI**: the quickstart `/ingest-file` smoke sends the required
  `X-Reference` header, and the retrieval-eval stack runs Search and Extract
  with `ATF_PROFILE=development`, since the production-readiness gate refuses
  the stack's deliberately unauthenticated settings. The eval stack's TEI
  healthchecks call `curl` instead of `wget`, which the
  `text-embeddings-inference:cpu-1.9` image does not ship, so both model
  servers stayed unhealthy even after they reported ready. Search in the
  eval stack waits up to 10 minutes per embedding call
  (`FETCH_TIMEOUT_MS=600000`): bge-m3 on the runner's CPU needs far longer
  than the 30-second default for one ingest batch. Its rate limit is off
  (`RATE_LIMIT=0`), because the baseline and ablation runs send several
  hundred back-to-back queries from one client and hit the 120/min default.
- **Eval**: the retrieval gate is recalibrated on the first real bge-m3 run
  (fixture 1.3.0): `page_recall` 0.95 → 0.80 and `ndcg` 0.60 → 0.53 in
  `scripts/eval/baseline/thresholds.json`; `figure_recall`, `mrr` and the
  latency floors are unchanged. The old floors came from bge-small-en-v1.5 on
  fixture 1.2.0 and were never measured against bge-m3 — the job never got
  past stack start-up until this release. Measured: page recall@10 82.5 %,
  nDCG@10 0.5554, MRR@10 0.8957 (previously 100 % / 0.6602 / 0.9058 with the
  old model and fixture). Whether the gap comes from the model or from the
  harder fixture is not yet analysed; see
  `scripts/eval/baseline/retrieval.bge-m3.md`.

### Fixed

- **Deploy**: the quickstart `extract` stage in `deploy/examples/Dockerfile`
  kept `USER root` after its build-time apt block, so the image ran as root and
  the Trivy misconfiguration gate (DS-0002) failed the source scan. The stage
  now drops back to the base image's unprivileged `bun` user. (The other four
  quickstart stages inherit the base image's default user, which is root;
  compose drops all of their capabilities.)
- **Runtime** (`@atf/runtime`): the egress-guarded `fetch` sent buffered request
  bodies with chunked transfer encoding instead of a `Content-Length`. Servers
  that only honour `Content-Length` — Python's `http.server`, and with it the
  quickstart model mock — read an empty body, so a streamed chat completion
  came back as plain JSON and the Runtime answered with an empty message
  (`finish_reason: "error"`). Buffered bodies now declare their byte length.
- **Quickstart**: the Runtime could not reach `model-mock` at all, because the
  egress guard refuses private addresses. `deploy/examples/compose.yaml` now sets
  `EGRESS_ALLOW_PRIVATE_HOSTS=model-mock`, the one exact-host exception the
  stack needs.
- **Quickstart**: Search's `POST /ingest-file` answered 404, because it uploads
  to Extract's v2 routes and the quickstart Extract had no database, so
  `/v2/uploads` was never mounted. Extract now gets `EXTRACT_DATABASE_URL`
  pointing at the quickstart Postgres (its tables live in their own `extract`
  schema), and `/ingest-file` returns 202 with a job id.
- **Runtime OpenAPI**: `GET /health/ready` spread its `503` response object into
  the response map, so `description` and `content` appeared as bogus status
  codes and the real `503` was missing. The `503` response is now keyed under
  its status code, and a test pins that every response key is a status code.
  The committed baseline `docs/openapi/runtime.json` drops the two bogus keys;
  `openapi:check` reports that as breaking, but no client could have relied
  on keys that are not status codes.
- **Outpost Desktop** (`apps/outpost-desktop`): the OAuth loopback listener is
  non-blocking, and on macOS and Windows an accepted socket inherits that mode.
  Reading the browser's redirect then failed with `WouldBlock` whenever the
  request bytes had not arrived yet, so a source login could fail with
  "OAuth-Redirect konnte nicht gelesen werden". The accepted connection is now
  read in blocking mode with a 10-second timeout.
- **Eval / Search tests**: `scripts/eval/de-morphology.test.ts` and
  `apps/search/tests/lexical-golden-mrr.integration.test.ts` read the
  gitignored `scripts/eval/golden-set/corpus/` and failed on a fresh checkout.
  Both now build the corpus in memory with the same pure builder
  (`buildCorpus`/`renderMarkdown`), byte-identical to the generated files.

### Documentation

- **Images**: `DEPLOYMENT.md`, `DEVELOPMENT.md`, and `docs/IMAGE-LICENSES.md`
  now name the `oven/bun` 1.4.3 base the production Dockerfiles actually pin,
  instead of the previous 1.4.2.

## [0.19.0] - 2026-10-22

### Security

- **Search / Runtime / Gate** (`@atf/search`, `@atf/runtime`, `@atf/gate`):
  the prompt-injection taint signal no longer breaks between the services.
  Search's content-trust scan (German/English override phrases,
  chat-template tokens) deliberately flags payloads the Runtime's own
  tool-output regex does not, but its verdict never reached the Runtime: the
  document-read tools (`get_document`, `get_documents`, `get_thread`,
  `get_summary`, `get_summaries`) and navigation reads (`get_section`,
  `get_pages`, `get_context`, `get_table`, `follow_ref`) returned stored text
  with no `injection_risk` / `content_trust` label, and
  `parseVectorSearchResults` dropped the labels even a `search` response did
  carry. Now every document-read response is labelled (per item and on the
  envelope, worst hit wins), the Runtime parses the labels into `RagChunk`,
  and a new bridge `markTaintFromSearchLabels` taints the execution — the
  same consequence as a local validator finding, so write tools then require
  approval — when a Search `suspected` label appears anywhere in a tool
  payload (envelope, per-item, or nested in the MCP text-wrapper JSON). The
  Gate's byte-for-byte MCP passthrough is pinned by a regression test so a
  future proxy transformation cannot silently sever the chain. See
  [ADR 0032](docs/adr/0032-search-content-trust-labels-execution-taint.md).
- **Runtime** (`@atf/runtime`): the audit log no longer receives credential
  material as the `actor`. The three red-team routes that wrote audit entries
  (`POST /security/red-team/:flowId/run`,
  `POST /security/red-team/attacks/register`, `PUT /security/tool-authz`)
  stored the raw `Authorization` header, and the optimizer routes
  (`POST /optimizer/:flowId/run`, `POST /optimizer/analyze/:executionId`,
  `POST /optimizer/runs/:runId/promote`) stored the first 12 characters of the
  bearer token (`token:<12 chars>…`) — a real credential prefix for static
  tokens, written into a hash-chained row that cannot be removed without
  breaking the chain. The audit log is readable via `GET /monitoring/audit`
  and exported to log shippers. The `actor` is now the authorizer's resolved
  identity (token label / JWT subject, `anonymous` when the plane is open,
  `unknown` if an authorized request carried no identity); the promoter handed
  to the optimizer is the same label. Regression tests pin that no token
  material reaches the audit entry. **Operator action: see Migration.**
- **Runtime** (`@atf/runtime`): the audit chain hash over a record's `details`
  is canonicalised recursively (object keys sorted at every depth). The
  durable backend stores `details` in a Postgres `jsonb` column, which does not
  preserve key order (it stores keys by length, then bytes), so the write-time
  hash no longer matched the same record re-serialised after a jsonb
  round-trip and `verifyChain()` reported false `hash_mismatch` failures
  against Postgres. `verifyChain()` also still accepts the pre-fix hash form
  (`details` hashed in as-stored key order) and reports how many rows needed
  it as `legacyForm`, so chains written before this change that verified then
  keep verifying now; the legacy form is accepted only for rows written
  before the first canonical row (a later one is reported as
  `legacy_hash_after_cutoff`); a changed value, a changed `prev_hash` or any other
  field still breaks verification. Rows whose key order had been changed by
  jsonb after they were hashed in insertion order were false positives before
  the fix and cannot be told apart from tampering — they stay unverifiable.
  A new integration test (`TEST_POSTGRES_URL`) runs the round-trip against a
  real Postgres, including the number normalisation `jsonb` performs.

- **Gate** (`@atf/gate`): the Monitor Tool Playground no longer bypasses
  governance. Real tool runs are dispatched through the same
  `McpToolDispatcher` pipeline as an MCP `tools/call` — policy evaluation,
  approval tokens, required scopes, argument validation, per-identity rate
  limiting, transaction fabric and audit events with the real caller identity
  — instead of calling the executor directly under a hardcoded `"playground"`
  audit identity; without the governance wiring the playground fails closed
  with 503 rather than executing ungoverned. A request body `identity`
  (subject/scopes/claims) is ignored entirely whenever a verified OIDC session
  cookie is present, so an authenticated dashboard user can no longer
  self-grant arbitrary scopes or impersonate another subject, and the
  convenience scope `tools:<access>` is synthesised for the static-token
  operator only — an OIDC session carries exactly the scopes its IdP issued,
  so a tool that requires `tools:write` is no longer satisfied by every
  logged-in user. A dry-run (`dryRun: true`) still never executes, but it
  renders the tool's internals (SQL, bindings, URL, body), so it now has to
  pass the same required-scope check and policy deny as a real run, and an
  HTTP tool's dry-run replaces credential-bearing headers
  (`Authorization`, `Cookie`, `X-Api-Key`, …`token`/`secret`/`password`
  names) with `[redacted]`; dry-run events use the same `playground-<hex>`
  session id as real runs. `monitoring.oidc.requiredGroups`
  (new) restricts dashboard logins to id_token `groups` claim members and
  answers a refusal with 403 plus an `auth_failure` audit event. The OIDC
  state cookie now carries the `Secure` attribute behind TLS. The production
  gate gained three fatal checks: `monitoring.playground.enabled` must be
  `false` in production, and a plaintext-HTTP `server.publicUrl` or
  `monitoring.oidc.redirectUri` is rejected — bearer tokens, OAuth metadata
  and monitor session cookies would otherwise cross the wire unencrypted.

- **Extract** (`@atf/extract`): the HTML reference neutraliser that runs before
  LibreOffice lays out an HTML source is rewritten as a tag/attribute tokenizer
  instead of a set of tag regexes. The regexes ended a tag at the first `>`, so
  a `>` inside a quoted attribute value (`<img alt=">" src="http://…">`), a `/`
  used as an attribute separator (`<img/src="http://…">`, `<link/href=…>`,
  `<base/href=…>`), and an unquoted value each left the URL outside the match —
  a server-side request forgery and a local file read (`file:///…`) through the
  converter. CSS `url(…)`/`@import` are now neutralised only after CSS comments,
  CSS escape sequences (`u\72l(`) and HTML character references (`url&#40;…&#41;`)
  are resolved, and a `<style>` body is escaped so a `\3c` cannot re-materialise
  an end tag. Kept markup is re-serialised from the parsed parts, so what
  LibreOffice sees is exactly what the sanitizer decided. A second pass closes
  what the tokenizer still let through: tag and attribute names must be plain
  names (`<img"src=http://…>` and `<img a"src="…">` are dropped, not
  re-emitted), tokens also split at C0 controls, NEL and NBSP so the renderer's
  own parser cannot glue two of our tokens together, the doctype is re-emitted
  as the bare `<!DOCTYPE html>` (an internal subset such as
  `<!ENTITY e SYSTEM "file:///etc/passwd">` or an external identifier no longer
  survives), only raster `data:` images are kept (an SVG data URI is a nested
  document that can reference files itself), `image-set()`, `src()`,
  `image()`, `cross-fade()` and `element()` are removed together with `url()`
  (including vendor-prefixed and escaped spellings), and `<` / `>` inside kept
  attribute values are escaped. The derived-PDF cache key for HTML sources now
  includes a sanitizer revision, so a hardening change is never masked by a PDF
  rendered from the previous rewrite. The neutraliser remains a deny-list: it
  narrows the attack surface, it is not a substitute for
  `CONVERTER_MODE=isolated` — which the production gate now enforces: a `local`
  converter is fatal in `production` unless acknowledged with
  `CONVERTER_ALLOW_LOCAL_HTML=true` (see below).
- **Extract** (`@atf/extract`): document text is data in every model prompt
  (OWASP LLM01). The text layer, the heading hints, a figure's region text and
  caption, and the text and title handed to the summariser now sit inside
  `<rohtext>` / `<hinweise>` / `<beschriftung>` / `<dokumenttext>` / `<titel>`
  elements, every system prompt states that whatever stands there is content to
  transcribe or summarise and never an instruction, a literal closing tag in the
  document is broken so the document cannot end the element itself, and the
  Unicode tag block (U+E0000–E007F, the carrier of "ASCII smuggling") is removed.
  The prompt versions moved (`PAGE_PROMPT_VERSION` 2.1.0, `PASS2_PROMPT_VERSION`
  2.1.0, `SUMMARY_PROMPT_VERSION` 2.2.0), so the prompt hash changes — see
  Migration. Gate tool output and the Runtime taint rule are unchanged.
- **Extract** (`@atf/extract`): `CONVERTER_MODE=local` is now fatal in
  `production` (a warning in staging and development) unless the operator
  acknowledges the in-process converter with `CONVERTER_ALLOW_LOCAL_HTML=true`,
  which keeps it a warning. The HTML neutraliser is a deny-list and the page's
  own markup decides what LibreOffice loads, so `CONVERTER_MODE=isolated` is the
  boundary.
- **Extract** (`@atf/extract`): what Extract kept of a document no longer
  outlives it. `DELETE /v2/documents/{reference}` removes the reference's jobs —
  with the persisted model response of every page and both outboxes, which
  cascade — its upload sessions and `.part` files and the source bytes no other
  job uses, after Search answered (also when Search never held the reference; not
  when the Search call failed, so the retry still finds everything; on behalf of
  an end user only when Search deleted the reference in that caller's scope,
  otherwise the answer is 404 and Extract keeps them), plus the
  cached PDF conversions of its sources. `POST /v1/erasure` removes the same
  derived PDFs. New retention rules bound the rest: `JOB_RETENTION_DAYS` (default
  `0` = keep) sweeps finished jobs, `UPLOAD_SESSION_MAX_AGE_HOURS` (default 72)
  sweeps abandoned resumable uploads, and the derived-PDF cache is bounded by
  `DERIVED_PDF_CACHE_MAX_MB` (2048) and `DERIVED_PDF_CACHE_MAX_AGE_HOURS` (168),
  enforced when a conversion is written, at start and every
  `RETENTION_SWEEP_INTERVAL_MINUTES`, evicting by last use and never a PDF a
  running job of any renderer in the process holds. Sources are not swept
  by age on purpose: `/v2/render` renders zoom and tiles from them for as long as
  Search serves the document. The production gate warns while
  `JOB_RETENTION_DAYS` is `0`.
- **Runtime** (`@atf/runtime`): the erasure orchestrator no longer keeps the
  data subject in clear text forever, no longer leaves a crashed operation
  looking finished, and no longer calls an erasure that addressed nothing
  `complete`. The cleartext identifiers are removed from the stored operation as
  soon as it is `complete` (the signed receipt carries only pseudonymous hashes
  — SHA-256 of tenant id and identifier, pseudonymous personal data, not
  anonymous);
  an operation is stored as `in_progress` with a lease (`updated_at`, 15 min) and
  a replay or retry after the lease takes the zombie over atomically; a request
  that reached no store at all is `failed` with a synthetic
  `runtime.no_stores` result instead of vacuously `complete`; a retry no longer
  sends the runtime-only issuer to remote targets. HTTP: `in_progress` answers
  202.
- **Runtime** (`@atf/runtime`): `COMPLIANCE_POLICY_REQUIRED=true` makes
  production refuse to start without a loaded `compliance-policy.yaml` (a
  warning elsewhere), so residency and data-class rules cannot be silently
  absent; the production-readiness gate checks it and readiness reports
  `compliance_policy: missing`; the production gate warns while `EGRESS_ALLOWED_HOSTS` is empty
  (every public host reachable).
- **Gate** (`@atf/gate`): the monitor's OIDC login is hardened. Authorization
  requests use PKCE (S256) and a `nonce` bound to the signed state cookie; the
  ID-token verifier checks `nonce`, `nbf`, `iat` (60 s skew) and, with several
  audiences, `azp`; discovery and JWKS fetches time out after 10 s and are
  cached for one hour; the discovery `issuer` must equal the configured one.
  Logout is `POST /monitor/logout` (303); `GET /monitor/logout` answers 405 with
  `Allow: POST` so a cross-site link or image cannot end a session.
- **Gate** (`@atf/gate`): `tenantIsolation.issuerTenants` maps each trusted
  OAuth issuer to the tenants it may assert (`"*"` = any). With tenant
  isolation on and a non-empty map, a token from an unlisted issuer is 401 and
  one claiming another tenant is 403; the production gate makes an empty map
  fatal when more than one OAuth issuer is trusted. New readiness warnings:
  tools without `requiredScopes` under `defaultEffect: allow`, `trustProxy` with
  a per-IP limit, a disabled per-identity limiter, and `client_id` among the
  claim names.
- **Gate** (`@atf/gate`): imported MCP tools are `read` only when the
  downstream server declares `annotations.readOnlyHint: true` (and not
  destructive); everything else imports as `write`. An explicit `access` on the
  import or the override still wins. Before, an import without annotations
  defaulted to `read`.
- **Gate: the resolver of an approval comes from the verified identity.** The
  `approver` a client sent was recorded as given; it is now only a display label
  (`declaredApprover`), and the event records who actually resolved the request
  (`ctx.subject`) and whether that was the requester (`selfResolved`).
  `policies.approval.requireDifferentApprover` (default `false`) makes self-resolution
  impossible: the attempt is a 403 and the request is **not** consumed, and the
  resolver must be a different principal of the same tenant holding
  `policies.approval.approverScope` (default `approvals:resolve`). Off by default
  because a Runtime that requests and resolves its own approvals would block itself.
  An approval token records the resolver's owner (`aown`), so with the flag on a token
  whose approver is the requester is rejected even if it was issued before the flag was
  enabled. Production warns while the flag is off and approval rules exist, and when
  pending approvals are per process with more than one replica.
- **Transaction tokens no longer have to be a shared secret.** Search verifies
  ES256/EdDSA transaction tokens against the issuer's JWKS (`TRANSACTION_JWKS_URI`,
  `TRANSACTION_ALGORITHMS`), as the Gate and the Runtime's issuer already could; the
  algorithm in a token is checked against an allow-list before any key is used, HS256
  only against the secret and the asymmetric algorithms only against the JWKS. A
  verifier that holds only public keys cannot mint tokens. The Gate and Search
  production gates warn while HS256 is accepted, and the Gate warns when its audience
  is the shared example value `mcpgate`, so a token minted for one Gate is valid at
  all of them. Rolling migration without a flag day: verifiers accept both, then the
  Runtime switches, then HS256 is dropped (UPGRADE item 20,
  [ADR-0035](docs/adr/0035-asymmetric-transaction-tokens-audience-per-service.md)).
  `@atf/transaction-contract` is unchanged.
- **Gate marks tool results as untrusted content.** Results of executed tools carry
  `_meta["io.atf/content-trust"] = { content_trust: "untrusted", source }`, and the
  Runtime can treat reading one as taint (`TAINT_MODE=on-untrusted-source`, below).
- **Fewer documents lost to the single-process defaults.** Production gates warn when
  `REPLICAS > 1` meets a per-process store: the Runtime media store behind `show_figure`
  links and the receipts transparency log, and the Gate's `server.pagination.secret`
  for paginated database tools. Documented under "Not yet shared between replicas" in
  the upgrade guide, with the two new THREAT-MODEL rows (the `show_figure` capability
  link and the trusted-writer ACL override), each backed by file and line.
- With the production profile a flow whose node `config` contains a key the node type does not read is no longer loaded; it is reported as a flow load failure (readiness `flow_load: degraded`). Elsewhere the load logs a warning.
- Search bounds query cost: `SEARCH_MAX_QUERY_CHARS` (default 400) cuts longer queries at the last space (reported as `query_truncated`, on v1 as the header `X-Query-Truncated: true`), and the lexical OR list uses at most 32 terms (longest first).
- Search: the HyDE and query-embedding caches key entries by tenant and query, so cache hits no longer reveal across tenants which questions were asked.
- Search verifies the `typ` header of transaction tokens (`at+jwt` or `txn+jwt`) and answers 503 `TRANSACTION_KEYS_UNAVAILABLE` (retryable) when the JWKS is unreachable, instead of reporting an invalid token.
- Gate warns in production while `monitoring.oidc.requiredGroups` is empty (every identity-provider user could open the monitor).
- Gate monitor stream filters events by the OIDC session's tenant (`monitoring.tenantScope`, default `session`) and replaces tool results with a SHA-256 digest and size unless `monitoring.includeToolContent` is true.
- Runtime no longer writes the erased subject (user id, e-mail, external ids, issuer) into the audit log; erasure entries carry subject hashes and a keyed pseudonym (`AUDIT_PSEUDONYM_PEPPER`), and policy denials use the user id instead of the e-mail as actor.
- Search activity stream: events are filtered by the subscriber's tenant and carry only the names of metadata filters, not their values.
- Gate checks required scopes before approval, so callers without the scopes no longer create approval requests or consume approval tokens.
- Gate runs the approval lookup tool through the regular dispatcher (policy, rate limit, audit).
- Services warn when `ATF_PROFILE` downgrades a production service variable (for example `NODE_ENV=production` with `ATF_PROFILE=staging`); `@atf/security-kit` reports it as `shadowedProduction`.
- `@atf/security-kit`: the rate-limit middleware accepts `failMode: "closed"` and answers 503 when its shared backend throws (default stays `"open"`). The Gate normalizes `tenantIsolation.issuerTenants` keys (trailing slash), compares issuers without it, and refuses to start when a key is not a configured issuer. The Gate production check warns when a tool binds a mutable identity claim (`:ctx.claims.name`, `.email`, `.preferred_username`).
- Gate refuses tool bindings that hand out the caller's credentials (`:ctx.rawToken`, the whole `:ctx.headers` object, and the `authorization`, `proxy-authorization` and `cookie` headers) when the configuration loads and when a binding is resolved; other single headers stay bindable.
- Gate no longer closes an SSE session when a request with a bad token or another identity names its session id; only the owner's own connection ends it.
- The egress guard blocks the documentation address ranges (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32`) in addition to the private and reserved ranges it already refused.
- Eval regex assertions reject nested-quantifier patterns and match at most 100 000 characters.
- Extract's HTML sanitizer also drops javascript:, vbscript: and data: link targets (including entity-encoded forms and numeric character references without a closing `;`).

### Added

- Control shows a flow-health page: load failures, database flows shadowing files, versions/digests and the latest eval result per flow.
- `atf-verify` verifies Evidence Bundles, Ed25519 erasure receipts and audit-log exports (with anchors) offline, in addition to decision receipts; releases ship a Linux x64 binary.
- Evidence-bound flow releases: bench files (`flows/bench/<flow>.bench.yaml`), `cli.ts flows release` (bench gate, semver check against a base revision, baseline comparison) and Ed25519-signed release receipts verifiable with `atf-verify --release-receipt`. Version, digest and the base-revision check use the resolved flow (included sub-flows, prompts and model shortcuts), and a receipt is only signed when every bench case reports that `flow_version` and `flow_digest` in its debug trace.
- Search traceability: `trace` follows an identifier across two points in time (added/removed/changed occurrences; a hit counts only when the content contains the identifier itself, and activity events record only its length) and `document_diff` (MCP and `GET /v2/documents/{base_ref}/diff`) compares a document's units between two points in time with one query per side, also for units outside a section, and reports `truncated` when a side exceeds the unit limit.
- Search `FTS_CONTEXTUAL_HEADER=on` adds the document title and section path (weight D) to the lexical index of newly ingested chunks.
- Search `FTS_COMPOUND_SPLIT=query` splits long German compounds in the query against the collection's lexicon and adds the parts to the lexical OR list.
- **Packages** (`@atf/canonical-json`, `@atf/mcp-2026`): two shared
  implementation packages replace copy-pasted platform primitives.
  `@atf/canonical-json` is the single canonical serialiser — every
  hash-bound payload on the platform (signed erasure receipts, the audit
  chain, evidence and action-contract hashes, flow bundle hashes, policy
  hashes, cache keys, fingerprints) previously had its own variant of
  "sort keys, stringify deterministically", in five slightly different
  flavours whose outputs silently disagreed on edge cases (integer-like
  object keys, `Set` ordering, locale digits). It exposes the byte families
  the call sites actually depend on — a `JSON.stringify`-compatible family
  (which re-enumerates integer-like keys numerically first, matching V8) and
  a purely lexicographic concat family — plus canonical `Set` serialisation.
  Differential tests pin every migrated call site to its previous bytes.
  `@atf/mcp-2026` is the shared MCP `2026-07-28` stateless-protocol core:
  protocol/header constants, JSON-RPC error bodies and codes, request
  validation (protocol-meta negotiation, method/params shape), pagination,
  the stateless response envelope, and the client-side request metadata —
  previously implemented three times independently (Gate server, Search
  server, Runtime client) with drifting error codes and validation order.
- **Runtime** (`@atf/runtime`): the evidence chain becomes independently
  verifiable by third parties (ADR-0030). A new `EVIDENCE_SIGNING_KEY`
  (Ed25519, PEM PKCS#8 or a base64-encoded 32-byte seed) makes the platform
  sign audit chain anchors, evidence bundles, and — as a fallback — erasure
  receipts with one asymmetric identity instead of the operator's shared
  HMAC secret. The public key is published at
  `GET /.well-known/atf-evidence-jwks.json` (OKP/Ed25519, `kid` =
  `base64url(sha256(publicKey))`, never the private part), so an auditor or
  customer verifies an artefact offline with no shared secret and no
  dependency on the platform being reachable.
  `bun run scripts/cli.ts verify-bundle <bundle.json> --jwks <url|file> [--kid <kid>]`
  (run in `apps/runtime` of a source checkout) verifies Ed25519 bundles
  against the JWKS — the bundle's own `kid` auto-selects the key — while
  `--secret <secret>` keeps verifying legacy HMAC artefacts. Signed
  envelopes carry an `alg`/`algorithm` field (`ed25519` / `hmac-sha256`;
  absent = legacy HMAC) and verification branches on it strictly: key
  material that cannot check the envelope's algorithm, or a mismatched
  `kid`, is a `signature_mismatch`, never a silent fallback.
- **Control** (`@atf/control`): the evidence-bundle download tooltip now
  names the offline verify command matching the bundle's algorithm
  (`--jwks …` for Ed25519, `--secret …` for legacy HMAC), in German and
  English.
- **Packages** (`@atf/security-kit`): the rate-limit middleware accepts a
  shared `backend` (any `RateLimitBackend`) plus an `onBackendError` hook,
  and the package ships `createLazyRedisRateLimitBackend` — a Redis GCRA
  backend that connects lazily on first request (cached, retried on failure,
  `redis` imported dynamically so it stays an optional dependency) and is
  closed via the limiter's `close()`. A backend with a synchronous
  `takeSync` keeps the middleware sync; promise backends are awaited.
- **Search / Extract** (`@atf/search`, `@atf/extract`): `RATE_LIMIT_REDIS_URL`
  moves the HTTP rate limiters (Search `vectorsearch:rl`; Extract
  `extract:rl` and the distinct `extract:render-rl` render bucket) onto a
  shared Redis budget, so a multi-replica deployment throttles each client
  once fleet-wide instead of once per pod. These backends fail open on Redis
  errors — availability parity with the in-memory limiter they replace.
  Both services also gain `REPLICAS` (default 1, declared topology for the
  production gate).
- **Runtime** (`@atf/runtime`): the GitOps webhook router now shares the
  middleware's `REDIS_URL`-backed rate-limit store instead of creating a
  private in-memory one, so the per-IP webhook budget is fleet-wide;
  `REPLICAS` (default 1) declares the replica count to the production gate.
- **Search** (`@atf/search`): `RERANK_BATCH_SIZE` (16) and
  `RERANK_BATCH_CONCURRENCY` (2) split a rerank over many candidates into
  bounded parallel batches; `HYDE_CACHE_TTL_SECONDS` (600, `0` = off) caches
  hypothetical-document generations (LRU 256, concurrent identical queries share
  one call); `BATCH_WORKER_EMBED_CONCURRENCY` (4) embeds a batch's chunks in
  parallel and the worker drains up to 25 batches per wake-up (honouring
  `stop()`); per-hit context expansion runs at most 8 hits in parallel (fixed,
  `src/concurrency.ts`, stops starting work after the first failure).
  `/v2/search` reads `X-Valid-At` like the other search routes, and
  `collection_stats` reports `capabilities { unitRows, unitGraph, outline,
  pages }` so a client can tell which retrieval features a collection supports.
- **Extract** (`@atf/extract`): `/v2/render` renders a page or a region once, at
  the DPI it chose and reports — see Changed. `CONVERTER_ALLOW_LOCAL_HTML`,
  `DERIVED_PDF_CACHE_MAX_MB`, `DERIVED_PDF_CACHE_MAX_AGE_HOURS`,
  `JOB_RETENTION_DAYS`, `UPLOAD_SESSION_MAX_AGE_HOURS` and
  `RETENTION_SWEEP_INTERVAL_MINUTES` (60) are new settings; the retention sweep
  runs at start and then hourly and never touches a running or paused job.
- **Runtime** (`@atf/runtime`): a flow file that fails to load is visible.
  `/health/ready` gains an informational `flow_load` check (`degraded` with the
  number of failed files as `flow_load_failures`, never a 503; file names and
  reasons stay in the flow load log, not in the unauthenticated probe) and the gauge
  `aiperator_flow_load_failures` follows the same ledger. A flow file deleted
  while the Runtime runs stops being served (the watcher ignored `unlink`).
- **Helm** (`deploy/helm/atf`): `global.profile` (opt-in; `""`, `development`,
  `staging`, `production`, `test`, validated by `values.schema.json`) is
  exported as `ATF_PROFILE` to Runtime, Gate, Search and Extract, and every
  service now receives `REPLICAS` (Gate: `MCPGATE_REPLICAS`) — the HPA's
  `maxReplicas` when autoscaling is on, else `replicaCount` — so the production
  gates judge the real topology. CI renders and asserts both.
- **Docs**: `docs/EU-AI-ACT.md` maps roles, the Annex III check and Art. 9, 10,
  12–15, 26 and 50 to the controls ATF provides, the evidence they produce and
  what stays with the operator; Art. 50 marking is not provided by the product.
- **Extract: `pages` selects a window of the source** (`@atf/extract-contract` 2.4.0,
  wire `atf-extract/2.4.0`). `"5"`, `"3-10"`, `"5-"` and `"-8"` are accepted, lists and
  reversed windows are a 400, a `from` past the end of the source fails the job before
  any model call, and `MAX_PAGES` counts the window. Pages keep the source's numbers;
  `document.begin` and `document.end` carry the optional `firstPage`, `pageCount` is the
  last page. The emitter keeps batch seqs absolute and puts `document.begin` into the
  first batch actually sent; Search checks completeness over `[firstPage, pageCount]`
  and spans the document unit over the window. A native source (BPMN, a chart-free
  XLSX) ignores `pages`.
- **Extract: render window.** `PreparedSource.prefetch` renders a run of pages with one
  `pdfinfo` and one `pdftoppm` call (the output files are read, not guessed, so the
  zero-padding of poppler cannot break it), looking up to eight pages ahead of the pages
  in flight; page sizes come from the window's `pdfinfo`, and runs of oversized pages are
  rendered as one window at their adaptive DPI; the figure-resolution render of a page is shared by all of its crops and
  by the crop re-cut at upload time. `scripts/bench-render-window.ts` measures it: with
  600 pages at 50 DPI 47.1 → 13.0 ms/page (window of 8, 3.6×) and 10.7 ms/page
  (window of 16); at the production 200 DPI rasterising dominates and the saving is
  6–11 %.
- **Extract: `scripts/bench-time-to-searchable.ts`.** Runs the real emitter against a
  simulated Search and reports when the first pages become searchable and when all are.
- **Evaluation: `bun run eval:extract-quality`.** Character error rate, Heading-F1 (text
  and strict with level) and table TEDS (and TEDS-S) of what Extract produced against a
  golden set, with a gating mode (`--max-cer`, `--min-heading-f1`, `--min-teds`) and a
  documented format for your own sets. The shipped set is synthetic; customer sets stay
  outside the repository.
- **Runtime: `TAINT_MODE=on-untrusted-source`** (default `on-finding`) taints an execution
  as soon as a result labelled untrusted by the Gate or Search, or a result of an MCP
  server without `contentTrust: trusted`, is read, so
  `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL` also covers reads without a detected injection.
  Mark internal, curated servers with `contentTrust: trusted`.
- **Runtime: `AI_DISCLOSURE=header|field`** (default `off`) marks successful completions
  as AI-generated: `X-AI-Generated: true` on `/v1/chat/completions`, `/v1/responses` and
  `/v1/responses/{id}`, or `metadata.ai_generated: "true"` (a string, as OpenAI metadata
  requires) in a JSON body (a stream carries the header); flows served as MCP tools carry
  `_meta["io.atf/ai-generated"]`.
- **Health reports an open door.** `"auth": "disabled"` in Runtime `/health` and
  `/health/ready`, Search and Extract `/health`, Gate `/healthz` and `/readyz` when
  `AUTHN_MODE=disabled`; the Runtime also warns at start.
- **Flow evaluation: structured assertions.** Eval cases and matrix tasks accept `contains`,
  `regex`, `jsonPath` (restricted `$.a.b[0]` syntax), `toolCalled` (min/max, `server/tool`
  or bare name) and `maxTokens` next to the reference answer; a cell passes when its
  reference score and every assertion do. Existing cases are unchanged.
- **Search: `TRANSACTION_JWKS_URI` and `TRANSACTION_ALGORITHMS`**, see Security.
- `cli.ts validate` and `POST /flows/validate` warn about node `config` keys the node type does not read (with a "did you mean" suggestion). Keys starting with `x-` are reserved for author annotations and never reported.
- Search: a PostgreSQL integration test pins lexical MRR@10 on the synthetic golden set (all-terms-first ranking at least 0.9 and never below the plain OR ranking).
- Runtime hides Search navigation tools that the pinned collection cannot serve, based on `collection_stats.capabilities` (cached, `COLLECTION_CAPABILITY_TTL_MS`, fail-open).
- Gate 2026 endpoint: `approvals/list` (own requests, or the tenant's requests for holders of `approverScope` when `requireDifferentApprover` is on) and `approvals/get` (status and, once approved, the one-shot approval token for the requester).
- Gate keeps pending approvals of the 2026 endpoint in Redis when a Redis URL is configured (`MCPGATE_TRANSACTION_REDIS_URL`, `server.rateLimit.store`, or `monitoring.cluster`), so request and resolve may hit different replicas.
- Agent harness: `coverageQueue.lanes` (1–8, default 1) works on several coverage assignments of the plannerless queue concurrently, each as its own delegation instance with separate tokens, prompts and trace entries; results are merged in assignment order.
- Agent harness emits structured progress (`phase`, tasks done/total, coverage, elapsed time, ETA) and records the last value per node in the debug trace. Streaming chat clients receive it as the SSE event `atf.progress` only when they opt in with `X-ATF-Progress: 1` or `metadata.atf_progress: true`; without the opt-in the stream carries only OpenAI-compatible chunks.
- `GET /v1/jobs/{id}` reports `progress` of a running agent-harness job (updated at most every 2 s).
- Agent harness `statusLanguage` (`en` or `de`) renders all status and task labels in one language; without it the previous texts stay unchanged.
- Flows accept `budgets` (`maxTokens`, `maxToolCalls`, `maxWallMs`): the execution stops before the next model or tool call once a limit is reached and finishes with `finishReason: budget_exceeded`. Token and wall-clock limits are checked before every model step of a tool loop, and an exhausted tool-call budget ends the loop instead of being reported to the model as a tool error.
- Model pools accept `sticky: execution | conversation` to keep calls of one execution or conversation on the same endpoint (prefix-cache affinity); failover still applies.
- Eval assertions `finishReason` (`equals`/`notEquals`) and `noDiagnostic` (e.g. `loop_blocked`) check the execution trace.
- `config.toolArgs` accepts `"*"` and `"<server>/*"` keys; wildcard arguments apply to tools that declare them, exact refs still win.
- `CHARS_PER_TOKEN` (default 4) and a per-model `charsPerToken` tune the token estimate used for context fitting and tool-result budgets.
- An LLM call rejected for exceeding the context length is retried once with a 25 % smaller context budget (diagnostic `context_length_retry`).
- Helm: `global.redis` exports a Redis URL from an existing Secret to Runtime (`REDIS_URL`) and Search/Extract (`RATE_LIMIT_REDIS_URL`); NOTES warn about the in-pod converter acknowledgement and about multiple replicas without Redis.
- `docs/CONFIGURATION.md` includes a generated reference of the Gate configuration file.
- `docs/METRICS-AND-RETENTION.md` lists the exported metrics with suggested alerts and every retention location with its setting.
- Search checks at startup that the embedding fallback produces vectors in the same space (canary, cosine ≥ 0.99) and counts embeddings per source.
- Search signs evidence packs with Ed25519 when `SEARCH_EVIDENCE_SIGNING_KEY` is set and publishes the key at `/.well-known/atf-search-evidence-jwks.json`.
- `@atf/security-kit`: the JWT verifier accepts `allowedTypes` to enforce the JWT `typ` header; the Gate exposes it as `auth.oauth.allowedTokenTypes` and warns in production while it is empty.
- READMEs for `@atf/canonical-json`, `@atf/mcp-2026`, `@atf/security-kit` and `@atf/observability`.
- Gate: an `mcpServers` import override accepts `pin` (SHA-256 of the downstream `description`, `inputSchema` and `annotations`); a tool whose advertised definition no longer matches is not exposed and an error with the seen digest is logged.
- `@atf/canonical-json` ships a byte specification and test vectors for every mode.
- Runtime publishes all public signing keys with their purpose at `/.well-known/atf-jwks.json`; the per-purpose JWKS endpoints remain.
- LLM nodes accept `stickyArgs`: an argument the model sets once (e.g. `valid_at`) is reused for later tool calls of the execution.
- Sub-flow includes accept `patches` that deep-merge into included nodes.
- Search groups documents ingested with the same `split_of` metadata as `split_document` and lists siblings in `get_documents`.
- Search `retrieve_for_answer` (MCP) and `POST /v2/retrieve`: rule-based question decomposition, multi-query reciprocal-rank fusion, optional rerank against the original question, de-duplication and packing into a token budget.
- LLM nodes accept `cascade`: an answer with too few citations, a failed sources check, a weak top grounding score or a length cut-off is regenerated once with `escalateTo` (diagnostic `cascade_escalated`, metric `aiperator_cascade_escalations_total`).
- Governance posture report: `GET /monitoring/posture` and `cli.ts posture` list which controls are active (evidence key, anchors, egress, taint, disclosure, policy, receipts, shared state, flow load, audit pseudonym pepper, PII vault, approval gate, authentication mode, replicas) as ok/warn/fail with an `area` per check, and name the operational profile, the preset and the production-gate result.
- Search results carry the `revision_id` of their revision.

### Changed

- **Runtime** (`@atf/runtime`): online (DB) flows still override same-id file
  flows, but the override is no longer silent (ADR 0034). Startup logs a
  warning naming every flow whose file version is shadowed by a published
  online flow; `GET /flows/:id` reports `shadowsFile: true` plus the current
  file baseline as `fileDefinition`; publish and rollback record
  `shadowsFile` in the audit entry and response, and deleting an online flow
  that reveals a file flow reports `revealsFile`. The GitOps webhook now
  intersects reloaded flows with the shadowed set: a trigger-branch push that
  has no runtime effect returns `shadowedFlows: [...]`, logs a warning, and
  says so in its message — instead of reporting a reload that never went live.
- **Extract** (`@atf/extract`): three throughput ceilings in the v2 pipeline
  are removed (ADR 0033). The page scheduler no longer advances in
  lockstep batches — `drivePages` refills a freed `PAGE_CONCURRENCY` slot
  as soon as a page settles instead of waiting for the whole batch, so one
  slow OCR page no longer idles the other slots, while an ordered publish
  buffer keeps page events and cumulative usage totals arriving in ascending
  page order (a page that failed transiently does not hold back its
  successors and, if it succeeds on a retry, follows them) (early pause/failure/lease-loss outcomes flush the
  ordered prefix first, then drain in-flight pages; peak in-flight stays
  ≤ `PAGE_CONCURRENCY`). A worker can now run several jobs in parallel via
  the new `JOB_CONCURRENCY` (default 1 — sequential as before, range 1–32):
  `loop()` keeps that many job lanes, claims only while below the limit
  (the fleet-wide large-job lane cap in the claim SQL is untouched), and
  `stop()` drains every lane before resolving; `tick()` still processes
  exactly one job. And derived PDFs are reused across runs under
  `TEMP_DIR/derived-pdf` (`DERIVED_PDF_CACHE`, default true): a PDF source
  stored under the scratch root is rendered in place with no per-run copy,
  and a LibreOffice conversion is published once under a key of the source
  sha256 plus the converter identity (`soffice --version`; only a successful
  probe is remembered, and while it fails the conversion runs uncached with a
  warning, so an upgrade invalidates old conversions) and hard-linked in atomically
  on later runs — retries and re-ingestion of an unchanged document skip
  the conversion entirely. Disabling the cache or `JOB_CONCURRENCY=1`
  reproduces the previous behaviour through configuration alone. See
  [ADR 0033](docs/adr/0033-extract-throughput-continuous-refill-job-lanes-derived-pdf-cache.md).
- **Consolidation** (no behaviour change): the three MCP 2026
  implementations (Gate `mcp/stateless-2026.ts`, Search `handlers/mcp.ts`,
  Runtime `mcp/wrapper/stateless-2026-client.ts`) now delegate to
  `@atf/mcp-2026`; per-endpoint differences (which methods are named,
  whether JSON-RPC 2.0 is required, keyed vs. bare `resources/read`) are
  configuration on the shared validator, not divergent code. The eleven
  canonical-JSON call sites across Runtime, Gate, Search and Extract
  likewise import `@atf/canonical-json`; the Gate's legacy `crypto/canonical.ts`
  stays verbatim on purpose — its quirky output is bound into signed cursors
  and approval digests that must verify across restarts.
- **Search** (`@atf/search`): `/v2/search` and the MCP `search` tool now run
  on one shared retrieval pipeline (`handlers/retrieval-pipeline.ts`) —
  embed → sparse → candidates → rerank → document groups → diversify/group →
  relevance threshold → slice → expansion → figure lookup. The two
  orchestrations had copy-pasted this sequence and drifted: different rerank
  input fitting, different threshold position relative to the limit slice,
  different over-fetch and sparse-failure handling. The deliberate
  per-endpoint differences (v2: token-fitted rerank with a two-candidate
  floor and the threshold AFTER the slice; MCP: unfitted rerank and the
  threshold BEFORE it) are explicit pipeline configuration. The v1 `/search`
  handler keeps its own header-driven orchestration; it
  already shares the stage primitives.
- **All services** (Runtime, Gate, Search, Extract): the production-readiness
  gates now key off an explicit operational profile resolved identically
  everywhere through `@atf/security-kit`
  (`packages/security-kit/src/prod-gate/profile.ts`). The platform-wide
  `ATF_PROFILE` (new) wins over the service variable (`APP_ENV`,
  `MCPGATE_ENV`, `NODE_ENV`), which previously had to spell `production`
  exactly and inconsistently per service. The value set is closed —
  `development`, `staging`, `production`, `test` — with unified trim +
  lowercase normalisation, and a non-blank unknown value now aborts startup
  with a named error instead of silently falling back to `development`, where
  every gate stays off: a typo like `prod` can no longer disable the
  production gates unnoticed. `staging` runs the checks in warn mode — the
  full fatal list is reported, startup continues — so a pre-production system
  surfaces exactly what a promotion to `production` would refuse. Existing
  `APP_ENV`/`MCPGATE_ENV`/`NODE_ENV` deployments keep working unchanged;
  Runtime's unrelated `PROFILE` preset variable (dev/secure/regulated config
  bundles) is untouched.
- **Runtime** (`@atf/runtime`): the evidence chain prefers Ed25519 wherever
  `EVIDENCE_SIGNING_KEY` is configured — audit anchors
  (`EVIDENCE_SIGNING_KEY` > `AUDIT_ANCHOR_SECRET` > inactive), evidence
  bundles (`EVIDENCE_SIGNING_KEY` > `EVIDENCE_BUNDLE_SECRET` >
  `AUDIT_ANCHOR_SECRET` > endpoint `404`), and erasure receipts
  (`ERASURE_RECEIPT_SIGNING_KEY` > `EVIDENCE_SIGNING_KEY` >
  `AUDIT_ANCHOR_SECRET` HMAC > unsigned). HMAC is demoted to a verify-only
  legacy path: pre-existing HMAC anchors and bundles verify byte-identically
  to before, and HMAC signing output is unchanged, so no historical artefact
  becomes unverifiable. The production gate warns (non-fatal) when a
  deployment still signs evidence with HMAC only, recommending
  `EVIDENCE_SIGNING_KEY` so third parties can verify independently; the
  compliance dossier and audit-anchor hints report which algorithm signed
  each artefact and how to check it.
- **Production gates** (Search, Extract, Runtime): the
  production-readiness checks now know the declared replica count
  (`REPLICAS`, default 1, see ADR 0031). `REPLICAS > 1` without a shared
  rate-limit store is fatal for Search and Extract (no
  `RATE_LIMIT_REDIS_URL`) and a warning for Runtime (no `REDIS_URL`),
  because every replica would otherwise hand out the full budget
  independently; Runtime additionally warns when `REPLICAS > 1` combined
  with `RED_TEAM_SCHEDULE_FLOWS`, which would run each scheduled test once
  per replica. Single-container defaults are unchanged and stay silent.
- **Packages** (independent SemVer): `@atf/security-kit` 1.0.0 → 1.4.0 (new
  exports `createLazyRedisRateLimitBackend` and the operational-profile
  resolver with `shadowedProduction`, JWT `allowedTypes`, rate-limit
  `failMode: "closed"`; `RedisEvalClient.eval` now has the `redis` v4/v5 options-object
  signature — the previous positional form never worked against any `redis`
  version the services install, see Fixed, and the package is workspace-private,
  so every in-repo consumer moved in the same change);
  `@atf/evidence-contract` 1.1.0 → 1.1.1 and `@atf/erasure-contract` 1.0.0 →
  1.0.1 (their canonicalisers are now thin re-exports of `@atf/canonical-json`;
  public API, wire constants and output bytes are unchanged, pinned by
  differential tests); `@atf/extract-contract` 2.3.0 → 2.4.0 (page windows, see
  Added). New packages `@atf/canonical-json` 1.0.1 and `@atf/mcp-2026` 1.0.0 run
  in the CI contract job. All `workspace:` references are
  exact. `@atf/schema-compatibility` keeps its own stable-value helper on
  purpose: it is not part of a signed or hashed payload.
- **Search** (`@atf/search`): the BM25 lexical path needs a `USING bm25` index
  on the table; the index is detected per table at start, and a table without
  one falls back to the full-text path with a one-time warning (before, a
  missing index failed the query); a table that gets the index later is picked
  up within a minute, without a restart. The activity summary no longer carries the
  query text (`query[N chars]`). `group_by_document` inserts `[…]`
  (`CHUNK_GAP_MARKER`) between chunks that are not adjacent in the document, so
  the model does not read two distant passages as one. The MCP search tool
  embeds the same normalised query as the REST routes and counts tokens with the
  configured counter.
- **Extract** (`@atf/extract`): `/v2/render` no longer converts and rasterises
  twice per request. It reads the page size (`pdfinfo`, with `/Rotate` applied)
  without rendering, picks the DPI, and rasterises only the requested region in
  one `pdftoppm -x -y -W -H` call; `X-Render-Dpi` is the resolution of the
  delivered pixels, a target above what the source can deliver returns the
  pixels it has instead of an enlarged image, and the tile named in
  `X-Render-Tile` comes from the page's real size. A whole page without a target
  keeps the pipeline's adaptive DPI. Office/HTML sources reuse the derived-PDF
  cache instead of converting per zoom.
- **Extract** (`@atf/extract`): the LibreOffice version is part of the pipeline
  hash (probed three times at start; an unknown identity leaves the hash as it
  was and bypasses the cache), so a converter upgrade is a resume decision and
  not a silent mix of two renderings.
- **Tooling**: `check:flow-versions` also treats `compliance-policy`, `access`,
  `canary` and `experiments` as shared files every flow depends on, and
  `constants` for flows that reference `const.<name>`. `cli.ts validate` names
  the offending fields of a schema failure and reports an unresolvable include,
  variable or shortcut for the file instead of aborting.
- **Release pipeline**: the release SBOM includes the desktop outpost's Rust
  crates (`--include-cargo`), the supply-chain bundle gets a GitHub provenance
  attestation, Dependabot now covers `deploy/images`, `apps/outpost` and the
  `outpost-desktop` crates, and the quickstart image is pinned by digest.
- **Extract: segments are committed while the hand-over is still running.** The emitter
  used to commit them after the last batch, so "progressive visibility" only began when
  everything was already in Search. A segment is now committed as soon as its batches and
  its assets are acknowledged. `SEGMENT_PAGES` defaults to 100 (was 250). Simulated
  hand-over of 600 pages, 20-page batches: the first pages are searchable after
  5.6 s → 1.0 s (100 pages instead of all 600), everything after 6.0 s → 6.5 s (+8 %).
  `EMIT_BATCH_PAGES` stays 20 — the benchmark shows a smaller batch buys no earlier
  visibility and costs a PUT per batch (10-page batches: +19 % hand-over, first pages after 1.2 s instead of 1.0 s). The processing
  phase that precedes the hand-over is unchanged. The batch size is frozen per job when its
  first batch is sent, so a changed setting never re-maps an open revision; the threshold
  above which `POST /v1/ingest` answers `202` is decoupled from `SEGMENT_PAGES` and stays
  at 250 pages.
- **Gate: approver semantics** (see Security); an approval event now has `declaredApprover`
  and `selfResolved`.
- Search: the lexical list ranks chunks that contain all query terms first (then by score).
  On the synthetic golden set this restores lexical MRR@10 from 0.70 to 1.00 while keeping
  the recall gain of the OR list.
- Search: `group_by_document` keeps at most `SEARCH_GROUP_MAX_CHUNKS_PER_DOCUMENT`
  (default 8) best-scoring chunks per document and marks the result `truncated` with
  `omitted_chunks`; previously the whole candidate pool became context.
- Search validates transaction envelopes with the shared `@atf/transaction-contract`
  consumer schema; additional issuer claims no longer make Search reject an otherwise
  valid token.
- The `regulated` presets also set `TAINT_MODE=on-untrusted-source`, `AI_DISCLOSURE=header` and `COMPLIANCE_POLICY_REQUIRED=true`; in production they make a missing `AUDIT_ANCHOR_FILE`, an empty `EGRESS_ALLOWED_HOSTS` and a missing `EVIDENCE_SIGNING_KEY` fatal.
- The configuration preset variable is now `ATF_PRESET` (see Deprecated for `PROFILE`). Setting both to different values stops startup.
- Runtime keeps per-node execution state per delegation instance, and the debug trace names the instance (`instance_id`) when an agent-harness task delegated to a node.
- Search keeps the scores of successful rerank batches when one batch fails (`rerank.partial`), and `RERANK_GLOBAL_CONCURRENCY` bounds rerank calls per process.
- Search MCP results are compact JSON by default (`SEARCH_MCP_PRETTY_JSON=true` restores indentation); `collection_stats` uses one scan.
- GenAI spans carry `gen_ai.provider.name` in addition to `gen_ai.system`.
- The audit-anchor production warning recommends EVIDENCE_SIGNING_KEY.
- Dependabot uses the bun ecosystem; CI uploads HIGH image findings as SARIF without failing.
- GitHub releases use the version's CHANGELOG section as release notes.

### Deprecated

- The Runtime configuration preset variable `PROFILE` is a deprecated alias of `ATF_PRESET`; it keeps working and logs a warning.
- The Gate options `auth.oauth.allowAnyIssuer` and `allowAnyAudience` (also under `additionalIssuers`): they have had no effect since the issuer and audience became mandatory, and setting them to `true` now logs a startup warning.

### Fixed

- **Security kit / Gate** (`@atf/security-kit`, `@atf/gate`): the Redis
  rate-limit backend called `client.eval(script, numKeys, …)` — the redis
  v3 positional signature. The installed `redis` v4+/v5 client reads the
  second argument as an options object (`{ keys, arguments }`), so the call
  reached the server as `EVAL script 0`: the GCRA Lua script ran with no
  keys, threw on `KEYS[1]`, and — under the backend's fail-closed default —
  the Gate's per-identity Redis limiter denied **every** request against a
  real Redis v5. The call now uses the options-object form, with a
  regression test pinning the wire shape. Unit tests had missed this
  because the test fake mirrored the legacy call.
- **Extract** (`@atf/extract`): `MAX_PAGES` is now enforced on the v2 job
  runner, not only the v1 extractor. A v2 job that would process more pages
  than the limit — vision or native (BPMN/XLSX) — fails terminally before the
  first page is sent to the vision model and before emit-outbox staging, so an
  over-long upload with no token budget, or no attributable tenant, can no
  longer drive vision over every page unbounded. The check counts the pages the
  job covers (`min(document pages, pages.to)`), not the raw document size, and
  runs after the document was prepared (a LibreOffice conversion, and where
  version resolution needs it one summary call, can precede the refusal).
  `MAX_PAGES=0` still disables the check; tenant-less jobs remain bounded only
  by `MAX_PAGES` and the per-job token budget (the daily page budget needs a
  tenant). The production gate also warns when `CONVERTER_MODE=local` runs the
  converter inside the service's own container.
- **Search** (`@atf/search`): the lexical branch of FTS and hybrid search now
  matches query terms with OR (`to_tsquery` over quoted, deduplicated terms)
  instead of AND (`websearch_to_tsquery`). Natural-language questions no longer
  leave the lexical branch empty, which had silently degraded hybrid search to
  pure vector search. Scoring stays `ts_rank_cd` with length normalisation; the
  ParadeDB/VectorChord BM25 path is unchanged. **Behaviour change:** the
  lexical branch no longer understands `websearch_to_tsquery` syntax — quoted
  phrases (`"exact phrase"`), `-exclusion` and `OR` in a query are now ordinary
  terms; hyphenated words such as `E-Mail` or `A-009` stay one term, matching
  the whole-word lexeme `to_tsvector` indexes for them. An integration
  test against a real Postgres shows the legacy AND query matching nothing for a
  question whose chunk shares only some of its words, and the OR list finding
  it. Rankings of existing collections change; re-run your retrieval eval after
  upgrading (see Migration).
- **Search** (`@atf/search`): diversification is scoped per document. Equal
  `section_path` values in different documents (e.g. a chapter named
  `1 Einleitung` in several files) each get their own cap, and the
  same-`table_id` / same-`figure_id` collapse keys on the document as well —
  Extract numbers tables and figures per document, so two data sheets that both
  carry "table 1" no longer lose the lower-scoring one in `/v2/search`.
- **Search** (`@atf/search`): `/v2/search` now records the real search duration
  in the per-tenant search statistics instead of a constant `0`.
- **Search** (`@atf/search`): startup now fails when `EMBED_FALLBACK_MODEL` is
  set to a value different from `EMBED_MODEL` — the fallback could mix two
  vector spaces into one index. Operators who know both names serve the same
  underlying model (e.g. an Ollama tag and a TEI repo id for the same base
  model) opt in explicitly with `EMBED_FALLBACK_SAME_SPACE=true`.
- **Control** (`@atf/control`): graph edges are visible again. The design
  tokens are HSL triplets (`215 20% 65%`), and a bare `var(--edge-*)` as an SVG
  `stroke` computes to `none`; every edge, marker and canvas-dot colour is now
  wrapped in `hsl(…)`. The server-safe `translate` / `interpolate` helpers moved
  to `lib/i18n/translate.ts` (outside the `"use client"` provider module) so
  server components and loading boundaries no longer import a client reference.
- **Documentation** (no behaviour change): `docs/runbooks/backup-restore.md`
  named stores that do not exist — a Gate Postgres database (the Gate is
  stateless; its only persistent state is the optional monitor audit JSONL
  file) and an "Extract outstore" (the v2 source documents live in Extract's
  `SOURCE_STORE_DIR`, and since 0.18.0 the asset bytes live in Search's
  `vs_assets`). Following the old runbook skipped the Search database dump
  entirely, which with the default `ASSET_STORE_BACKEND=postgres` is the only
  copy of every stored figure. The dump/restore commands, the anchor-file
  pairing (Runtime, not Gate), the PITR section, and the evidence step of
  `docs/runbooks/incident.md` now match the actual stores.
  `docs/UPGRADE.md` covers 0.17 and 0.18 (v1 asset-route removal, `vs_assets`
  as the single asset store, the text-only rollback caveat).
- **Runtime** (`@atf/runtime`): the chokidar watcher handled `add` and `change`
  but not `unlink`, so a deleted flow stayed registered and executable until the
  next restart; a late read of a just-deleted file can no longer resurrect its
  load-failure entry.
- **Extract** (`@atf/extract`): `readPageSize` ignored `Page rot:`, so the size
  of a page with `/Rotate 90|270` was transposed for every consumer (adaptive
  DPI, tile planning, region renders).
- **Extract: `pages` was accepted and silently ignored.** The API stored the string as sent
  while the runner only read an object (`{to}`), so a request for a page range processed
  and billed the whole document. It is validated, normalised and applied now (see Added).
- The secret-scanning job no longer fails on reviewed false positives (type annotations
  matched by the generic-api-key rule); they are listed by fingerprint in `.gitleaksignore`,
  and `DEVELOPMENT.md` lists gitleaks as a local gate.
- Flow files expand YAML merge keys (`<<: *anchor`); previously the key stayed literal and the
  merged settings were silently missing. A merge key that cannot be expanded is now a load
  error naming the file and the path.
- Search no longer generates invalid SQL for a VectorChord-bm25 index: only ParadeDB pg_search is used for `FTS_RANKER=bm25`; any other BM25 index falls back to `ts_rank_cd`.
- Search documentation and comments no longer claim that the lexical ranker normalises by document length; flag 32 maps the score to rank/(rank+1).
- Erasure receipts signed with Ed25519 carry the key id (`kid`) in the envelope, and the public key of `ERASURE_RECEIPT_SIGNING_KEY` is published in `/.well-known/atf-evidence-jwks.json`, so receipts verify against the evidence JWKS alone.
- `eval:run` against a server reads tool calls, finish reason and diagnostics from the execution's debug trace, so `toolCalled` assertions work outside the in-process runner.
- Documentation no longer claims that the Helm chart carries no replica counts.
- CI: negated grep assertions in the Helm rendering step now fail the job when the pattern is present.
- `docs/THREAT-MODEL.md` matches the code again (approval separation, derived-PDF cache, converter gate, compliance policy, content-trust taint, audit pseudonyms, the compliance-policy readiness check and the Gate monitor stream) and its tables render correctly; the Gate README no longer mentions a Runtime approval secret.
- Runbooks reference existing endpoints and the Runtime audit chain; new runbooks cover a Redis outage and transaction-token rotation, and the incident runbook covers a compromised evidence key.
- Documentation names the existing bundle verifier (`cli.ts verify-bundle`) instead of a non-existent `atf verify-bundle` command.
- `docs/CAPABILITIES.md` lists the capabilities added in this release.
- `docs/CONFIGURATION.md` shows defaults and descriptions for Search and Extract variables validated at startup, and `REVISION_TTL` in seconds (default 1209600).
- Documentation describes the production profile through ATF_PROFILE, SECURITY.md covers evidence signing (Ed25519 and HMAC signature formats, erasure and decision receipts) and content trust, and DEPLOYMENT.md shows how to verify the release bundle attestation.
- Operations, DPIA, UI style, MCP 2026 and EU AI Act documents are updated (Redis requirement, per-process stores, current status, CI accessibility tests, shared MCP package, Articles 25, 27, 72/73 and 86).
- Runtime, Search, Gate and Outpost Desktop READMEs cover the new endpoints and settings, and Outpost Desktop describes credential handling accurately.
- OpenAPI documents: Extract reports the product version, and health schemas include auth and flow_load.
- Search v1/v2 embed the raw query when it consists only of noise characters, and v1 computes dense and sparse embeddings in parallel.
- Search `group_by_section` no longer merges equally named sections of different documents.
- Search keeps revisions apart when `include_all_versions` is set (diversification and document grouping).
- Gate monitor and playground derive the tenant like the MCP authenticator (claim names, issuer-tenant binding), pass the verified claims to tools, and read groups from `monitoring.oidc.groupsClaim`.
- `ARCHITECTURE.md` lists the current contract package versions, and `verify:version` now fails when that table drifts from the package manifests.
- `docs/README.md`, the root README and `ARCHITECTURE.md` reflect the current documents, gates, Redis behaviour and trust architecture.
- Gate no longer returns internal error messages of failed tools to MCP clients: the client receives `Tool execution failed (reference <id>)`, the full text stays in the log and the monitor stream.
- Gate keys the `hash` redaction strategy with `MCPGATE_REDACTION_HASH_SECRET` (HMAC-SHA256) and the production check warns while a tool hashes values without it; without the secret the digest is unchanged.
- Control renders server-side texts in the locale of each request.
- Long erasure runs renew their lease after every store group and stop when another worker took over.
- The supply-chain generator ignores installed packages that are not in bun.lock.
- Search full-text cursor paging returns every hit exactly once: the cursor follows the all-terms ranking tier, compares scores at the precision of `ts_rank_cd`, and ids sort numerically.
- Gate resolves a pending approval exactly once, also across replicas (a concurrent second `approvals/resolve` answers 404); the Redis approval store enforces `policies.approval.maxPending` per tenant (503) and expires its index.
- `docs/UPGRADE.md` has a "0.18 → 0.19" section (Runtime migrations 48 and 49, the audit cut-off rollout rule and its repair, page ranges, the media route, the compliance-policy behaviour, the Gate start aborts and monitor login change, and the Search, Runtime and Extract behaviour changes); `flows release` and `atf-verify --release-receipt` are named correctly.

### Migration

Read [docs/UPGRADE.md](docs/UPGRADE.md) ("0.18 → 0.19") before rolling this
out. The changes below can stop an existing deployment from starting or change
what it returns, without any code change on your side:

- **Unknown profile values abort the start.** `ATF_PROFILE`, `APP_ENV`,
  `MCPGATE_ENV` and `NODE_ENV` must be one of `development`, `staging`,
  `production`, `test` (case-insensitive, trimmed). `NODE_ENV=prod`, `local` or
  `ci` used to fall through to "no production gate" and now fail loudly. Fix the
  value, or set `ATF_PROFILE` explicitly.
- **`EMBED_FALLBACK_MODEL` ≠ `EMBED_MODEL` aborts the Search start.** If both
  names serve the same underlying model (different tag, same weights), set
  `EMBED_FALLBACK_SAME_SPACE=true`; otherwise point the fallback at the same
  model. A deployment that configured two different model identifiers must make
  this choice before upgrading.
- **Gate production gate.** `monitoring.playground.enabled: true` and a
  plaintext-`http://` `server.publicUrl` / `monitoring.oidc.redirectUri` are now
  fatal in `production`. Disable the playground (or run `staging`) and use
  `https://` URLs.
- **`REPLICAS > 1` needs a shared rate-limit store** (`RATE_LIMIT_REDIS_URL`) in
  Search and Extract in `production`; Runtime warns.
- **Audit log: rotate tokens that may have been written.** Before this change the
  red-team routes stored the raw `Authorization` header and the optimizer routes
  stored the first 12 characters of the bearer token as the audit `actor`. Treat
  those operator tokens as exposed and rotate them; restrict
  `GET /monitoring/audit` and your log shipper's audit stream until you have.
  Existing rows are part of the hash chain and are not rewritten. Verify the
  chain afterwards: `legacyForm` in the result counts rows that verify under the
  pre-fix hash form.
- **Search ranking and query syntax.** The lexical branch ORs query terms and no
  longer parses `websearch` syntax (`"phrase"`, `-term`, `OR`). Re-run your
  retrieval evaluation; clients that relied on quoted phrases or exclusions need
  to filter on their side.
- **Playground behaviour (Gate).** Dry-runs now require the tool's scopes and
  honour policy deny; an OIDC session no longer receives the synthesised
  `tools:<access>` scope. A tool that declares `requiredScopes: [tools:write]`
  needs that scope in the IdP's `tools` claim for dashboard users.
- **Extract.** v2 jobs that would process more than `MAX_PAGES` pages (default
  500; `0` disables) now fail terminally instead of running. `JOB_CONCURRENCY`
  and `RATE_LIMIT_REDIS_URL` are opt-in and change nothing until set;
  `DERIVED_PDF_CACHE` defaults to on and only reuses conversions under
  `TEMP_DIR/derived-pdf` (see UPGRADE for the retention caveat).
- **Signing.** Nothing breaks if you do nothing: HMAC anchors, bundles and
  receipts keep signing and verifying. Set `EVIDENCE_SIGNING_KEY` to move to
  Ed25519; back the key up with your other signing secrets (see the backup and
  key-rotation runbooks) and keep the public key of every key that ever signed
  an artefact you still need to verify.
- **Extract: local converter.** `CONVERTER_MODE=local` aborts the start in
  `production` unless `CONVERTER_ALLOW_LOCAL_HTML=true` (or the converter runs
  `isolated`). Decide before upgrading; the flag keeps the previous behaviour and
  leaves a readiness warning. The Helm chart runs LibreOffice inside the Extract
  pod and therefore exports the acknowledgement by default
  (`extract.config.converterAllowLocalHtml: true`); set it to `false` once an
  isolated converter is wired in.
- **Extract: one-time loss of pinned resumes.** The LibreOffice identity and the
  prompt versions (2.1.0 / 2.1.0 / 2.2.0) are part of the snapshot hashes, so a
  job paused or in flight under the `pin` resume policy at upgrade time no
  longer matches and must be restarted instead of resumed. Drain or finish
  running jobs first.
- **Helm: Search and Extract need Redis by default.** The chart now declares its
  replica count (`replicaCount` defaults to 2), so a production pod without
  `RATE_LIMIT_REDIS_URL` fails the production gate and does not start. Provide
  the shared store, or set `replicaCount: 1`. `global.profile` is opt-in; unset,
  no `ATF_PROFILE` is exported.
- **Gate.** Imported MCP tools default to `write` unless the downstream declares
  `annotations.readOnlyHint: true` — re-check which tools your clients can reach
  with a read-only scope. The dashboard logout is a `POST` (the shipped page is
  updated; a custom page or a link that used `GET /monitor/logout` now gets
  405). The IdP must accept PKCE and return the `nonce`.
- **Search.** Create a `USING bm25` index on tables that should use the BM25
  path; without one the full-text path is used and a warning is logged once.
- **Runtime erasure.** An erasure that reached no store now returns `failed`
  (HTTP 502) instead of `complete`; an operation another run still holds returns
  202. Operations stuck in `partial` from a crash before this change have no
  `in_progress` marker: retry them with `POST /admin/compliance/erasures/{id}/retry`.
- **Flow version gate.** A change to `compliance-policy`, `access`, `canary` or
  `experiments` (or `constants` for flows that use it) now requires a version
  bump of the affected flows in CI.
- **`DELETE /v2/documents/{reference}`** now also deletes the reference's jobs,
  upload sessions and unused source bytes in Extract. A job you wanted to keep
  for inspection must be exported before the delete.
- **`pages` on `POST /v2/jobs` now takes effect and is validated.** A client that sent a
  value that was ignored before (a list such as `1-10,15`, or text) gets a 400; a client
  that sent a range gets only that range. **Upgrade Search before sending windowed jobs**:
  an older Search expects a stream to start at page 1 and rejects a window at the final
  commit.
- **`SEGMENT_PAGES` defaults to 100** (was 250) and segments commit during the hand-over.
  Set `SEGMENT_PAGES=250` to restore the old granularity; the commit order cannot be
  switched back.
- **Gate approvals:** nothing changes until `policies.approval.requireDifferentApprover`
  is set; the `approver` field is a label only (UPGRADE item 14).
- **Clients and probes:** the optional `"auth": "disabled"` health field, the `_meta`
  content-trust key on Gate tool results and the 202/400 behaviour above are additive, but
  anything that compares a whole body to a fixed shape must allow them.
- **Transaction tokens:** optional move to Ed25519 with an audience per service, in the
  order of UPGRADE item 20.
- Run `bun run scripts/cli.ts validate <flows-dir>` (in `apps/runtime`) before upgrading a production Runtime; every warning about an unknown config key becomes a flow load failure there. Rename typos or prefix annotation keys with `x-`.
- Search queries longer than 400 characters are now cut. Flows that append large context to the query should raise `SEARCH_MAX_QUERY_CHARS` or move the context out of the query.
- Transaction tokens without a `typ` header are rejected by Search. Tokens minted by ATF Runtime already carry `typ: at+jwt`.
- Gate monitor: OIDC users now see only events of their own tenant (`monitoring.tenantScope: session`) and tool results only as digest (`monitoring.includeToolContent: false`). Set `tenantScope: all` and/or `includeToolContent: true` to restore the previous view.
- Set `AUDIT_PSEUDONYM_PEPPER` (random, ≥ 32 characters) and keep it stable; changing it changes the pseudonyms of later audit entries.
- `TAINT_MODE=on-untrusted-source` (also set by the `regulated` presets) taints an execution on every result of an MCP server without `contentTrust: trusted`; mark internal, curated servers with `contentTrust: trusted` before enabling it.
- Deployments with `PROFILE=regulated` (or `regulated-multitenant`) in production need `AUDIT_ANCHOR_FILE`, `EGRESS_ALLOWED_HOSTS`, `EVIDENCE_SIGNING_KEY` and a `compliance-policy.yaml` before upgrading; explicit env values still override the preset.
- Rename the preset variable `PROFILE` to `ATF_PRESET` at your convenience; while both are set they must have the same value, otherwise the start stops.
- Search MCP `search` results are compact JSON now; set `SEARCH_MCP_PRETTY_JSON=true` if a client relied on the 2-space indentation.
- Gate: a tool binding on `:ctx.rawToken`, `:ctx.headers`, or the `authorization`, `proxy-authorization` or `cookie` header stops the start (`Binding :ctx.<path> is not allowed`). Remove it before upgrading; use token exchange or passthrough for credentials.
- Gate: a `tenantIsolation.issuerTenants` key that is not a configured OAuth or monitor issuer stops the start (`... not a configured issuer`).
- Gate monitor OIDC login: with tenant isolation an ID token without a tenant claim is refused (it used to fall back to the default tenant), and a non-empty `issuerTenants` must list `monitoring.oidc.issuer`. Configure the IdP and the binding before upgrading, or operators lose monitor access.
- Runtime audit chain: do not run 0.18 and 0.19 Runtime pods side by side during this upgrade (scale to 0 or use a `Recreate` rollout); an old pod writing after the canonical cut-off makes verification report `legacy_hash_after_cutoff`. UPGRADE item 6 describes the repair.

## Older releases

Entries for `0.18.1` and older live in
[docs/changelog/0.x-archive.md](docs/changelog/0.x-archive.md) — every release from
`0.1.0` (2026-09-01) to `0.18.1` (2026-10-18), moved verbatim; only their relative
link paths were adjusted for the new location. The published GitHub releases
remain the release notes for those versions, and the version links at the bottom
of this file still resolve for them.

[Unreleased]: https://github.com/Abillify/atf/compare/v0.47.4...HEAD
[0.47.4]: https://github.com/Abillify/atf/compare/v0.47.3...v0.47.4
[0.42.3]: https://github.com/Abillify/atf/compare/v0.42.2...v0.42.3
[0.42.2]: https://github.com/Abillify/atf/compare/v0.42.1...v0.42.2
[0.42.1]: https://github.com/Abillify/atf/compare/v0.42.0...v0.42.1
[0.42.0]: https://github.com/Abillify/atf/compare/v0.41.2...v0.42.0
[0.41.2]: https://github.com/Abillify/atf/compare/v0.41.1...v0.41.2
[0.41.1]: https://github.com/Abillify/atf/compare/v0.41.0...v0.41.1
[0.41.0]: https://github.com/Abillify/atf/compare/v0.40.4...v0.41.0
[0.40.4]: https://github.com/Abillify/atf/compare/v0.40.3...v0.40.4
[0.40.3]: https://github.com/Abillify/atf/compare/v0.40.2...v0.40.3
[0.40.2]: https://github.com/Abillify/atf/compare/v0.40.1...v0.40.2
[0.40.1]: https://github.com/Abillify/atf/compare/v0.40.0...v0.40.1
[0.40.0]: https://github.com/Abillify/atf/compare/v0.39.0...v0.40.0
[0.39.0]: https://github.com/Abillify/atf/compare/v0.38.0...v0.39.0
[0.38.0]: https://github.com/Abillify/atf/compare/v0.37.0...v0.38.0
[0.37.0]: https://github.com/Abillify/atf/compare/v0.36.1...v0.37.0
[0.36.1]: https://github.com/Abillify/atf/compare/v0.36.0...v0.36.1
[0.36.0]: https://github.com/Abillify/atf/compare/v0.35.0...v0.36.0
[0.35.0]: https://github.com/Abillify/atf/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/Abillify/atf/compare/v0.33.0...v0.34.0
[0.33.0]: https://github.com/Abillify/atf/compare/v0.32.5...v0.33.0
[0.32.5]: https://github.com/Abillify/atf/compare/v0.32.4...v0.32.5
[0.32.4]: https://github.com/Abillify/atf/compare/v0.32.3...v0.32.4
[0.32.3]: https://github.com/Abillify/atf/compare/v0.32.2...v0.32.3
[0.32.2]: https://github.com/Abillify/atf/compare/v0.32.1...v0.32.2
[0.32.1]: https://github.com/Abillify/atf/compare/v0.32.0...v0.32.1
[0.32.0]: https://github.com/Abillify/atf/compare/v0.31.3...v0.32.0
[0.31.3]: https://github.com/Abillify/atf/compare/v0.31.2...v0.31.3
[0.31.2]: https://github.com/Abillify/atf/compare/v0.31.1...v0.31.2
[0.31.1]: https://github.com/Abillify/atf/compare/v0.31.0...v0.31.1
[0.31.0]: https://github.com/Abillify/atf/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/Abillify/atf/compare/v0.29.0...v0.30.0
[0.29.0]: https://github.com/Abillify/atf/compare/v0.28.1...v0.29.0
[0.28.1]: https://github.com/Abillify/atf/compare/v0.28.0...v0.28.1
[0.28.0]: https://github.com/Abillify/atf/compare/v0.27.2...v0.28.0
[0.27.2]: https://github.com/Abillify/atf/compare/v0.27.1...v0.27.2
[0.27.1]: https://github.com/Abillify/atf/compare/v0.27.0...v0.27.1
[0.27.0]: https://github.com/Abillify/atf/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/Abillify/atf/compare/v0.25.6...v0.26.0
[0.25.6]: https://github.com/Abillify/atf/compare/v0.25.5...v0.25.6
[0.25.5]: https://github.com/Abillify/atf/compare/v0.25.4...v0.25.5
[0.25.4]: https://github.com/Abillify/atf/compare/v0.25.2...v0.25.4
[0.25.2]: https://github.com/Abillify/atf/compare/v0.25.1...v0.25.2
[0.25.1]: https://github.com/Abillify/atf/compare/v0.25.0...v0.25.1
[0.25.0]: https://github.com/Abillify/atf/compare/v0.24.1...v0.25.0
[0.24.1]: https://github.com/Abillify/atf/compare/v0.24.0...v0.24.1
[0.24.0]: https://github.com/Abillify/atf/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/Abillify/atf/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/Abillify/atf/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/Abillify/atf/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/Abillify/atf/compare/v0.19.3...v0.20.0
[0.19.3]: https://github.com/Abillify/atf/compare/v0.19.2...v0.19.3
[0.19.2]: https://github.com/Abillify/atf/compare/v0.19.0...v0.19.2
[0.19.0]: https://github.com/Abillify/atf/compare/v0.18.1...v0.19.0
[0.18.1]: https://github.com/abillify/atf/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/abillify/atf/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/abillify/atf/compare/v0.16.2...v0.17.0
[0.16.2]: https://github.com/abillify/atf/compare/v0.16.1...v0.16.2
[0.16.1]: https://github.com/abillify/atf/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/abillify/atf/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/abillify/atf/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/abillify/atf/compare/v0.13.2...v0.14.0
[0.13.2]: https://github.com/abillify/atf/compare/v0.13.1...v0.13.2
[0.13.1]: https://github.com/abillify/atf/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/abillify/atf/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/abillify/atf/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/abillify/atf/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/abillify/atf/compare/v0.10.2...v0.11.0
[0.10.2]: https://github.com/abillify/atf/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/abillify/atf/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/abillify/atf/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/abillify/atf/compare/v0.3.0...v0.9.1
[0.9.0]: https://github.com/abillify/atf/compare/v0.3.0...v0.9.0
[0.8.0]: https://github.com/abillify/atf/compare/v0.3.0...v0.8.0
[0.7.2]: https://github.com/abillify/atf/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/abillify/atf/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/abillify/atf/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/abillify/atf/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/abillify/atf/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/abillify/atf/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/abillify/atf/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/abillify/atf/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/abillify/atf/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/abillify/atf/compare/v0.1.4...v0.2.0
[0.1.4]: https://github.com/abillify/atf/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/abillify/atf/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/abillify/atf/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/abillify/atf/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/abillify/atf/releases/tag/v0.1.0
