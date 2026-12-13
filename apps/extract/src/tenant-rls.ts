// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * tenant-rls.ts
 *
 * Row level security for Extract (ADR 0061, WS-03). This is the Extract
 * counterpart of `apps/search/src/tenant-rls.ts`; the GUC names, the policy
 * name and the fail-closed rules are deliberately identical so one operator
 * mental model covers both services.
 *
 * Extract owns its schema (`extract`), so its connection role owns the tables
 * — and a PostgreSQL owner reads and writes regardless of any policy unless
 * `FORCE ROW LEVEL SECURITY` is set. Every policy here is therefore created
 * with FORCE, and maintenance paths (migrations, the retention sweep, erasure)
 * run under an explicit operator context (`app.operator_scope`) instead of
 * relying on owner exemption.
 *
 * Two policy shapes exist because Extract's tenant attribution is not uniform:
 *
 *  - a DIRECT policy on a table that carries its own tenant column
 *    (`jobs.created_by_tenant`, `vision_daily_usage.tenant_id`,
 *    `uploads.created_by_tenant`, `erasure_ledger.tenant_id`);
 *  - a JOIN policy on a child table that has no tenant column of its own but a
 *    total, cascading `job_id` foreign key to `jobs` (the `*_stages`,
 *    `docpass_state` and `*_outbox` tables). The child inherits its tenant from
 *    the owning job through `EXISTS (SELECT 1 FROM extract.jobs …)`. A
 *    denormalised column was rejected in the WS-03 survey: the FK cannot drift,
 *    needs no backfill, and cannot be left behind by a future insert path.
 *
 * The process-wide flag mirrors the Search precedent and the `setDocumentAclDefault`
 * pattern: the DDL helpers run in places without a Config object, so the startup
 * wiring sets the flag once before any table is created or queried.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { EXTRACT_SCHEMA } from "./persistence/schema-name.js";

const JOBS = `${EXTRACT_SCHEMA}.jobs`;

/** Name of the isolation policy created on every tenant-scoped extract table. */
export const EXTRACT_RLS_POLICY_NAME = "atf_tenant_isolation";

/**
 * The tenant column each protected table is keyed on, for the DIRECT policy
 * shape. `jobs` uses `created_by_tenant` (the ownership column written from the
 * verified principal), not a `tenant_id` column — the policy references the
 * column that actually exists rather than renaming it under existing queries.
 */
export const EXTRACT_RLS_DIRECT_TABLES: Readonly<Record<string, string>> = {
  [`${EXTRACT_SCHEMA}.jobs`]: "created_by_tenant",
  [`${EXTRACT_SCHEMA}.vision_daily_usage`]: "tenant_id",
  [`${EXTRACT_SCHEMA}.uploads`]: "created_by_tenant",
  [`${EXTRACT_SCHEMA}.erasure_ledger`]: "tenant_id",
};

/**
 * The child tables that inherit their tenant from the owning job through the
 * `job_id` foreign key. Every one of these has `job_id NOT NULL REFERENCES
 * extract.jobs(id) ON DELETE CASCADE`, so the join is total and the policy
 * cannot be orphaned.
 */
export const EXTRACT_RLS_JOIN_TABLES: readonly string[] = [
  `${EXTRACT_SCHEMA}.page_stages`,
  `${EXTRACT_SCHEMA}.figure_stages`,
  `${EXTRACT_SCHEMA}.tile_stages`,
  `${EXTRACT_SCHEMA}.docpass_state`,
  `${EXTRACT_SCHEMA}.emit_outbox`,
  `${EXTRACT_SCHEMA}.asset_outbox`,
];

/**
 * The predicate a DIRECT policy enforces: the row's tenant column must equal
 * the session tenant, or the session must carry the operator scope.
 *
 * `current_setting(..., true)` returns NULL (never an error) when the GUC is
 * unset, so a session with no tenant and no operator scope matches no row —
 * fail closed. The GUC values are set parameter-bound by `setTenantGucs`, never
 * interpolated.
 */
function directPredicate(column: string): string {
  return `(
        ${column} = current_setting('app.current_tenant', true)
        OR current_setting('app.operator_scope', true) = 'on'
      )`;
}

/**
 * The predicate a JOIN policy enforces: the row is visible when its owning job
 * is visible under the same tenant/operator rule. Because the FK is total, a
 * child row is reachable exactly when its parent job is.
 */
function joinPredicate(table: string): string {
  return `(
        EXISTS (
          SELECT 1 FROM ${JOBS} j
           WHERE j.id = ${table}.job_id
             AND (
               j.created_by_tenant = current_setting('app.current_tenant', true)
               OR current_setting('app.operator_scope', true) = 'on'
             )
        )
      )`;
}

/**
 * The four statements that (re-)create the isolation policy on one table, as
 * data so every DDL path applies the exact same definition. `FORCE ROW LEVEL
 * SECURITY` is mandatory (Extract owns its tables); `DROP POLICY IF EXISTS` +
 * `CREATE` keeps the definition current across upgrades (idempotent).
 *
 * The caller must pass a trusted, schema-qualified table name (a constant from
 * this module) — it is interpolated because PostgreSQL has no parameter place
 * for identifiers. The GUC values are never interpolated here.
 */
export function extractTenantRlsStatements(
  table: string,
  shape: { column: string } | { join: true },
): string[] {
  const predicate =
    "column" in shape ? directPredicate(shape.column) : joinPredicate(table);
  return [
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
    `DROP POLICY IF EXISTS ${EXTRACT_RLS_POLICY_NAME} ON ${table}`,
    `CREATE POLICY ${EXTRACT_RLS_POLICY_NAME} ON ${table}
      USING ${predicate}
      WITH CHECK ${predicate}`,
  ];
}

/** Statements for every DIRECT-policy table, given the table exists. */
export function extractDirectRlsStatements(table: string): string[] {
  const column = EXTRACT_RLS_DIRECT_TABLES[table];
  if (column === undefined) {
    throw new Error(
      `extractTenantRls: ${table} has no direct tenant column mapping`,
    );
  }
  return extractTenantRlsStatements(table, { column });
}

/** Statements for every JOIN-policy child table. */
export function extractJoinRlsStatements(table: string): string[] {
  if (!EXTRACT_RLS_JOIN_TABLES.includes(table)) {
    throw new Error(
      `extractTenantRls: ${table} is not a declared join-policy table`,
    );
  }
  return extractTenantRlsStatements(table, { join: true });
}

let tenantRlsEnabled = true;

/**
 * Set the process-wide RLS flag from the parsed config at startup. Defaults to
 * `true` so a process that forgets the wiring still behaves like the hardened
 * default rather than silently skipping policies.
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
 * `set_config(..., true)` is used instead of `SET LOCAL` so the value is always
 * parameter-bound — the tenant id is caller data and must never be interpolated
 * into SQL. Both GUCs are set explicitly on every transaction (never left over
 * from a previous one): transaction-local values vanish at COMMIT/ROLLBACK,
 * which is what makes pooled connections safe.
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
 * with `SET LOCAL` so it never leaks to the next borrower of a pooled
 * connection. On any error the transaction is rolled back and the ORIGINAL
 * error is rethrown — a failing ROLLBACK is swallowed rather than masking it.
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
 * Maintenance paths — migrations, the retention sweep, erasure — legitimately
 * span tenants. They must NOT rely on owner exemption (FORCE removes it); they
 * set this GUC instead, so the policy's operator arm admits them and the audit
 * trail (which code path ran as operator) stays greppable. Transaction-local:
 * it vanishes at COMMIT/ROLLBACK and can never leak through a pooled connection
 * into a tenant request.
 */
export async function setOperatorScope(client: TenantTxClient): Promise<void> {
  await client.query(`SELECT set_config('app.operator_scope', 'on', true)`);
}

// ─── Ambient database scope ──────────────────────────────────────────────────

/**
 * The tenant/operator scope the current async context's database writes run
 * under. Mirrors the ambient-principal mechanism in `request-principal.ts`: the
 * store's `withClient` reads this to decide which GUCs to set, so no call site
 * threads a scope through ~83 methods.
 *
 * Two shapes, mutually exclusive by construction:
 *  - `{ tenantId }` — a request-scoped read/write, visible only to that tenant;
 *  - `{ operator: true }` — a maintenance path (worker, migration, sweep,
 *    erasure) that legitimately spans tenants.
 *
 * Absent scope means "no scope established". The store treats that as an error
 * for any table access (fail closed) rather than defaulting to unrestricted —
 * "no principal" must never silently mean "see everything".
 */
export type DbScope =
  | { tenantId: string; operator?: false }
  | { operator: true; tenantId?: undefined };

const dbScopeStorage = new AsyncLocalStorage<DbScope>();

/** Run `fn` with `scope` visible to {@link getDbScope}. */
export function runWithDbScope<T>(scope: DbScope, fn: () => T): T {
  return dbScopeStorage.run(scope, fn);
}

/** The in-flight database scope, when one was established. */
export function getDbScope(): DbScope | undefined {
  return dbScopeStorage.getStore();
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
 * `TENANT_RLS_REQUIRED` is on. An unresolvable role counts as not-found and must
 * be treated as a failure by callers that require RLS — fail closed.
 */
export async function checkConnectionRlsRole(
  client: TenantTxClient,
): Promise<RlsRoleFlags> {
  const res = (await client.query(
    `SELECT r.rolsuper, r.rolbypassrls
       FROM pg_roles r
      WHERE r.rolname = current_user`,
  )) as { rows: Array<{ rolsuper: boolean; rolbypassrls: boolean }> };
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
    `Tenant RLS is required (TENANT_RLS_REQUIRED=true) but the Extract ` +
    `database role is ${what}, which bypasses every row level security ` +
    `policy (ADR 0061). Connect with a dedicated, least-privilege role, ` +
    `or set TENANT_RLS_REQUIRED=false deliberately for a single-tenant ` +
    `deployment.`
  );
}
