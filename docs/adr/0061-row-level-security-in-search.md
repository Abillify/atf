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

### Which tables get a policy (WS-02 survey)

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
