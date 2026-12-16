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
 * Name of the role-bound maintenance policy (ADR 0061, operator-role
 * separation). It exists only when a separate operator role is configured
 * (`POSTGRES_OPERATOR_URL`) and admits that role — and only that role — to
 * every row.
 */
export const RLS_OPERATOR_POLICY_NAME = "atf_operator_access";

/** Identifier shape accepted for a role name interpolated into policy DDL. */
const SAFE_POLICY_ROLE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

/**
 * The tenant predicate. `current_setting` sits in a scalar sub-select so the
 * planner evaluates it once per statement as an InitPlan instead of once per
 * row, and the policy compares `tenant_id` with a constant — which keeps the
 * `tenant_id` indexes usable under RLS.
 */
const TENANT_PREDICATE =
  "tenant_id = (SELECT current_setting('app.current_tenant', true))";

/**
 * Legacy operator arm: any session that sets the GUC passes. The application
 * role can set it itself, so this arm protects against a forgotten tenant
 * predicate but not against SQL injection or a compromised connection. It is
 * created only when no separate operator role is configured.
 */
const LEGACY_OPERATOR_PREDICATE =
  "(SELECT current_setting('app.operator_scope', true)) = 'on'";

/**
 * Role of the separate operator connection, or `null` in the legacy
 * single-role mode. Set once at startup (and by the migration CLI) from the
 * `current_user` of the `POSTGRES_OPERATOR_URL` connection, before any DDL
 * runs — the same process-wide pattern as {@link setTenantRlsEnabled}.
 */
let tenantRlsOperatorRole: string | null = null;

/**
 * Switch the process to operator-role separation (`role`) or back to the
 * legacy GUC mode (`null`). The role name is validated here because every
 * policy statement interpolates it.
 */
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
 * The statements that (re-)create the isolation policies on one table, as
 * data so every DDL path — `enableTenantRls` (PoolClient), the lazy
 * VisualStore ensure and the invocation-ledger initialize (both behind their
 * own scope-carrying SQL runner) — applies the exact same definition.
 *
 * `FORCE ROW LEVEL SECURITY` is mandatory: Search owns its tables and an
 * owner ignores any policy without it. `DROP POLICY IF EXISTS` + `CREATE`
 * keeps the definition current across upgrades (idempotent).
 *
 * With an operator role the policies are role-bound: the tenant policy has
 * no operator arm at all, and a second permissive policy admits only the
 * operator role. The application role can then not widen its own access by
 * setting a GUC — it would need the operator credentials. Without one, the
 * legacy single policy with the GUC arm is kept so existing deployments keep
 * working unchanged.
 *
 * The caller must pass a trusted table name (a `vs_*` constant or a
 * validated `vc_*` collection table) — it is interpolated, because
 * PostgreSQL has no parameter place for identifiers.
 */
export function tenantRlsStatements(
  table: string,
  operatorRole: string | null = tenantRlsOperatorRole,
): string[] {
  const head = [
    `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY`,
    `DROP POLICY IF EXISTS ${RLS_POLICY_NAME} ON "${table}"`,
    `DROP POLICY IF EXISTS ${RLS_OPERATOR_POLICY_NAME} ON "${table}"`,
  ];
  if (operatorRole === null) {
    return [
      ...head,
      `CREATE POLICY ${RLS_POLICY_NAME} ON "${table}"
      USING (${TENANT_PREDICATE} OR ${LEGACY_OPERATOR_PREDICATE})
      WITH CHECK (${TENANT_PREDICATE} OR ${LEGACY_OPERATOR_PREDICATE})`,
    ];
  }
  if (!SAFE_POLICY_ROLE.test(operatorRole)) {
    throw new Error(
      `Refusing operator role "${operatorRole}" for row level security policies`,
    );
  }
  return [
    ...head,
    `CREATE POLICY ${RLS_POLICY_NAME} ON "${table}"
      USING (${TENANT_PREDICATE})
      WITH CHECK (${TENANT_PREDICATE})`,
    `CREATE POLICY ${RLS_OPERATOR_POLICY_NAME} ON "${table}"
      TO "${operatorRole}"
      USING (true)
      WITH CHECK (true)`,
  ];
}

// ---------------------------------------------------------------------------
// Operator connections (ADR 0061, operator-role separation)
// ---------------------------------------------------------------------------

/** Minimal pool surface: a pg `Pool` satisfies it. */
export interface OperatorCapablePool<C extends TenantTxClient & { release(): void }> {
  connect(): Promise<C>;
}

/**
 * Application pool → operator pool. A registry instead of an extra parameter
 * on every store: the stores keep receiving their application pool, and each
 * maintenance path asks {@link operatorPoolFor} for the connection it needs.
 * Unregistered pools (legacy mode, tests) map to themselves.
 */
const operatorPools = new WeakMap<object, object>();

/**
 * Clients handed out by a registered operator pool. In separated mode an
 * operator transaction on any other client is refused (see
 * {@link runInTenantTransaction}): the policy would silently hide every row
 * from the application role, so a forgotten call site must fail loudly, not
 * turn a retention sweep or a migration into a no-op.
 */
const operatorClients = new WeakSet<object>();

/**
 * Register `operatorPool` as the maintenance pool of `appPool`. Every client
 * the operator pool opens is marked, so {@link runInTenantTransaction} can
 * tell operator connections apart. Registering a pool as its own operator
 * pool is how the operator pool itself is marked.
 */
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

/** Thrown when an operator transaction is attempted on an application connection. */
export class OperatorConnectionRequiredError extends Error {
  constructor() {
    super(
      "An operator-scope transaction ran on an application connection while " +
        "operator-role separation is active (POSTGRES_OPERATOR_URL, ADR 0061). " +
        "The policies hide every row from the application role, so the " +
        "statement would silently affect nothing; use the operator pool " +
        "(withOperatorTransaction / operatorPoolFor).",
    );
    this.name = "OperatorConnectionRequiredError";
  }
}

/**
 * Borrow a connection from the operator pool of `pool` and run `operation`
 * in one operator-scope transaction (ADR 0061). In legacy mode the operator
 * pool is `pool` itself and the GUC arm admits the transaction, exactly as
 * before.
 */
export async function withOperatorTransaction<
  T,
  C extends TenantTxClient & { release(): void },
>(
  pool: OperatorCapablePool<C>,
  operation: (client: C) => Promise<T>,
  opts: { statementTimeoutMs?: number; tenantId?: string } = {},
): Promise<T> {
  const client = await operatorPoolFor(pool).connect();
  try {
    return await runInTenantTransaction(
      client,
      { ...opts, operator: true },
      operation,
    );
  } finally {
    client.release();
  }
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
  assertOperatorConnection(client, opts.operator === true);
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
  assertOperatorConnection(client, true);
  await client.query(`SELECT set_config('app.operator_scope', 'on', true)`);
}

/**
 * Refuse an operator transaction on an application connection once
 * operator-role separation is active (see {@link OperatorConnectionRequiredError}).
 * In legacy mode every connection may assert the operator scope via the GUC.
 */
function assertOperatorConnection(client: object, operator: boolean): void {
  if (operator && tenantRlsOperatorRole !== null && !operatorClients.has(client)) {
    throw new OperatorConnectionRequiredError();
  }
}

/** Separation facts about the APPLICATION connection role (ADR 0061). */
export interface OperatorSeparationFlags {
  /** The application role is the operator role itself. */
  sameRole: boolean;
  /** The application role can SET ROLE to (or inherits) the operator role. */
  memberOfOperator: boolean;
  /** Tables in `public` the application role owns (an owner can drop policies). */
  ownedTables: string[];
  /** The application role owns the `public` schema (and so may drop its tables). */
  ownsSchema?: boolean;
}

/**
 * Check that the application connection cannot reach the operator's rights:
 * it must not be the operator role, must not be a member of it (membership
 * allows `SET ROLE`), and must not own tables (an owner can `ALTER TABLE …
 * NO FORCE ROW LEVEL SECURITY` or drop the policy). Run on an application
 * connection.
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
               WHERE nspname = 'public'
                 AND nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
            ) AS owns_schema,
            COALESCE(
              (SELECT array_agg(c.relname::text ORDER BY c.relname)
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public'
                  AND c.relkind IN ('r', 'p')
                  AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)),
              ARRAY[]::text[]) AS owned`,
    [operatorRole],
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
    // pg_has_role is true for the role itself; report membership separately.
    memberOfOperator: row?.same_role !== true && row?.member_of === true,
    ownedTables: row?.owned ?? [],
    ownsSchema: row?.owns_schema === true,
  };
}

/** Human-readable refusal for a broken separation, shared by startup and the gate. */
export function operatorSeparationErrorMessage(
  flags: OperatorSeparationFlags,
  operatorRole: string,
  service = "Search",
): string | null {
  const problems: string[] = [];
  if (flags.sameRole) {
    problems.push(
      `POSTGRES_URL and POSTGRES_OPERATOR_URL connect as the same role "${operatorRole}"`,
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
  if (flags.ownsSchema === true && !flags.sameRole) {
    problems.push(
      "the application role owns the schema and could drop the tables in it",
    );
  }
  if (problems.length === 0) return null;
  return (
    `Operator-role separation is configured for ${service} but not effective: ` +
    `${problems.join("; ")}. Connect POSTGRES_URL as a role without ownership ` +
    `or membership (see docs/UPGRADE.md, "Operator-role separation for row level security").`
  );
}

/** One table whose policies do not match the configured mode. */
export interface RlsPolicyDrift {
  table: string;
  reason: string;
}

/**
 * Compare the policies on `tables` with the configured mode, read-only.
 * In separated mode a table drifts when it still carries the legacy GUC arm,
 * lacks the operator policy, or binds it to another role. In legacy mode
 * nothing is reported: the legacy policy is a strict subset of the risk.
 */
export async function findRlsPolicyDrift(
  client: TenantTxClient,
  tables: readonly string[],
  operatorRole: string | null = tenantRlsOperatorRole,
): Promise<RlsPolicyDrift[]> {
  if (operatorRole === null || tables.length === 0) return [];
  const res = (await client.query(
    `SELECT t.name AS table,
            p.qual AS tenant_qual,
            o.roles::text[] AS operator_roles
       FROM unnest($1::text[]) AS t(name)
       JOIN pg_class c ON c.relname = t.name AND c.relkind IN ('r', 'p')
       JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       LEFT JOIN pg_policies p
         ON p.schemaname = 'public' AND p.tablename = t.name AND p.policyname = $2
       LEFT JOIN pg_policies o
         ON o.schemaname = 'public' AND o.tablename = t.name AND o.policyname = $3`,
    [[...tables], RLS_POLICY_NAME, RLS_OPERATOR_POLICY_NAME],
  )) as {
    rows: Array<{ table: string; tenant_qual: string | null; operator_roles: string[] | null }>;
  };
  const drift: RlsPolicyDrift[] = [];
  for (const row of res.rows) {
    if (row.tenant_qual === null) {
      drift.push({ table: row.table, reason: `policy ${RLS_POLICY_NAME} missing` });
    } else if (row.tenant_qual.includes("app.operator_scope")) {
      drift.push({ table: row.table, reason: "legacy operator GUC arm present" });
    } else if (row.operator_roles === null) {
      drift.push({ table: row.table, reason: `policy ${RLS_OPERATOR_POLICY_NAME} missing` });
    } else if (row.operator_roles.length !== 1 || row.operator_roles[0] !== operatorRole) {
      drift.push({
        table: row.table,
        reason: `policy ${RLS_OPERATOR_POLICY_NAME} bound to ${row.operator_roles.join(",")}`,
      });
    }
  }
  return drift;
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
    `Tenant RLS is required (TENANT_RLS_REQUIRED=true) but the Search ` +
    `database role is ${what}, which bypasses every row level security ` +
    `policy (ADR 0061). Connect with a dedicated, least-privilege role ` +
    `(the one created by rls-setup), or set TENANT_RLS_REQUIRED=false ` +
    `deliberately for a single-tenant deployment.`
  );
}
