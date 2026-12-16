// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Operator-role separation for Extract row level security (ADR 0061).
 *
 * The legacy policy admits any session that sets `app.operator_scope`, a GUC
 * the application role can set itself. These tests pin the separated mode:
 * role-bound policies without the GUC arm on both policy shapes, the refusal
 * of operator transactions on application connections, the operator-pool
 * registry, the drift classification and the separation messages. No
 * database needed; Search carries the real-PostgreSQL proof of the shared
 * mechanism (apps/search/tests/tenant-rls-operator-role.integration.test.ts).
 */

import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkOperatorSeparation,
  EXTRACT_RLS_OPERATOR_POLICY_NAME,
  EXTRACT_RLS_POLICY_NAME,
  extractRlsTables,
  extractTenantRlsStatements,
  findRlsPolicyDrift,
  isOperatorClient,
  OperatorConnectionRequiredError,
  operatorPoolFor,
  operatorSeparationErrorMessage,
  registerOperatorPool,
  runInTenantTransaction,
  setOperatorScope,
  setTenantRlsOperatorRole,
  type TenantTxClient,
} from "../src/tenant-rls.js";

afterEach(() => {
  setTenantRlsOperatorRole(null);
});

interface Recorded {
  text: string;
  values: unknown[] | undefined;
}

function recordingClient(rows: unknown[] = []): TenantTxClient & { queries: Recorded[] } {
  const queries: Recorded[] = [];
  return {
    queries,
    async query(text: string, values?: unknown[]) {
      queries.push({ text, values });
      return { rows };
    },
  };
}

/** A pool that emits `connect` for every client it hands out, like pg's Pool. */
class FakePool extends EventEmitter {
  async connect() {
    const c = recordingClient();
    this.emit("connect", c);
    return c;
  }
}

describe("extractTenantRlsStatements in separated mode", () => {
  for (const [label, shape] of [
    ["direct", { column: "created_by_tenant" }],
    ["join", { join: true }],
  ] as const) {
    it(`${label} shape: binds maintenance to the operator role, no GUC arm`, () => {
      const table = label === "direct" ? "extract.jobs" : "extract.docpass_state";
      const statements = extractTenantRlsStatements(table, shape, "atf_extract_maint");
      const sql = statements.join("\n");
      expect(sql).not.toContain("app.operator_scope");
      expect(sql).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      const tenant = statements.find((s) =>
        s.startsWith(`CREATE POLICY ${EXTRACT_RLS_POLICY_NAME}`),
      );
      expect(tenant).toContain("(SELECT current_setting('app.current_tenant', true))");
      expect(tenant).not.toMatch(/\bOR\b/);
      const operator = statements.find((s) =>
        s.startsWith(`CREATE POLICY ${EXTRACT_RLS_OPERATOR_POLICY_NAME}`),
      );
      expect(operator).toContain('TO "atf_extract_maint"');
      expect(operator).toContain("USING (true)");
      expect(operator).toContain("WITH CHECK (true)");
    });
  }

  it("legacy mode keeps the GUC arm and removes an earlier operator policy", () => {
    const statements = extractTenantRlsStatements("extract.jobs", { column: "created_by_tenant" }, null);
    const sql = statements.join("\n");
    expect(sql).toContain("(SELECT current_setting('app.operator_scope', true)) = 'on'");
    expect(sql).toContain(
      `DROP POLICY IF EXISTS ${EXTRACT_RLS_OPERATOR_POLICY_NAME} ON extract.jobs`,
    );
    expect(
      statements.some((s) => s.startsWith(`CREATE POLICY ${EXTRACT_RLS_OPERATOR_POLICY_NAME}`)),
    ).toBe(false);
  });

  it("follows the process-wide operator role by default", () => {
    setTenantRlsOperatorRole("atf_extract_maint");
    const sql = extractTenantRlsStatements("extract.uploads", { column: "created_by_tenant" }).join("\n");
    expect(sql).toContain('TO "atf_extract_maint"');
  });

  it("refuses a role name that is not a plain identifier", () => {
    expect(() => setTenantRlsOperatorRole('x"; DROP TABLE extract.jobs; --')).toThrow(
      /only plain identifiers/,
    );
    expect(() =>
      extractTenantRlsStatements("extract.jobs", { column: "created_by_tenant" }, "bad role"),
    ).toThrow(/Refusing operator role/);
  });
});

describe("operator connections in separated mode", () => {
  it("refuses an operator transaction on an application connection, before BEGIN", async () => {
    setTenantRlsOperatorRole("atf_extract_maint");
    const client = recordingClient();
    await expect(
      runInTenantTransaction(client, { operator: true }, async () => "x"),
    ).rejects.toBeInstanceOf(OperatorConnectionRequiredError);
    // BEGIN is followed by the refusal and a ROLLBACK; nothing else ran.
    expect(client.queries.map((q) => q.text)).toEqual(["BEGIN", "ROLLBACK"]);
    await expect(setOperatorScope(client)).rejects.toBeInstanceOf(
      OperatorConnectionRequiredError,
    );
  });

  it("still runs tenant transactions on application connections", async () => {
    setTenantRlsOperatorRole("atf_extract_maint");
    const client = recordingClient();
    await expect(
      runInTenantTransaction(client, { tenantId: "t1" }, async () => "ok"),
    ).resolves.toBe("ok");
  });

  it("routes operator work to the registered operator pool", async () => {
    setTenantRlsOperatorRole("atf_extract_maint");
    const app = new FakePool();
    const op = new FakePool();
    registerOperatorPool(app, op);
    expect(operatorPoolFor(app)).toBe(op);
    expect(operatorPoolFor(op)).toBe(op);
    const opClient = await operatorPoolFor(app).connect();
    expect(isOperatorClient(opClient)).toBe(true);
    await expect(
      runInTenantTransaction(opClient, { operator: true }, async () => "swept"),
    ).resolves.toBe("swept");
    const appClient = await app.connect();
    expect(isOperatorClient(appClient)).toBe(false);
  });

  it("keeps the legacy behaviour without an operator role", async () => {
    const client = recordingClient();
    expect(operatorPoolFor(client)).toBe(client);
    await expect(
      runInTenantTransaction(client, { operator: true }, async () => "legacy"),
    ).resolves.toBe("legacy");
  });
});

describe("findRlsPolicyDrift", () => {
  it("reports nothing in legacy mode without asking the database", async () => {
    const client = recordingClient();
    expect(await findRlsPolicyDrift(client, null)).toEqual([]);
    expect(client.queries).toHaveLength(0);
  });

  it("classifies each kind of drift and passes unqualified names", async () => {
    const tenantQual = "(created_by_tenant = (SELECT current_setting('app.current_tenant'::text, true)))";
    const client = recordingClient([
      { table: "jobs", tenant_qual: null, operator_roles: null },
      { table: "uploads", tenant_qual: `(${tenantQual} OR (current_setting('app.operator_scope') = 'on'))`, operator_roles: null },
      { table: "docpass_state", tenant_qual: tenantQual, operator_roles: null },
      { table: "pages", tenant_qual: tenantQual, operator_roles: ["someone_else"] },
      { table: "fields", tenant_qual: tenantQual, operator_roles: ["atf_extract_maint"] },
    ]);
    const drift = await findRlsPolicyDrift(client, "atf_extract_maint");
    expect(drift).toEqual([
      { table: "extract.jobs", reason: `policy ${EXTRACT_RLS_POLICY_NAME} missing` },
      { table: "extract.uploads", reason: "legacy operator GUC arm present" },
      { table: "extract.docpass_state", reason: `policy ${EXTRACT_RLS_OPERATOR_POLICY_NAME} missing` },
      { table: "extract.pages", reason: `policy ${EXTRACT_RLS_OPERATOR_POLICY_NAME} bound to someone_else` },
    ]);
    const names = client.queries[0]?.values?.[0] as string[];
    expect(names).toHaveLength(extractRlsTables().length);
    expect(names.every((n) => !n.includes("."))).toBe(true);
  });
});

describe("checkOperatorSeparation", () => {
  it("maps the catalog row and never counts the same role as a membership", async () => {
    const client = recordingClient([
      { same_role: true, member_of: true, owns_schema: true, owned: ["jobs"] },
    ]);
    expect(await checkOperatorSeparation(client, "atf_extract_maint")).toEqual({
      sameRole: true,
      memberOfOperator: false,
      ownedTables: ["jobs"],
      ownsSchema: true,
    });
    expect(client.queries[0]?.values).toEqual(["atf_extract_maint", "extract"]);
  });

  it("maps a clean role and a NULL owned-table list", async () => {
    const client = recordingClient([
      { same_role: false, member_of: false, owns_schema: false, owned: null },
    ]);
    expect(await checkOperatorSeparation(client, "atf_extract_maint")).toEqual({
      sameRole: false,
      memberOfOperator: false,
      ownedTables: [],
      ownsSchema: false,
    });
  });
});

describe("operatorSeparationErrorMessage", () => {
  const clean = { sameRole: false, memberOfOperator: false, ownedTables: [], ownsSchema: false };

  it("is null for an effective separation", () => {
    expect(operatorSeparationErrorMessage(clean, "atf_extract_maint")).toBeNull();
  });

  it("names every way back to the operator's rights", () => {
    const msg = operatorSeparationErrorMessage(
      {
        sameRole: false,
        memberOfOperator: true,
        ownedTables: ["a", "b", "c", "d", "e", "f", "g"],
        ownsSchema: true,
      },
      "atf_extract_maint",
    );
    expect(msg).toContain("member of the operator role");
    expect(msg).toContain("a, b, c, d, e and 2 more");
    expect(msg).toContain("owns the extract schema");
    expect(msg).toContain("EXTRACT_DATABASE_URL");
    expect(msg).toContain("Operator-role separation for row level security");
  });

  it("reports the same role once, without a redundant schema-owner line", () => {
    const msg = operatorSeparationErrorMessage(
      { ...clean, sameRole: true, ownsSchema: true },
      "atf_extract_maint",
    );
    expect(msg).toContain("connect as the same role");
    expect(msg).not.toContain("owns the extract schema");
  });
});
