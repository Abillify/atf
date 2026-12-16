// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Operator-role separation (ADR 0061) against a REAL PostgreSQL + pgvector.
 *
 * The property that matters is a database property a mock cannot show: the
 * application role, even when it sets `app.operator_scope` itself (as a SQL
 * injection could), sees only its tenant's rows and can neither disable row
 * level security nor drop a policy — while the operator role keeps its
 * cross-tenant maintenance access. The suite also covers the separation
 * check, the drift detection, the reconciliation in `runMigrations`, and the
 * loud refusal of an operator transaction on an application connection.
 *
 * Needs a SUPERUSER connection in TEST_POSTGRES_URL: it creates two login
 * roles and a scratch database and drops them afterwards. Self-skips when
 * the variable is unset, like the other DB suites; fails rather than
 * silently passing when it is set but unreachable or lacks the privilege.
 */

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { pino } from "pino";
import { collectionTableName } from "../src/collection-ddl.js";
import { runMigrations } from "../src/migrations.js";
import { createPostgresClient, type PostgresClient } from "../src/postgres-client.js";
import { appRoleStatements, applyRlsOnboarding, enumerateTenantTables } from "../src/rls-onboarding.js";
import {
	checkOperatorSeparation,
	findRlsPolicyDrift,
	OperatorConnectionRequiredError,
	registerOperatorPool,
	runInTenantTransaction,
	setTenantRlsOperatorRole,
	tenantRlsStatements,
	withOperatorTransaction,
} from "../src/tenant-rls.js";

const ADMIN_URL = process.env.TEST_POSTGRES_URL;
const describeIfPg = ADMIN_URL ? describe : describe.skip;

const logger = pino({ level: "silent" });
const suffix = `${Date.now()}_${randomBytes(3).toString("hex")}`;
const OPERATOR_ROLE = `atf_rlsop_${suffix}`;
const APP_ROLE = `atf_rlsapp_${suffix}`;
const DATABASE = `atf_rls_sep_${suffix}`;
const PASSWORD = `pw_${randomBytes(12).toString("hex")}`;
const VECTOR_SIZE = 8;
const VECTOR_LIT = "[0,0,0,0,0,0,0,1]";
const DDL_CONFIG = {
	vecType: "vector" as const,
	cosineOps: "vector_cosine_ops" as const,
	hnswM: 16,
	efConstruction: 64,
};

function urlFor(role: string): string {
	const url = new URL(ADMIN_URL ?? "postgres://invalid");
	url.username = role;
	url.password = PASSWORD;
	url.pathname = `/${DATABASE}`;
	return url.toString();
}

describeIfPg("operator-role separation · real postgres", () => {
	let admin: Pool;
	let adminScratch: Pool;
	let operatorPool: Pool;
	let appPool: Pool;
	let pg: PostgresClient;
	const collection = `rlssep_${suffix}`;
	const table = collectionTableName(collection);

	beforeAll(async () => {
		admin = new Pool({ connectionString: ADMIN_URL, max: 1 });
		const su = await admin.query<{ su: boolean }>(
			"SELECT rolsuper AS su FROM pg_roles WHERE rolname = current_user",
		);
		expect(su.rows[0]?.su, "TEST_POSTGRES_URL must connect as a superuser for this suite").toBe(true);
		await admin.query(
			`CREATE ROLE ${OPERATOR_ROLE} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`,
		);
		await admin.query(
			`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`,
		);
		await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${OPERATOR_ROLE}`);
		// pgvector needs a superuser to install; the operator then owns the rest.
		const scratchUrl = new URL(ADMIN_URL ?? "");
		scratchUrl.pathname = `/${DATABASE}`;
		adminScratch = new Pool({ connectionString: scratchUrl.toString(), max: 1 });
		// DROP DATABASE … WITH (FORCE) in afterAll terminates closing sessions.
		adminScratch.on("error", () => undefined);
		await adminScratch.query("CREATE EXTENSION IF NOT EXISTS vector");
		await adminScratch.query(`ALTER SCHEMA public OWNER TO ${OPERATOR_ROLE}`);

		setTenantRlsOperatorRole(OPERATOR_ROLE);
		operatorPool = new Pool({ connectionString: urlFor(OPERATOR_ROLE), max: 2 });
		registerOperatorPool(operatorPool, operatorPool);
		appPool = new Pool({ connectionString: urlFor(APP_ROLE), max: 2 });
		operatorPool.on("error", () => undefined);
		appPool.on("error", () => undefined);

		// Migrations and the onboarding grants run as the operator (the owner).
		await runMigrations(operatorPool, logger, { ddlConfig: DDL_CONFIG });
		const op = await operatorPool.connect();
		try {
			for (const stmt of appRoleStatements(APP_ROLE)) {
				if (stmt.includes("CREATE ROLE")) continue; // created above with a password
				await op.query(stmt);
			}
		} finally {
			op.release();
		}

		pg = createPostgresClient({
			connectionString: urlFor(APP_ROLE),
			operatorConnectionString: urlFor(OPERATOR_ROLE),
			logger,
			statsFlushIntervalMs: 3_600_000,
		});
		const ensured = await pg.ensureCollection(collection, VECTOR_SIZE);
		expect(ensured.ok, JSON.stringify(ensured)).toBe(true);

		// One row per tenant, written by maintenance (operator).
		await withOperatorTransaction(operatorPool, async (client) => {
			for (const tenant of ["tenant-a", "tenant-b"]) {
				await client.query(
					`INSERT INTO "${table}" (tenant_id, reference, base_ref, content, vector)
					 VALUES ($1, $2, $2, 'synthetic', $3::vector)`,
					[tenant, `${tenant}.md`, VECTOR_LIT],
				);
			}
		});
	}, 120_000);

	afterAll(async () => {
		setTenantRlsOperatorRole(null);
		await pg?.close().catch(() => undefined);
		await appPool?.end().catch(() => undefined);
		await operatorPool?.end().catch(() => undefined);
		await adminScratch?.end().catch(() => undefined);
		if (admin) {
			await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`).catch(() => undefined);
			await admin.query(`DROP ROLE IF EXISTS ${APP_ROLE}`).catch(() => undefined);
			await admin.query(`DROP ROLE IF EXISTS ${OPERATOR_ROLE}`).catch(() => undefined);
			await admin.end();
		}
	});

	it("keeps the application role in its tenant even when it sets the operator GUC", async () => {
		const client = await appPool.connect();
		try {
			await client.query("BEGIN");
			await client.query(
				"SELECT set_config('app.current_tenant', 'tenant-a', true), set_config('app.operator_scope', 'on', true)",
			);
			const rows = await client.query<{ tenant_id: string }>(`SELECT tenant_id FROM "${table}"`);
			expect(rows.rows.map((r) => r.tenant_id)).toEqual(["tenant-a"]);
			await client.query("ROLLBACK");

			await client.query("BEGIN");
			await client.query("SELECT set_config('app.operator_scope', 'on', true)");
			const none = await client.query(`SELECT 1 FROM "${table}"`);
			expect(none.rowCount).toBe(0);
			await expect(
				client.query(
					`INSERT INTO "${table}" (tenant_id, reference, base_ref, content, vector)
					 VALUES ('tenant-b', 'forged.md', 'forged.md', 'x', '${VECTOR_LIT}'::vector)`,
				),
			).rejects.toThrow(/row-level security/);
			await client.query("ROLLBACK");
		} finally {
			client.release();
		}
	});

	it("leaves the application role no way to switch row level security off", async () => {
		for (const ddl of [
			`ALTER TABLE "${table}" NO FORCE ROW LEVEL SECURITY`,
			`ALTER TABLE "${table}" DISABLE ROW LEVEL SECURITY`,
			`DROP POLICY atf_tenant_isolation ON "${table}"`,
			`SET ROLE ${OPERATOR_ROLE}`,
		]) {
			await expect(appPool.query(ddl), ddl).rejects.toThrow(/must be owner|permission denied/);
		}
	});

	it("gives the operator role its cross-tenant maintenance access", async () => {
		const tenants = await withOperatorTransaction(operatorPool, async (client) => {
			const res = await client.query<{ tenant_id: string }>(
				`SELECT DISTINCT tenant_id FROM "${table}" ORDER BY tenant_id`,
			);
			return res.rows.map((r) => r.tenant_id);
		});
		expect(tenants).toEqual(["tenant-a", "tenant-b"]);
	});

	it("refuses an operator transaction on an application connection", async () => {
		const client = await appPool.connect();
		try {
			await expect(
				runInTenantTransaction(client, { operator: true }, async () => "ran"),
			).rejects.toBeInstanceOf(OperatorConnectionRequiredError);
		} finally {
			client.release();
		}
	});

	it("reports an effective separation for the app role and a broken one for the operator", async () => {
		expect(await checkOperatorSeparation(appPool, OPERATOR_ROLE)).toEqual({
			sameRole: false,
			memberOfOperator: false,
			ownedTables: [],
			ownsSchema: false,
		});
		const asOperator = await checkOperatorSeparation(operatorPool, OPERATOR_ROLE);
		expect(asOperator.sameRole).toBe(true);
		expect(asOperator.ownedTables).toContain(table);
	});

	it("detects a table left on the legacy policy and reconciles it on the next migration", async () => {
		const op = await operatorPool.connect();
		try {
			const tables = await enumerateTenantTables(op);
			expect(await findRlsPolicyDrift(op, tables)).toEqual([]);

			for (const stmt of tenantRlsStatements(table, null)) await op.query(stmt);
			const drift = await findRlsPolicyDrift(op, tables);
			expect(drift).toEqual([{ table, reason: "legacy operator GUC arm present" }]);
		} finally {
			op.release();
		}

		await runMigrations(operatorPool, logger, { ddlConfig: DDL_CONFIG });

		const check = await operatorPool.connect();
		try {
			expect(await findRlsPolicyDrift(check, await enumerateTenantTables(check))).toEqual([]);
		} finally {
			check.release();
		}
	});

	it("reports full enforcement through the onboarding status", async () => {
		const op = await operatorPool.connect();
		try {
			const { status } = await applyRlsOnboarding(op, { confirm: true });
			expect(status.operatorRole).toBe(OPERATOR_ROLE);
			expect(status.policyDrift).toEqual([]);
			expect(status.fullyEnforced).toBe(true);
		} finally {
			op.release();
		}
	});
});
