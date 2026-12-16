// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Operator-role separation for row level security (ADR 0061).
 *
 * The legacy policy admits any session that sets `app.operator_scope`, a GUC
 * the application role can set itself. These tests pin the separated mode:
 * role-bound policies without the GUC arm, the refusal of operator
 * transactions on application connections (so a forgotten call site fails
 * loudly instead of silently matching zero rows), the operator-pool registry,
 * the drift classification and the separation messages. No database needed;
 * the real-PostgreSQL proof is tenant-rls-operator-role.integration.test.ts.
 */

import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	findRlsPolicyDrift,
	isOperatorClient,
	OperatorConnectionRequiredError,
	operatorPoolFor,
	operatorSeparationErrorMessage,
	registerOperatorPool,
	runInTenantTransaction,
	setOperatorScope,
	setTenantRlsOperatorRole,
	tenantRlsStatements,
	withOperatorTransaction,
} from "../src/tenant-rls.js";

afterEach(() => {
	setTenantRlsOperatorRole(null);
});

function fakeClient() {
	return { query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() };
}

/** A pool that emits `connect` for every client it hands out, like pg's Pool. */
class FakePool extends EventEmitter {
	readonly handedOut: ReturnType<typeof fakeClient>[] = [];
	async connect() {
		const c = fakeClient();
		this.handedOut.push(c);
		this.emit("connect", c);
		return c;
	}
}

describe("tenantRlsStatements", () => {
	it("keeps the legacy GUC arm without an operator role, evaluated once per statement", () => {
		const statements = tenantRlsStatements("vs_revisions", null);
		const sql = statements.join("\n");
		expect(sql).toContain("app.operator_scope");
		expect(sql).toContain("(SELECT current_setting('app.current_tenant', true))");
		expect(statements.some((s) => s.startsWith("CREATE POLICY atf_operator_access"))).toBe(false);
		// The operator policy of an earlier separated run is removed again.
		expect(sql).toContain('DROP POLICY IF EXISTS atf_operator_access ON "vs_revisions"');
	});

	it("binds maintenance to the operator role and drops the GUC arm", () => {
		const statements = tenantRlsStatements("vc_alpha", "atf_search_maint");
		const sql = statements.join("\n");
		expect(sql).not.toContain("app.operator_scope");
		expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
		expect(sql).toContain("FORCE ROW LEVEL SECURITY");
		const operatorPolicy = statements.find((s) => s.startsWith("CREATE POLICY atf_operator_access"));
		expect(operatorPolicy).toContain('TO "atf_search_maint"');
		const tenantPolicy = statements.find((s) => s.startsWith("CREATE POLICY atf_tenant_isolation"));
		expect(tenantPolicy).toContain("(SELECT current_setting('app.current_tenant', true))");
		expect(tenantPolicy).not.toMatch(/\bOR\b/);
	});

	it("follows the process-wide operator role by default", () => {
		setTenantRlsOperatorRole("atf_search_maint");
		expect(tenantRlsStatements("vs_assets").join("\n")).toContain('TO "atf_search_maint"');
	});

	it("refuses a role name that is not a plain identifier", () => {
		expect(() => setTenantRlsOperatorRole('maint" TO PUBLIC; --')).toThrow(/plain identifiers/);
		expect(() => tenantRlsStatements("vs_assets", "a b")).toThrow(/Refusing operator role/);
	});
});

describe("operator connections in separated mode", () => {
	it("refuses an operator transaction on an application connection", async () => {
		setTenantRlsOperatorRole("atf_search_maint");
		const app = fakeClient();
		await expect(
			runInTenantTransaction(app, { operator: true }, async () => "ran"),
		).rejects.toBeInstanceOf(OperatorConnectionRequiredError);
		// Refused before BEGIN: nothing reached the connection.
		expect(app.query).not.toHaveBeenCalled();
		await expect(setOperatorScope(app)).rejects.toBeInstanceOf(OperatorConnectionRequiredError);
	});

	it("still runs tenant transactions on application connections", async () => {
		setTenantRlsOperatorRole("atf_search_maint");
		const app = fakeClient();
		await expect(runInTenantTransaction(app, { tenantId: "t" }, async () => "ok")).resolves.toBe("ok");
	});

	it("routes operator work to the registered operator pool", async () => {
		setTenantRlsOperatorRole("atf_search_maint");
		const appPool = new FakePool();
		const opPool = new FakePool();
		registerOperatorPool(appPool, opPool);
		expect(operatorPoolFor(appPool)).toBe(opPool);
		expect(operatorPoolFor(opPool)).toBe(opPool);

		const result = await withOperatorTransaction(appPool, async () => "maintained");
		expect(result).toBe("maintained");
		expect(appPool.handedOut).toHaveLength(0);
		expect(opPool.handedOut).toHaveLength(1);
		const opClient = opPool.handedOut[0];
		expect(opClient && isOperatorClient(opClient)).toBe(true);
		expect(opClient?.release).toHaveBeenCalled();
	});

	it("keeps the legacy behaviour for unregistered pools", async () => {
		const pool = new FakePool();
		expect(operatorPoolFor(pool)).toBe(pool);
		// No operator role: any connection may assert the scope via the GUC.
		await expect(withOperatorTransaction(pool, async () => 1)).resolves.toBe(1);
		const gucCall = pool.handedOut[0]?.query.mock.calls.find(([s]) =>
			String(s).includes("set_config('app.current_tenant'"),
		);
		expect(gucCall?.[1]).toEqual(["", "on"]);
	});
});

describe("findRlsPolicyDrift", () => {
	function rowsClient(rows: unknown[]) {
		return { query: vi.fn().mockResolvedValue({ rows }) };
	}

	it("reports nothing in legacy mode without asking the database", async () => {
		const client = rowsClient([]);
		expect(await findRlsPolicyDrift(client, ["vs_assets"], null)).toEqual([]);
		expect(client.query).not.toHaveBeenCalled();
	});

	it("classifies each kind of drift", async () => {
		const tenantQual = "(tenant_id = ( SELECT current_setting('app.current_tenant'::text, true)))";
		const client = rowsClient([
			{ table: "ok", tenant_qual: tenantQual, operator_roles: ["maint"] },
			{ table: "legacy", tenant_qual: `${tenantQual} OR app.operator_scope`, operator_roles: null },
			{ table: "no_tenant", tenant_qual: null, operator_roles: ["maint"] },
			{ table: "no_operator", tenant_qual: tenantQual, operator_roles: null },
			{ table: "other_role", tenant_qual: tenantQual, operator_roles: ["someone"] },
		]);
		const drift = await findRlsPolicyDrift(
			client,
			["ok", "legacy", "no_tenant", "no_operator", "other_role"],
			"maint",
		);
		expect(drift.map((d) => d.table)).toEqual(["legacy", "no_tenant", "no_operator", "other_role"]);
		expect(drift[0]?.reason).toContain("legacy operator GUC");
	});
});

describe("operatorSeparationErrorMessage", () => {
	it("is null for an effective separation", () => {
		expect(
			operatorSeparationErrorMessage({ sameRole: false, memberOfOperator: false, ownedTables: [] }, "maint"),
		).toBeNull();
	});

	it("names every way back to the operator's rights", () => {
		const msg = operatorSeparationErrorMessage(
			{ sameRole: true, memberOfOperator: true, ownedTables: ["a", "b", "c", "d", "e", "f"] },
			"maint",
		);
		expect(
			operatorSeparationErrorMessage(
				{ sameRole: false, memberOfOperator: false, ownedTables: [], ownsSchema: true },
				"maint",
			),
		).toContain("owns the schema");
		expect(msg).toContain("same role");
		expect(msg).toContain("member of the operator role");
		expect(msg).toContain("and 1 more");
	});
});
