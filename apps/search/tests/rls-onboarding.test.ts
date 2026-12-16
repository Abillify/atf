// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the Search RLS onboarding helper (`src/rls-onboarding.ts`).
 *
 * All I/O is faked via a minimal query client that dispatches on the SQL
 * text — no real Postgres is needed to exercise the decision logic. The
 * real-database behaviour of the policy itself is covered by the RLS
 * integration suites (migrations, endpoint families).
 */

import { describe, expect, it } from "vitest";
import {
  appRoleStatements,
  applyRlsOnboarding,
  checkRlsOnboarding,
  DEFAULT_SEARCH_APP_ROLE,
  enumerateTenantTables,
  type RlsQueryClient,
} from "../src/rls-onboarding.js";
import {
  RLS_GLOBAL_TENANT_TABLES,
  RLS_POLICY_NAME,
} from "../src/tenant-rls.js";

interface RlsClassRow {
  relname: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
}

interface FakeState {
  /** Registry rows; `null` simulates a missing vs_collection_config. */
  collectionTables: string[] | null;
  /** Existing tables as pg_class would report them. */
  classRows: RlsClassRow[];
  /** Tables that carry the isolation policy. */
  policyTables: string[];
  role: { rolsuper: boolean; rolbypassrls: boolean } | null;
  appRoleExists: boolean;
  /** Distinct tenants in vs_revisions; `null` makes the count query throw. */
  tenantCount: number | null;
  /** Every statement the module sends, in order. */
  statements: string[];
}

function createFakeClient(state: FakeState): RlsQueryClient {
  return {
    async query<T = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<{ rows: T[] }> {
      const t = text.trim();
      state.statements.push(t);
      if (t.startsWith("SELECT collection_table")) {
        if (state.collectionTables === null) {
          throw new Error('relation "vs_collection_config" does not exist');
        }
        return {
          rows: state.collectionTables.map((collection_table) => ({
            collection_table,
          })) as unknown as T[],
        };
      }
      if (t.startsWith("SELECT c.relname")) {
        const wanted = new Set((values?.[0] as string[]) ?? []);
        return {
          rows: state.classRows.filter((r) => wanted.has(r.relname)) as unknown as T[],
        };
      }
      if (t.startsWith("SELECT tablename")) {
        expect(values?.[0]).toBe(RLS_POLICY_NAME);
        return {
          rows: state.policyTables.map((tablename) => ({ tablename })) as unknown as T[],
        };
      }
      if (t.includes("rolsuper")) {
        return { rows: (state.role ? [state.role] : []) as unknown as T[] };
      }
      if (t.startsWith("SELECT EXISTS")) {
        expect(values?.[0]).toBe(DEFAULT_SEARCH_APP_ROLE);
        return { rows: [{ exists: state.appRoleExists }] as unknown as T[] };
      }
      if (t.startsWith("SELECT COUNT(DISTINCT tenant_id")) {
        if (state.tenantCount === null) {
          throw new Error('permission denied for table vs_revisions');
        }
        return { rows: [{ count: state.tenantCount }] as unknown as T[] };
      }
      // BEGIN / COMMIT / ROLLBACK / set_config — no rows.
      // DDL mutates the fake state so the post-apply re-verification in
      // applyRlsOnboarding sees the same world a real database would.
      const enableMatch = t.match(/ALTER TABLE "([^"]+)" ENABLE ROW LEVEL SECURITY/);
      if (enableMatch) {
        const row = state.classRows.find((r) => r.relname === enableMatch[1]);
        if (row) row.relrowsecurity = true;
      }
      const forceMatch = t.match(/ALTER TABLE "([^"]+)" FORCE ROW LEVEL SECURITY/);
      if (forceMatch) {
        const row = state.classRows.find((r) => r.relname === forceMatch[1]);
        if (row) row.relforcerowsecurity = true;
      }
      const policyMatch = t.match(/CREATE POLICY \S+ ON "([^"]+)"/);
      if (policyMatch && !state.policyTables.includes(policyMatch[1])) {
        state.policyTables.push(policyMatch[1]);
      }
      return { rows: [] };
    },
  };
}

function classRow(table: string, enabled = true, forced = true): RlsClassRow {
  return { relname: table, relrowsecurity: enabled, relforcerowsecurity: forced };
}

/** All global tables exist, enforced and carry the policy; clean role. */
function healthyState(over: Partial<FakeState> = {}): FakeState {
  return {
    collectionTables: [],
    classRows: RLS_GLOBAL_TENANT_TABLES.map((t) => classRow(t)),
    policyTables: [...RLS_GLOBAL_TENANT_TABLES],
    role: { rolsuper: false, rolbypassrls: false },
    appRoleExists: true,
    tenantCount: 1,
    statements: [],
    ...over,
  };
}

describe("enumerateTenantTables", () => {
  it("returns the global tables when the registry does not exist yet", async () => {
    const client = createFakeClient(healthyState({ collectionTables: null }));
    const tables = await enumerateTenantTables(client);
    expect(tables).toEqual([...RLS_GLOBAL_TENANT_TABLES].sort());
  });

  it("adds registered collection tables, skipping empty names", async () => {
    const client = createFakeClient(
      healthyState({ collectionTables: ["vc_alpha", "vc_beta", ""] }),
    );
    const tables = await enumerateTenantTables(client);
    expect(tables).toContain("vc_alpha");
    expect(tables).toContain("vc_beta");
    expect(tables.filter((t) => t === "").length).toBe(0);
  });
});

describe("checkRlsOnboarding", () => {
  it("reports fullyEnforced when every existing table is enabled, forced and has the policy", async () => {
    const status = await checkRlsOnboarding(createFakeClient(healthyState()));
    expect(status.fullyEnforced).toBe(true);
    expect(status.tables.length).toBe(RLS_GLOBAL_TENANT_TABLES.length);
    expect(status.missingTables).toEqual([]);
    expect(status.roleBypassesRls).toBe(false);
    expect(status.appRoleConfigured).toBe(true);
    expect(status.multiTenantDetected).toBe(false);
    expect(status.tenantCount).toBe(1);
  });

  it("includes registered collection tables in the report", async () => {
    const state = healthyState({ collectionTables: ["vc_alpha"] });
    state.classRows.push(classRow("vc_alpha"));
    state.policyTables.push("vc_alpha");
    const status = await checkRlsOnboarding(createFakeClient(state));
    expect(status.tables.map((t) => t.table)).toContain("vc_alpha");
    expect(status.fullyEnforced).toBe(true);
  });

  it("treats a not-yet-created global table as missing, not as a gap", async () => {
    const state = healthyState();
    state.classRows = state.classRows.filter((r) => r.relname !== "vs_visual_pages");
    state.policyTables = state.policyTables.filter((t) => t !== "vs_visual_pages");
    const status = await checkRlsOnboarding(createFakeClient(state));
    expect(status.missingTables).toContain("vs_visual_pages");
    expect(status.fullyEnforced).toBe(true);
  });

  it("a registry row whose table was dropped out of band is missing, not enforced=false", async () => {
    const state = healthyState({ collectionTables: ["vc_ghost"] });
    const status = await checkRlsOnboarding(createFakeClient(state));
    expect(status.missingTables).toContain("vc_ghost");
    expect(status.tables.map((t) => t.table)).not.toContain("vc_ghost");
  });

  it("reports a gap when the policy is missing even though RLS is enabled", async () => {
    const state = healthyState();
    state.policyTables = state.policyTables.filter((t) => t !== "vs_assets");
    const status = await checkRlsOnboarding(createFakeClient(state));
    expect(status.fullyEnforced).toBe(false);
    const assets = status.tables.find((t) => t.table === "vs_assets");
    expect(assets?.enabled).toBe(true);
    expect(assets?.policyPresent).toBe(false);
  });

  it("reports a gap when FORCE is missing (owner would bypass)", async () => {
    const state = healthyState();
    state.classRows = state.classRows.map((r) =>
      r.relname === "vs_revisions" ? classRow("vs_revisions", true, false) : r,
    );
    const status = await checkRlsOnboarding(createFakeClient(state));
    expect(status.fullyEnforced).toBe(false);
    expect(status.tables.find((t) => t.table === "vs_revisions")?.forced).toBe(false);
  });

  it("flags a superuser or BYPASSRLS connection role as bypassing RLS", async () => {
    const superuser = await checkRlsOnboarding(
      createFakeClient(healthyState({ role: { rolsuper: true, rolbypassrls: false } })),
    );
    expect(superuser.fullyEnforced).toBe(true);
    expect(superuser.roleBypassesRls).toBe(true);

    const bypass = await checkRlsOnboarding(
      createFakeClient(healthyState({ role: { rolsuper: false, rolbypassrls: true } })),
    );
    expect(bypass.roleBypassesRls).toBe(true);
  });

  it("treats an unresolvable role as bypassing (fail closed)", async () => {
    const status = await checkRlsOnboarding(createFakeClient(healthyState({ role: null })));
    expect(status.role.found).toBe(false);
    expect(status.roleBypassesRls).toBe(true);
  });

  it("detects a multi-tenant deployment via the operator-scoped count", async () => {
    const state = healthyState({ tenantCount: 3 });
    const status = await checkRlsOnboarding(createFakeClient(state));
    expect(status.multiTenantDetected).toBe(true);
    expect(status.tenantCount).toBe(3);
    // The count must run inside a transaction with the operator GUC set —
    // with FORCE RLS the owner would otherwise count zero rows.
    expect(state.statements).toContain("BEGIN");
    expect(
      state.statements.some((s) =>
        s.includes("set_config('app.operator_scope', 'on', true)"),
      ),
    ).toBe(true);
  });

  it("leaves the tenant signal undefined when the count fails", async () => {
    const state = healthyState({ tenantCount: null });
    const status = await checkRlsOnboarding(createFakeClient(state));
    expect(status.multiTenantDetected).toBeUndefined();
    expect(status.tenantCount).toBeUndefined();
    // A failed count must still roll its transaction back.
    expect(state.statements.filter((s) => s === "ROLLBACK").length).toBe(1);
  });
});

describe("applyRlsOnboarding", () => {
  it("refuses to run without explicit confirm: true", async () => {
    const state = healthyState();
    await expect(
      applyRlsOnboarding(createFakeClient(state), {
        confirm: false as true,
      }),
    ).rejects.toThrow(/confirm: true/);
    expect(state.statements.filter((s) => s.includes("ROW LEVEL SECURITY")).length).toBe(0);
  });

  it("applies the five legacy policy statements per existing table and skips missing ones", async () => {
    const state = healthyState({ collectionTables: ["vc_alpha"] });
    state.classRows.push(classRow("vc_alpha"));
    // vs_invocation_ledger not created yet:
    state.classRows = state.classRows.filter((r) => r.relname !== "vs_invocation_ledger");
    const result = await applyRlsOnboarding(createFakeClient(state), { confirm: true });

    const ddl = state.statements.filter((s) => s.includes("ROW LEVEL SECURITY") || s.includes("POLICY"));
    const expectedTables = RLS_GLOBAL_TENANT_TABLES.length - 1 + 1; // minus ledger, plus vc_alpha
    // ENABLE, FORCE, DROP tenant policy, DROP operator policy, CREATE (legacy mode).
    expect(ddl.length).toBe(expectedTables * 5);
    expect(state.statements.some((s) => s.includes('"vc_alpha"') && s.includes("ENABLE ROW LEVEL SECURITY"))).toBe(true);
    expect(state.statements.some((s) => s.includes("vs_invocation_ledger"))).toBe(false);
    expect(result.statementsApplied).toBe(expectedTables * 5);
    expect(result.status.fullyEnforced).toBe(true);
  });

  it("ensures the least-privilege role only when createAppRole is set", async () => {
    const state = healthyState({ appRoleExists: false });
    const result = await applyRlsOnboarding(createFakeClient(state), {
      confirm: true,
      createAppRole: true,
    });
    expect(result.statementsApplied).toBe(
      RLS_GLOBAL_TENANT_TABLES.length * 5 + appRoleStatements(DEFAULT_SEARCH_APP_ROLE).length,
    );
    expect(state.statements.some((s) => s.includes(`CREATE ROLE ${DEFAULT_SEARCH_APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS`))).toBe(true);
    expect(state.statements.some((s) => s.includes("ALTER DEFAULT PRIVILEGES"))).toBe(true);
  });

  it("refuses DDL for a registry table name that is not a plain identifier", async () => {
    const bad = 'vc_bad"; DROP TABLE x;--';
    const state = healthyState({ collectionTables: [bad] });
    // The hostile name exists in pg_class (out-of-band creation) — the
    // identifier guard must still refuse to interpolate it.
    state.classRows.push(classRow(bad));
    await expect(
      applyRlsOnboarding(createFakeClient(state), { confirm: true }),
    ).rejects.toThrow(/refusing to emit DDL/);
    expect(
      state.statements.filter((s) => s.includes("ROW LEVEL SECURITY") || s.includes("POLICY")).length,
    ).toBe(0);
  });

  it("refuses a role name that is not a plain identifier", async () => {
    const state = healthyState();
    await expect(
      applyRlsOnboarding(createFakeClient(state), {
        confirm: true,
        createAppRole: true,
        appRoleName: "bad role; --",
      }),
    ).rejects.toThrow(/refusing to create role/);
  });
});

describe("appRoleStatements", () => {
  it("is idempotent and least-privilege shaped", () => {
    const stmts = appRoleStatements("atf_search_app");
    expect(stmts.some((s) => s.includes("IF NOT EXISTS"))).toBe(true);
    expect(stmts.some((s) => s.includes("NOSUPERUSER NOBYPASSRLS"))).toBe(true);
    // The app role must never get BYPASSRLS or ownership grants.
    expect(stmts.some((s) => /GRANT.*(OWNER|BYPASSRLS)/.test(s))).toBe(false);
  });
});
