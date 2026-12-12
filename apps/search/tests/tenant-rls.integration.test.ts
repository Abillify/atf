// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration proof for tenant row level security (ADR 0061, WS02-T12)
 * against a REAL PostgreSQL:
 *
 *   - tenant A writes through `withTenantClient`; tenant B reading the same
 *     table with NO application predicate sees 0 rows;
 *   - a raw query with no GUC at all sees 0 rows (FORCE RLS holds even for
 *     the table owner);
 *   - an INSERT carrying a foreign tenant_id is rejected by WITH CHECK;
 *   - the explicit operator scope sees every row.
 *
 * The policies are skipped by superusers and BYPASSRLS roles by design, so
 * the test creates a throwaway non-privileged role and connects as it.
 * Self-skips when TEST_POSTGRES_URL is unset.
 */

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import { pino } from "pino";
import type { AccessScope } from "../src/access-scope.js";
import { operatorScope } from "../src/access-scope.js";
import { enableTenantRls } from "../src/collection-ddl.js";
import { createPostgresClient, type PostgresClient } from "../src/postgres-client.js";

const CONNECTION = process.env.TEST_POSTGRES_URL;
const describeIfPg = CONNECTION ? describe : describe.skip;

const suffix = randomBytes(4).toString("hex");
const probeRole = `rls_probe_${suffix}`;
const probePassword = randomBytes(12).toString("hex");
const probeTable = `vs_rls_probe_${suffix}`;
const tenantA = `rls-a-${suffix}`;
const tenantB = `rls-b-${suffix}`;

const logger = pino({ level: "silent" });

function tenantScope(tenantId: string): AccessScope {
	return {
		principal: { userId: undefined, userGroups: [], tenantId, source: "service" },
		userId: undefined,
		userGroups: [],
		tenantId,
		scopes: [],
		service: true,
	};
}

describeIfPg("tenant RLS integration (WS02-T12)", () => {
	let admin: Pool;
	let tenantPool: Pool;
	let postgres: PostgresClient;

	beforeAll(async () => {
		admin = new Pool({ connectionString: CONNECTION, max: 2 });
		// Throwaway owner role: no superuser, no BYPASSRLS — otherwise the
		// policies are skipped and the test would prove nothing.
		await admin.query(`CREATE ROLE ${probeRole} LOGIN PASSWORD '${probePassword}'`);
		// PG15+ removed the default CREATE on schema public for non-owners.
		await admin.query(`GRANT CREATE, USAGE ON SCHEMA public TO ${probeRole}`);
		const url = new URL(CONNECTION as string);
		url.username = probeRole;
		url.password = probePassword;
		tenantPool = new Pool({ connectionString: url.toString(), max: 4 });
		let client: PoolClient | undefined;
		try {
			client = await tenantPool.connect();
			await client.query(
				`CREATE TABLE ${probeTable} (
					id serial PRIMARY KEY,
					tenant_id TEXT NOT NULL,
					payload TEXT NOT NULL
				)`,
			);
			await enableTenantRls(client, probeTable);
		} finally {
			client?.release();
		}
		postgres = createPostgresClient({
			connectionString: url.toString(),
			logger,
			statementTimeoutMs: 0,
			statsFlushIntervalMs: 3_600_000,
		});
	});

	afterAll(async () => {
		await postgres.close().catch(() => undefined);
		await tenantPool.end().catch(() => undefined);
		await admin.query(`DROP TABLE IF EXISTS ${probeTable}`).catch(() => undefined);
		await admin.query(`DROP OWNED BY ${probeRole}`).catch(() => undefined);
		await admin.query(`DROP ROLE IF EXISTS ${probeRole}`).catch(() => undefined);
		await admin.end();
	});

	it("tenant A writes through withTenantClient", async () => {
		const result = await postgres.withTenantClient(
			tenantScope(tenantA),
			async (client) =>
				client.query(
					`INSERT INTO ${probeTable} (tenant_id, payload) VALUES ($1, 'secret-a')`,
					[tenantA],
				),
		);
		expect(result.ok).toBe(true);
	});

	it("tenant B reads the same table without an application predicate → 0 rows", async () => {
		const result = await postgres.withTenantClient(
			tenantScope(tenantB),
			async (client) =>
				client.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${probeTable}`),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.result.rows[0]?.count).toBe("0");
	});

	it("a raw query without any GUC sees 0 rows (FORCE RLS on the owner)", async () => {
		const client = await tenantPool.connect();
		try {
			const result = await client.query<{ count: string }>(
				`SELECT COUNT(*)::text AS count FROM ${probeTable}`,
			);
			expect(result.rows[0]?.count).toBe("0");
		} finally {
			client.release();
		}
	});

	it("INSERT with a foreign tenant_id is rejected by WITH CHECK", async () => {
		const result = await postgres.withTenantClient(
			tenantScope(tenantA),
			async (client) =>
				client.query(
					`INSERT INTO ${probeTable} (tenant_id, payload) VALUES ($1, 'forged')`,
					[tenantB],
				),
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message + String(result.error.cause)).toContain(
			"row-level security policy",
		);
	});

	it("the operator scope sees every row", async () => {
		const result = await postgres.withTenantClient(
			operatorScope(),
			async (client) =>
				client.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${probeTable}`),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.result.rows[0]?.count).toBe("1");
	});

	it("tenant A still sees its own row after the failed foreign insert", async () => {
		const result = await postgres.withTenantClient(
			tenantScope(tenantA),
			async (client) =>
				client.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${probeTable}`),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.result.rows[0]?.count).toBe("1");
	});
});
