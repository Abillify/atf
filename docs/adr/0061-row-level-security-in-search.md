<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 61. Row level security in Search

Date: 2026-12-12

## Status

Accepted. Implemented in Search: migration 12 applies the `atf_tenant_isolation`
policy and `FORCE ROW LEVEL SECURITY` to every tenant-scoped `vs_*` table and every
registered `vc_*` collection table; `TENANT_RLS_ENABLED` and `TENANT_RLS_REQUIRED`
default to `true`; startup and the production gate refuse a superuser or `BYPASSRLS`
role. Recall and latency were measured on the golden set with a 99 %/1 % tenant split
before acceptance: recall is unchanged within float-ordering noise (page recall@10
95.0 %/94.2 % with and without RLS), and the cost is latency in the SQL statements
(p50 46.6 ms vs 7.3 ms for the large tenant, 85.1 ms vs 5.0 ms for the small one,
where the filtered ANN scan dominates). The numbers, the A/B/A toggle proof and the
limits are in [BENCHMARKS.md](../BENCHMARKS.md) ("Results: row level security").

## Context

ADR 0005 makes application query scoping the mandatory tenant boundary and PostgreSQL
row level security the defense in depth on top of it. The Runtime enforces RLS by
default; Search does not. Every Search query path builds a `tenant_id` predicate from
the verified principal (`buildAccessSql` over an `AccessScope`), so a correct predicate
is the only thing between one tenant and another's chunks, revisions, assets and
statistics. One forgotten predicate in one query path — in a 2 100-line revision store,
a nav module, a stats buffer — leaks rows, and nothing in the database notices.
The threat model records exactly this residual (threat E, Search row).

Search differs from the Runtime in one structural way that shapes the design: Search
creates its own tables. It creates the per-collection `vc_*` tables on demand and the
`vs_*` system tables through its own migrations, which means the Search connection role
is the **owner** of every table — and PostgreSQL lets a table owner read and write
regardless of any policy, unless `FORCE ROW LEVEL SECURITY` is set. A policy without
FORCE would protect against a different application sharing the database and against
nothing that Search itself does.

Two consequences need to be faced before writing any DDL:

- **Owner + FORCE means Search's own maintenance paths need an escape hatch.**
  Retention deletes, TTL cleaners and erasure span tenants by design. They cannot run
  under a tenant policy; they need an explicit operator context, and that context must
  be impossible to reach from a request.
- **RLS filters after the ANN index scan.** pgvector's HNSW scan picks `ef_search`
  candidates by distance first and applies the policy as a filter afterwards. For a
  small tenant in a large shared table the filtered candidates can fall far short of
  `limit`. pgvector ≥ 0.8 has `hnsw.iterative_scan`, which keeps scanning until the
  limit is filled; Search already detects and uses it (`effectiveIterativeScan`).
  Below 0.8 there is no fix, only a warning.

## Decision

**Policy shape.** One policy per tenant-scoped table, named `atf_tenant_isolation`:

```sql
ALTER TABLE "<t>" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "<t>" FORCE ROW LEVEL SECURITY;
CREATE POLICY atf_tenant_isolation ON "<t>"
  USING (tenant_id = current_setting('app.current_tenant', true)
         OR current_setting('app.operator_scope', true) = 'on')
  WITH CHECK (tenant_id = current_setting('app.current_tenant', true)
         OR current_setting('app.operator_scope', true) = 'on');
```

`FORCE` is mandatory, not optional, because Search owns its tables (see Context).
Table names reach the DDL only through the existing identifier validation
(`identifier.ts` / `collectionTableName`), never raw.

**Tenant context is transaction-local.** A new `withTenantClient(scope, op)` wraps every
data-path query in `BEGIN` → `set_config('app.current_tenant', $1, true)` → work →
`COMMIT`, `ROLLBACK` on error — the same shape as the Runtime's `withTenant`
(`apps/runtime/src/db/database.ts`). The third argument `true` is what keeps a pooled
connection from carrying one tenant's GUC into the next query; the session-level
`SET statement_timeout` in `withClient` moves to `SET LOCAL` for the same reason.
An `AccessScope` with neither a tenant nor the operator flag fails closed with
`TENANT_REQUIRED` before a connection is taken.

**Operator scope is explicit and server-side only.** `operatorScope()` (already the
only way to construct a cross-tenant scope, never derived from a request) additionally
sets `set_config('app.operator_scope', 'on', true)` inside the transaction. Background
jobs that legitimately span tenants (revision TTL cleaner, stats retention, erasure)
run under it, with a comment at each call site and an audit entry per run. Migration
steps that backfill or repair tenant tables run under it too — with FORCE, the owner
is not exempt, so a backfill without the operator GUC would silently update zero rows.

**The connection role must not bypass RLS.** At startup Search queries
`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`. A
superuser or `BYPASSRLS` role makes every policy above decorative, so with
`TENANT_RLS_REQUIRED=true` (the default) startup is refused with an actionable message.
The production-readiness gate reports the same finding as fatal in the production
profile and as a warning elsewhere, matching the service's existing gate model.

**Configuration mirrors the Runtime:** `TENANT_RLS_ENABLED` (default `true`) governs
whether policies are created and the tenant GUC is set; `TENANT_RLS_REQUIRED` (default
`true`) turns a missing or bypassed RLS setup into a startup failure. The production
gate rejects `TENANT_ISOLATION_ENABLED=true` with `TENANT_RLS_ENABLED=false`.

**HNSW recall.** With RLS active, Search sets `hnsw.iterative_scan` (via the existing
`effectiveIterativeScan` gate) so the post-index filter cannot starve small tenants of
results. On pgvector < 0.8 it logs a startup warning that recall may drop for small
tenants in large tables. The recall and latency cost is measured on the golden set
with two tenants of very different size and recorded in `docs/BENCHMARKS.md` before
this ADR is accepted.

**Migration of existing collections.** A global migration enables the policy on every
tenant-scoped `vs_*` table and iterates the collection registry (`vs_collection_config`)
to apply it to existing `vc_*` tables under the schema-DDL advisory lock, idempotent,
logging per table. `ensureCollectionTable` applies it to new collections at creation.

### Which tables get a policy (Search survey)

| Table | `tenant_id` | Decision |
| --- | --- | --- |
| `vc_*` (user collections) | yes | policy; applied at creation and by migration |
| `vs_revisions`, `vs_segments`, `vs_ingest_batches` | yes | policy |
| `vs_document_revisions`, `vs_document_sources`, `vs_document_groups` | yes | policy |
| `vs_mail_messages`, `vs_assets`, `vs_document_assets` | yes | policy |
| `vs_identifiers` | yes | policy |
| `vs_ingest_stats`, `vs_search_stats` | yes | policy |
| `vs_visual_pages` | yes | policy |
| `vs_visual_patches` | no | add column, backfill from parent page, then policy (child rows are page embeddings; a direct `SELECT` bypasses the parent's policy) |
| `vs_invocation_ledger` | no | add column; the insert takes the tenant from the transaction GUC, so a write without tenant context fails closed on `NOT NULL`. Stored results are tool outputs — tenant data. |
| `vs_collection_config` | no | tenant-neutral: a collection is a shared structure, not tenant-owned; per-collection ACLs (`allowed_users`/`allowed_groups`) are the access control here, and every request path reads this table |
| `vs_migrations` | no | tenant-neutral: schema bookkeeping, no tenant data |

### All five services: store → tenant relation → protection (cross-service survey)

The same question was asked of the three services the Search survey did not cover. The table
below is the complete inventory — every service, the store it owns, how a row is
attributed to a tenant, and what enforces it.

| Service | Store | Tenant relation | Protection |
| --- | --- | --- | --- |
| Runtime | PostgreSQL (`executions`, `node_events`, `cost_ledger`, `checkpoints`, `flows`, `audit_log`, `tenants`, `api_keys`, `billing_usage`, `pii_vault_entries`, `assistant_*`, …) | `tenant_id` column on tenant-scoped tables | RLS, already in force before this ADR — see [ADR 0005](0005-tenant-data-isolation.md); `TENANT_RLS_ENABLED`/`TENANT_RLS_REQUIRED` default `true` there, which is the pattern Search and Extract now follow |
| Search | PostgreSQL + pgvector (`vs_*` globals, `vc_*` collections) | `tenant_id` column everywhere tenant data lives | this ADR; migration 12 |
| Extract | PostgreSQL, schema `extract` | see the per-table table below | migration 6 (this ADR) |
| Gate | Redis + append-only audit files — **no tables of its own** | n/a | see „Gate" below |
| Control | none — no `CREATE TABLE`, no knex pool, no `pg.Pool` in `apps/control/src` | n/a | nothing to protect; Control holds no tenant data at rest |

#### Extract (schema `extract`)

Extract attributes ownership at job creation: `jobs.created_by_tenant` is written
from the verified principal (`getPrincipal(req).tenantId`), never from a body field,
and `apps/extract/src/authorize.ts` answers a cross-tenant read with the same 404 a
missing job gets, so ownership is not enumerable. That is an application predicate,
and the survey found where it is missing: `listJobsQuery`/`countJobsQuery` page over
**every** tenant's jobs and rely on the caller holding `extract.admin` — an operator
scope by design, but with no tenant filter at all. Under `FORCE ROW LEVEL SECURITY`
the same query becomes tenant-scoped automatically when the session carries a tenant
GUC, which is the reason to apply the Search pattern here rather than to add a
`WHERE` clause that every future caller would have to remember.

| Table | Tenant column | Decision |
| --- | --- | --- |
| `jobs` | `created_by_tenant` (nullable, from the principal) | policy on `created_by_tenant`. Rows written before ownership existed are `NULL`: visible to the operator scope only, never to a tenant — the fail-closed reading of „no owner", matching `authorize.ts` |
| `page_stages`, `figure_stages`, `tile_stages`, `docpass_state`, `emit_outbox`, `asset_outbox` | none; every row has `job_id NOT NULL REFERENCES jobs(id) ON DELETE CASCADE` | join policy: `EXISTS (SELECT 1 FROM extract.jobs j WHERE j.id = <table>.job_id AND <tenant predicate>)`. A denormalised column was rejected: the FK is total and cascading, so the join cannot drift, needs no backfill, and cannot be left behind by a future insert path. Cost is one PK lookup per stage row, inside a transaction that already holds the parent job's lease |
| `vision_daily_usage` | `tenant_id` (part of the PK) | policy on `tenant_id` |
| `uploads` | none — the table predates identity, and the erasure handler carries an explicit honesty note that upload sessions cannot be scoped | add `created_by_tenant` (nullable, from the principal at creation) and a policy on it. Sessions are short-lived (TTL-cleaned), so unattributable rows age out; the same column also turns the erasure note into a real tenant filter |
| `erasure_ledger` | none; key is `erasure:<requestId>` with `requestId` supplied by the caller | tenant data: the fingerprint hashes a payload of subject identifiers and `result` names the rows that were erased. Add `tenant_id`, take it from the scope on insert (`NOT NULL` → a claim without tenant context fails closed), swap the primary key to `(tenant_id, key)` so two tenants reusing a `requestId` cannot collide — the same defect migration 12 fixed for `vs_invocation_ledger`. Legacy rows get the `''` sentinel and stay unreachable to real tenants |
| `schema_migrations` | none | tenant-neutral: schema bookkeeping, read only by the migrator |

**Who runs under which scope.** The API path sets the tenant GUC from the verified
principal, so a forgotten predicate is contained by the database. The worker is a
cross-tenant component by design — it claims jobs from every tenant with
`FOR UPDATE SKIP LOCKED` and must also drive jobs whose `created_by_tenant` is `NULL`
— so it runs under the operator scope, exactly like Search's TTL cleaner, stats
retention and erasure jobs. Migrations, the retention sweep and the upload TTL
cleaner are operator scope too, each with a comment at the call site. A code path
that is neither (no principal, no explicit operator scope) fails closed rather than
defaulting to „see everything".

#### Gate

Gate has no PostgreSQL tables of its own. Verified: no `CREATE TABLE` anywhere in
`apps/gate/src`, and no knex migration set. Its state is

- pending approvals and session state — Redis (`MemoryPendingApprovalStore` /
  `RedisPendingApprovalStore`, the webhook replay store, the monitor cluster bridge),
  keyed by the session/approval id and scoped by the authenticated caller, with a TTL;
- the audit log — append-only files through `AuditSink`, not a queryable store.

The `gate --> pg` edge in `ARCHITECTURE.md` is **not** Gate-owned data: it is the
`DatabaseManager`'s named pools for the *customer databases* the SQL tools query on
behalf of a caller. Those databases belong to the customer, and access is governed by
the parameter-binding contract with the caller's identity (the tool may only reach the
connection its configuration grants, and the caller's identity decides which). RLS on
someone else's database is not ATF's to define, so this ADR closes Gate with this
justification and no code change. If Gate ever gains its own tables, they inherit the
requirement in this ADR.

## Consequences

- Every data-path query pays a transaction: `BEGIN` + `COMMIT` are two extra round-trips
  per operation (the `set_config` calls ride along). On a local network this is
  single-digit milliseconds; it is measured (BENCHMARKS.md) rather than assumed.
- The statement timeout becomes transaction-local, which also fixes a latent pool
  hazard: a session-level `SET statement_timeout` survives into the next borrower of
  the connection.
- Any new query path must go through `withTenantClient` (or be DDL/health and say so).
  The grep for bare `withClient(` becomes a review checklist item.
- Deployments whose Search role is a superuser must create a dedicated role before
  upgrading, or set `TENANT_RLS_REQUIRED=false` deliberately (single-tenant quickstart).
  This is a breaking change for such deployments and is called out in `docs/UPGRADE.md`.
- Small tenants in large shared collections pay iterative-scan cost; the alternative —
  filtered ANN returning fewer hits than requested — is worse.
- The threat model's Search row for threat E can state the honest residual once this
  lands: a missing application predicate no longer leaks, because the database refuses
  the rows.

## Amendment (2026-12-16): operator-role separation

**Problem.** The operator arm of the policy above trusts a GUC. `set_config` needs no
privilege, so the application role can run
`SELECT set_config('app.operator_scope', 'on', true)` itself, and every policy then
passes. Row level security still catches a forgotten tenant predicate, but it does not
contain a compromised application connection or an SQL injection that can issue a
statement of its own. The same holds for Extract, whose policies follow this ADR.

**Decision.** Cross-tenant maintenance is bound to a database role instead of a GUC.
With a separate operator connection configured (`POSTGRES_OPERATOR_URL` for Search,
`EXTRACT_DATABASE_OPERATOR_URL` for Extract), every protected table carries two
permissive policies:

```sql
CREATE POLICY atf_tenant_isolation ON "<t>"
  USING (tenant_id = (SELECT current_setting('app.current_tenant', true)))
  WITH CHECK (tenant_id = (SELECT current_setting('app.current_tenant', true)));
CREATE POLICY atf_operator_access ON "<t>" TO "<operator role>"
  USING (true) WITH CHECK (true);
```

- **Roles.** The operator role owns the schema and the tables and runs migrations, DDL
  and the cross-tenant jobs (revision TTL cleaner, stats flush and retention, batch
  claiming, injection backfill, the Extract workers, retention sweep and erasure). The
  application role is a non-owner with DML grants only. A non-owner cannot
  `ALTER TABLE … NO FORCE ROW LEVEL SECURITY`, cannot drop a policy, and cannot
  `SET ROLE` to a role it is not a member of. Because of that, the application
  connection has no way back to unrestricted rows.
- **Wrapping the tenant GUC.** The tenant GUC is wrapped in a scalar sub-select. That
  makes PostgreSQL evaluate it once per statement (an InitPlan) rather than once per row.
  Legacy mode uses the same wrapping.
- **Operator pool.** The services open a small operator pool and register it for the
  application pool. Every maintenance path takes its connection from that pool.
- **Loud failure.** An operator-scope transaction on an application connection throws
  `OperatorConnectionRequiredError`. A missed call site therefore fails loudly instead of
  silently matching zero rows.
- **Startup checks.** Startup refuses an ineffective separation when `TENANT_RLS_REQUIRED`
  is true and warns otherwise. The separation is ineffective when the application role is
  the operator role, is a member of it, owns a protected table, or owns the schema.
- **Policy drift.** Startup also compares the live policies with the configured mode
  through `pg_policies`. Drift means a leftover GUC arm, a missing operator policy, or an
  operator policy bound to another role. With `MIGRATE_ON_START=true` the migration
  reconciles only the drifting tables, under the schema-DDL advisory lock. Otherwise
  drift refuses the start when `TENANT_RLS_REQUIRED` is true.
- **Making read paths DDL-free.** Search's `ensureCollectionConfigTable` now returns
  early, via a catalog lookup, when the table already has every column.
  `CREATE … IF NOT EXISTS` and `ADD COLUMN IF NOT EXISTS` need ownership even when they
  change nothing, so before this change a non-owner application role failed on the
  first collection read.

**Legacy mode.** Without an operator connection the single policy keeps the GUC arm,
and existing deployments keep working unchanged. The service logs a startup warning,
and the Search posture check `rls` reports `warn` instead of `ok`. The upgrade path is
in [UPGRADE.md](../UPGRADE.md#operator-role-separation-for-row-level-security).

**Consequences.**

- A deployment needs two database roles and two connection strings per service.
- The `rls:setup --create-app-role --app-role <name>` command re-applies the grants and
  default privileges. Tables the operator role creates later stay reachable to the
  application role.
- Each service holds one more small pool (two to four connections).
- Verification:
  - `tenant-rls-operator-role.integration.test.ts` in Search proves against PostgreSQL
    that the application role sees and changes no foreign rows with the GUC set, and
    cannot remove `FORCE`, drop a policy, or assume the operator role.
  - The unit suites of both services pin the policy text, the connection refusal, the
    drift classification, and the separation messages.
