// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * RLS onboarding helper (`src/rls-onboarding.ts`) — ADR 0061.
 *
 * Search counterpart of the Runtime's `src/db/rls-onboarding.ts`: turns the
 * row level security rollout into a guided, scriptable action instead of a
 * documentation page an operator can miss.
 *
 *   bun run rls:status          — READ-ONLY report, never modifies anything
 *   bun run rls:setup           — dry run: prints the plan, changes nothing
 *   bun run rls:setup --confirm — applies the policy DDL (idempotent)
 *
 * Differences from the Runtime onboarding, both deliberate:
 *
 *   - The policy DDL is NOT redefined here. Search owns its tables (its own
 *     migrations create them), so FORCE ROW LEVEL SECURITY is mandatory and
 *     every DDL path shares `tenantRlsStatements()` from `tenant-rls.ts` —
 *     the single source of truth used by the migration track and the
 *     table-creation paths. A second definition here could drift.
 *   - Tenant tables are created lazily (visual store, invocation ledger,
 *     stats, revisions). A global table that does not exist yet is NOT a
 *     gap: its ensure path applies the policy at creation time.
 *     `fullyEnforced` therefore means "every tenant table that EXISTS is
 *     enabled, forced and carries the policy"; absent tables are reported
 *     separately in `missingTables`.
 *   - The least-privilege application role is created only on request
 *     (`createAppRole`), because the Search connection role usually already
 *     exists — it ran the migrations and owns the tables. Deployments
 *     currently connecting as superuser need it: with TENANT_RLS_REQUIRED
 *     (the default) the startup check refuses a bypassing role, and
 *     `rlsRoleErrorMessage()` points at the role this setup creates.
 *
 * The status call needs a SINGLE connection (a `PoolClient`), not a `Pool`:
 * the best-effort tenant count runs inside one transaction with the operator
 * GUC set (with FORCE RLS even the owner sees zero rows otherwise), and a
 * Pool would spread BEGIN/SELECT/COMMIT across different connections.
 *
 * No `any` at module boundaries.
 */

import {
  checkConnectionRlsRole,
  findRlsPolicyDrift,
  getTenantRlsOperatorRole,
  type RlsPolicyDrift,
  RLS_GLOBAL_TENANT_TABLES,
  RLS_POLICY_NAME,
  setOperatorScope,
  tenantRlsStatements,
  type RlsRoleFlags,
} from "./tenant-rls.js";

/** Minimal single-connection query surface (a pg `PoolClient` satisfies it). */
export interface RlsQueryClient {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[] }>;
}

/**
 * Default name of the least-privilege application role created by
 * `--create-app-role`. Validated against {@link SAFE_ROLE_NAME} before it is
 * interpolated into DDL (PostgreSQL has no parameter place for identifiers).
 */
export const DEFAULT_SEARCH_APP_ROLE = "atf_search_app";

/** Identifier shape accepted for table names coming from the registry. */
const SAFE_TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
/** Identifier shape accepted for a role name passed via the CLI. */
const SAFE_ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Logger surface used here — pino's object-first call style satisfies it. */
export interface RlsOnboardingLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface TableRlsStatus {
  table: string;
  /** `ENABLE ROW LEVEL SECURITY` is set. */
  enabled: boolean;
  /** `FORCE ROW LEVEL SECURITY` is set (closes the table-owner bypass). */
  forced: boolean;
  /** The `atf_tenant_isolation` policy exists on the table. */
  policyPresent: boolean;
}

export interface RlsOnboardingStatus {
  /** Per-table RLS state for every tenant table that exists. */
  tables: TableRlsStatus[];
  /**
   * Global tenant tables not created yet. Not a gap — lazy ensure paths
   * apply the policy at creation; listed so the operator sees the scope.
   */
  missingTables: string[];
  /**
   * True when every EXISTING tenant table is enabled, forced and carries the
   * isolation policy. Does NOT say anything about the connection role —
   * check {@link role} separately: a superuser/BYPASSRLS role makes every
   * policy decorative.
   */
  fullyEnforced: boolean;
  /** Privilege flags of the CURRENT connection role (ADR 0061 startup check). */
  role: RlsRoleFlags;
  /**
   * Operator role of the separated mode (`POSTGRES_OPERATOR_URL`), or `null`
   * in the legacy single-role mode where the operator scope is a GUC.
   */
  operatorRole: string | null;
  /** Tables whose policies do not match the separated mode yet. */
  policyDrift: RlsPolicyDrift[];
  /** True when the connection role would bypass every policy. */
  roleBypassesRls: boolean;
  /** Name of the least-privilege application role this module manages. */
  appRoleName: string;
  /** Whether that role already exists in `pg_roles`. */
  appRoleConfigured: boolean;
  /**
   * Best-effort multi-tenant signal: distinct `tenant_id` in `vs_revisions`
   * read under the operator scope (with FORCE RLS an owner without the GUC
   * would count zero). `undefined` when the table or the privilege to read
   * it is missing — never a false "single-tenant" all-clear.
   */
  multiTenantDetected: boolean | undefined;
  /** Row count backing {@link multiTenantDetected}, when determinable. */
  tenantCount: number | undefined;
}

/**
 * Every table that must carry the isolation policy: the global tenant tables
 * plus the registered collection tables (`vs_collection_config` is itself
 * tenant-neutral, so this read works without a tenant GUC). A missing
 * registry (fresh database) yields the global list only.
 */
export async function enumerateTenantTables(
  client: RlsQueryClient,
): Promise<string[]> {
  const names = new Set<string>(RLS_GLOBAL_TENANT_TABLES);
  try {
    const res = await client.query<{ collection_table: string }>(
      `SELECT collection_table
         FROM vs_collection_config
        ORDER BY collection_table`,
    );
    for (const row of res.rows) {
      if (typeof row.collection_table === "string" && row.collection_table !== "") {
        names.add(row.collection_table);
      }
    }
  } catch {
    // vs_collection_config does not exist yet (fresh database) — the global
    // tables are the whole scope then.
  }
  return [...names].sort();
}

interface RlsClassRow {
  relname: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
}

/** Existing candidates among `names`, as reported by `pg_class`. */
async function existingTables(
  client: RlsQueryClient,
  names: readonly string[],
): Promise<Map<string, RlsClassRow>> {
  if (names.length === 0) return new Map();
  const res = await client.query<RlsClassRow>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND c.relname = ANY($1)`,
    [[...names]],
  );
  return new Map(res.rows.map((r) => [r.relname, r]));
}

/** Best-effort distinct tenant count; never throws, `undefined` on any doubt. */
async function countTenantsBestEffort(
  client: RlsQueryClient,
): Promise<{ multiTenantDetected?: boolean; tenantCount?: number }> {
  try {
    await client.query(`BEGIN`);
    try {
      await setOperatorScope(client);
      const res = await client.query<{ count: number | string }>(
        `SELECT COUNT(DISTINCT tenant_id)::int AS count FROM vs_revisions`,
      );
      await client.query(`COMMIT`);
      const count = Number(res.rows[0]?.count ?? 0);
      if (!Number.isFinite(count)) return {};
      return { tenantCount: count, multiTenantDetected: count > 1 };
    } catch (err) {
      try {
        await client.query(`ROLLBACK`);
      } catch {
        // Connection broken — the outer catch reports "unknown" anyway.
      }
      throw err;
    }
  } catch {
    return {};
  }
}

/**
 * Reads the current RLS enforcement state without making any changes.
 * Safe to call at any time (including in production) — pure read.
 */
export async function checkRlsOnboarding(
  client: RlsQueryClient,
  opts: { appRoleName?: string } = {},
): Promise<RlsOnboardingStatus> {
  const appRoleName = opts.appRoleName ?? DEFAULT_SEARCH_APP_ROLE;
  const candidates = await enumerateTenantTables(client);

  const classRows = await existingTables(client, candidates);
  const policyRes = await client.query<{ tablename: string }>(
    `SELECT tablename
       FROM pg_policies
      WHERE schemaname = 'public' AND policyname = $1`,
    [RLS_POLICY_NAME],
  );
  const policyTables = new Set(policyRes.rows.map((r) => r.tablename));

  const tables: TableRlsStatus[] = [];
  const missingTables: string[] = [];
  for (const table of candidates) {
    const row = classRows.get(table);
    if (row === undefined) {
      missingTables.push(table);
      continue;
    }
    tables.push({
      table,
      enabled: row.relrowsecurity === true,
      forced: row.relforcerowsecurity === true,
      policyPresent: policyTables.has(table),
    });
  }
  const operatorRole = getTenantRlsOperatorRole();
  const policyDrift = await findRlsPolicyDrift(
    client,
    tables.map((t) => t.table),
    operatorRole,
  );
  const fullyEnforced =
    policyDrift.length === 0 &&
    tables.every((t) => t.enabled && t.forced && t.policyPresent);

  const role = await checkConnectionRlsRole(client);
  const roleBypassesRls =
    !role.found || role.superuser === true || role.bypassrls === true;

  const appRoleRes = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_roles WHERE rolname = $1
     ) AS exists`,
    [appRoleName],
  );

  const tenants = await countTenantsBestEffort(client);

  return {
    tables,
    missingTables,
    fullyEnforced,
    role,
    operatorRole,
    policyDrift,
    roleBypassesRls,
    appRoleName,
    appRoleConfigured: appRoleRes.rows[0]?.exists === true,
    multiTenantDetected: tenants.multiTenantDetected,
    tenantCount: tenants.tenantCount,
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

export interface ApplyRlsOnboardingOptions {
  /**
   * Required explicit confirmation — `applyRlsOnboarding` refuses to run any
   * DDL when this is not `true`. Forces every caller (CLI or otherwise) to
   * make the "yes, modify the schema" decision an explicit, visible step.
   */
  confirm: true;
  /**
   * Also create the least-privilege application role
   * ({@link DEFAULT_SEARCH_APP_ROLE} unless `appRoleName` overrides) with
   * grants on the current schema. Opt-in: the Search connection role usually
   * already exists; superuser deployments need this to get off the bypassing
   * role before the startup check refuses them.
   */
  createAppRole?: boolean;
  /** Role name for `createAppRole`. Must match {@link SAFE_ROLE_NAME}. */
  appRoleName?: string;
  logger?: RlsOnboardingLogger;
}

export interface ApplyRlsOnboardingResult {
  /** Statements executed, in order (for an audit trail / dry-run echo). */
  statementsApplied: number;
  /** Post-apply verification status — should have `fullyEnforced: true`. */
  status: RlsOnboardingStatus;
}

/**
 * The role DDL emitted for `createAppRole`. Idempotent (`IF NOT EXISTS`);
 * `ALTER DEFAULT PRIVILEGES` without `FOR ROLE` covers objects the executing
 * owner creates from now on, which is exactly the Search migration path.
 * `role` MUST already have passed {@link SAFE_ROLE_NAME}.
 */
export function appRoleStatements(role: string): string[] {
  return [
    `DO $$
     BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
         CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
       END IF;
     END
     $$`,
    `GRANT USAGE ON SCHEMA public TO ${role}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public
       GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
  ];
}

/**
 * Applies the RLS onboarding DDL — the four `tenantRlsStatements()` per
 * EXISTING tenant table (global + registered collections), optionally plus
 * the least-privilege application role — then re-verifies via
 * {@link checkRlsOnboarding}.
 *
 * Idempotent: `ENABLE`/`FORCE` are re-settling and the policy is
 * `DROP ... IF EXISTS` + `CREATE`, so re-running after an upgrade is a no-op
 * by content. Tables that do not exist yet are skipped on purpose — their
 * lazy ensure paths apply the policy at creation.
 *
 * This function does NOT change `POSTGRES_URL` — after `createAppRole` the
 * operator must still point the service at the new role and set its password
 * out of band (this script never sees or sets a credential).
 */
export async function applyRlsOnboarding(
  client: RlsQueryClient,
  opts: ApplyRlsOnboardingOptions,
): Promise<ApplyRlsOnboardingResult> {
  if (opts.confirm !== true) {
    throw new Error(
      "applyRlsOnboarding requires explicit confirm: true — refusing to modify the schema.",
    );
  }

  const candidates = await enumerateTenantTables(client);
  const classRows = await existingTables(client, candidates);

  let applied = 0;
  for (const table of candidates) {
    if (!classRows.has(table)) continue; // lazy table — ensure path covers it
    if (!SAFE_TABLE_NAME.test(table)) {
      // Registry rows are operator data, but DDL interpolates the name —
      // fail closed on anything that is not a plain identifier.
      throw new Error(
        `applyRlsOnboarding: refusing to emit DDL for unexpected table name "${table}"`,
      );
    }
    for (const stmt of tenantRlsStatements(table)) {
      await client.query(stmt);
      applied++;
    }
    opts.logger?.info({ table }, "RLS onboarding: tenant isolation policy applied");
  }

  if (opts.createAppRole === true) {
    const role = opts.appRoleName ?? DEFAULT_SEARCH_APP_ROLE;
    if (!SAFE_ROLE_NAME.test(role)) {
      throw new Error(
        `applyRlsOnboarding: refusing to create role with unexpected name "${role}"`,
      );
    }
    for (const stmt of appRoleStatements(role)) {
      await client.query(stmt);
      applied++;
    }
    opts.logger?.info({ role }, "RLS onboarding: least-privilege role ensured");
  }

  const status = await checkRlsOnboarding(client, {
    appRoleName: opts.appRoleName ?? DEFAULT_SEARCH_APP_ROLE,
  });
  if (!status.fullyEnforced) {
    opts.logger?.warn(
      {
        tables: status.tables.filter(
          (t) => !(t.enabled && t.forced && t.policyPresent),
        ),
      },
      "RLS onboarding ran but verification still reports gaps — inspect table-by-table status",
    );
  }
  return { statementsApplied: applied, status };
}
