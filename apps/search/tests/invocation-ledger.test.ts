// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "vitest";
import { tenantScope } from "../src/access-scope.js";
import { invocationFingerprint, MemoryInvocationLedger, PostgresInvocationLedger, type PostgresInvocationExecutor } from "../src/invocation-ledger.js";

const SCOPE = tenantScope("acme");

describe("InvocationLedger", () => {
  it("creates stable fingerprints independent of object key order", () => {
    expect(invocationFingerprint("ingest", { b: 2, a: { y: 2, x: 1 } }, "exec"))
      .toBe(invocationFingerprint("ingest", { a: { x: 1, y: 2 }, b: 2 }, "exec"));
    expect(invocationFingerprint("ingest", { a: 1 }, "exec")).not.toBe(invocationFingerprint("delete_document", { a: 1 }, "exec"));
  });

  it("atomically claims, rejects in-flight reuse, and replays committed results", async () => {
    const ledger = new MemoryInvocationLedger();
    const [first, second] = await Promise.all([ledger.claim(SCOPE, "key", "fp"), ledger.claim(SCOPE, "key", "fp")]);
    expect([first.kind, second.kind].sort()).toEqual(["claimed", "in_flight"]);
    await ledger.transition(SCOPE, "key", "fp", "running");
    await ledger.transition(SCOPE, "key", "fp", "committed", { value: 42 });
    await expect(ledger.claim(SCOPE, "key", "fp")).resolves.toMatchObject({ kind: "replay", record: { result: { value: 42 } } });
  });

  it("reports payload mismatch and terminal unknown outcomes", async () => {
    const ledger = new MemoryInvocationLedger();
    await ledger.claim(SCOPE, "key", "original");
    await expect(ledger.claim(SCOPE, "key", "different")).resolves.toMatchObject({ kind: "mismatch" });
    await ledger.transition(SCOPE, "key", "original", "outcome_unknown");
    await expect(ledger.claim(SCOPE, "key", "original")).resolves.toMatchObject({ kind: "terminal", record: { state: "outcome_unknown" } });
  });

  it("initializes and classifies durable PostgreSQL claims", async () => {
    const calls: Array<{ sql: string; params?: readonly unknown[]; scope?: { tenantId?: string; operator?: boolean } }> = [];
    const responses = [
      { rows: [], rowCount: 0 }, // CREATE TABLE
      { rows: [], rowCount: 0 }, // CREATE INDEX
      // ADR 0061: the five tenant-isolation policy statements (legacy mode).
      { rows: [], rowCount: 0 }, // ENABLE ROW LEVEL SECURITY
      { rows: [], rowCount: 0 }, // FORCE ROW LEVEL SECURITY
      { rows: [], rowCount: 0 }, // DROP POLICY IF EXISTS atf_tenant_isolation
      { rows: [], rowCount: 0 }, // DROP POLICY IF EXISTS atf_operator_access
      { rows: [], rowCount: 0 }, // CREATE POLICY
      { rows: [], rowCount: 2 }, // retention sweep
      { rows: [{ key: "key", fingerprint: "fp", state: "pending", result: null, updated_at: new Date(), inserted: true }], rowCount: 1 },
      { rows: [], rowCount: 0 },
      { rows: [{ key: "key", fingerprint: "fp", state: "committed", result: { value: 42 }, updated_at: new Date() }], rowCount: 1 },
    ];
    const executor: PostgresInvocationExecutor = {
      async queryInvocationLedger(sql, params, scope) {
        calls.push({ sql, params, scope });
        return responses.shift();
      },
    };
    const ledger = new PostgresInvocationLedger(executor, 60_000);
    expect(ledger.durability).toBe("postgres");
    await ledger.initialize();
    await expect(ledger.claim(SCOPE, "key", "fp")).resolves.toMatchObject({ kind: "claimed" });
    await expect(ledger.claim(SCOPE, "key", "fp")).resolves.toMatchObject({ kind: "replay", record: { result: { value: 42 } } });
    expect(calls[0].sql).toContain("CREATE TABLE IF NOT EXISTS vs_invocation_ledger");
    // the fresh table is created with the tenant-scoped PK directly.
    expect(calls[0].sql).toContain("PRIMARY KEY (tenant_id, key)");
    expect(calls[2].sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(calls[3].sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(calls[4].sql).toContain("DROP POLICY IF EXISTS atf_tenant_isolation");
    expect(calls[5].sql).toContain("DROP POLICY IF EXISTS atf_operator_access");
    expect(calls[6].sql).toContain("CREATE POLICY atf_tenant_isolation");
    expect(calls[7].sql).toContain("expires_at <= now()");
    expect(calls[8].sql).toContain("ON CONFLICT (tenant_id, key) DO UPDATE");
    // ADR 0061: DDL and the retention sweep run under the explicit
    // operator scope; claims carry the caller's tenant.
    expect(calls[0].scope?.operator).toBe(true);
    expect(calls[0].scope?.tenantId).toBeUndefined();
    expect(calls[2].scope?.operator).toBe(true);
    expect(calls[7].scope?.operator).toBe(true);
    expect(calls[8].scope?.tenantId).toBe("acme");
    expect(calls[8].scope?.operator).toBeUndefined();
    // the claim writes the scope's tenant into the row.
    expect(calls[8].params?.[3]).toBe("acme");
  });

  it("uses fingerprint/state compare-and-transition and fails on conflicts", async () => {
    const calls: Array<{ sql: string; params?: readonly unknown[]; scope?: { tenantId?: string } }> = [];
    const executor: PostgresInvocationExecutor = {
      async queryInvocationLedger(sql, params, scope) {
        calls.push({ sql, params, scope });
        return { rows: [], rowCount: 0 };
      },
    };
    const ledger = new PostgresInvocationLedger(executor);
    await expect(ledger.transition(SCOPE, "key", "fp", "committed", { ok: true }))
      .rejects.toThrow("transition conflict");
    expect(calls[0].sql).toContain("fingerprint = $2");
    expect(calls[0].sql).toContain("state IN ('pending', 'running')");
    expect(calls[0].params?.[3]).toBe(JSON.stringify({ ok: true }));
    expect(calls[0].scope?.tenantId).toBe("acme");
  });
});
