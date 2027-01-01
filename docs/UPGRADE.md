<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Upgrade guide

The sections from 0.37 on come first, oldest first, each named by the versions it spans.
Earlier releases follow under [Version-specific milestones](#version-specific-milestones).
To skip several minors, read every section between your version and the target in order.

Database migrations are additive and run under a PostgreSQL advisory lock,
so a migration job and booting replicas serialize safely. Who runs them is
controlled by `MIGRATE_ON_START` (see [DEPLOYMENT.md](../DEPLOYMENT.md)):
outside production a service migrates on start; with the production profile
(`ATF_PROFILE=production`; without it the service variable, e.g. `APP_ENV=production` for
Runtime, `MCPGATE_ENV` for the Gate, `NODE_ENV` for Search and Extract) and the variable unset
it does not, and the
standalone `bun run migrate` command (the Helm chart's pre-install/pre-upgrade
jobs) applies the schema instead. Manual steps exist only for configuration
and contracts. Before every upgrade, take a backup as described in
[runbooks/backup-restore.md](runbooks/backup-restore.md).

## 0.37 → 0.38: secure defaults — action required before upgrading

0.38 hardens the security defaults ([ADR 0063](adr/0063-secure-defaults-for-1-0.md)).
In the **production** operational profile (`ATF_PROFILE=production`, or the
service variable such as `APP_ENV=production`), two of them refuse to start the
service, and three defaults change behaviour without a config edit. Development,
staging and test keep warnings for everything except the memory-capture default.

**Run the preflight first.** `bun run atf-doctor --service runtime --env-file <file>`
(and `--service gate --config-dir <dir> --env-file <file>`) reports every 0.38
fatal against your current configuration while 0.37 is still running.

**This section covers the ADR 0063 defaults only.** ADR 0064 tightens four more
production defaults for the script sandbox — `SANDBOX_ISOLATION` now defaults to
`gvisor`, an enabled sandbox network needs an allowlist, the sandbox runs through
a runner sidecar, and code mode runs in Wasm — each of which can also refuse a
production start. They are documented in the
[0.37 → 0.38 sandbox milestone](#037--038) below and reported by the same
`atf-doctor` preflight. Read both before upgrading a production Runtime.

### Transaction tokens: HS256 is fatal in production

A production Runtime refuses to start while transaction tokens are signed with
`TRANSACTION_SIGNING_ALG=HS256`. **There is no value that restores the old
behaviour in production.** The only way out is to run the service in the
`staging` profile, which downgrades the fatal to a startup warning — that is a
time-boxed migration aid for the 1.0 freeze, not a supportable production
posture, and HMAC transaction tokens are removed at 1.0.0.

Step by step (details in
[runbooks/transaction-token-rotation.md](runbooks/transaction-token-rotation.md)):

1. Generate an Ed25519 key: `bun run scripts/cli.ts keys generate --purpose
   transaction --out transaction-signing-key.pem` (mode 0600, never logged).
2. Switch the **verifiers first** so the upgrade runs without downtime: point
   the Gate and Search at the Runtime's
   `/.well-known/atf-transaction-jwks.json`. Both accept HS256 and EdDSA
   simultaneously while their current settings stay in place, so this step is
   safe to deploy before the Runtime changes.
3. Set `TRANSACTION_SIGNING_KEY` (or `TRANSACTION_SIGNING_KEY_FILE`) on the
   Runtime and restart. With a signing key present and
   `TRANSACTION_SIGNING_ALG` unset, tokens are minted `EdDSA`.

### Gate approval tokens: HMAC without a signing key is fatal in production

A production Gate with approval rules and no `approval.signingKey` refuses to
start. As above, **no value restores the old behaviour in production**; the
`staging` profile warns instead, time-boxed until 1.0.0, where HMAC approval
tokens are removed.

Step by step (details in
[runbooks/approval-token-rotation.md](runbooks/approval-token-rotation.md)):

1. Generate a key: `openssl genpkey -algorithm ed25519 -out approval-signing.pem`.
2. Configure `MCPGATE_APPROVAL_SIGNING_KEY_FILE` **next to** the existing
   `MCPGATE_APPROVAL_SECRET` and restart. New approvals mint EdDSA tokens;
   tokens minted before the restart (HMAC, TTL ≤ 300 s) still verify while the
   secret stays configured, so in-flight approvals survive the switch.
3. Once no HMAC token can be in flight anymore, remove the secret.

### Behaviour changes that need no config edit

| Variable | New default | Restores the old behaviour |
| --- | --- | --- |
| `MEMORY_CAPTURE_ON_TAINT` | `skip` in every profile: a tainted run writes nothing to durable memory | `MEMORY_CAPTURE_ON_TAINT=allow` |
| `TAINT_MODE` | `on-untrusted-source` in the production profile: taint starts at any untrusted source, not only after an injection finding | `TAINT_MODE=on-finding` (warns in production) |
| `TAINT_AGENT_HARNESS` | `on` in the production profile: a tainted run's delegations to write-capable harness workers need approval | `TAINT_AGENT_HARNESS=off` (warns in production) |

Outside the production profile `TAINT_MODE` and `TAINT_AGENT_HARNESS` keep
their historical values (`on-finding` / `off`). An explicit value always wins;
the production readiness report warns when either is explicitly downgraded.
Expect more approval prompts in production flows that read external content:
that is the point of the change.

## Operator-role separation for row level security

Unreleased, Search and Extract ([ADR 0061, amendment of 2026-12-16](adr/0061-row-level-security-in-search.md#amendment-2026-12-16-operator-role-separation)).
Nothing breaks if you do nothing. Without an operator connection, the policies keep
their operator arm. That arm is a GUC the application role can set itself, so the
service now logs a startup warning, and the Search posture check `rls` reports `warn`.
Row level security then catches a forgotten tenant predicate, but not a compromised
application connection. Do the following to close that gap.

1. **Create two roles per service database.**
   - An operator role (for example `atf_search_maint`) owns the schema and the tables.
   - The application role is a non-owner. It must not be a superuser, must not have
     `BYPASSRLS`, and must not be a member of the operator role.
2. **Hand ownership to the operator role.** This applies to an existing database whose
   tables belong to the application role. Run as a superuser or the current owner:

   ```sql
   -- Search: tables live in schema public. Extract: use schema extract.
   ALTER SCHEMA public OWNER TO atf_search_maint;
   REASSIGN OWNED BY atf_search_app TO atf_search_maint;  -- only if the app role owned them
   ```

   `REASSIGN OWNED` moves every object the application role owns in the current
   database. Run it per database, and only when that role owns nothing else you want to
   keep.
3. **Migrate as the operator.** Run `POSTGRES_OPERATOR_URL=<operator url> bun run migrate`
   in `apps/search`, and `EXTRACT_DATABASE_OPERATOR_URL=<operator url> bun run migrate`
   in `apps/extract`. The migration rewrites the policies of every protected table:
   - it removes the GUC arm;
   - it adds an `atf_operator_access` policy bound to the operator role.
4. **Grant the application role.**
   - Run `bun run rls:setup --confirm --create-app-role --app-role <app role>` with the
     operator URL set.
   - The command grants DML on every existing table, plus default privileges for tables
     the operator role creates later.
   - It re-applies the grants when the role already exists.
   - Creating a missing role needs `CREATEROLE` on the operator connection. Otherwise
     create the role beforehand (step 1).
5. **Point the service at both connections.**

   | Service | Application connection | Operator connection |
   | --- | --- | --- |
   | Search | `POSTGRES_URL` | `POSTGRES_OPERATOR_URL` |
   | Extract | `EXTRACT_DATABASE_URL` | `EXTRACT_DATABASE_OPERATOR_URL` |

   Both operator variables accept a `_FILE` pointer.

At startup the service checks the application connection:
- it must not be the operator role;
- it must not be a member of the operator role;
- it must own neither a protected table nor the schema.

It also compares the live policies with the configured mode. With `TENANT_RLS_REQUIRED=true`
(the default), a failed check refuses the start with the reason. Drift left by a skipped
migration is repaired automatically when `MIGRATE_ON_START=true`. Check the result with
`bun run rls:status` (with the operator URL set): every table should be `ok`, and the line
`operator scope bound to role <operator role>` should appear.

## 0.39 → 0.40: trace span names follow the OpenTelemetry GenAI conventions

Runtime ([ADR 0076](adr/0076-agent-and-tool-spans-after-the-opentelemetry-genai-conventions.md)).
The flow engine renames its spans to the OpenTelemetry GenAI conventions
(semantic-conventions-genai v0.1.0) so GenAI-aware backends (Langfuse, Datadog
LLM Observability, Grafana AI Observability) recognise agent, workflow, tool and
retrieval spans without custom mapping. Nothing in your flows changes — only the
span names your dashboards, alert rules and saved queries filter on.

| Old name | New name | Applies to |
| --- | --- | --- |
| `flow <flowId>` | `invoke_workflow <flowId>` | the flow span of every execution |
| `node <nodeId>` | `invoke_agent <flowId>/<nodeId>` | `agent-harness` nodes, `llm` nodes with `tools` |
| `node <nodeId>` | `execute_tool <server/tool>` | `tool` nodes (first declared tool ref) |
| `node <nodeId>` | `retrieval` | `retrieval` nodes |
| `node <nodeId>` | `plan <nodeId>` | `plan` nodes |
| `node <nodeId>` | `<type> <nodeId>` (e.g. `llm answer`, `router triage`) | all other node types |

The attributes `aiperator.flow_id`, `aiperator.node_id`,
`aiperator.execution_id` and `aiperator.tenant_id` are unchanged. Two GenAI
attributes change with the same release: the retired `gen_ai.system` is no
longer emitted — `gen_ai.provider.name` carries its value alone, matching
semconv v1.45.0 where `gen_ai.system` left the registry — and the cache-token
attribute moves to the spec spelling `gen_ai.usage.cache_read.input_tokens`
(previously `gen_ai.usage.cache_read_input_tokens`). Queries on either old
attribute name need the same one-line update as the span names.

1. **Update saved queries.** Anything matching the literal span names
   `flow …` or `node …` returns nothing after the upgrade. Prefer filtering on
   `aiperator.node_id` / `aiperator.flow_id`, which are rename-stable, or on
   `gen_ai.operation.name` (`invoke_workflow`, `invoke_agent`, `execute_tool`,
   `retrieval`, `plan`) for GenAI-aware grouping.
2. **Update alert rules** whose expressions match span names in the same way.
3. No action is needed for trace export itself: endpoints, sampling and the
   egress guard are unchanged, and the old names are not kept anywhere (no
   legacy attribute, no flag).

## 0.39 → 0.40: the optimizer releases canaries instead of publishing

Runtime ([ADR 0012](adr/0012-self-optimizing-flow-loop-canary-gated-promotion.md), amendment).
Until now `autoPromote` published the winning variant to all traffic. This also applied to
scheduled runs, where `OPTIMIZER_SCHEDULE_AUTO_PROMOTE` is on by default. Now the winner is
stored as an unpublished version, has to pass a release gate, and gets 10 % of the traffic as
a canary. Only an operator publishes it, with `POST /optimizer/runs/:id/promote`.

If you run the optimizer with automatic promotion, or the autopilot with
`AUTOPILOT_REQUIRE_APPROVAL=false`:

1. Set `EVIDENCE_SIGNING_KEY`. The gate signs a release receipt for every canary.
2. Add a bench file `flows/bench/<flowId>.bench.yaml` for every flow that should improve itself.
3. Make sure the Runtime can write to `FLOWS_DIR`; it keeps `canary.yaml` and `receipts/` there.
4. Add an e-mail sink for `optimizer_recommendation` to `ALERT_SINKS`, so somebody learns that a
   recommendation waits for promotion (example in
   [CAPABILITIES.md](CAPABILITIES.md#cost-and-reliability-control), "Central alerting").

Without these the optimizer still evaluates variants, but releases none and records the reason
as `canaryGateReason` on the run. There is no setting that restores automatic publishing.

On an optimizer run, `promotedVariant` and `promotedVersion` are now set only by a manual
promotion; the automatic result is in `candidateVariant`, `candidateVersion` and
`canaryRegistered`.

## 0.40.1 → 0.40.2: the PII vault releases fewer flows

Only for deployments that set `informationFlow.enforcement` (experimental) and rely on the PII
vault as the release for personal data. The proof used to count an enabled vault even where it
does not tokenize. It now counts only with `PII_DETECTOR_FAIL_MODE=closed`, and for tool results
and retrieved text only with `PII_VAULT_SCOPE=messages+context`.

With `enforce`, a flow that depended on the old reading is refused at load. Before upgrading,
run `bun run scripts/cli.ts flows prove-flow` from 0.40.2 with your environment. If a flow is
reported as violated, set both variables, or put the tool behind an approval. Proofs signed by
earlier versions that name `pii-vault` as a release should be issued again.

## 0.40.1 → 0.40.2: MySQL connections of the Gate without TLS

`mysql2` 3.26 no longer fetches the server's RSA key over an unencrypted connection. A Gate
database with `client: mysql2`, no TLS, and an account using `caching_sha2_password` (the MySQL 8
default) or `sha256_password` can therefore fail to log in after the upgrade. Enable TLS for the
connection (`ssl`). On a network you trust, `allowPublicKeyRetrieval: true` in the `connection`
object restores the old behaviour. PostgreSQL and the other databases are not affected.

## 0.40 → 0.41: stricter PII detection, and transaction tokens for tool programs

- **PII detector `ner`:** it finds more, so more text is replaced by placeholders. A model of your own
  in `PII_NER_MODEL` whose tokenizer cannot be followed through the text now causes errors, which
  `PII_DETECTOR_FAIL_MODE` decides. Run `bun run --filter @atf/runtime eval:pii-leaks` with your settings
  before the upgrade.
- **Code mode:** tool programs now issue transaction tokens. If a program makes many calls, raise
  `AGENT_TRANSACTION_MAX_TOOL_CALLS` (default 100). With `AGENT_TRANSACTION_ENFORCEMENT=required` they
  can only call servers that support the protocol.

## 0.41 → 0.42: production needs a tool policy

- **Runtime, production profile:** it no longer starts without a usable `tool-authz.json` in
  `FLOWS_DIR`. Until now a missing file silently allowed every tool call. Add a policy before the
  upgrade. To keep the old behaviour, say so in the file:
  `{ "defaultAction": "allow", "rules": [] }`. With `mode: "observe"` you can see first what your rules
  would refuse.
- **`defaultAction: "deny"` without rules** now refuses every tool call, as written. Until now such a
  policy allowed everything. Check your file if it has an empty `rules` list.
- **Posture score:** the new check `tool_authz` counts, and `pii_vault` is a warning while
  `PII_DETECTORS` has neither `ner` nor `remote`. If you set `POSTURE_MIN_SCORE`, compare the score first.
- **Semantic cache:** with `SEMANTIC_CACHE_ENABLED=true`, requests without a user ID or an e-mail address
  are no longer served from it or stored in it. Send the user identity if you want these requests to be
  cached. The exact response cache is unchanged.
- **Extract:** a page that comes back empty is read a second time before it counts as blank. Documents
  with many blank pages need more model calls.

`bun run atf-doctor --service runtime --env-file <file>` reports all of this before the upgrade when
`FLOWS_DIR` is readable from where you run it.

## Upgrading to 0.43: the deprecated options are removed

Every option listed as deprecated is removed. A service that still finds one of the settings below
stops at startup with a message that names the replacement. Two items cannot be detected at startup:
the request header and the flow field at the end of the table.

**Check first, while the old version is still running**, with `atf-doctor` of the new release:
`bun run atf-doctor --service runtime --env-file <file>`, the same for `search`, and
`--service gate --config-dir <dir> --env-file <file>`.

| Service | Removed | Use instead |
| --- | --- | --- |
| Runtime | `PROFILE` | `ATF_PRESET`, same values |
| Runtime | `TRANSACTION_SIGNING_ALG=HS256`, or `AGENT_TRANSACTION_SECRET` without a signing key | `TRANSACTION_SIGNING_KEY` or `TRANSACTION_SIGNING_KEY_FILE`, see below |
| Search | `API_SERVICE_TENANT_ID`, `API_OIDC_DEFAULT_TENANT_ID` | `DEFAULT_TENANT_ID`, same value. Extract keeps its own `API_SERVICE_TENANT_ID`. |
| Gate | `AUTHORIZATION_ENABLED` | `AUTHZ_ENABLED`, same value |
| Gate | `TENANT_ISOLATION_DEFAULT_TENANT_ID` | `DEFAULT_TENANT_ID`, same value |
| Gate | `allowAnyIssuer`, `allowAnyAudience` | Set `issuer` and `audience`. A value of `false` is accepted. |
| Gate | `server.forwardBearerToken: true` on `tools[]` and `mcpServers[]` | `server.tokenExchange` (RFC 8693). A value of `false` is accepted. |
| Gate | `MCPGATE_APPROVAL_SECRET`, `policies.approval.secret` | `MCPGATE_APPROVAL_SIGNING_KEY`, see below |
| Runtime | The pre-1.0 spelling of the `X-Tenant-Id` header, on assistant routes mounted without authentication | Send `X-Tenant-Id` |
| Flows | `ragProfiles` without `authoritativeTagField`, in a flow whose classification has the field `clientClientdocs` | Add `authoritativeTagField: clientClientdocs` next to `profiles`. Without it no source is marked as authoritative. Find the flows with `grep -rl clientClientdocs <FLOWS_DIR>`. |

**Transaction tokens.** Follow [the runbook](runbooks/transaction-token-rotation.md) before the
upgrade: verifiers first, then the Runtime. `AGENT_TRANSACTION_SECRET` stays valid next to a signing
key, because it attests the context of replays and recovered jobs. Keep it if you use those. To run
without transaction tokens and keep the secret, set `AGENT_TRANSACTION_ENFORCEMENT=off`.

**Approval tokens.** In production nothing changes: a Gate with approval rules has needed a signing
key since 0.38. Outside production a Gate without one now generates a key at startup, so open
approvals end when it restarts, and several replicas need a configured key. Approvals that are open
during the upgrade must be requested again. A leftover `MCPGATE_APPROVAL_SECRET` only causes a warning.

**Going back** to the previous version works with the new settings, since it already accepts all of
the replacements.

## 0.46 → 0.47: an inherited information-flow policy takes effect

Only for a compliance policy that uses `extends`. Until 0.46.1 the merge dropped the `informationFlow`
section, so `enforcement: enforce` in such a policy did nothing. From 0.47.0 it applies, and flows with
a violation no longer load. Before the upgrade, run `bun run scripts/cli.ts flows prove-flow <flowId>`
in `apps/runtime`, or set `enforcement: warn` first.

If you use the new fields `toolAnnotations`, `externalApprovals` or `userMemory`, upgrade the Runtime
before you change the policy: 0.46.1 rejects a policy that contains them, and then no policy applies.

## 0.47 → 0.48: secure defaults outside production

These changes apply to every operational profile, including `development` and `staging`.

- **Runtime: media links and scheduled red teaming are shared between replicas.** With
  `DATABASE_URL`, migrations 67 (`media_objects`) and 68 (`scheduler_leases`) are applied
  like every migration (on start outside production, by `bun run migrate` with the production
  profile). `/v1/media/:id` then resolves links minted on any replica, and
  `RED_TEAM_SCHEDULE_FLOWS` runs once per interval across the cluster instead of once
  per replica. The least-privilege application role needs DML on both tables; the
  default grants of `rls-setup` cover them. Sticky routing for `/v1/media/*` is no
  longer needed.
- **Control: server-held sessions by default in production.** With `ATF_PROFILE=production`
  and no `CONTROL_SESSION_MODE`, Control now runs in `bff` mode and needs
  `CONTROL_SESSION_SECRET` (≥ 32 characters, or `CONTROL_SESSION_SECRET_FILE`); without it
  the login answers 503. Set `CONTROL_SESSION_MODE=token` to keep the browser-held token. An
  unknown `ATF_PROFILE` value now fails every Control request instead of being ignored.
  Pinned Studio runs move from localStorage to sessionStorage; old pins are deleted.
- **Runtime: incomplete authentication aborts startup.** `AUTHN_MODE=oidc` needs
  `OIDC_ISSUER`; `JWT_JWKS_URL` needs both `JWT_ISSUER` and `JWT_AUDIENCE`. Before the
  upgrade, run `bun run atf-doctor --service runtime --env-file <file>`; a staging
  environment that relied on the old warning now fails with the same message.

## Upgrading from 0.49 to 0.50: the Gate tool type `taigaApi` is removed

Only for a Gate with tools of `type: taigaApi`; find them with `grep -rn taigaApi <config dir>`. From
0.50 such a Gate stops at startup and names the tools, also when they are disabled. `atf-doctor` of
the new release (`--service gate --config-dir <dir> --env-file <file>`) reports it beforehand.

The replacement is an example you run yourself:
[`deploy/examples/gate/taiga-mcp/`](../deploy/examples/gate/taiga-mcp/README.md), a small MCP server
with the same three operations, the same error codes and the same result fields. The deprecation
notice also named an `http` tool. That does not work, because the Gate never binds the caller's token
into an `http` request.

Prepare it while 0.49 is still running, which already supports everything needed:

1. Allow the Gate's client at your identity provider to exchange a caller's token (RFC 8693) for one
   that Taiga accepts. Its `sub` must lead Taiga to the same account as a normal login, otherwise
   Taiga may create a second user. The provider's token endpoint must resolve to a public address.
2. Start the MCP server with `TAIGA_URL` set to the former `apiBaseUrl`.
3. In each tool, set `type: mcp`, rename `operation` to `targetTool`, drop `apiBaseUrl`,
   `tokenCacheTtlMs` and `allowPrivateAddress`, and add `server` with `tokenExchange` as in
   `gate-tools.yaml`. Keep name, scopes, schema and annotations, so policies and approval rules still
   match. Keep `access: write`: an `mcp` tool defaults to `read`.
4. With `server.outbound.allowedHosts`, add the MCP server and the identity provider.
5. Create and change a test task, then upgrade.

## Generic upgrade procedure

1. Read the release notes of every skipped version (especially the
   **Migration** sections in the [CHANGELOG](../CHANGELOG.md); entries older
   than `0.19.0` are in its [archive](changelog/0.x-archive.md)).
2. Back up the Runtime, Search and Extract databases, the Extract source store
   (`SOURCE_STORE_DIR`), the Search asset store (inside the Search database with
   the default `ASSET_STORE_BACKEND=postgres`, or `ASSET_STORE_DIR` with the
   filesystem backend) and the audit anchor file.
3. Pin the images by digest in your deployment system and review the SBOM
   and scan results.
4. Run the migrations (`bun run migrate` per service, or the Helm hooks:
   Runtime, then Search, then Extract), then update the services in this
   order: **Runtime → Gate → Search → Extract → Control**.
5. Check health (`/health/ready` on Runtime, Search and Extract, `/readyz` on
   the Gate) and run one end-to-end transaction (ingest → chat → evidence).
6. Verify the audit chain (`GET /admin/compliance/audit-anchor`).

## Version-specific milestones

### 0.3 → 0.8

No table or column changes. 0.4 adds opt-in image inspection
(`imageInspection`); 0.8 adds one index (Runtime schema version 40). There
is no independently versioned contract-package change; existing flows stay
valid.

### 0.9.x

- Search migrations: the global schema advances from version 4 to 8.
- With `EXTRACT_DATABASE_URL` set, Extract creates its own `extract` schema
  (version 2).
- **Contract breaking**: `@atf/extract-contract` 1.1.0 → **2.0.0**. The
  package root now exports the v2 record stream; code importing v1 symbols
  from the root must switch to `@atf/extract-contract/v1`.
- The conversion-callback SSRF policy is stricter and can refuse existing
  internal receivers (see the 0.9.0 **Security** section).
- Details, rollback and corpus re-ingest:
  [document-intelligence-v2-migration.md](document-intelligence-v2-migration.md).

### 0.10.x

No migration. OAuth 2.0 token exchange (`tokenExchange` in the Runtime,
`oauth.actorPolicy` in the Gate) is opt-in.

### 0.11 → 0.12

- Extract schema **version 3**: the nullable columns `created_by_subject`
  and `created_by_tenant` in `extract.jobs`. Existing jobs stay owner-less
  and admin-only; set owners for old jobs with a script if you need them.

### 0.13.0 → 0.13.2

- Runtime schema **version 41**: `flow_drafts`; each flow's current draft is
  backfilled as `default`.
- **Currency**: costs are labelled in `CURRENCY` (default `EUR`). Deployments
  that priced in US dollars set `CURRENCY=USD` **and**
  `NEXT_PUBLIC_CURRENCY=USD`; Control freezes `NEXT_PUBLIC_CURRENCY` at build
  time, so keep both aligned.

### 0.13.2 → 0.14

- Extract schema **version 5**: `extract.vision_daily_usage`.
- Set `MAX_PAGES` explicitly for long documents (0 = unlimited); production
  configurations with `SUBPROCESS_TIMEOUT_MS=0` must set a positive value.
- `CONVERTER_MODE=isolated`: a converter process from the Extract build must
  run next to Extract with the same `CONVERTER_SOCKET` and the same scratch
  volume (`TEMP_DIR`); `OCR_FALLBACK=tesseract` needs Tesseract and its
  language data installed.

### 0.14 → 0.15 (platform hardening)

- Production replicas no longer migrate on boot unless
  `MIGRATE_ON_START=true` is set; run `bun run migrate` (or the Helm hooks)
  before rolling out.
- Runtime schema versions 42–46: audit-log immutability trigger and anchor
  table, `audit_log_purge` with a pre-purge anchor and app-role revocations,
  `erasure_requests`, `api_keys.hash_alg` (peppered key hashing, migrated
  lazily on use), and the receipt transparency log (`receipt_log`,
  `receipt_tree_heads`).
- Search global schema version 9: `vs_search_stats.query_hash`; remaining
  legacy rows that may still carry raw query text are cleared.
- Search and Extract expose `/health/live` and `/health/ready`; `/health`
  stays unchanged. Runtime and Gate serve `/openapi.json` and
  `/openapi.yaml`.
- Review the **Changed** and **Security** sections of `[0.15.0]` in the
  [changelog archive](changelog/0.x-archive.md#0150-2026-10-13): several
  production-gate rules now refuse configurations that used to start.

### 0.15 → 0.16

Review the `[0.16.0]` section of the
[changelog archive](changelog/0.x-archive.md#0160-2026-10-15), in particular its
**Migration** subsection. Steps, in order:

1. Take a backup, then run the migrations (`bun run migrate` or the Helm hooks): Runtime
   schema version **47** is the only schema change (see below). Search and Extract have none.
2. Search: decide the full-text language per collection (see the first item below) and run
   `bun run --filter @atf/search fts:language <collection> <language>` for each existing
   collection you want to switch. The script needs `POSTGRES_URL`.
3. Runtime, with several trusted issuers: set `JWT_ISSUER_TENANTS` before rolling out.
4. Control in BFF mode: set `CONTROL_PUBLIC_ORIGIN`.
5. Scripts and probes that call the Gate monitor: switch from `?token=` to the
   `Authorization` header.
6. Review the new defaults in the prompt-injection and shadow items below, then roll out
   Runtime → Gate → Search → Extract → Control.

New or changed environment variables (the full list with defaults is in
[CONFIGURATION.md](CONFIGURATION.md)): `JWT_ISSUER_TENANTS`, `CONTROL_PUBLIC_ORIGIN`,
`RETRIEVAL_CONTEXT_MODE`, `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL`,
`TOOL_OUTPUT_VALIDATOR_ENABLED` (now on by default in production), `RERANK_SCORE_TRANSFORM`,
`RERANK_BATCH_SIZE`, `LLM_HTTP_KEEP_ALIVE`, `FTS_LANGUAGE` (default `german`),
`FTS_EXTRA_LANGUAGES`.

Contracts: no contract package changed in this release (`@atf/extract-contract` stays 2.3.0,
`@atf/identity-contract` 1.2.0). Search responses gain fields (`score_scale`,
`content_trust`, `injection_risk`); clients that validate strictly against the old shape must
allow them. Extract's API is unchanged.

#### Breaking or behaviour-changing, act before rolling out

- **Gate monitor**: `?token=` is no longer accepted on any monitor endpoint.
  Scripts send `Authorization: Bearer <token>`; the dashboard exchanges the
  token once via `POST /monitor/session` for an HttpOnly cookie.
- **Search full-text language**: `FTS_LANGUAGE` defaults to `german`. Existing
  collections keep their language; switch one with `bun run fts:language` in
  `apps/search` (recomputes its vectors). Deployments with mainly non-German content set
  `FTS_LANGUAGE` explicitly (`english` or `simple`).
- **Invalid compliance policy**: a broken `compliance-policy.yaml` no longer
  means "no policy". A hot reload keeps the last valid policy; at startup with
  no valid policy, chat and engine admission answer 503 until the file is
  fixed. A missing file still means "no policy".
- **Shadow runs**: sampling defaults to 5 % (`samplingRate` in `shadow.yaml`).
  Shadow and replay runs refuse tools without `readOnlyHint` and skip the
  assistant memory writes. Custom MCP servers that should take part in shadow
  runs must declare `readOnlyHint` on their lookup tools.
- **Control mutations** are no longer retried (`mutations.retry` 1 → 0).
- **Self-service erasure** (`DELETE /v1/me/data`): the subject is the token's `iss` plus `sub`;
  `email` counts only with `email_verified: true`. A token without `iss` gets 401, a token
  without a tenant claim gets 403 `TENANT_REQUIRED`. Check that your IdP issues both claims
  before you point users at the endpoint.
- **Trusted issuers**: with `JWT_ADDITIONAL_ISSUERS` and tenant isolation, set
  `JWT_ISSUER_TENANTS` (JSON map issuer → tenants, `"*"` for all). Production
  readiness fails without it when more than one issuer is trusted; a token
  whose issuer is not bound to its tenant gets 401.
- **Control behind a reverse proxy** (BFF mode): set `CONTROL_PUBLIC_ORIGIN` to
  the public origin. Without it the proxy must overwrite `X-Forwarded-Host`.
  In BFF mode there is no silent renewal; after expiry users sign in again.
- **Search rerank scores**: `RERANK_SCORE_TRANSFORM` defaults to `auto`, so a
  `relevance_score` already in [0, 1] is no longer passed through a sigmoid.
  If `MIN_RERANK_SCORE` was tuned against the old values, re-tune it or set
  `RERANK_SCORE_TRANSFORM=sigmoid`. Search responses always carry
  `score_scale`; do not compare scores of different scales.
- **Prompt-injection defences**: in production `RETRIEVAL_CONTEXT_MODE`
  defaults to `spotlight`, `TOOL_OUTPUT_VALIDATOR_ENABLED` to on and
  `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL` to on. After a finding, write tools
  need approval, or are denied when `APPROVAL_GATE_ENABLED` is off; plan the
  approver role before rollout. Read-only tools are unaffected.

#### Schema and observability

- Runtime schema version **47**: nullable `iss` on `executions` and
  `token_usage_log`. Self-service erasure matches rows with the caller's issuer
  or `NULL`, so older rows still match by `sub`. Roll all replicas to this
  version before relying on the issuer scoping.
- Debug traces carry `flow_digest` and `subflow_versions[]` next to
  `flow_version`. Run `bun run scripts/cli.ts validate <flows-dir> --require-version` in
  `apps/runtime` and `bun run check:flow-versions` in CI for your own flow
  repositories.

#### Eval stack

The eval compose stack embeds with `BAAI/bge-m3` (1024 dimensions) instead of
`bge-small-en-v1.5`. Re-ingest the eval corpus, then run
`bun run eval:retrieval` and `bun run eval:retrieval:de`. Since 0.19.2 the
first bge-m3 numbers are committed in
`scripts/eval/baseline/retrieval.bge-m3.md` and the CI floors in
`scripts/eval/baseline/thresholds.json` are recalibrated on them; production
embedding settings are not affected.

### 0.16 → 0.17

Review the `[0.16.2]` and `[0.17.0]` sections of the
[changelog archive](changelog/0.x-archive.md#0170-2026-10-18).
One behaviour change arrives with 0.16.2: an **unknown collection** on a Search
read or search route is now a typed `404` with `COLLECTION_NOT_FOUND` instead of
`403`. Clients and alerting rules that treated `403` on a read as "the collection
exists but I may not see it" must also accept `404`; a caller with a valid scope
now sees an empty index rather than a permission failure.

No schema change in any service. 0.17 is opt-in feature work: an `llm` node can
declare `config.figureEmbedding` to get a `show_figure` tool that embeds a
document figure from an `asset:<id>[#bbox]` search reference. The feature stays
off until the deployment sets `EMBED_SEARCH_FIGURES=true` **and**
`MEDIA_BASE_URL` (a reachable base URL for the Runtime's short-lived media
links); without either, a node that requests the tool emits a
`figure_embedding_unavailable` diagnostic instead. Existing flows are unaffected.

### 0.17 → 0.18

Review the `[0.18.0]` section of the
[changelog archive](changelog/0.x-archive.md#0180-2026-10-18). Search global
schema version stays **9**, Runtime **47**, Extract **5** — no migration step,
but the HTTP surface changes:

1. Back up first — the Search database is now mandatory in the backup set: with
   the default `ASSET_STORE_BACKEND=postgres` the `vs_assets` table holds every
   stored figure's bytes (`runbooks/backup-restore.md`).
2. Confirm the `vs_document_assets` → `vs_assets` backfill completed (Step 1 of
   [document-intelligence-v2-migration.md](document-intelligence-v2-migration.md))
   — legacy assets are only retrievable through it from this version on.
3. Clients that call `PUT` / `GET /document-assets/:assetId` directly must
   switch to `GET /v2/assets/{id}?collection=…` **before** the rollout: the v1
   routes are removed and answer 404/405 after it.
4. Remove `SEARCH_UPLOAD_ASSETS` from Extract's environment (it is no longer
   read). The synchronous `/v1/ingest` path no longer uploads figure crops;
   figure images flow only through the v2 job pipeline, so a deployment that
   needs stored figures must run the v2 path (`EXTRACT_DATABASE_URL` +
   `SOURCE_STORE_DIR` on Extract, `BATCH_WORKER` on Search).
5. Roll out Search first, then Extract, then the rest. `/search` (v1) hits now
   report `asset_url` as `GET /v2/assets/{id}?collection=…` — clients that parse
   the URL shape must accept it.

0.18.1 is a security-patch release (dependency bumps, CBOR `__proto__` fix in
`@atf/security-kit`); no configuration or schema change.

#### Breaking or behaviour-changing, act before rolling out

- **Search v1 asset routes removed**: `PUT` / `GET /document-assets/:assetId`
  are gone. Anything writing assets through that route (custom ingest tooling)
  must use the v2 job pipeline; anything reading must use `GET /v2/assets/{id}`.
- **Extract v1 crop upload removed**: without a job store, the `/v1/ingest`
  response drops `assets_stored` / `assets_failed`, and no figure crops are
  stored at all. Text-only ingestion keeps working unchanged.
- **Rollback after 0.18 is text-only**: figures indexed from 0.18 on live in
  `vs_assets` only; backing Extract out to the synchronous v1 path stops crop
  storage entirely (see the migration guide's Rollback section).

### 0.18 → 0.19

Review `[Unreleased]` in the [CHANGELOG](../CHANGELOG.md), in particular its
**Migration** subsection. The Runtime adds two migrations: 48 creates
`audit_chain_meta` (the canonical cut-off of the audit chain, item 6) and 49 adds
`erasure_requests.lease_token` (fencing of erasure runs). Search, Extract and the Gate
add none; the rest is configuration and clients. Do these **before** rolling out:

1. **Check the profile values.** `ATF_PROFILE` (new), `APP_ENV`, `MCPGATE_ENV` and
   `NODE_ENV` must be `development`, `staging`, `production` or `test`
   (case-insensitive). Any other non-blank value — `prod`, `local`, `ci`,
   `Production ` with a typo — now aborts the start of Runtime, Gate, Search and
   Extract, where it used to behave like `development` (all production gates
   off). `ATF_PROFILE` wins over the service variable; use `staging` to see the
   full fatal list as warnings before promoting a system to `production`.
2. **Search embedding fallback.** `EMBED_FALLBACK_MODEL` that differs from
   `EMBED_MODEL` aborts the Search start. If both identifiers name the same
   underlying model (an Ollama tag and a TEI repo id of the same weights), add
   `EMBED_FALLBACK_SAME_SPACE=true`; if they are different models, point the
   fallback at the same model — mixed vector spaces destroy relevance silently.
3. **Gate production gate.** Fatal in `production`: `monitoring.playground.enabled:
   true`, and a plaintext `http://` `server.publicUrl` or
   `monitoring.oidc.redirectUri`. Turn the playground off (or run `staging`) and
   use `https://`. Where the playground stays on outside production: dry-runs now
   need the tool's `requiredScopes` and obey policy deny, an OIDC session carries
   only the scopes in its IdP `tools` claim (no synthesised `tools:<access>`), and
   HTTP-tool dry-runs show `[redacted]` for credential headers.
4. **Replicas.** With `REPLICAS > 1`, Search and Extract require
   `RATE_LIMIT_REDIS_URL` in production (otherwise every replica hands out the
   full rate-limit budget); Runtime warns without `REDIS_URL`. The Helm chart now
   exports `REPLICAS` (Gate: `MCPGATE_REPLICAS`) from `replicaCount` — or the
   HPA's `maxReplicas` when autoscaling is on — and, only when you set
   `global.profile`, `ATF_PROFILE`. `replicaCount` defaults to 2, so **a
   production Search or Extract pod without `RATE_LIMIT_REDIS_URL` no longer
   starts**: provide the shared store (`extraEnv` or a secret), or set
   `replicaCount: 1`. `extraEnv` renders last and overrides the exported values.
   With `global.redis.enabled: true` and `global.redis.urlSecret` (name and key of an
   existing Secret holding the URL) the chart exports the URL as `REDIS_URL` to the
   Runtime and as `RATE_LIMIT_REDIS_URL` to Search and Extract; without it, provide
   `RATE_LIMIT_REDIS_URL` through `extraEnv` or a secret. The shared limiters
   fail **open** when Redis is unreachable (they log and allow), the same
   availability posture as the in-memory limiter they replace; for Extract that
   means a Redis outage removes the request throttle, so alert on the error log.
   The `redis` package must be installed in the image of any service that sets the
   URL (it loads on the first request).
5. **Rotate audit-exposed operator tokens.** Until this change the red-team routes
   wrote the raw `Authorization` header, and the optimizer routes the first 12
   characters of the bearer token, into the audit `actor`. Rotate those tokens,
   and restrict `GET /monitoring/audit` plus the log shipper's audit stream until
   you have. The rows stay in the hash chain (they cannot be removed without
   breaking it); a purge needs the documented `audit_log_purge` procedure with its
   pre-purge anchor.
6. **Verify the audit chain after the rollout.** The `details` hash is now
   key-sorted at every depth. Chains written before verify as before; the result
   reports `legacyForm` — the number of rows that verified only under the old hash
   form. Rows whose `details` Postgres had already reordered after they were
   hashed were false positives before and stay unverifiable.
   Migration 48 adds `audit_chain_meta`: the first row written after the upgrade records its id as
   the canonical cut-off, and from then on the legacy hash form is accepted only for rows below it
   (`legacy hash form after cut-off at id <n>` otherwise).
   **Do not run 0.18 and 0.19 Runtime pods side by side for this step.** The chart rolls out with
   `maxSurge: 1, maxUnavailable: 0`, so an old pod can write a legacy-form audit row after a new
   pod has set the cut-off, and verification then reports `legacy_hash_after_cutoff` for it. Scale
   the Runtime to 0 (or run this one rollout with a `Recreate` strategy) and start the new version
   only after every old pod has stopped. If it happened anyway — or after a rollback to 0.18 and a
   second upgrade — check that every reported row was written by an old pod during that window
   (actor, time), then move the cut-off to the first row written after the last old pod stopped:
   `UPDATE audit_chain_meta SET value = '<id>' WHERE key = 'canonical_cutoff_id'`. Record the
   change and the reason in your change log; the rows below the new cut-off verify in the legacy
   form, and nothing else in the chain changes.
7. **Search ranking.** The lexical branch ORs the query terms and no longer parses
   `websearch` syntax (`"phrase"`, `-term`, `OR`). Hybrid and FTS rankings change
   for natural-language questions (the lexical list is no longer empty). Re-run
   `bun run eval:retrieval`; tune `MIN_RERANK_SCORE`/`RETRIEVAL_*` only after that.
   Clients that depended on quoted phrases or exclusions must filter themselves.
8. **Extract.** A v2 job that would process more than `MAX_PAGES` pages (default
   500, `0` = unlimited) now fails terminally; the limit counts the pages the job
   covers (the last page of the requested range, e.g. `pages: "3-10"`), not the raw file. `DERIVED_PDF_CACHE` (default on) keeps
   converted PDFs under `TEMP_DIR/derived-pdf` — see below for its retention.
   `JOB_CONCURRENCY` (default 1) multiplies the model load: peak vision calls ≈
   `JOB_CONCURRENCY × PAGE_CONCURRENCY × replicas`.
   - **Local converter.** `CONVERTER_MODE=local` aborts the start in production
     unless you run `CONVERTER_MODE=isolated` or acknowledge the risk with
     `CONVERTER_ALLOW_LOCAL_HTML=true` (then it stays a readiness warning). In
     staging and development it is a warning, so check with `ATF_PROFILE=staging`.
     The Helm chart converts inside the Extract pod, so it exports the
     acknowledgement by default (`extract.config.converterAllowLocalHtml`).
   - **Pinned jobs restart once.** The LibreOffice version and the prompt
     versions (page 2.1.0, figure 2.1.0, summary 2.2.0) are part of the snapshot
     hashes. A job that is paused or running under `resume_policy: pin` when you
     upgrade no longer matches and has to be restarted. Let running jobs finish
     (or pause none) before the rollout; completed documents are unaffected.
   - **Retention.** `DELETE /v2/documents/{reference}` now removes the
     reference's jobs, upload sessions and unused source bytes in Extract; export
     a job first if you want to keep it. For everything else set a rule:
     `JOB_RETENTION_DAYS` (default 0 = keep; the production gate warns) drops
     finished jobs and their stored model responses after that many days,
     `UPLOAD_SESSION_MAX_AGE_HOURS` (default 72) drops abandoned resumable
     uploads, `RETENTION_SWEEP_INTERVAL_MINUTES` (default 60) sets the cadence.
     Source bytes are not swept by age because `/v2/render` needs them while
     Search serves the document; they go with the document or an erasure.
   - **`/v2/render`** renders only the requested region, once. Images can differ
     slightly from before (rendered at the reported DPI, not enlarged); a client
     that cached by pixel size is unaffected, one that assumed an upscaled size
     gets the pixels the source can deliver.
9. **Evidence signing (optional, recommended).** Set `EVIDENCE_SIGNING_KEY`
   (Ed25519) so anchors, evidence bundles and erasure receipts are verifiable by
   third parties against `GET /.well-known/atf-evidence-jwks.json`. Back the key
   up with the other signing secrets ([runbooks/backup-restore.md](runbooks/backup-restore.md))
   and keep the **public key of every key that ever signed an artefact you still
   have to verify**: the endpoint publishes only the current key, so after a
   rotation old artefacts need the archived JWKS
   ([runbooks/key-rotation.md](runbooks/key-rotation.md)). HMAC artefacts keep
   verifying with the old secrets; nothing breaks if you do nothing.

10. **Gate.** Imported MCP tools are `read` only when the downstream declares
    `annotations.readOnlyHint: true`; all others import as `write`, so write
    gating and approval rules apply — review which tools your read-only clients
    can still reach, or set `access` on the import/override. The monitor's logout
    is `POST /monitor/logout`; `GET` answers 405. OIDC login uses PKCE and a
    `nonce`; the IdP must support S256 and return the `nonce` claim. With several
    trusted OAuth issuers and tenant isolation, list each issuer's tenants in
    `tenantIsolation.issuerTenants` (fatal in production when empty).
11. **Search.** `FTS_RANKER=bm25` needs the ParadeDB `pg_search` extension and a
    `USING bm25` index on the collection table, created with pg_search's mandatory
    `key_field` parameter (this service creates neither). VectorChord-bm25 indexes are ignored. Tables
    without such an index use the full-text path and log a warning once; create the
    index and it is used within a minute. The lexical list ranks chunks that contain
    all query terms first (AND before OR) and uses at most 32 distinct terms of a
    query. New tuning settings (`RERANK_BATCH_SIZE`, `RERANK_BATCH_CONCURRENCY`,
    `HYDE_CACHE_TTL_SECONDS`, `BATCH_WORKER_EMBED_CONCURRENCY`) have defaults that
    change nothing you must act on; context expansion runs at most 8 hits in
    parallel (fixed); `/v2/search` now honours
    `X-Valid-At`, and grouped results mark gaps between non-adjacent chunks with
    `[…]`.
12. **Runtime.** An erasure that reached no store returns `failed` (502), not
    `complete`; `POST /admin/compliance/erasures/{id}/retry` also resumes an
    operation whose run died (202 while another run holds it). Cleartext subject
    identifiers disappear from an operation once it is `complete`. A deleted flow
    file now stops being served, and a flow file that does not load shows up in
    `/health/ready` as `flow_load: degraded` (never 503) and in the gauge
    `aiperator_flow_load_failures` — alert on it. Optional: `COMPLIANCE_POLICY_REQUIRED=true`
    refuses a production start without a compliance policy; the production gate
    warns while `EGRESS_ALLOWED_HOSTS` is empty. See also
    [EU-AI-ACT.md](EU-AI-ACT.md).
13. **Flow CI.** `check:flow-versions` now also counts `compliance-policy`,
    `access`, `canary`, `experiments` (and `constants` for flows that use it) as
    inputs of every flow: changing one needs a version bump of the affected flows.
    `cli.ts validate` prints the failing fields.
14. **Gate: who resolves an approval.** The resolver of a pending approval is now
    recorded from the verified identity of the caller (`ctx.subject`); the
    `approver` a client sends stays only as a display label (`declaredApprover`)
    in the event. Nothing is enforced until you opt in:
    `policies.approval.requireDifferentApprover: true` makes the requester unable
    to resolve its own request (403, the request is **not** consumed) and requires
    a different principal of the same tenant holding `policies.approval.approverScope`
    (default `approvals:resolve`). Turn it on only when approvals are resolved by
    people or a service that is not the requester; with the Runtime acting as the
    resolver for its own calls the same identity requests and resolves, and the
    option would block every approval.
15. **Tool results carry a content-trust label; taint mode (optional).** Gate adds
    `_meta["io.atf/content-trust"] = { content_trust: "untrusted", source }` to the
    results of executed tools (not to its own denials). Clients that validate
    `_meta` strictly must allow the key; the Runtime reads it. `TAINT_MODE`
    (Runtime, default `on-finding`) decides what taints an execution: the default
    is unchanged (an injection finding by the scanner). `on-untrusted-source` also
    taints it as soon as a result labelled untrusted is read, so
    `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL` then fires for every write after any
    such read, not only after a detected injection: expect more approval prompts
    in flows that read documents and then write. With
    `TAINT_MODE=on-untrusted-source`, results of MCP servers without
    `contentTrust: trusted` now taint the execution (previously only results
    labelled untrusted by Search or the Gate). Mark internal, curated servers
    with `contentTrust: trusted` (for a Gate this works since 0.42.2).
16. **AI disclosure (optional).** `AI_DISCLOSURE=header` adds `X-AI-Generated: true`
    to successful `/v1/chat/completions` and `/v1/responses` responses;
    `field` adds `metadata.ai_generated: "true"` to a non-streaming JSON body (a
    stream carries the header). Default `off` before 0.35.0, `header` since; see [EU-AI-ACT.md](EU-AI-ACT.md).
17. **Health shows an open door.** With `AUTHN_MODE=disabled` Runtime
    (`/health`, `/health/ready`), Search and Extract (`/health`) and Gate
    (`/healthz`, `/readyz`) now include `"auth": "disabled"`, and the Runtime
    warns at start. The field is absent otherwise; a probe that compares the
    whole body to a fixed shape needs to allow it. The Runtime's production gate
    still refuses to start unauthenticated.
18. **Extract: page windows.** `pages` on `POST /v2/jobs` used to be accepted and
    **ignored**. It is now a contiguous window of the source, in source page
    numbers: `"5"`, `"3-10"`, `"5-"`, `"-8"`. A list such as `"1-10,15"` or a
    reversed window is rejected with 400, and a `from` beyond the source fails the
    job terminally, before any model call. `MAX_PAGES` counts the window. The
    indexed pages keep the source's own numbers (a window `"5-7"` yields pages 5, 6,
    7), and Search checks completeness over `[firstPage, pageCount]`. A native
    source (BPMN, a chart-free XLSX) is always staged whole. `@atf/extract-contract`
    is **2.4.0** (wire `atf-extract/2.4.0`): `document.begin` and `document.end`
    gain the optional `firstPage`. A Search without this change expects a stream to
    start at page 1 and rejects a window at the final commit, so **upgrade Search
    before you send windowed jobs**; streams without `pages` are unchanged in both
    directions.
19. **Extract: earlier visibility, a different default.** The emitter now commits
    each segment as soon as its batches and assets are acknowledged, instead of
    after the last batch, and `SEGMENT_PAGES` defaults to **100** (was 250). With
    `visibility: progressive` the first pages of a long document are searchable
    while the rest is still being handed over; the processing phase before the
    hand-over is unchanged, so a document is still searchable only after all its
    pages are processed. Measured effect and the price (more commit round-trips,
    a longer hand-over until everything is searchable) are in the Extract README.
    `EMIT_BATCH_PAGES` stays 20; its value is now frozen per job when the first
    batch is sent, so changing it never re-maps the batches of a revision that is
    already open. The v1 ingest threshold for answering `202` instead of waiting is
    decoupled from `SEGMENT_PAGES` and stays at 250 pages.
20. **Transaction tokens: move off the shared secret (optional, recommended).**
    HS256 still works everywhere; the production gates of Gate and Search now warn
    while it is accepted ([ADR-0035](adr/0035-asymmetric-transaction-tokens-audience-per-service.md)).
    The runtime, the Gate and now Search can run on Ed25519 with each service
    keeping its own audience. In this order, so nothing is rejected at any step:
    1. Runtime: generate an Ed25519 key (PKCS#8 PEM) and set `TRANSACTION_SIGNING_KEY`;
       leave `TRANSACTION_SIGNING_ALG` as it is for now. While the algorithm is HS256,
       `GET /.well-known/atf-transaction-jwks.json` answers `{"keys":[]}`; it
       publishes the key once the algorithm is switched in step 4.
    2. Every verifier **accepts both**: Gate — keep `MCPGATE_TRANSACTION_HS256_SECRET`
       and add `MCPGATE_TRANSACTION_JWKS_URI` (default algorithms are then HS256 plus
       RS256/ES256/EdDSA); Search — keep `TRANSACTION_HS256_SECRET` and add
       `TRANSACTION_JWKS_URI` (new; default algorithms HS256, ES256, EdDSA). The JWKS
       URL must be https in Search production.
    3. Give each service its own audience: Gate `MCPGATE_TRANSACTION_AUDIENCE`
       (for example `mcpgate-tickets`), Search `TRANSACTION_AUDIENCE`, and on the
       runtime `AGENT_TRANSACTION_AUDIENCES='{"tickets":"mcpgate-tickets","search":"vectorsearch"}'`
       (server name → audience). Roll the verifiers first, then the runtime.
    4. Runtime: `TRANSACTION_SIGNING_ALG=EdDSA`. Tokens are now signed with the key.
    5. Verifiers drop HS256: remove the secret and set
       `MCPGATE_TRANSACTION_ALGORITHMS=EdDSA` / `TRANSACTION_ALGORITHMS=EdDSA`; the
       warnings stop. Remove `AGENT_TRANSACTION_SECRET` from the runtime.
    The JWKS publishes only the active key, so rotate in a quiet window: tokens
    signed with the old key that are still in flight (TTL ≤ 300 s) are refused.
21. **Flow evaluation (optional).** Matrix tasks and eval cases accept structured
    `assert` / `expected` checks (`contains`, `regex`, `jsonPath`, `toolCalled`,
    `maxTokens`, `finishReason`, `noDiagnostic`) next to the reference answer;
    existing cases keep working unchanged. `bun run eval:extract-quality` scores extraction (CER, Heading-F1,
    TEDS) against a golden set — see [scripts/eval/README.md](../scripts/eval/README.md).
22. **Config checks for several replicas.** The production gates now warn about
    things that are per process today (see "Not yet shared between replicas"
    below): Runtime — a media store serving `show_figure` links, and the receipts
    transparency log, with `REPLICAS > 1`; Gate — `server.pagination.secret`
    unset with a paginated database tool and `MCPGATE_REPLICAS > 1`.
23. **Flow files: YAML merge keys.** `<<` merge keys are now expanded. A flow that
    relied on the old behaviour (merged keys silently missing) now receives those
    keys. Run `bun run scripts/cli.ts validate <flows-dir>` in `apps/runtime`
    before the upgrade and review flows that use `<<`.
24. **Unknown node `config` keys.** Run `bun run scripts/cli.ts validate <flows-dir>`
    (in `apps/runtime`) before upgrading a production Runtime; every warning about an
    unknown config key becomes a flow load failure there. Rename typos or prefix
    annotation keys with `x-`.
25. **Gate monitor stream.** OIDC users now see only events of their own tenant
    (`monitoring.tenantScope: session`) and tool results only as digest
    (`monitoring.includeToolContent: false`). Set `tenantScope: all` and/or
    `includeToolContent: true` to restore the previous view. The static monitor
    token keeps the operator view (all events) either way.
26. **Runtime: `regulated` presets.** `ATF_PRESET=regulated` (and
    `regulated-multitenant`) now also set `TAINT_MODE=on-untrusted-source`,
    `AI_DISCLOSURE=header` and `COMPLIANCE_POLICY_REQUIRED=true`, and in the
    production operational profile they turn a missing `AUDIT_ANCHOR_FILE`, an empty
    `EGRESS_ALLOWED_HOSTS` and a missing `EVIDENCE_SIGNING_KEY` from warnings
    into start aborts. Set those four before upgrading, or override the preset
    values explicitly — an explicit environment variable always wins.
27. **Runtime: `PROFILE` is renamed to `ATF_PRESET`.** The preset variable was
    easily confused with the operational profile `ATF_PROFILE`. `PROFILE` still
    works in this release as a deprecated alias (same values) and logs a
    warning; rename it to `ATF_PRESET`. Setting both to different values stops
    startup.
28. **Search: contextual header in the lexical index (optional).** With
    `FTS_CONTEXTUAL_HEADER=on`, ingest writes the document title and section
    path into `ts_search` at weight `D` alongside the chunk content, so a
    keyword query for a term that only appears in the title finds every chunk
    of the document. It applies only to chunks ingested after it is turned on;
    existing rows keep their old index until re-ingested. A language migration
    (`bun run fts:language`) recomputes `ts_search` from the content alone and
    drops the `D` weighting until those chunks are ingested again.
29. **Gate: credential bindings stop the start.** A tool binding on `:ctx.rawToken`,
    on the whole header object `:ctx.headers`, or on `:ctx.headers.authorization`,
    `:ctx.headers.proxy-authorization` or `:ctx.headers.cookie` is rejected when the
    configuration loads (`Binding :ctx.<path> is not allowed (tool '<name>')`) and at
    call time. Single other headers such as `:ctx.headers.x-request-id` stay bindable.
    Tools that need the caller's credential use token exchange or passthrough.
    Search the Gate configuration for `:ctx.` before upgrading.
30. **Gate: `tenantIsolation.issuerTenants` keys must be configured issuers.** A key
    that is neither `auth.oauth.issuer`, one of `auth.oauth.additionalIssuers` nor
    `monitoring.oidc.issuer` stops the start
    (`tenantIsolation.issuerTenants has a key that is not a configured issuer: <key>`).
    Issuers compare without a trailing slash.
31. **Gate monitor OIDC login.** The session tenant now comes from the verified
    tenant claim and the issuer binding, as for API tokens. With
    `tenantIsolation.enabled` (required in production) an ID token without one of
    the `tenantIsolation.claimNames` is refused, where it used to fall back to the
    default tenant; with a non-empty `issuerTenants` the monitor issuer must be
    listed (`"*"` for operators who see every tenant). Both cases answer 401
    `ID token verification failed`; the log names the reason. Configure the
    workforce IdP to send the tenant claim and add `monitoring.oidc.issuer` to
    `issuerTenants` before upgrading, or operators lose access to the monitor.
32. **Gate: behaviour changes without a configuration change.**
    - Tool errors reach MCP clients as `Tool execution failed (reference <id>)`;
      the details are in the Gate log under that reference.
    - A call without the tool's `requiredScopes` is refused before any approval is
      requested; no pending approval is created for it.
    - An approval request resolves exactly once, also across replicas: a second
      concurrent `approvals/resolve` answers 404 (`-32004`). With Redis, more than
      `policies.approval.maxPending` (default 1000) open requests of a tenant answer
      503 until older ones resolve or expire.
    - Approval tokens record the resolver's owner (`aown`). With
      `policies.approval.requireDifferentApprover`, a token without it whose
      approver is the requester is rejected; tokens live for `ttlMs` (default 5 min),
      so this affects only tokens minted shortly before the rollout.
    - The production gate warns while `auth.oauth.allowedTokenTypes` is empty
      (access tokens are not type-checked) and while a database tool uses the `hash`
      redaction strategy without `MCPGATE_REDACTION_HASH_SECRET`. Setting the secret
      switches the digest to HMAC-SHA256, so hashed values in results change once.
    - `server.rateLimit.perIdentity.failMode` defaults to `closed`: with the Redis
      store unreachable the per-identity limiter rejects requests; set `open` to
      prefer availability.
33. **Search: request handling.**
    - Queries longer than `SEARCH_MAX_QUERY_CHARS` (default 400) are cut at a word
      boundary, never rejected; v1 answers then carry `X-Query-Truncated: true`, v2
      and MCP results `query_truncated: true`. Flows that append context to the
      query should raise the limit or move the context out of the query.
    - Transaction tokens without a `typ` header are rejected (tokens minted by the
      ATF Runtime carry `typ: at+jwt`).
    - `group_by_document` keeps at most `SEARCH_GROUP_MAX_CHUNKS_PER_DOCUMENT`
      (default 8) chunks per document, so the context of a grouped answer can get
      shorter.
    - MCP `search` results are compact JSON; `SEARCH_MCP_PRETTY_JSON=true` restores
      the indentation (also for `trace` and `document_diff`).
    - Results name their revision (`revision_id`), and `document_diff` reports
      `truncated: true` instead of silently cutting long documents. Both are
      additive.
34. **Runtime: audit pseudonyms.** Erasure and policy audit entries carry hashes and
    pseudonyms instead of subject identifiers. Set `AUDIT_PSEUDONYM_PEPPER` (random,
    at least 32 characters), back it up with the other signing secrets and keep it
    stable: without it the pseudonym is an unkeyed SHA-256, and changing it changes
    the pseudonyms of later entries, so they no longer link to earlier ones.
35. **Extract: derived-PDF cache and delete semantics.**
    - The derived-PDF cache (item 8) is keyed by the source digest, the converter
      identity and, for HTML sources, the sanitizer revision, so a LibreOffice
      update or a sanitizer change converts again instead of reusing an old PDF.
      Its limits are enforced when a conversion is written, at start and every
      `RETENTION_SWEEP_INTERVAL_MINUTES`.
    - `DELETE /v2/documents/{reference}` on behalf of an end user removes jobs,
      upload sessions and source bytes only when Search actually deleted the
      reference; when Search deleted nothing for that caller the answer is 404 and
      Extract keeps its jobs, upload sessions and source bytes. A service call without an end-user identity still
      cleans up a reference Search never held.
36. **Runtime: streaming progress is opt-in.** Agent-harness progress reaches a
    streaming chat client as the SSE event `atf.progress` only when the request sends
    `X-ATF-Progress: 1` or `metadata.atf_progress: true`; without it the stream holds
    only OpenAI-compatible chunks, because OpenAI SDKs pass every `data:` frame on as a
    chunk. The debug trace (`progress` per node) and `GET /v1/jobs/{id}` report
    progress regardless.

### 0.19 → 0.20

Changes since 0.19.3 that need operator attention:

1. Runtime: semantic-cache entries written before this release are not found any
   more (new namespace). The cache refills on its own; no action needed.
2. Runtime: the presets `secure`, `regulated` and `regulated-multitenant` no
   longer turn on the semantic cache. Set `SEMANTIC_CACHE_ENABLED=true` to keep
   the previous behaviour.
3. Runtime CLI: flows that reference named providers validate only with the
   Runtime's `PROVIDERS` JSON exported in the shell; names and protocols are
   enough, keys are not needed.
4. Runtime: migration 50 adds the `answer_citations` table (the citation impact
   index). It is opt-in — nothing is written until `CITATION_INDEX_ENABLED=true`
   with a `DATABASE_URL`, and only executions started after that are recorded.
   `GET /monitoring/citation-impact` additionally needs `CITATION_CHECK_URL` and
   `CITATION_CHECK_TOKEN`. See
   [`docs/runbooks/citation-impact.md`](runbooks/citation-impact.md).

### 0.20 → 0.21

Changes since 0.20.0 that need operator attention:

1. Extract/Outpost: grant the Outpost's Extract token the scope `extract.acl.assign` when sources set `acl` or `aclFromPermissions`. Without it, Outpost now fails those items instead of ingesting them tenant-wide. Re-sync affected sources after granting the scope.
2. Outpost (`sharepoint`): with `aclFromPermissions`, an item without a mappable user or group (for example shared only via links) is no longer ingested with an empty, tenant-wide access list. It is skipped with the warning `sharepoint.item_skipped_no_acl`, and a copy synced before is removed even with `mirrorDelete` off, because access was revoked. Check the logs after the first run to see which items this affects.
3. Runtime: with `DATABASE_URL` and `SEMANTIC_CACHE_ENABLED=true`, entries written before this version carry no user attribution. The first subject erasure after the start drops them (the cache refills), and from then on an erasure deletes a user's entries in the database for every replica.
4. Runtime: a database-backed semantic cache now sweeps expired entries every `SEMANTIC_CACHE_PURGE_INTERVAL_SECONDS` (default 300, minimum 30). Set `RETENTION_MAX_AGE_DAYS` with the key `semantic_cache` to also bound entries by age.
5. Search / Runtime / Control: `POST /v2/citations/check` has the new status `unverified` in its response schema (reserved; not produced by 0.21, which compares documents of any size in the database). Clients that switch over the status values should treat it like `unknown`; the citation impact report counts it separately and does not treat it as a finding.
6. Runtime: migration 51 rewrites JSONB values that earlier versions stored as JSON string scalars in `erasure_requests`, `tenants`, `eval_runs` and `eval_matrix_runs`, so erasure receipts are found by id again. It only touches string scalars that hold a JSON object or array and runs once at startup with the other migrations.
7. Outpost (`sharepoint`): runs that start from the stored delta link no longer treat unmentioned items as deleted. Sources that ran with `mirrorDelete` off may hold items marked `deleted-in-source` that still exist in SharePoint; they are uploaded again on their next change. To restore them at once, delete the source's `deltaLink` from the Outpost state, so the next run lists the whole library.

### 0.21 → 0.22

Changes since 0.21.0 that need operator attention:

1. Gate, Search, Extract: the `redis` client 6 speaks RESP3 and needs Redis 6 or later on the server; Redis 5 and older refuse the handshake. Tested against Redis 7.4 and 8.2. Commands now time out after 5 s (none of the stores uses blocking commands).
2. Search, Extract: with `RATE_LIMIT_REDIS_URL` the shared rate limit was not enforced before (every Redis check failed open); it now is, across all replicas together. Check `RATE_LIMIT` (and `RENDER_RATE_LIMIT` in Extract) against your real traffic before rolling out. Gate: with `server.rateLimit.perIdentity.store.type: redis`, MCP calls were refused (fail closed) and are now let through within the limit.
3. Search: the IP rate limit (`RATE_LIMIT`, default 120 requests per minute) now also covers the read routes (`/documents`, `/document`, `/summaries`, `/folders`, `/collection-stats`), the collection admin routes, `/ui` and the browser login. A client that polls these routes from one IP above the limit gets 429; raise `RATE_LIMIT` (or call through the Gate) if that is expected traffic. The MCP endpoints stay unlimited here. Extract limits `POST /login` and the OIDC routes the same way.
4. Gate: with `server.cors.origins: ["*"]` the CORS answer is a literal `*` without credentials. A browser client that needs cookies across origins must be listed by its origin.

### 0.22 → 0.25

Changes since 0.21 that need operator attention:

1. Gate, Search, Extract (0.22): the `redis` client 6 speaks RESP3, applies a 5 s command
   timeout and needs Redis 6 or later on the server (tested against 7.4 and 8.2). Upgrade an
   older Redis first.
2. Gate (0.22): `rate-limit-redis` ships in the image; `server.rateLimit.store.type: redis`
   works without installing anything. Remove any custom image layer that added it.
3. Runtime (0.23): with a separate operator database role, run
   `bun run scripts/cli.ts rls-setup --confirm` again so the operator role gets the audit-chain
   grants; durable audit writes failed before.
4. Runtime (0.25): model pools can set `maxConcurrent` and `loadProbe` per `PROVIDERS` entry.
   Nothing changes until you set them.

### 0.25 → 0.26

1. **Approval links ask twice.** `GET /monitoring/approvals/:id/decide` renders a confirmation
   page; only the second, signed click decides (`APPROVAL_LINK_CONFIRM=false` restores one
   click). The Control inbox is unaffected. The in-chat approval text is English by default;
   `APPROVAL_MESSAGE_LOCALE=de` keeps German.
2. **PII placeholders are typed and consistent.** The model now sees `[[PII:EMAIL:…]]` instead of
   `[[PII:…]]`, and one placeholder per distinct value per execution. Both forms are restored in
   responses. A prompt, guardrail rule or downstream parser that matched the old 16-hex form
   literally needs updating, or set `PII_VAULT_TYPED_TOKENS=false` /
   `PII_VAULT_CONSISTENT_TOKENS=false`.
3. **Shared receipt transparency log.** With `DATABASE_URL`, the Runtime builds the receipt tree
   from `receipt_log` under an advisory lock (ADR 0039), so every replica proves against the
   same tree and the `REPLICAS > 1` warning disappears. Upgrade **all receipt-issuing replicas
   together**: an old replica appends without the lock, and during a mixed rollout its rows can
   commit out of order. Receipts and proofs issued before the switch stay valid with
   `atf-verify`; heads sealed by the old per-process logs are kept in `receipt_tree_heads` but
   no longer used for new proofs. Receipt issuance now fails when the database is unreachable
   instead of continuing in memory.
4. **Migration 53** adds `audit_forward_state` (SIEM forwarding position, operator role only).
5. **Secrets from files.** Every secret, the database and Redis URLs included, can be given as
   `<NAME>_FILE`. Setting both `<NAME>` and `<NAME>_FILE` stops the service — check `envFrom`
   Secrets before mounting the same value as a file.
6. **New, off by default:** `PROXY_MODELS` and `POST /v1/messages` (trust-proxy mode,
   [TRUST-PROXY.md](TRUST-PROXY.md)), `PII_VAULT_DETOKENIZE_TOOLS`,
   `PII_VAULT_SCOPE=messages+context`, `AUDIT_FORWARD_URL`, `SERVICE_LINKS`. With
   `PII_VAULT_SCOPE=messages+context`, tool-detail frames and the debug trace show
   placeholders for values inside tool results; citations streamed to the caller keep the real
   text.
7. **Gate:** imported MCP tools keep the downstream annotations, so a tool without
   `readOnlyHint: true` is classified `write` as before but now also *advertises* the
   downstream hints to clients. `mcpServers[].requiredScopes` and
   `mcpServers[].server.allowPrivateAddress` are new.

### 0.26 → 0.30

Changes since 0.26 that need operator attention:

1. Gate (0.28.1): monitor session and state cookies are sealed with AES-256-GCM under a key
   derived from `monitoring.oidc.sessionSecret`. Existing monitor sessions are rejected once
   after the upgrade; users log in again.
2. Runtime (0.28): MCP tool calls rejected by a peer's input schema (`-32602`) or aimed at an
   unknown tool (`-32601`) are no longer retried. Flows that relied on the retry delay see the
   peer's validation message at once.
3. Runtime (0.30): soft-deleted assistant sessions no longer resurface in the session search.
   No action needed.

### 0.30 → 0.31

1. **`urlTemplate` needs an origin allowlist.** An MCP server with `urlTemplate` must now list
   `urlTemplateAllowedOrigins` (`["https://*.example.com", "https://erp.customer.example:8443"]`);
   without it the Runtime refuses to start, and a request whose resolved endpoint matches no
   entry fails before any connection. Add every origin your callers send in the template's
   `requestParams` path.
2. **`APPROVAL_REQUIRE_TOOLS` and `requiresApproval` now apply to MCP tools in `llm` nodes.**
   They were documented to, but only `tool` nodes enforced them. After the upgrade a matching
   tool an `llm` node calls pauses for a human decision before the call. Check the patterns
   you set — a broad `*` or `server/*` now gates every agent-loop call of that server. Where
   the MCP server asks for the same call as well, the local decision is relayed once
   (`APPROVAL_RELAY_LOCAL_DECISION=false` asks again).
3. **Approval patterns accept `*` globs** (`erp/update_*`, `*_case`). Patterns without a
   `*` behave as before. The same grammar applies to `PII_VAULT_DETOKENIZE_TOOLS`.
4. **Taint approvals carry the caller's owner key**, so they now appear in
   `GET /v1/approvals/mine` for the user who caused them.
5. **New, opt-in:** `tokenExchange.audienceByOrigin` (one audience per `urlTemplate` origin;
   `tokenExchange.audience` becomes optional when it is set), bench case `tools`/`toolChoice`
   and the `clientToolCalled` assertion.

### 0.33 → 0.34

**Tool policies now apply to the model's own tool calls.** Until 0.33 the rules of
`tool-authz.json` (allow/deny and `argumentRules`) and the `approvalRules` of
`compliance-policy.yaml` were checked when a `tool` node or a tool program called a tool, but not
when the model called one in an `llm` node. They are now checked in all three places. A deployment
without these policies is not affected.

Before the update:

1. With `defaultAction: "deny"` in `tool-authz.json`, make sure every tool that a flow's `llm`
   nodes use has an `allow` rule. A missing rule now blocks the call. Note that a rule with
   `constraints` applies only when a constraint is *violated*: an `allow` rule with a `max`
   matches the calls above the maximum, so a limit is written as a `deny` rule.
2. With `approvalRules`, expect approval requests from chats that ran through before. Check
   `exemptRoles`, the timeout, and that reviewers watch the inbox; `EXECUTION_TIMEOUT_MS` must be
   longer than the approval timeout. `approvalRules` still need `APPROVAL_GATE_ENABLED=true`.
3. With `argumentRules`, expect more values of `unknown` origin: an argument is `trusted` only when
   everything in it is. An argument the flow fixes with `toolArgs` has no origin and counts as
   `unknown`, as it always has in a `tool` node.
4. Issue policy proofs again (`policy prove`). Proofs from 0.33.0 or earlier do not hold for tools
   called by `llm` nodes.
5. With `MCP_SCHEMA_COMPATIBILITY_MODE=strict`, a tool whose description changed is refused until
   the new contract is accepted, in the same way as a changed schema.
6. With `APPROVAL_REQUIRE_DIFFERENT_APPROVER`, operators can no longer approve what they requested
   themselves. Make sure a second person has an operator identity.
7. Look for a `*` inside a name in `tool-authz.json` (`crm/delete_*`) and for more than one `*` or one
   in the middle in `compliance-policy.yaml` (`*/delete_*`, also in model lists and scopes). Such
   rules never matched and do now: a `deny` starts to refuse, and an `allow` starts to permit. The
   Runtime logs a warning for a `tool-authz.json` rule that names a tool without its server. Issue
   policy proofs again if you have such rules.
8. Expect lower red-team posture scores: attacks that were never judged used to count as blocked.
   Without a judge model, no score is shown for a run that nobody could judge.

### 0.34 → 0.35

Four defaults and formats change:

1. **Responses carry an AI label.** `AI_DISCLOSURE` is now `header`. Set it to `off` if a client
   cannot cope with an additional response header.
2. **Full-text matches of single words count half.** A chunk with only some words of the query gets
   half the full-text weight (`RRF_FTS_PARTIAL_MATCH=0.5`). This improved every set we measured
   ([BENCHMARKS.md](BENCHMARKS.md)). If you calibrated `abstention_min_score` or a similar
   threshold on hybrid search, calibrate it again, or set `1` for the old ranking.
3. **Receipts are salted.** The hashes in new decision receipts are no longer the plain SHA-256 of
   the content. Whoever compares them needs the `disclosure` that `GET /v1/receipts/{id}` returns
   next to the receipt. Use `atf-verify` of this release; older receipts stay valid. Decide how long
   receipts should be checkable against their content, and set the age of `receipt_salts` in
   `RETENTION_MAX_AGE_DAYS`.
4. **`/v1/responses` repeats a crashed job only for flows with `recovery.retry`,** as
   `/v1/chat/completions` already did.

Also check:

- **Approvals.** An approval now lets one identical call run once. Clients that relied on one
  approval for several calls will be asked again.
- **Deleting in Search.** Deleting by reference now leaves alone the rows that the caller's row ACL
  hides. A clean-up job needs an identity that may see everything it deletes.
- **Extract calls the vision model more often.** Digital pages with tables no longer skip it. On our
  test pages that meant 22 of 35 pages instead of 14. Check budgets, and extract documents with
  tables again (a `reparse` is not enough, because those pages have no model answer yet).
- **Migrations 60 and 61** of the Runtime add tables and change none.

### 0.37 → 0.38

Two sandbox defaults tighten in production (ADR 0064). Both
are deliberate fail-closed changes; outside production they remain warnings.

1. **`SANDBOX_ISOLATION` defaults to `gvisor` in production.** A production
   deployment with `SANDBOX_ENABLED=true` now requires the `runsc` OCI runtime
   to be registered with its container daemon, checked at startup
   (`docker info --format '{{json .Runtimes}}'`). If gVisor is not installed,
   the Runtime refuses to start. Options: install and register `runsc`
   (recommended), register it under a different name and point
   `SANDBOX_OCI_RUNTIME` at it, use `kata` with `kata-runtime`, or set
   `SANDBOX_ISOLATION=container` consciously to keep the previous runc
   behaviour.
2. **Sandbox network needs an allowlist in production.**
   `SANDBOX_ENABLED=true` with `SANDBOX_NETWORK_ENABLED=true` and no
   `SANDBOX_NETWORK_ALLOWLIST` is fatal — previously that combination attached
   sandboxed scripts to the default bridge with unrestricted egress. Set
   `SANDBOX_NETWORK_ALLOWLIST` to the comma-separated hosts scripts may reach
   **and** enforce the list outside the container (egress proxy or Kubernetes
   NetworkPolicy — the Runtime only passes the list to the script as
   environment), or set `SANDBOX_NETWORK_ENABLED=false`.
3. **The sandbox runs through a runner sidecar in production.** An enabled
   sandbox in production now requires `SANDBOX_MODE=runner` (the default there)
   and a non-empty `SANDBOX_RUNNER_TOKEN` — the Runtime container no longer
   talks to the container daemon itself (ADR 0064). A
   production install that mounted `/var/run/docker.sock` into the Runtime
   container refuses to start until: the sidecar runs (second entry point of
   the same image — `bun run src/sandbox/runner-main.ts` — with the daemon
   socket and the assistant workspace mounted, `SANDBOX_RUNNER_WORKSPACE_ROOT`
   set); the Runtime gets the shared socket volume and
   `SANDBOX_RUNNER_TOKEN` (or `SANDBOX_RUNNER_TOKEN_FILE`, ADR 0040); and the
   daemon socket is **removed** from the Runtime container. The Helm chart
   does the wiring with `runtime.sandboxRunner.enabled=true` plus
   `runtime.sandboxRunner.tokenSecret`; the quickstart ships
   `deploy/examples/compose.sandbox.yaml`. Outside production
   `SANDBOX_MODE=direct` keeps working unchanged, and the token stays
   optional there because the socket volume is the whole boundary.
4. **Code mode runs in Wasm in production.** `SANDBOX_CODE_MODE` selects where
   a code-mode tool program executes: `container` (the historical behaviour) or
   `wasm`, an in-process QuickJS engine with no container, no daemon and no
   filesystem (ADR 0064). The default is `wasm` in production and
   `container` elsewhere. Two consequences to check. First, a Wasm program has
   no files: it reads nothing from the assistant workspace and writes nothing
   there, only bridged tool calls and its `emit(value)` — a program that
   expected a mounted workspace needs `SANDBOX_CODE_MODE=container`. Second, if
   the engine cannot initialise at startup, code mode reports itself
   unavailable rather than falling back to a container; set
   `SANDBOX_CODE_MODE=container` to keep the old behaviour. Plain script runs
   (`sandbox_run`) are unaffected and always use the container tier.

No table or column changes.

### 0.37 → 0.38: Search row level security

Search gains PostgreSQL row-level security for tenant-scoped access (ADR 0061).
It is on by default and needs one deliberate decision before you upgrade a
tenant-isolated Search database.

- **The connection role must not be a superuser or `BYPASSRLS`.** While
  `TENANT_RLS_REQUIRED=true` (the default), Search refuses to start with a role
  that could ignore the policy — a superuser or a role with `BYPASSRLS`. Create a
  dedicated role that owns (or has DML on) the Search schema but is
  `NOSUPERUSER NOBYPASSRLS`, and point `POSTGRES_URL` at it. `bun run rls:status`
  reports the current role and whether it can bypass; `bun run rls:setup` (with
  `--confirm`) applies the policy to an existing database.
- **The policy is applied by migration 12, on start.** With `MIGRATE_ON_START`
  (or the Helm pre-upgrade job / `bun run migrate`) migration 12 adds the
  `atf_tenant_isolation` policy and `FORCE ROW LEVEL SECURITY` to every
  tenant-scoped `vs_*` table and every registered `vc_*` collection table, and
  backfills the tenant column where a table lacked one. It is idempotent and runs
  under the schema lock, so replicas serialise safely. `TENANT_RLS_ENABLED` and
  `TENANT_RLS_REQUIRED` both default to `true`; the production gate rejects
  `TENANT_RLS_ENABLED=false` together with `TENANT_ISOLATION_ENABLED=true`, and
  warns when `TENANT_RLS_REQUIRED=false` leaves a `BYPASSRLS` role able to read
  across tenants.
- **Rolling back is not a flag.** Once migration 12 has run, the policy lives in
  the database, not in the binary. A client that does not set `app.current_tenant`
  sees **zero rows** — verified: the same table returns 0 rows without the GUC and
  its full count with it. So `TENANT_RLS_ENABLED=false` does not undo RLS on an
  already-migrated database (the current binary still sets the GUCs, and the
  policy stays), and rolling the software back to a release before 0.38 leaves a
  binary that never sets the GUC and therefore reads nothing. To run without row
  level security you must drop the policy per table
  (`DROP POLICY atf_tenant_isolation ON <table>; ALTER TABLE <table> DISABLE ROW
  LEVEL SECURITY;`) — which removes tenant isolation at the database layer and is
  therefore only defensible for a deployment that has no tenant separation to
  protect. Keep a backup taken before the migration (see
  [runbooks/backup-restore.md](runbooks/backup-restore.md)); restoring it is the
  clean way back.

The measured cost of the policy — recall unchanged, latency cost in the filtered
vector scan — is in [BENCHMARKS.md](BENCHMARKS.md), section “Results: row level
security”.

### 0.37 → 0.38: Extract row level security

Extract gains the same PostgreSQL row-level security (ADR 0061) on its own
`extract` schema. It is on by default and needs the same one deliberate
decision as Search before you upgrade a tenant-isolated Extract database.

- **The connection role must not be a superuser or `BYPASSRLS`.** While
  `TENANT_RLS_REQUIRED=true` (the default), Extract refuses to start with a role
  that could ignore the policy. Create a dedicated role that owns (or has DML
  on) the `extract` schema but is `NOSUPERUSER NOBYPASSRLS`, and point
  `EXTRACT_DATABASE_URL` at it. In `apps/extract`, `bun run rls:status` reports
  the current role and whether it can bypass; `bun run rls:setup` (with
  `--confirm`) applies the policy to an existing database and, with
  `--create-app-role`, ensures the least-privilege `atf_extract_app` role.
- **The policy is applied by migration 6, on start.** With `MIGRATE_ON_START`
  (or the Helm pre-upgrade job / `bun run migrate`) migration 6 adds the
  `atf_tenant_isolation` policy and `FORCE ROW LEVEL SECURITY` to every
  tenant-scoped table. `jobs` (`created_by_tenant`), `vision_daily_usage`
  (`tenant_id`), `uploads` (`created_by_tenant`) and `erasure_ledger`
  (`tenant_id`) carry a direct policy; the `*_stages`, `docpass_state` and
  `*_outbox` children inherit their tenant through a join policy on the owning
  job's `job_id` foreign key, so no column is denormalised onto them. The step
  also adds `uploads.created_by_tenant`, backfills `erasure_ledger.tenant_id`
  (legacy rows get the `''` sentinel, permanently unreachable to a real tenant)
  and swaps that table's primary key to `(tenant_id, key)` so two tenants
  reusing one erasure key no longer collide. It is idempotent and runs under the
  schema lock, so replicas serialise safely. `TENANT_RLS_ENABLED` and
  `TENANT_RLS_REQUIRED` both default to `true`; the production gate rejects
  `TENANT_RLS_ENABLED=false` together with `TENANT_ISOLATION_ENABLED=true`, and
  warns when `TENANT_RLS_REQUIRED=false` leaves a `BYPASSRLS` role able to read
  across tenants.
- **Turning the flag on later is a script, not a re-migration.** Migration 6
  applies the policies only when `TENANT_RLS_ENABLED` was on at migration time,
  and a recorded migration never re-runs. If a database was migrated with the
  flag off and you enable it afterwards, the schema is already at version 6 but
  has no policies — run `bun run rls:setup --confirm` in `apps/extract` to apply
  them (idempotent, same DDL as the migration). `bun run rls:status` confirms
  the result.
- **Rolling back is not a flag.** Once migration 6 has run, the policy lives in
  the database, not in the binary. A client that does not set
  `app.current_tenant` sees **zero rows**. So `TENANT_RLS_ENABLED=false` does
  not undo RLS on an already-migrated database, and rolling the software back to
  a release before 0.38 leaves a binary that never sets the GUC and therefore
  reads nothing. To run without row level security you must drop the policy per
  table (`DROP POLICY atf_tenant_isolation ON <table>; ALTER TABLE <table>
  DISABLE ROW LEVEL SECURITY;`) — which removes tenant isolation at the database
  layer and is only defensible for a deployment with no tenant separation to
  protect. Keep a backup taken before the migration
  ([runbooks/backup-restore.md](runbooks/backup-restore.md)); restoring it is
  the clean way back.

### Not yet shared between replicas (roadmap)

These are known single-process behaviours, not defects of a correct single-replica
deployment. With `REPLICAS > 1` they show up as warnings; plan around them.

| Behaviour | What happens with several replicas | What to do now |
| --- | --- | --- |
| Runtime media store (`show_figure` links) *(without `DATABASE_URL` only)* | A link minted by one replica 404s on another | Configure `DATABASE_URL`; links are then shared through `media_objects` (0.48) |
| Runtime scheduled red teaming *(without `DATABASE_URL` only)* | Every replica runs the schedule | Configure `DATABASE_URL`; one replica per interval claims the run through `scheduler_leases` (0.48) |
| Runtime receipts transparency log *(without `DATABASE_URL` only)* | Each replica keeps its own log | Configure `DATABASE_URL`; the log is then shared (ADR 0039) |
| Gate pagination cursors | Signed with a per-process key unless `server.pagination.secret` is set | Set `server.pagination.secret` |
| Gate approval / invocation stores | In memory without Redis | `MCPGATE_TRANSACTION_REDIS_URL` (already fatal in production for `> 1` replica) |

Also decided and documented, not changed here:

- **Compliance policy.** `COMPLIANCE_POLICY_REQUIRED` stays opt-in. Without
  `COMPLIANCE_POLICY_REQUIRED` the Runtime only logs at startup that no compliance policy is
  loaded; with it, production refuses to start. A stricter default is planned for the
  next minor release, so set it now if you want the stricter behaviour early.
- **Retention.** `JOB_RETENTION_DAYS` stays 0 (keep everything); the production
  gate warns. A default above 0 is a candidate for a later release; set it now to
  match your retention policy.
- **Converter.** The Helm chart keeps `extract.config.converterAllowLocalHtml: true`
  because it converts inside the Extract pod. Running the converter as a sidecar
  (`CONVERTER_MODE=isolated`) is the follow-up that lets you turn it off.
- **Not done:** a multi-key JWKS for `EVIDENCE_SIGNING_KEY` was considered and
  left as it is.

**Derived-PDF cache retention.** The cache holds the full text of converted
documents as PDF. `DELETE /v2/documents/{id}` and `POST /v1/erasure` remove the
entries of the sources they delete, and the cache is bounded by
`DERIVED_PDF_CACHE_MAX_MB` (default 2048, `0` = unlimited) and
`DERIVED_PDF_CACHE_MAX_AGE_HOURS` (default 168, `0` = unlimited), counted from the
last use; a PDF a running job holds is never evicted. Still put `TEMP_DIR` on an
`emptyDir`/tmpfs where you can (it then disappears with the pod), or set
`DERIVED_PDF_CACHE=false`. A persistent `TEMP_DIR` — which `CONVERTER_MODE=isolated`
shares with the converter sidecar — is cleaned by these limits too, but keep it
in the erasure procedure.

**Contracts.** `@atf/extract-contract` 2.4.0 (additive: `pages` as a window,
`firstPage` on `document.begin`/`document.end`), `@atf/security-kit` 1.4.0,
`@atf/evidence-contract` 1.1.1, `@atf/erasure-contract` 1.0.1; wire constants and
bytes of signed payloads are unchanged. `@atf/transaction-contract` is unchanged. New workspace packages `@atf/canonical-json` 1.0.1 and `@atf/mcp-2026` 1.0.0.

**Rollback.** Migration 48 (`audit_chain_meta`) and migration 49
(`erasure_requests.lease_token`) stay in place; the older binary ignores the table and
the column, and the erasure table's new status value `in_progress` reads as `partial`
there. The audit cut-off stays recorded: rows a 0.18 binary writes after a rollback are
legacy-form rows above the cut-off, so a later upgrade reports them as
`legacy_hash_after_cutoff` — move the cut-off as described in item 6. Rolling back keeps
Ed25519 anchors, bundles and receipts written in the meantime: an older binary
does not understand `alg: "ed25519"` and reports them as unverifiable — keep the
new binary around for audits, or verify them offline with the `atf-verify`
binary from the release (`atf-verify --bundle <bundle.json> --jwks <url|file>`;
in a source checkout: `bun run scripts/atf-verify.ts`). The
`apps/runtime` alternative `bun run scripts/cli.ts verify-bundle <bundle.json>
--jwks <url|file>` remains available.

## Known upgrade blockers

| Symptom | Cause | Fix |
| --- | --- | --- |
| Runtime does not start, `unknown column` | A replica of the previous version wrote after the migration | Run all replicas on one version; no mixed operation across migrations |
| 429 storm after the rollout | More replicas against the same provider quota | Raise the quota or configure a fallback model (`runbooks/scaling.md`) |
| Sessions gone after the upgrade | `OIDC_SESSION_SECRET` changed | Expected — log in again; use a rollout window if needed |
| Extract jobs hang | Converter sidecar without the shared socket/volume | Configure the sidecar as described above |
| Production replica starts against an old schema | `MIGRATE_ON_START` unset in production and no migration job ran | Run `bun run migrate` (or the Helm hooks) first |
| 401 on `/v1/*` after the upgrade, several issuers | `JWT_ISSUER_TENANTS` unset or does not list the issuer/tenant | Set the issuer → tenants map (`"*"` for all) |
| Monitor scripts fail with 401 | They send `?token=` to the Gate monitor | Send `Authorization: Bearer <token>` |
| Extract refuses to start in production: `CONVERTER_MODE is local` | The in-process converter is fatal in production since this release | `CONVERTER_MODE=isolated`, or acknowledge with `CONVERTER_ALLOW_LOCAL_HTML=true` |
| Helm: Extract pod exits at start, `CONVERTER_MODE is local` (custom values or manifests) | The chart's acknowledgement (`extract.config.converterAllowLocalHtml`) was set to false or the variable was not carried over | Restore it, or provide an isolated converter |
| Helm: Search/Extract pod exits at start in production, rate-limit store missing | The chart now declares `replicaCount` (default 2) as `REPLICAS` | Provide `RATE_LIMIT_REDIS_URL`, or `replicaCount: 1` |
| Pinned Extract job reports a changed snapshot after the upgrade | LibreOffice identity and prompt versions are part of the pipeline/prompt hash | Restart the job; finish running jobs before upgrading |
| 405 on `GET /monitor/logout` | Logout is `POST /monitor/logout` | Use the shipped page or a `POST` form |
| 404/405 on `/document-assets/:assetId` after the upgrade | The v1 asset routes were removed in 0.18.0 | Read via `GET /v2/assets/{id}?collection=…`; write via the v2 job pipeline |
| Figures missing after upgrading Extract | `SEARCH_UPLOAD_ASSETS` removed; v1 ingest no longer uploads crops | Run the v2 job path (`EXTRACT_DATABASE_URL`, `SOURCE_STORE_DIR`, `BATCH_WORKER`) |
| Chat answers 503 | `compliance-policy.yaml` is unreadable or schema-invalid and no valid policy was loaded | Fix the file; `GET /admin/compliance-policy` shows the load error |
| A write tool is refused or waits for approval after a document search | Taint rule after an injection finding (`TAINT_WRITE_TOOLS_REQUIRE_APPROVAL`) | Approve it, declare `readOnlyHint` on read-only tools, or opt out explicitly (readiness warning) |
| Everything is dropped after rerank (abstention) | `MIN_RERANK_SCORE` tuned against the old sigmoid-squashed scores | Re-tune it or set `RERANK_SCORE_TRANSFORM=sigmoid` |
| Start aborts: `unknown operational profile` (Runtime, Gate, Search, Extract) | `ATF_PROFILE`/`APP_ENV`/`MCPGATE_ENV`/`NODE_ENV` is not `development`, `staging`, `production` or `test` (e.g. `prod`, `local`, `ci`) | Use one of the four values; `ATF_PROFILE` overrides the service variable |
| Search start aborts: `EMBED_FALLBACK_MODEL … differs from EMBED_MODEL` | The fallback would put a second embedding space into the index | Same model for both, or `EMBED_FALLBACK_SAME_SPACE=true` when both names serve the same weights |
| Gate refuses to start in production: playground / plaintext URL | `monitoring.playground.enabled` is on, or `server.publicUrl` / `monitoring.oidc.redirectUri` is `http://` | Disable the playground, use `https://` (or run `staging`) |
| Search/Extract refuse to start: `REPLICAS` without shared rate limit | `REPLICAS > 1` in production and no `RATE_LIMIT_REDIS_URL` | Set `RATE_LIMIT_REDIS_URL` (and install `redis` in the image), or declare `REPLICAS=1` only if that is true |
| Extract job `failed`, message `…the configured limit is N (MAX_PAGES)` | The job covers more pages than `MAX_PAGES` | Raise `MAX_PAGES`, request fewer pages (narrow the requested range, e.g. `pages: "3-10"`), or set `0` |
| Quoted phrases / `-term` in Search queries no longer behave as before | The lexical branch ORs plain terms; `websearch` syntax is not parsed | Filter client-side; use `filter`/identifier lookups for exact matches |
| `verifyChain` reports `legacyForm: N` | N rows verify only under the pre-fix hash form | Expected for chains older than the fix; not tampering. Rows after the canonical cut-off must verify canonically |
| Compound words are not found | `german_compound` needs Hunspell files in the PostgreSQL image | See `operations-and-retrieval.md` (German full-text search) |
| Flow missing after upgrade, `/health/ready` shows `flow_load: degraded` (the file and the "Unknown config keys" reason are in the flow load log) | Production profile rejects config keys the node type does not read | Fix the key or prefix it with `x-`; check with `cli.ts validate` |
| Gate does not start: `Binding :ctx.… is not allowed (tool '…')` | A tool binds the caller's token, the whole header object or the `authorization`/`proxy-authorization`/`cookie` header | Remove the binding; use token exchange or passthrough for credentials (item 29) |
| Gate does not start: `tenantIsolation.issuerTenants has a key that is not a configured issuer` | An issuer-binding key matches no OAuth or monitor issuer (typo, or an issuer that was removed) | Fix or remove the key (item 30) |
| Monitor login answers 401 `ID token verification failed` after the upgrade | The monitor ID token has no tenant claim, or its issuer is missing from a non-empty `issuerTenants` | Send the tenant claim from the IdP and bind the monitor issuer (item 31) |
| `verifyChain` reports `legacy_hash_after_cutoff` | A 0.18 Runtime pod wrote an audit row after a 0.19 pod set the canonical cut-off (rolling update or rollback) | Stop all old pods; move the cut-off past the rollout window after checking the rows (item 6) |

## Rollback

Migrations are additive, so rolling back to the previous version is possible
as long as no new columns or tables were written (for 0.13/0.14:
`flow_drafts`, `vision_daily_usage`; for 0.16: the nullable `iss` columns of
migration 47, which the older binary ignores). After a rollback from 0.16, collections whose
FTS language you switched keep `german` vectors; switch them back with `bun run fts:language`.
A rollback from 0.18 keeps `vs_assets` and its rows in place (harmless to an older binary),
but stops storing figure crops — see the 0.17 → 0.18 notes above. Otherwise restore from the
pre-upgrade backup (`runbooks/backup-restore.md`) — the Extract source store and the Search
asset store are forward compatible.
