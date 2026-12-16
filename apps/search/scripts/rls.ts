#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * RLS onboarding CLI for Search (`apps/search/scripts/rls.ts`).
 *
 * Search counterpart of the Runtime's `scripts/cli.ts rls-status` /
 * `rls-setup` commands, built on `src/rls-onboarding.ts` (ADR 0061):
 *
 *   bun run rls:status                  # READ-ONLY report
 *   bun run rls:status --json           # machine-readable
 *   bun run rls:setup                   # dry run — prints the plan, no DDL
 *   bun run rls:setup --confirm         # applies the policy DDL (idempotent)
 *   bun run rls:setup --confirm --create-app-role
 *                                       # additionally ensures the
 *                                       # least-privilege atf_search_app role
 *
 * Connection: `POSTGRES_URL` (same variable as the service and `bun run
 * migrate`), overridable with `--postgres-url <connection-string>`. The
 * setup must run as the table owner (the role that ran the migrations) —
 * `ALTER TABLE ... ENABLE/FORCE ROW LEVEL SECURITY` requires ownership.
 *
 * Operator-role separation (ADR 0061): with `POSTGRES_OPERATOR_URL` (or
 * `--operator-url`) the command connects as that role, reports policy drift,
 * and setup binds maintenance to it instead of the self-assertable GUC.
 * `--app-role <name>` names the application role to grant (default
 * atf_search_app); `--create-app-role` creates it when missing.
 *
 * Exit codes: 0 = enforced (status) / applied and verified (setup);
 * 1 = gaps remain, plan printed without --confirm, or connection failure.
 */
import { Pool } from "pg";
import {
  applyRlsOnboarding,
  checkRlsOnboarding,
  DEFAULT_SEARCH_APP_ROLE,
  type RlsOnboardingStatus,
} from "../src/rls-onboarding.js";
import {
  registerOperatorPool,
  RLS_POLICY_NAME,
  setTenantRlsOperatorRole,
} from "../src/tenant-rls.js";

const argv = process.argv.slice(2);
const command = argv[0] ?? "status";
const json = argv.includes("--json");
const confirmed = argv.includes("--confirm");
const createAppRole = argv.includes("--create-app-role");

function flagValue(name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx !== -1 ? argv[idx + 1] : undefined;
}

const ok = "\x1b[32m✔\x1b[0m";
const warn = "\x1b[33m⚠\x1b[0m";
const fail = "\x1b[31m✖\x1b[0m";
const bold = (s: string): string => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string): string => `\x1b[2m${s}\x1b[0m`;

// ADR 0061, operator-role separation: with POSTGRES_OPERATOR_URL (or
// --operator-url) the command connects as the operator role and status/setup
// work in the separated mode — policies bound to that role, no GUC arm.
const operatorUrl = (
  flagValue("--operator-url") ?? process.env["POSTGRES_OPERATOR_URL"] ?? ""
).trim();
const postgresUrl =
  operatorUrl || (flagValue("--postgres-url") ?? process.env["POSTGRES_URL"]);
// Name of the least-privilege application role (default atf_search_app);
// with operator-role separation this is the role POSTGRES_URL connects as.
const appRoleName = flagValue("--app-role") ?? DEFAULT_SEARCH_APP_ROLE;
if (!postgresUrl || postgresUrl.trim() === "") {
  console.error(
    `${fail} Set POSTGRES_URL or pass --postgres-url <postgres-connection-string>`,
  );
  process.exit(1);
}

function printRlsStatus(status: RlsOnboardingStatus): void {
  for (const t of status.tables) {
    const gaps = [
      t.enabled ? null : "enabled=false",
      t.forced ? null : "forced=false",
      t.policyPresent ? null : `policy ${RLS_POLICY_NAME} missing`,
    ].filter((g): g is string => g !== null);
    const icon = gaps.length === 0 ? ok : fail;
    console.log(
      `  ${icon} ${t.table.padEnd(28)} ${gaps.length === 0 ? dim("ok") : dim(gaps.join(", "))}`,
    );
  }
  for (const d of status.policyDrift) {
    console.log(`  ${fail} ${d.table.padEnd(28)} ${dim(d.reason)}`);
  }
  console.log(
    `  ${status.operatorRole ? ok : warn} operator scope ${
      status.operatorRole
        ? `bound to role ${status.operatorRole}`
        : "is a GUC the connection role can set (no POSTGRES_OPERATOR_URL)"
    }`,
  );
  if (status.missingTables.length > 0) {
    console.log(
      `  ${dim("·")} ${dim(`${status.missingTables.length} tenant table(s) not in this database — lazy ensure paths apply the policy at creation; a registered collection row whose table was dropped out of band shows up here too`)}`,
    );
  }
  console.log();

  const roleIcon = status.roleBypassesRls ? fail : ok;
  const roleDetail = !status.role.found
    ? "current role not resolvable in pg_roles"
    : status.role.superuser
      ? "superuser — bypasses every policy"
      : status.role.bypassrls
        ? "BYPASSRLS — bypasses every policy"
        : "does not bypass RLS";
  console.log(`  ${roleIcon} connection role ${roleDetail}`);
  console.log(
    `  ${status.appRoleConfigured ? ok : warn} least-privilege role ${status.appRoleName} ${status.appRoleConfigured ? "configured" : "NOT configured"}`,
  );
  if (status.multiTenantDetected !== undefined) {
    console.log(
      `  ${status.multiTenantDetected ? warn : ok} multi-tenant deployment detected: ${status.multiTenantDetected} ${status.tenantCount !== undefined ? dim(`(${status.tenantCount} tenants)`) : ""}`,
    );
  }
  console.log();

  if (status.fullyEnforced && !status.roleBypassesRls) {
    console.log(
      `${ok} ${bold("RLS is fully enforced")} on all existing tenant tables and the connection role does not bypass it.`,
    );
    return;
  }
  if (status.roleBypassesRls) {
    console.log(
      `${fail} ${bold("The connection role bypasses RLS.")} Every policy above is decorative until the service connects with a least-privilege role. With TENANT_RLS_REQUIRED=true (the default) the service refuses to start on such a role.`,
    );
  }
  if (!status.fullyEnforced) {
    const multi = status.multiTenantDetected === true;
    console.log(
      `${multi ? fail : warn} ${bold("RLS is NOT fully enforced")}${multi ? " and this deployment has multiple tenants — " : ". "}cross-tenant isolation currently relies solely on application-level query predicates. Run ${bold("bun run rls:setup --confirm")} to close this gap.`,
    );
  }
}

// max 1: the whole command runs on one connection — the status's tenant
// count needs a transaction, and the setup's DDL must serialise.
const pool = new Pool({ connectionString: postgresUrl.trim(), max: 1 });
let exitCode = 1;
try {
  if (operatorUrl) {
    registerOperatorPool(pool, pool);
    const who = await pool.query<{ role: string }>("SELECT current_user::text AS role");
    setTenantRlsOperatorRole(who.rows[0]?.role ?? "");
  }
  const client = await pool.connect();
  try {
    if (command === "status") {
      const status = await checkRlsOnboarding(client, { appRoleName });
      if (json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        printRlsStatus(status);
      }
      exitCode = status.fullyEnforced && !status.roleBypassesRls ? 0 : 1;
    } else if (command === "setup") {
      const before = await checkRlsOnboarding(client, { appRoleName });
      // With --create-app-role the grants are always (re)applied: they are
      // idempotent, and an existing role is not proof that it holds them.
      if (before.fullyEnforced && !createAppRole) {
        console.log(`${ok} RLS is already fully enforced — nothing to do.`);
        exitCode = 0;
      } else {
        console.log(`${bold("Planned changes:")}`);
        console.log(
          `  - ENABLE + FORCE ROW LEVEL SECURITY with the ${bold(RLS_POLICY_NAME)} policy on:`,
        );
        for (const t of before.tables) {
          const done = t.enabled && t.forced && t.policyPresent;
          console.log(`      ${done ? dim("·") : "·"} ${t.table}${done ? dim(" (already enforced)") : ""}`);
        }
        if (createAppRole) {
          console.log(
            `  - ${before.appRoleConfigured ? "Grant" : "Create"} least-privilege role ${bold(appRoleName)} (LOGIN, NOSUPERUSER, NOBYPASSRLS)${before.appRoleConfigured ? "" : " with"} read/write grants on the current schema, including tables created later`,
          );
        }
        console.log(
          `\n${warn} ${bold(`This modifies live database schema${createAppRole ? "/roles" : ""}.`)} The role is not granted a password here — set credentials out-of-band and point POSTGRES_URL at it afterwards.\n`,
        );

        if (!confirmed) {
          console.log(
            `${dim("Dry run only (no changes applied). Re-run with")} ${bold("--confirm")} ${dim("to apply.")}`,
          );
          exitCode = 1;
        } else {
          const result = await applyRlsOnboarding(client, {
            confirm: true,
            createAppRole,
            appRoleName,
          });
          console.log(`${ok} Applied ${result.statementsApplied} statement(s).\n`);
          printRlsStatus(result.status);
          exitCode =
            result.status.fullyEnforced &&
            (!createAppRole || result.status.appRoleConfigured)
              ? 0
              : 1;
        }
      }
    } else {
      console.error(
        `Usage: bun run scripts/rls.ts <status|setup> [--json] [--confirm] [--create-app-role] [--app-role <name>] [--postgres-url <url>] [--operator-url <url>]`,
      );
      exitCode = 1;
    }
  } finally {
    client.release();
  }
} catch (err) {
  console.error(`${fail} ${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  await pool.end().catch(() => undefined);
}
process.exit(exitCode);
