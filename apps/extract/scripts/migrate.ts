// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Standalone schema migration for the Extract database.
 *
 * Applies every pending migration of the `extract` schema under the same
 * session advisory lock the lazy store initialisation uses
 * (`src/persistence/extract-ddl.ts`), so running this while replicas boot is
 * safe — they serialise on the lock and the version check makes the losers a
 * no-op. The canonical production flow is a one-shot migration Job running
 * this command ahead of a rollout, with MIGRATE_ON_START=false on the
 * replicas.
 *
 *   bun run migrate                            # EXTRACT_DATABASE_URL from env
 *   EXTRACT_DATABASE_URL=... bun run migrate   # explicit connection string
 *   EXTRACT_DATABASE_OPERATOR_URL=... bun run migrate  # as the operator role
 *
 * With `EXTRACT_DATABASE_OPERATOR_URL` (ADR 0061, operator-role separation)
 * the migration connects as that role and reconciles every protected table's
 * policies to it. Only these database variables are read — no vision model or Search
 * configuration — so a migration Job needs the database secret and nothing
 * else. Exit code 0 on success (including "already up to date"), 1 otherwise.
 */
import { Pool } from "pg";
import pino from "pino";
import { runExtractMigrations } from "../src/persistence/index.js";
import {
  registerOperatorPool,
  setTenantRlsEnabled,
  setTenantRlsOperatorRole,
} from "../src/tenant-rls.js";

function parseBool(name: string, fallback: boolean): boolean {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fallback;
}

const url = (process.env["EXTRACT_DATABASE_URL"] ?? "").trim();
if (url === "") {
  process.stderr.write("migrate: EXTRACT_DATABASE_URL is required\n");
  process.exit(1);
}

const logger = pino({
  level: process.env["LOG_LEVEL"] || "info",
  base: { pid: process.pid },
});

// ADR 0061: migration step 6 decides from this flag whether it applies the
// tenant isolation policies, so the CLI honours the same flag as the service.
setTenantRlsEnabled(parseBool("TENANT_RLS_ENABLED", true));

const operatorUrl = (process.env["EXTRACT_DATABASE_OPERATOR_URL"] ?? "").trim();

// max 1: the migrator pins a single connection for the advisory lock.
const pool = new Pool({ connectionString: operatorUrl || url, max: 1 });
try {
  if (operatorUrl) {
    registerOperatorPool(pool, pool);
    const who = await pool.query<{ role: string }>("SELECT current_user::text AS role");
    setTenantRlsOperatorRole(who.rows[0]?.role ?? "");
  }
  const version = await runExtractMigrations(pool, logger);
  logger.info({ schemaVersion: version }, "Extract schema migration finished");
} catch (err) {
  logger.error({ err }, "Extract schema migration failed");
  await pool.end().catch(() => undefined);
  process.exit(1);
}
await pool.end();
