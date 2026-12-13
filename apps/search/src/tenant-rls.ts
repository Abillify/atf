// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * tenant-rls.ts
 *
 * Row level security for Search (ADR 0061).
 *
 * Search creates its own tables, so its connection role owns them — and a
 * PostgreSQL table owner reads and writes regardless of any policy unless
 * `FORCE ROW LEVEL SECURITY` is set. That is why every policy here is created
 * with FORCE, and why maintenance paths (migrations, retention, erasure) run
 * under an explicit operator context (`app.operator_scope`) instead of
 * relying on owner exemption.
 *
 * The process-wide flag mirrors the `setDocumentAclDefault` precedent: the
 * DDL helpers (collection-ddl.ts, revision-schema.ts, migrations) run in
 * places that do not carry a Config object, so the startup wiring sets the
 * flag once before any table is created or queried.
 */

import type { PoolClient } from "pg";

/**
 * Global (system) tables that carry a `tenant_id` column and therefore need
 * the `atf_tenant_isolation` policy. Per-collection `vc_*` tables are handled
 * at creation time and by the collection backfill, not from this list.
 *
 * `vs_collection_config` and `vs_migrations` are deliberately absent: they
 * hold no tenant-owned rows (structure bookkeeping and schema tracking);
 * see the survey table in ADR 0061.
 */
export const RLS_GLOBAL_TENANT_TABLES: readonly string[] = [
  "vs_revisions",
  "vs_segments",
  "vs_ingest_batches",
  "vs_document_revisions",
  "vs_document_sources",
  "vs_document_groups",
  "vs_mail_messages",
  "vs_assets",
  "vs_document_assets",
  "vs_identifiers",
  "vs_ingest_stats",
  "vs_search_stats",
  "vs_visual_pages",
  "vs_visual_patches",
  "vs_invocation_ledger",
];

/** Name of the isolation policy created on every tenant-scoped table. */
export const RLS_POLICY_NAME = "atf_tenant_isolation";

/**
 * The four statements that (re-)create the isolation policy on one table,
 * as data so every DDL path — `enableTenantRls` (PoolClient), the lazy
 * VisualStore ensure and the invocation-ledger initialize (both behind their
 * own scope-carrying SQL runner) — applies the exact same definition.
 *
 * `FORCE ROW LEVEL SECURITY` is mandatory: Search owns its tables and an
 * owner ignores any policy without it. `DROP POLICY IF EXISTS` + `CREATE`
 * keeps the definition current across upgrades (idempotent).
 *
 * The caller must pass a trusted table name (a `vs_*` constant or a
 * validated `vc_*` collection table) — it is interpolated, because
 * PostgreSQL has no parameter place for identifiers.
 */
export function tenantRlsStatements(table: string): string[] {
  return [
    `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`,
    `DROP POLICY IF EXISTS ${RLS_POLICY_NAME} ON "${table}"`,
    `CREATE POLICY ${RLS_POLICY_NAME} ON "${table}"
      USING (
        tenant_id = current_setting('app.current_tenant', true)
        OR current_setting('app.operator_scope', true) = 'on'
      )
      WITH CHECK (
        tenant_id = current_setting('app.current_tenant', true)
        OR current_setting('app.operator_scope', true) = 'on'
      )`,
  ];
}

let tenantRlsEnabled = true;

/**
 * Set the process-wide RLS flag from the parsed config at startup. Called by
 * `createPostgresClient` and by the migration runner's callers; defaults to
 * `true` so a process that forgets the wiring still behaves like the
 * hardened default rather than silently skipping policies.
 */
export function setTenantRlsEnabled(enabled: boolean): void {
  tenantRlsEnabled = enabled;
}

export function isTenantRlsEnabled(): boolean {
  return tenantRlsEnabled;
}

/** Minimal client surface the tenant transaction needs (a pg PoolClient). */
export interface TenantTxClient {
  query(text: string, values?: unknown[]): Promise<unknown>;
}

/**
 * Set the two transaction-local GUCs the `atf_tenant_isolation` policy reads.
 *
 * `set_config(..., true)` is used instead of `SET LOCAL` so the value is
 * always parameter-bound — the tenant id is caller data and must never be
 * interpolated into SQL. Both GUCs are set explicitly on every transaction
 * (never left over from a previous one): `SET LOCAL`/transaction-local values
 * vanish at COMMIT/ROLLBACK, which is what makes pooled connections safe.
 */
export async function setTenantGucs(
  client: TenantTxClient,
  opts: { tenantId?: string; operator?: boolean },
): Promise<void> {
  await client.query(
    `SELECT set_config('app.current_tenant', $1, true),
            set_config('app.operator_scope', $2, true)`,
    [opts.tenantId ?? "", opts.operator ? "on" : "off"],
  );
}

/**
 * Run `operation` inside a transaction carrying the tenant GUCs (ADR 0061).
 *
 * The caller must have already validated the scope: either a non-empty
 * `tenantId` or an explicit `operator` context. The statement timeout is set
 * with `SET LOCAL` (not session `SET`) so it never leaks to the next tenant
 * when the pooled connection is handed out again. On any error the
 * transaction is rolled back and the ORIGINAL error is rethrown — a failing
 * ROLLBACK is logged away rather than masking it.
 */
export async function runInTenantTransaction<T, C extends TenantTxClient>(
  client: C,
  opts: { tenantId?: string; operator?: boolean; statementTimeoutMs?: number },
  operation: (client: C) => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    const timeout = opts.statementTimeoutMs ?? 0;
    if (timeout > 0) {
      // Integer-only: never interpolate anything but a validated number.
      await client.query(
        `SET LOCAL statement_timeout = ${Math.trunc(timeout)}`,
      );
    }
    await setTenantGucs(client, opts);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // A failed ROLLBACK means the connection is broken; node-postgres
      // removes it from the pool on release. Keep the original error.
    }
    throw err;
  }
}

/**
 * Enable the explicit operator context on the CURRENT transaction (ADR 0061).
 *
 * Maintenance paths — migrations, schema DDL that touches rows (the FTS
 * language recompute), the stats flush, retention/TTL, erasure — legitimately
 * span tenants. They must NOT rely on owner exemption (FORCE ROW LEVEL
 * SECURITY removes it); they set this GUC instead, so the policy's
 * `current_setting('app.operator_scope') = 'on'` arm admits them and the
 * audit trail (which code path ran as operator) stays greppable.
 *
 * Transaction-local (`is_local = true`): it vanishes at COMMIT/ROLLBACK and
 * can never leak through a pooled connection into a tenant request —
 * `withTenantClient` always sets both GUCs explicitly anyway.
 */
export async function setOperatorScope(client: TenantTxClient): Promise<void> {
  await client.query(`SELECT set_config('app.operator_scope', 'on', true)`);
}

/** Result of the startup role check (ADR 0061: the role must not bypass RLS). */
export interface RlsRoleFlags {
  /** False when the current role could not be resolved in `pg_roles` at all. */
  found: boolean;
  superuser: boolean;
  bypassrls: boolean;
}

/**
 * Read the privilege flags of the CURRENT connection role.
 *
 * A superuser or `BYPASSRLS` role makes every RLS policy decorative, so the
 * caller refuses startup (or reports a fatal gate finding) when
 * `TENANT_RLS_REQUIRED` is on. An unresolvable role counts as not-found and
 * must be treated as a failure by callers that require RLS — fail closed.
 */
export async function checkConnectionRlsRole(
  client: Pick<PoolClient, "query">,
): Promise<RlsRoleFlags> {
  const res = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    `SELECT r.rolsuper, r.rolbypassrls
       FROM pg_roles r
      WHERE r.rolname = current_user`,
  );
  const row = res.rows[0];
  if (!row) return { found: false, superuser: false, bypassrls: false };
  return {
    found: true,
    superuser: row.rolsuper === true,
    bypassrls: row.rolbypassrls === true,
  };
}

/**
 * Human-readable refusal for a role that bypasses RLS, shared by the startup
 * check and the production-readiness gate so both say the same thing.
 */
export function rlsRoleErrorMessage(flags: RlsRoleFlags): string {
  if (!flags.found) {
    return (
      "Tenant RLS is required (TENANT_RLS_REQUIRED=true) but the current " +
      "database role could not be resolved in pg_roles; refusing to start " +
      "with unverifiable RLS posture."
    );
  }
  const what = flags.superuser ? "a superuser" : "a BYPASSRLS role";
  return (
    `Tenant RLS is required (TENANT_RLS_REQUIRED=true) but the Search ` +
    `database role is ${what}, which bypasses every row level security ` +
    `policy (ADR 0061). Connect with a dedicated, least-privilege role ` +
    `(the one created by rls-setup), or set TENANT_RLS_REQUIRED=false ` +
    `deliberately for a single-tenant deployment.`
  );
}
