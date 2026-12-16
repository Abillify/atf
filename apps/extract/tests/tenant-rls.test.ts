// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * tenant-rls.test.ts
 *
 * Unit tests for the Extract row level security primitives (ADR 0061, mirroring the Search
 * tests): the policy-statement builders, the GUC
 * helpers, the tenant transaction wrapper, the ambient scope, and the startup
 * role check — all against fake clients, no database required. The live
 * proof is `tenant-rls.integration.test.ts`.
 */

import { describe, expect, it } from "vitest";
import {
  checkConnectionRlsRole,
  EXTRACT_RLS_DIRECT_TABLES,
  EXTRACT_RLS_JOIN_TABLES,
  EXTRACT_RLS_POLICY_NAME,
  extractDirectRlsStatements,
  extractJoinRlsStatements,
  extractTenantRlsStatements,
  getDbScope,
  rlsRoleErrorMessage,
  runInTenantTransaction,
  runWithDbScope,
  setOperatorScope,
  setTenantGucs,
  type TenantTxClient,
} from "../src/tenant-rls.js";
import {
  checkRlsOnboarding,
  enumerateTenantTables,
  type RlsQueryClient,
} from "../src/rls-onboarding.js";

// ─── fakes ──────────────────────────────────────────────────────────────────

interface Recorded {
  text: string;
  values: unknown[] | undefined;
}

/** A client that records every query and returns canned rows. */
function recordingClient(
  respond: (text: string) => unknown[] = () => [],
): { client: TenantTxClient; queries: Recorded[] } {
  const queries: Recorded[] = [];
  return {
    queries,
    client: {
      async query(text: string, values?: unknown[]) {
        queries.push({ text, values });
        return { rows: respond(text) };
      },
    },
  };
}

/** A client whose query matching `failWhen` throws, recording the order. */
function failingClient(
  failWhen: (text: string) => boolean,
): { client: TenantTxClient; queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    client: {
      async query(text: string) {
        queries.push(text);
        if (failWhen(text)) throw new Error("boom");
        return { rows: [] };
      },
    },
  };
}

// ─── policy statement builders ──────────────────────────────────────────────

describe("extract RLS policy statements", () => {
  it("direct shape: ENABLE + FORCE + idempotent policy on the tenant column", () => {
    const statements = extractDirectRlsStatements("extract.jobs");
    const joined = statements.join("\n");
    expect(joined).toContain("ALTER TABLE extract.jobs ENABLE ROW LEVEL SECURITY");
    // FORCE is mandatory: Extract owns its tables and an owner otherwise
    // reads and writes regardless of any policy.
    expect(joined).toContain("ALTER TABLE extract.jobs FORCE ROW LEVEL SECURITY");
    expect(joined).toContain(
      `DROP POLICY IF EXISTS ${EXTRACT_RLS_POLICY_NAME} ON extract.jobs`,
    );
    expect(joined).toContain(`CREATE POLICY ${EXTRACT_RLS_POLICY_NAME} ON extract.jobs`);
    // The predicate matches the column that actually exists on jobs and the
    // operator arm; both via transaction-safe current_setting(..., true),
    // wrapped in a scalar sub-select so Postgres evaluates it once per statement.
    expect(joined).toContain(
      "created_by_tenant = (SELECT current_setting('app.current_tenant', true))",
    );
    expect(joined).toContain(
      "(SELECT current_setting('app.operator_scope', true)) = 'on'",
    );
    // USING and WITH CHECK enforce the same rule (read = write).
    expect(joined).toContain("USING");
    expect(joined).toContain("WITH CHECK");
  });

  it("direct shape covers every declared column mapping", () => {
    for (const [table, column] of Object.entries(EXTRACT_RLS_DIRECT_TABLES)) {
      const joined = extractDirectRlsStatements(table).join("\n");
      expect(joined).toContain(`${column} = (SELECT current_setting('app.current_tenant', true))`);
    }
  });

  it("unknown table has no direct mapping and fails loudly", () => {
    expect(() => extractDirectRlsStatements("extract.nope")).toThrow(
      /no direct tenant column mapping/,
    );
  });

  it("join shape: child inherits its tenant through the jobs FK", () => {
    for (const table of EXTRACT_RLS_JOIN_TABLES) {
      const joined = extractJoinRlsStatements(table).join("\n");
      expect(joined).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      expect(joined).toContain("EXISTS");
      expect(joined).toContain("FROM extract.jobs j");
      expect(joined).toContain(`j.id = ${table}.job_id`);
      expect(joined).toContain(
        "j.created_by_tenant = (SELECT current_setting('app.current_tenant', true))",
      );
    }
  });

  it("undeclared table is not a join-policy table and fails loudly", () => {
    expect(() => extractJoinRlsStatements("extract.jobs")).toThrow(
      /not a declared join-policy table/,
    );
  });

  it("the generic builder dispatches on the shape argument", () => {
    const direct = extractTenantRlsStatements("extract.uploads", {
      column: "created_by_tenant",
    }).join("\n");
    expect(direct).toContain("created_by_tenant = (SELECT current_setting");
    const join = extractTenantRlsStatements("extract.docpass_state", {
      join: true,
    }).join("\n");
    expect(join).toContain("EXISTS");
  });
});

// ─── GUC helpers ─────────────────────────────────────────────────────────────

describe("setTenantGucs", () => {
  it("binds both GUCs parameter-bound and transaction-local", async () => {
    const { client, queries } = recordingClient();
    await setTenantGucs(client, { tenantId: "tenant-a" });
    expect(queries).toHaveLength(1);
    const { text, values } = queries[0] as Recorded;
    // Never interpolate the tenant id — it is caller data.
    expect(text).not.toContain("tenant-a");
    expect(text).toContain("set_config('app.current_tenant', $1, true)");
    expect(text).toContain("set_config('app.operator_scope', $2, true)");
    expect(values).toEqual(["tenant-a", "off"]);
  });

  it("the operator context sets the operator arm and an empty tenant", async () => {
    const { client, queries } = recordingClient();
    await setTenantGucs(client, { operator: true });
    expect(queries[0]?.values).toEqual(["", "on"]);
  });

  it("no context at all means both arms off — fail closed", async () => {
    const { client, queries } = recordingClient();
    await setTenantGucs(client, {});
    expect(queries[0]?.values).toEqual(["", "off"]);
  });
});

describe("setOperatorScope", () => {
  it("turns the operator arm on, transaction-local", async () => {
    const { client, queries } = recordingClient();
    await setOperatorScope(client);
    expect(queries[0]?.text).toContain(
      "set_config('app.operator_scope', 'on', true)",
    );
  });
});

// ─── tenant transaction wrapper ─────────────────────────────────────────────

describe("runInTenantTransaction", () => {
  it("wraps the operation in BEGIN / GUCs / COMMIT", async () => {
    const { client, queries } = recordingClient();
    const result = await runInTenantTransaction(
      client,
      { tenantId: "t" },
      async () => "value",
    );
    expect(result).toBe("value");
    expect(queries[0]?.text).toBe("BEGIN");
    expect(queries[1]?.text).toContain("set_config('app.current_tenant'");
    expect(queries.at(-1)?.text).toBe("COMMIT");
  });

  it("applies a statement timeout as SET LOCAL with an integer only", async () => {
    const { client, queries } = recordingClient();
    await runInTenantTransaction(
      client,
      { tenantId: "t", statementTimeoutMs: 2500.7 },
      async () => undefined,
    );
    expect(queries.some((q) => q.text === "SET LOCAL statement_timeout = 2500")).toBe(true);
  });

  it("rolls back and rethrows the ORIGINAL error", async () => {
    const { client, queries } = failingClient((t) => t.includes("set_config"));
    await expect(
      runInTenantTransaction(client, { tenantId: "t" }, async () => undefined),
    ).rejects.toThrow("boom");
    expect(queries).toContain("BEGIN");
    expect(queries).toContain("ROLLBACK");
  });

  it("a failing ROLLBACK never masks the original error", async () => {
    const queries: string[] = [];
    const client: TenantTxClient = {
      async query(text: string) {
        queries.push(text);
        if (text.includes("set_config")) throw new Error("original failure");
        if (text === "ROLLBACK") throw new Error("connection broken");
        return { rows: [] };
      },
    };
    await expect(
      runInTenantTransaction(client, { tenantId: "t" }, async () => undefined),
    ).rejects.toThrow("original failure");
    expect(queries).toContain("ROLLBACK");
  });
});

// ─── ambient scope ───────────────────────────────────────────────────────────

describe("runWithDbScope / getDbScope", () => {
  it("is undefined outside any scope (the store treats that as fail closed)", () => {
    expect(getDbScope()).toBeUndefined();
  });

  it("exposes the tenant scope inside the callback", () => {
    runWithDbScope({ tenantId: "a" }, () => {
      expect(getDbScope()).toEqual({ tenantId: "a" });
    });
    expect(getDbScope()).toBeUndefined();
  });

  it("a nested scope shadows the outer one and restores on exit", () => {
    runWithDbScope({ operator: true }, () => {
      expect(getDbScope()).toEqual({ operator: true });
      runWithDbScope({ tenantId: "b" }, () => {
        expect(getDbScope()).toEqual({ tenantId: "b" });
      });
      expect(getDbScope()).toEqual({ operator: true });
    });
  });
});

// ─── startup role check ──────────────────────────────────────────────────────

describe("checkConnectionRlsRole", () => {
  function roleClient(rows: Array<{ rolsuper: boolean; rolbypassrls: boolean }>) {
    return recordingClient(() => rows);
  }

  it("reads the superuser flag of the current role", async () => {
    const { client, queries } = roleClient([{ rolsuper: true, rolbypassrls: false }]);
    const flags = await checkConnectionRlsRole(client);
    expect(flags).toEqual({ found: true, superuser: true, bypassrls: false });
    expect(queries[0]?.text).toContain("rolbypassrls");
    expect(queries[0]?.text).toContain("current_user");
  });

  it("reads the BYPASSRLS flag", async () => {
    const { client } = roleClient([{ rolsuper: false, rolbypassrls: true }]);
    expect(await checkConnectionRlsRole(client)).toEqual({
      found: true,
      superuser: false,
      bypassrls: true,
    });
  });

  it("a least-privilege role is clean", async () => {
    const { client } = roleClient([{ rolsuper: false, rolbypassrls: false }]);
    expect(await checkConnectionRlsRole(client)).toEqual({
      found: true,
      superuser: false,
      bypassrls: false,
    });
  });

  it("an unresolvable role is not-found and must fail closed upstream", async () => {
    const { client } = roleClient([]);
    expect(await checkConnectionRlsRole(client)).toEqual({
      found: false,
      superuser: false,
      bypassrls: false,
    });
  });
});

describe("rlsRoleErrorMessage", () => {
  it("names the superuser case and the way out", () => {
    const msg = rlsRoleErrorMessage({ found: true, superuser: true, bypassrls: false });
    expect(msg).toContain("superuser");
    expect(msg).toContain("TENANT_RLS_REQUIRED");
  });

  it("names BYPASSRLS explicitly", () => {
    const msg = rlsRoleErrorMessage({ found: true, superuser: false, bypassrls: true });
    expect(msg).toContain("BYPASSRLS");
  });

  it("an unresolvable role reports an unverifiable posture, not an all-clear", () => {
    const msg = rlsRoleErrorMessage({ found: false, superuser: false, bypassrls: false });
    expect(msg).toContain("could not be resolved");
    expect(msg).toContain("unverifiable");
  });
});

// ─── onboarding status (fake client) ─────────────────────────────────────────

interface RlsClassRow {
  relname: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
}

function onboardingClient(opts: {
  classRows?: RlsClassRow[];
  policyTables?: string[];
  roleRow?: { rolsuper: boolean; rolbypassrls: boolean } | null;
}): RlsQueryClient {
  return {
    async query<T>(text: string): Promise<{ rows: T[] }> {
      if (text.includes("pg_class")) return { rows: (opts.classRows ?? []) as T[] };
      if (text.includes("pg_policies")) {
        return { rows: (opts.policyTables ?? []).map((t) => ({ tablename: t })) as T[] };
      }
      // Order matters: the role-check query also mentions pg_roles.
      if (text.includes("rolsuper")) {
        return { rows: (opts.roleRow ? [opts.roleRow] : []) as T[] };
      }
      if (text.includes("pg_roles WHERE rolname")) {
        return { rows: [{ exists: false }] as T[] };
      }
      if (text.includes("COUNT(DISTINCT created_by_tenant")) {
        return { rows: [{ count: 0 }] as T[] };
      }
      return { rows: [] };
    },
  };
}

function allClassRows(
  override?: (bare: string) => Partial<RlsClassRow>,
): RlsClassRow[] {
  return enumerateTenantTables().map((table) => {
    const bare = table.split(".").pop() as string;
    return {
      relname: bare,
      relrowsecurity: true,
      relforcerowsecurity: true,
      ...override?.(bare),
    };
  });
}

describe("checkRlsOnboarding", () => {
  it("enumerates every declared tenant table, sorted", () => {
    const tables = enumerateTenantTables();
    expect(tables).toContain("extract.jobs");
    expect(tables).toContain("extract.page_stages");
    expect(tables).toContain("extract.erasure_ledger");
    expect(tables).toContain("extract.vision_daily_usage");
    expect([...tables].sort()).toEqual(tables);
  });

  it("reports full enforcement when every table is enabled, forced and covered", async () => {
    const bare = enumerateTenantTables().map((t) => t.split(".").pop() as string);
    const status = await checkRlsOnboarding(
      onboardingClient({
        classRows: allClassRows(),
        policyTables: bare,
        roleRow: { rolsuper: false, rolbypassrls: false },
      }),
    );
    expect(status.fullyEnforced).toBe(true);
    expect(status.missingTables).toEqual([]);
    expect(status.roleBypassesRls).toBe(false);
  });

  it("a table without FORCE is a gap (owner bypass stays open)", async () => {
    const status = await checkRlsOnboarding(
      onboardingClient({
        classRows: allClassRows((b) => (b === "jobs" ? { relforcerowsecurity: false } : {})),
        policyTables: enumerateTenantTables().map((t) => t.split(".").pop() as string),
        roleRow: { rolsuper: false, rolbypassrls: false },
      }),
    );
    expect(status.fullyEnforced).toBe(false);
    expect(status.tables.find((t) => t.table === "extract.jobs")?.forced).toBe(false);
  });

  it("a missing policy is a gap even when RLS is enabled", async () => {
    const bare = enumerateTenantTables()
      .map((t) => t.split(".").pop() as string)
      .filter((t) => t !== "uploads");
    const status = await checkRlsOnboarding(
      onboardingClient({
        classRows: allClassRows(),
        policyTables: bare,
        roleRow: { rolsuper: false, rolbypassrls: false },
      }),
    );
    expect(status.fullyEnforced).toBe(false);
    expect(status.tables.find((t) => t.table === "extract.uploads")?.policyPresent).toBe(false);
  });

  it("an absent table is reported separately, not as an enforcement gap", async () => {
    const rows = allClassRows().filter((r) => r.relname !== "asset_outbox");
    const status = await checkRlsOnboarding(
      onboardingClient({
        classRows: rows,
        policyTables: rows.map((r) => r.relname),
        roleRow: { rolsuper: false, rolbypassrls: false },
      }),
    );
    expect(status.missingTables).toEqual(["extract.asset_outbox"]);
    // The remaining tables are fully covered — the fresh-DB case where
    // migration 6 has not created the last table yet.
    expect(status.fullyEnforced).toBe(true);
  });

  it("an empty database is NOT reported as enforced", async () => {
    const status = await checkRlsOnboarding(
      onboardingClient({ classRows: [], roleRow: { rolsuper: false, rolbypassrls: false } }),
    );
    expect(status.fullyEnforced).toBe(false);
  });

  it("a bypassing connection role is flagged even with perfect policies", async () => {
    const bare = enumerateTenantTables().map((t) => t.split(".").pop() as string);
    const status = await checkRlsOnboarding(
      onboardingClient({
        classRows: allClassRows(),
        policyTables: bare,
        roleRow: { rolsuper: true, rolbypassrls: false },
      }),
    );
    expect(status.fullyEnforced).toBe(true);
    expect(status.roleBypassesRls).toBe(true);
  });

  it("an unresolvable role counts as bypassing (fail closed)", async () => {
    const status = await checkRlsOnboarding(
      onboardingClient({ classRows: allClassRows(), policyTables: [], roleRow: null }),
    );
    expect(status.role.found).toBe(false);
    expect(status.roleBypassesRls).toBe(true);
  });
});
