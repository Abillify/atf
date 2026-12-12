// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tenant RLS infrastructure (ADR 0061, WS02-T05/T08).
 *
 * Covers the fail-closed guard of `withTenantClient`, the transaction shape
 * (BEGIN → SET LOCAL statement_timeout → set_config GUCs → COMMIT /
 * ROLLBACK), parameter binding of the tenant id, and the startup role check.
 * The pg Pool is mocked; no database is required.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import type { AccessScope } from "../src/access-scope.js";
import { operatorScope } from "../src/access-scope.js";
import { AppError } from "../src/collection-ddl.js";

const query = vi.fn();
const release = vi.fn();
let connectCount = 0;

vi.mock("pg", () => ({
	Pool: class {
		on() {}
		query(...args: unknown[]) {
			return (query as (...a: unknown[]) => unknown)(...args);
		}
		async connect() {
			connectCount++;
			return { query, release };
		}
		async end() {}
	},
}));

const { createPostgresClient } = await import("../src/postgres-client.js");
const {
	checkConnectionRlsRole,
	rlsRoleErrorMessage,
	runInTenantTransaction,
	setTenantGucs,
	RLS_GLOBAL_TENANT_TABLES,
} = await import("../src/tenant-rls.js");

function tenantScope(tenantId: string | undefined): AccessScope {
	return {
		principal: {
			userId: undefined,
			userGroups: undefined,
			tenantId,
			source: "service",
		},
		userId: undefined,
		userGroups: [],
		tenantId,
		service: true,
	};
}

function client() {
	return createPostgresClient({
		connectionString: "postgres://unused",
		logger: pino({ level: "silent" }),
		statementTimeoutMs: 0,
		statsFlushIntervalMs: 3_600_000,
	});
}

function sqlCalls(): string[] {
	return query.mock.calls.map(([sql]) => String(sql).replace(/\s+/g, " ").trim());
}

beforeEach(() => {
	query.mockReset();
	release.mockReset();
	connectCount = 0;
	query.mockResolvedValue({ rows: [], rowCount: 0 });
});

describe("withTenantClient (WS02-T04/T05)", () => {
	it("fails closed for a scope without tenant and without operator", async () => {
		const postgres = client();
		const result = await postgres.withTenantClient(
			tenantScope(undefined),
			async () => "must not run",
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.cause).toBeInstanceOf(AppError);
		expect((result.error.cause as AppError).code).toBe("TENANT_REQUIRED");
		// Fail closed BEFORE touching the pool: no connection, no SQL.
		expect(connectCount).toBe(0);
		expect(query).not.toHaveBeenCalled();
	});

	it("runs BEGIN → GUCs → op → COMMIT with the tenant bound as parameter", async () => {
		const postgres = client();
		const result = await postgres.withTenantClient(
			tenantScope("tenant-a"),
			async (c) => {
				await c.query("SELECT 1");
				return "done";
			},
		);
		expect(result).toEqual({ ok: true, result: "done" });
		const calls = sqlCalls();
		expect(calls[0]).toBe("BEGIN");
		const guc = query.mock.calls.find(([sql]) =>
			String(sql).includes("set_config('app.current_tenant'"),
		);
		expect(guc).toBeDefined();
		expect(guc?.[1]).toEqual(["tenant-a", "off"]);
		expect(calls.some((s) => s.includes("set_config('app.operator_scope', $2"))).toBe(
			true,
		);
		expect(calls.at(-1)).toBe("COMMIT");
		expect(release).toHaveBeenCalled();
	});

	it("sets the operator GUC for an explicit operator scope", async () => {
		const postgres = client();
		const result = await postgres.withTenantClient(operatorScope(), async () => 7);
		expect(result).toEqual({ ok: true, result: 7 });
		const guc = query.mock.calls.find(([sql]) =>
			String(sql).includes("set_config('app.current_tenant'"),
		);
		expect(guc?.[1]).toEqual(["", "on"]);
	});

	it("rolls back and reports the error when the operation throws", async () => {
		const postgres = client();
		const result = await postgres.withTenantClient(
			tenantScope("tenant-a"),
			async () => {
				throw new Error("boom");
			},
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.code).toBe("POSTGRES_SQL_ERROR");
		expect(result.error.message).toContain("boom");
		const calls = sqlCalls();
		expect(calls.at(-1)).toBe("ROLLBACK");
		expect(calls).not.toContain("COMMIT");
		expect(release).toHaveBeenCalled();
	});
});

describe("runInTenantTransaction (WS02-T04/T06)", () => {
	it("applies the statement timeout with SET LOCAL, never session SET", async () => {
		const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
		await runInTenantTransaction(
			fake,
			{ tenantId: "t", statementTimeoutMs: 5_000 },
			async () => null,
		);
		const sqls = fake.query.mock.calls.map(([s]) => String(s));
		expect(sqls.some((s) => /^SET LOCAL statement_timeout = 5000$/.test(s.trim()))).toBe(
			true,
		);
		expect(
			sqls.some((s) => /^\s*SET statement_timeout/.test(s) && !s.includes("LOCAL")),
		).toBe(false);
	});

	it("omits the timeout statement when disabled", async () => {
		const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
		await runInTenantTransaction(fake, { tenantId: "t" }, async () => null);
		expect(
			fake.query.mock.calls.some(([s]) => String(s).includes("statement_timeout")),
		).toBe(false);
	});

	it("keeps the original error when ROLLBACK also fails", async () => {
		const fake = {
			query: vi.fn(async (sql: string) => {
				if (sql === "BEGIN") return { rows: [] };
				if (sql.includes("set_config")) return { rows: [] };
				if (sql === "ROLLBACK") throw new Error("connection terminated");
				throw new Error("original failure");
			}),
		};
		await expect(
			runInTenantTransaction(fake, { tenantId: "t" }, async () => {
				throw new Error("original failure");
			}),
		).rejects.toThrow("original failure");
	});
});

describe("setTenantGucs (WS02-T04)", () => {
	it("binds the tenant id as a parameter, never interpolated", async () => {
		const fake = { query: vi.fn().mockResolvedValue({ rows: [] }) };
		await setTenantGucs(fake, { tenantId: "acme'; DROP TABLE x;--" });
		const call = fake.query.mock.calls[0] ?? [];
		const sql = call[0];
		const values = call[1];
		expect(String(sql)).not.toContain("acme");
		expect(values).toEqual(["acme'; DROP TABLE x;--", "off"]);
	});
});

describe("checkConnectionRlsRole (WS02-T08)", () => {
	function fakeRoleClient(rolsuper: boolean, rolbypassrls: boolean, found = true) {
		return {
			query: vi.fn().mockResolvedValue({
				rows: found ? [{ rolsuper, rolbypassrls }] : [],
			}),
		};
	}

	it("detects a superuser role", async () => {
		const flags = await checkConnectionRlsRole(fakeRoleClient(true, true));
		expect(flags).toEqual({ found: true, superuser: true, bypassrls: true });
		expect(rlsRoleErrorMessage(flags)).toContain("superuser");
	});

	it("detects a BYPASSRLS role", async () => {
		const flags = await checkConnectionRlsRole(fakeRoleClient(false, true));
		expect(flags).toEqual({ found: true, superuser: false, bypassrls: true });
		expect(rlsRoleErrorMessage(flags)).toContain("BYPASSRLS");
	});

	it("treats an unresolvable role as not found (fail closed)", async () => {
		const flags = await checkConnectionRlsRole(fakeRoleClient(false, false, false));
		expect(flags.found).toBe(false);
		expect(rlsRoleErrorMessage(flags)).toContain("pg_roles");
	});

	it("accepts a plain owner role", async () => {
		const flags = await checkConnectionRlsRole(fakeRoleClient(false, false));
		expect(flags.superuser).toBe(false);
		expect(flags.bypassrls).toBe(false);
	});

	it("queries pg_roles for current_user", async () => {
		const fake = fakeRoleClient(false, false);
		await checkConnectionRlsRole(fake);
		const sql = String(fake.query.mock.calls[0]?.[0] ?? "");
		expect(sql).toContain("pg_roles");
		expect(sql).toContain("current_user");
		expect(sql).toContain("rolbypassrls");
	});
});

describe("RLS_GLOBAL_TENANT_TABLES (WS02-T10)", () => {
	it("covers the tenant-scoped global tables of the ADR 0061 survey", () => {
		for (const table of [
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
		]) {
			expect(RLS_GLOBAL_TENANT_TABLES).toContain(table);
		}
		// Tenant-neutral by survey decision (ADR 0061): no policy.
		expect(RLS_GLOBAL_TENANT_TABLES).not.toContain("vs_collection_config");
		expect(RLS_GLOBAL_TENANT_TABLES).not.toContain("vs_migrations");
	});
});
