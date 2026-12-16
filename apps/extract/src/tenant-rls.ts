// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * tenant-rls.ts
 *
 * Row level security for Extract (ADR 0061). This is the Extract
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
 *    denormalised column was rejected in the ADR 0061 survey: the FK cannot drift,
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
 * Name of the role-bound maintenance policy (ADR 0061, operator-role
 * separation). Created only when a separate operator role is configured
 * (`EXTRACT_DATABASE_OPERATOR_URL`); it admits that role — and only that
 * role — to every row.
 */
export const EXTRACT_RLS_OPERATOR_POLICY_NAME = "atf_operator_access";

/** Identifier shape accepted for a role name interpolated into policy DDL. */
const SAFE_POLICY_ROLE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/**
 * The session tenant, as a scalar sub-select: the planner evaluates it once
 * per statement (InitPlan) instead of once per row.
 */
const SESSION_TENANT = "(SELECT current_setting('app.current_tenant', true))";

/**
 * Legacy operator arm: any session that sets the GUC passes — including the
 * application role itself. Created only without a separate operator role.
 */
const LEGACY_OPERATOR_ARM =
  "(SELECT current_setting('app.operator_scope', true)) = 'on'";

/**
 * Role of the separate operator connection, or `null` in the legacy
 * single-role mode. Set once at startup (and by the migration CLI) from the
 * `current_user` of the operator connection, before any DDL runs.
 */
let tenantRlsOperatorRole: string | null = null;

/** Switch to operator-role separation (`role`) or the legacy GUC mode (`null`). */
export function setTenantRlsOperatorRole(role: string | null): void {
  if (role !== null && !SAFE_POLICY_ROLE.test(role)) {
    throw new Error(
      `Refusing operator role "${role}" for row level security policies: ` +
        "only plain identifiers ([A-Za-z_][A-Za-z0-9_]*) are accepted",
    );
  }
  tenantRlsOperatorRole = role;
}

export function getTenantRlsOperatorRole(): string | null {
  return tenantRlsOperatorRole;
}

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
function directPredicate(column: string, legacy: boolean): string {
  return legacy
    ? `(${column} = ${SESSION_TENANT} OR ${LEGACY_OPERATOR_ARM})`
    : `(${column} = ${SESSION_TENANT})`;
}

/**
 * The predicate a JOIN policy enforces: the row is visible when its owning job
 * is visible under the same tenant/operator rule. Because the FK is total, a
 * child row is reachable exactly when its parent job is.
 */
function joinPredicate(table: string, legacy: boolean): string {
  const owner = legacy
    ? `(j.created_by_tenant = ${SESSION_TENANT} OR ${LEGACY_OPERATOR_ARM})`
    : `j.created_by_tenant = ${SESSION_TENANT}`;
  return `(
        EXISTS (
          SELECT 1 FROM ${JOBS} j
           WHERE j.id = ${table}.job_id
             AND ${owner}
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
  operatorRole: string | null = tenantRlsOperatorRole,
): string[] {
  // With an operator role the tenant policy has no operator arm at all and a
  // second permissive policy admits only that role; without one the legacy
  // GUC arm is kept so existing deployments keep working unchanged.
  const legacy = operatorRole === null;
  if (!legacy && !SAFE_POLICY_ROLE.test(operatorRole)) {
    throw new Error(
      `Refusing operator role "${operatorRole}" for row level security policies`,
    );
  }
  const predicate =
    "column" in shape
      ? directPredicate(shape.column, legacy)
      : joinPredicate(table, legacy);
  const statements = [
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
    `DROP POLICY IF EXISTS ${EXTRACT_RLS_POLICY_NAME} ON ${table}`,
    `DROP POLICY IF EXISTS ${EXTRACT_RLS_OPERATOR_POLICY_NAME} ON ${table}`,
    `CREATE POLICY ${EXTRACT_RLS_POLICY_NAME} ON ${table}
      USING ${predicate}
      WITH CHECK ${predicate}`,
  ];
  if (!legacy) {
    statements.push(
      `CREATE POLICY ${EXTRACT_RLS_OPERATOR_POLICY_NAME} ON ${table}
      TO "${operatorRole}"
      USING (true)
      WITH CHECK (true)`,
    );
  }
  return statements;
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
  assertOperatorConnection(client, opts.operator === true);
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
  assertOperatorConnection(client, true);
  await client.query(`SELECT set_config('app.operator_scope', 'on', true)`);
}

// ─── Operator connections (ADR 0061, operator-role separation) ───────────────

/**
 * Application pool → operator pool, and the clients the operator pools hand
 * out. Same mechanism as Search (`apps/search/src/tenant-rls.ts`): the store
 * asks {@link operatorPoolFor} for the pool of a maintenance path, and an
 * operator scope on any other connection is refused once separation is
 * active — the policies would hide every row from the application role, so
 * a forgotten path must fail loudly, not turn a sweep into a no-op.
 */
const operatorPools = new WeakMap<object, object>();
const operatorClients = new WeakSet<object>();

/** Register `operatorPool` as the maintenance pool of `appPool` (or of itself). */
export function registerOperatorPool(
  appPool: object,
  operatorPool: { on(event: "connect", listener: (client: object) => void): unknown },
): void {
  operatorPool.on("connect", (client) => {
    operatorClients.add(client);
  });
  operatorPools.set(appPool, operatorPool);
  operatorPools.set(operatorPool, operatorPool);
}

/** The pool maintenance paths of `pool` must use (itself when unregistered). */
export function operatorPoolFor<P extends object>(pool: P): P {
  return (operatorPools.get(pool) as P | undefined) ?? pool;
}

/** True when `client` was opened by a registered operator pool. */
export function isOperatorClient(client: object): boolean {
  return operatorClients.has(client);
}

/** Thrown when an operator scope is asserted on an application connection. */
export class OperatorConnectionRequiredError extends Error {
  constructor() {
    super(
      "An operator-scope transaction ran on an application connection while " +
        "operator-role separation is active (EXTRACT_DATABASE_OPERATOR_URL, " +
        "ADR 0061). The policies hide every row from the application role, so " +
        "the statement would silently affect nothing; use the operator pool.",
    );
    this.name = "OperatorConnectionRequiredError";
  }
}

function assertOperatorConnection(client: object, operator: boolean): void {
  if (operator && tenantRlsOperatorRole !== null && !operatorClients.has(client)) {
    throw new OperatorConnectionRequiredError();
  }
}

/** Separation facts about the APPLICATION connection role (ADR 0061). */
export interface OperatorSeparationFlags {
  sameRole: boolean;
  memberOfOperator: boolean;
  /** Tables in the extract schema the application role owns. */
  ownedTables: string[];
  /** The application role owns the extract schema (and may drop its tables). */
  ownsSchema: boolean;
}

/**
 * Check that the application connection cannot reach the operator's rights:
 * not the operator role, not a member of it (membership allows `SET ROLE`),
 * owning neither the schema nor any table in it (an owner can switch row
 * level security off, a schema owner can drop the tables).
 */
export async function checkOperatorSeparation(
  client: TenantTxClient,
  operatorRole: string,
): Promise<OperatorSeparationFlags> {
  const res = (await client.query(
    `SELECT current_user = $1::name AS same_role,
            pg_has_role(current_user, $1::name, 'MEMBER') AS member_of,
            EXISTS (
              SELECT 1 FROM pg_namespace
               WHERE nspname = $2
                 AND nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
            ) AS owns_schema,
            COALESCE(
              (SELECT array_agg(c.relname::text ORDER BY c.relname)
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = $2
                  AND c.relkind IN ('r', 'p')
                  AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)),
              ARRAY[]::text[]) AS owned`,
    [operatorRole, EXTRACT_SCHEMA],
  )) as {
    rows: Array<{
      same_role: boolean;
      member_of: boolean;
      owns_schema: boolean;
      owned: string[] | null;
    }>;
  };
  const row = res.rows[0];
  return {
    sameRole: row?.same_role === true,
    memberOfOperator: row?.same_role !== true && row?.member_of === true,
    ownedTables: row?.owned ?? [],
    ownsSchema: row?.owns_schema === true,
  };
}

/** Human-readable refusal for a broken separation; `null` when effective. */
export function operatorSeparationErrorMessage(
  flags: OperatorSeparationFlags,
  operatorRole: string,
): string | null {
  const problems: string[] = [];
  if (flags.sameRole) {
    problems.push(
      `EXTRACT_DATABASE_URL and EXTRACT_DATABASE_OPERATOR_URL connect as the same role "${operatorRole}"`,
    );
  }
  if (flags.memberOfOperator) {
    problems.push(
      `the application role is a member of the operator role "${operatorRole}" (it could SET ROLE)`,
    );
  }
  if (flags.ownedTables.length > 0) {
    const shown = flags.ownedTables.slice(0, 5).join(", ");
    const more = flags.ownedTables.length > 5 ? ` and ${flags.ownedTables.length - 5} more` : "";
    problems.push(
      `the application role owns tables (${shown}${more}) and could disable their row level security`,
    );
  }
  if (flags.ownsSchema && !flags.sameRole) {
    problems.push(
      `the application role owns the ${EXTRACT_SCHEMA} schema and could drop the tables in it`,
    );
  }
  if (problems.length === 0) return null;
  return (
    "Operator-role separation is configured for Extract but not effective: " +
    `${problems.join("; ")}. Connect EXTRACT_DATABASE_URL as a role without ownership ` +
    `or membership (see docs/UPGRADE.md, "Operator-role separation for row level security").`
  );
}

/** One table whose policies do not match the configured mode. */
export interface RlsPolicyDrift {
  table: string;
  reason: string;
}

/** Every protected table, schema-qualified. */
export function extractRlsTables(): string[] {
  return [...Object.keys(EXTRACT_RLS_DIRECT_TABLES), ...EXTRACT_RLS_JOIN_TABLES];
}

/**
 * Compare the policies of the existing protected tables with the configured
 * mode, read-only. Legacy mode never drifts. In separated mode a table drifts
 * when it still carries the GUC arm, lacks the operator policy, or binds it to
 * another role.
 */
export async function findRlsPolicyDrift(
  client: TenantTxClient,
  operatorRole: string | null = tenantRlsOperatorRole,
): Promise<RlsPolicyDrift[]> {
  if (operatorRole === null) return [];
  const names = extractRlsTables().map((t) => t.slice(EXTRACT_SCHEMA.length + 1));
  const res = (await client.query(
    `SELECT t.name AS table,
            p.qual AS tenant_qual,
            o.roles::text[] AS operator_roles
       FROM unnest($1::text[]) AS t(name)
       JOIN pg_class c ON c.relname = t.name AND c.relkind IN ('r', 'p')
       JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = $2
       LEFT JOIN pg_policies p
         ON p.schemaname = $2 AND p.tablename = t.name AND p.policyname = $3
       LEFT JOIN pg_policies o
         ON o.schemaname = $2 AND o.tablename = t.name AND o.policyname = $4`,
    [names, EXTRACT_SCHEMA, EXTRACT_RLS_POLICY_NAME, EXTRACT_RLS_OPERATOR_POLICY_NAME],
  )) as {
    rows: Array<{ table: string; tenant_qual: string | null; operator_roles: string[] | null }>;
  };
  const drift: RlsPolicyDrift[] = [];
  for (const row of res.rows) {
    const table = `${EXTRACT_SCHEMA}.${row.table}`;
    if (row.tenant_qual === null) {
      drift.push({ table, reason: `policy ${EXTRACT_RLS_POLICY_NAME} missing` });
    } else if (row.tenant_qual.includes("app.operator_scope")) {
      drift.push({ table, reason: "legacy operator GUC arm present" });
    } else if (row.operator_roles === null) {
      drift.push({ table, reason: `policy ${EXTRACT_RLS_OPERATOR_POLICY_NAME} missing` });
    } else if (row.operator_roles.length !== 1 || row.operator_roles[0] !== operatorRole) {
      drift.push({
        table,
        reason: `policy ${EXTRACT_RLS_OPERATOR_POLICY_NAME} bound to ${row.operator_roles.join(",")}`,
      });
    }
  }
  return drift;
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
