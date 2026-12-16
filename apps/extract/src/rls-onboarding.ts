// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * RLS onboarding helper (`src/rls-onboarding.ts`) — ADR 0061.
 *
 * Extract counterpart of `apps/search/src/rls-onboarding.ts`: turns the row
 * level security rollout (and, just as importantly, a later toggle of
 * `TENANT_RLS_ENABLED` from false back to true) into a guided, scriptable
 * action instead of a documentation page an operator can miss.
 *
 *   bun run rls:status          — READ-ONLY report, never modifies anything
 *   bun run rls:setup           — dry run: prints the plan, changes nothing
 *   bun run rls:setup --confirm — applies the policy DDL (idempotent)
 *
 * Why this exists next to migration 6: migration step 6 applies the policies
 * only when `TENANT_RLS_ENABLED` was on at migration time, and a recorded
 * migration never re-runs. Flipping the flag on afterwards would otherwise
 * leave an up-to-date schema WITHOUT policies while the store already demands
 * a scope — exactly the half-guarded state this module closes. The DDL is not
 * redefined here: every path shares `extractDirectRlsStatements()` /
 * `extractJoinRlsStatements()` from `tenant-rls.ts`, the single source of
 * truth used by the migration track.
 *
 * The table set is a static declaration (Extract's tables are all created by
 * its own migrations, none lazily per tenant), so a table missing from the
 * database is reported separately and skipped — a fresh database gets its
 * policies from migration 6 instead.
 *
 * No `any` at module boundaries.
 */

import { EXTRACT_SCHEMA } from "./persistence/schema-name.js";
import {
  checkConnectionRlsRole,
  EXTRACT_RLS_DIRECT_TABLES,
  EXTRACT_RLS_JOIN_TABLES,
  EXTRACT_RLS_POLICY_NAME,
  extractDirectRlsStatements,
  extractJoinRlsStatements,
  findRlsPolicyDrift,
  getTenantRlsOperatorRole,
  type RlsPolicyDrift,
  setOperatorScope,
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
export const DEFAULT_EXTRACT_APP_ROLE = "atf_extract_app";

/** Identifier shape accepted for a role name passed via the CLI. */
const SAFE_ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Logger surface used here — pino's object-first call style satisfies it. */
export interface RlsOnboardingLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

/** Every table that must carry the isolation policy, schema-qualified. */
export function enumerateTenantTables(): string[] {
  return [
    ...Object.keys(EXTRACT_RLS_DIRECT_TABLES),
    ...EXTRACT_RLS_JOIN_TABLES,
  ].sort();
}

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
   * Declared tenant tables not present in this database. Not a gap — a fresh
   * database gets its policies from migration 6; listed so the operator sees
   * the scope.
   */
  missingTables: string[];
  /**
   * True when every EXISTING tenant table is enabled, forced and carries the
   * isolation policy. Does NOT say anything about the connection role — check
   * {@link role} separately: a superuser/BYPASSRLS role makes every policy
   * decorative.
   */
  fullyEnforced: boolean;
  /** Privilege flags of the CURRENT connection role (ADR 0061 startup check). */
  role: RlsRoleFlags;
  /**
   * Operator role of the separated mode (`EXTRACT_DATABASE_OPERATOR_URL`), or
   * `null` in the legacy single-role mode where the operator scope is a GUC.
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
   * Best-effort multi-tenant signal: distinct `created_by_tenant` in
   * `extract.jobs` read under the operator scope (with FORCE RLS an owner
   * without the GUC would count zero). `undefined` when the table or the
   * privilege to read it is missing — never a false "single-tenant" all-clear.
   */
  multiTenantDetected: boolean | undefined;
  /** Row count backing {@link multiTenantDetected}, when determinable. */
  tenantCount: number | undefined;
}

interface RlsClassRow {
  relname: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
}

/** Existing candidates among `tables`, as reported by `pg_class`. */
async function existingTables(
  client: RlsQueryClient,
  tables: readonly string[],
): Promise<Map<string, RlsClassRow>> {
  if (tables.length === 0) return new Map();
  const bare = tables.map((t) => t.split(".").pop() as string);
  const res = await client.query<RlsClassRow>(
    `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
      WHERE n.nspname = $1
        AND c.relkind IN ('r', 'p')
        AND c.relname = ANY($2)`,
    [EXTRACT_SCHEMA, bare],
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
        `SELECT COUNT(DISTINCT created_by_tenant)::int AS count
           FROM ${EXTRACT_SCHEMA}.jobs`,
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
  const appRoleName = opts.appRoleName ?? DEFAULT_EXTRACT_APP_ROLE;
  const candidates = enumerateTenantTables();
  const classRows = await existingTables(client, candidates);
  const policyRes = await client.query<{ tablename: string }>(
    `SELECT tablename
       FROM pg_policies
      WHERE schemaname = $1 AND policyname = $2`,
    [EXTRACT_SCHEMA, EXTRACT_RLS_POLICY_NAME],
  );
  const policyTables = new Set(policyRes.rows.map((r) => r.tablename));

  const tables: TableRlsStatus[] = [];
  const missingTables: string[] = [];
  for (const table of candidates) {
    const bare = table.split(".").pop() as string;
    const row = classRows.get(bare);
    if (row === undefined) {
      missingTables.push(table);
      continue;
    }
    tables.push({
      table,
      enabled: row.relrowsecurity === true,
      forced: row.relforcerowsecurity === true,
      policyPresent: policyTables.has(bare),
    });
  }
  const operatorRole = getTenantRlsOperatorRole();
  const policyDrift = await findRlsPolicyDrift(client, operatorRole);
  const fullyEnforced =
    tables.length > 0 &&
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
   * ({@link DEFAULT_EXTRACT_APP_ROLE}) with grants on the extract schema.
   * Opt-in: the Extract connection role usually already exists; superuser
   * deployments need this to get off the bypassing role before the startup
   * check refuses them.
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
 * owner creates from now on, which is exactly the Extract migration path.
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
    `GRANT USAGE ON SCHEMA ${EXTRACT_SCHEMA} TO ${role}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${EXTRACT_SCHEMA} TO ${role}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${EXTRACT_SCHEMA} TO ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${EXTRACT_SCHEMA}
       GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${EXTRACT_SCHEMA}
       GRANT USAGE, SELECT ON SEQUENCES TO ${role}`,
  ];
}

/** The policy statements for one table, dispatched by policy shape. */
function statementsFor(table: string): string[] {
  return table in EXTRACT_RLS_DIRECT_TABLES
    ? extractDirectRlsStatements(table)
    : extractJoinRlsStatements(table);
}

/**
 * Applies the RLS onboarding DDL — the four statements per EXISTING tenant
 * table (direct + join shape), optionally plus the least-privilege
 * application role — then re-verifies via {@link checkRlsOnboarding}.
 *
 * Idempotent: `ENABLE`/`FORCE` are re-settling and the policy is
 * `DROP ... IF EXISTS` + `CREATE`, so re-running after an upgrade is a no-op
 * by content. Tables that do not exist yet are skipped on purpose — a fresh
 * database gets them (with policies) from migration 6.
 *
 * This function does NOT change `EXTRACT_DATABASE_URL` — after
 * `createAppRole` the operator must still point the service at the new role
 * and set its password out of band (this script never sees or sets a
 * credential).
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

  const candidates = enumerateTenantTables();
  const classRows = await existingTables(client, candidates);

  let applied = 0;
  for (const table of candidates) {
    const bare = table.split(".").pop() as string;
    if (!classRows.has(bare)) continue; // absent — migration 6 covers a fresh DB
    for (const stmt of statementsFor(table)) {
      await client.query(stmt);
      applied++;
    }
    opts.logger?.info(
      { table },
      "RLS onboarding: tenant isolation policy applied",
    );
  }

  if (opts.createAppRole === true) {
    const role = opts.appRoleName ?? DEFAULT_EXTRACT_APP_ROLE;
    if (!SAFE_ROLE_NAME.test(role)) {
      throw new Error(
        `applyRlsOnboarding: refusing to create role with unexpected name "${role}"`,
      );
    }
    for (const stmt of appRoleStatements(role)) {
      await client.query(stmt);
      applied++;
    }
    opts.logger?.info(
      { role },
      "RLS onboarding: least-privilege role ensured",
    );
  }

  const status = await checkRlsOnboarding(client, {
    appRoleName: opts.appRoleName ?? DEFAULT_EXTRACT_APP_ROLE,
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
