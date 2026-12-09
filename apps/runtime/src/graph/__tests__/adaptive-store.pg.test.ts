// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `PostgresAdaptiveStateStore` against a real database: the SQL of migration 59,
 * additive upserts and the read-back. Env-gated via TEST_POSTGRES_URL.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MIGRATIONS } from "../../db/migrations.js";
import { wrapBunSql, type Database } from "../../db/database.js";
import { PostgresAdaptiveStateStore } from "../adaptive-store.js";

const PG_URL = process.env["TEST_POSTGRES_URL"];

describe.skipIf(PG_URL === undefined)("PostgresAdaptiveStateStore (postgres)", () => {
  let sql: InstanceType<typeof Bun.SQL>;
  let db: Database;
  let store: PostgresAdaptiveStateStore;

  beforeAll(async () => {
    sql = new Bun.SQL(PG_URL ?? "");
    db = wrapBunSql(sql);
    store = new PostgresAdaptiveStateStore(db);
    await sql.unsafe("DROP TABLE IF EXISTS adaptive_routing_cells");
    const migration = MIGRATIONS.find((m) => m.version === 59);
    if (migration === undefined) throw new Error("migration 59 missing");
    for (const statement of migration.statements) await sql.unsafe(statement);
  });

  afterAll(async () => {
    await sql?.unsafe("DROP TABLE IF EXISTS adaptive_routing_cells").catch(() => {});
    await sql?.close();
  });

  test("creates a cell from the prior plus the delta, then adds to it", async () => {
    await store.applyDeltas([{ poolKey: "p", requestType: "code", member: "x/a", dAlpha: 2, dBeta: 1 }]);
    await store.applyDeltas([{ poolKey: "p", requestType: "code", member: "x/a", dAlpha: 1, dBeta: 0.5 }]);
    const rows = await store.load(10);
    expect(rows).toEqual([{ poolKey: "p", requestType: "code", member: "x/a", alpha: 4, beta: 2.5 }]);
  });

  test("never drops below the prior, also for negative deltas", async () => {
    await store.applyDeltas([{ poolKey: "p", requestType: "writing", member: "x/a", dAlpha: -3, dBeta: -3 }]);
    const row = (await store.load(10)).find((r) => r.requestType === "writing");
    expect(row).toMatchObject({ alpha: 1, beta: 1 });
  });

  test("load returns the most recently updated cells first and honours the limit", async () => {
    await store.applyDeltas([{ poolKey: "p", requestType: "analysis", member: "x/b", dAlpha: 1, dBeta: 0 }]);
    const rows = await store.load(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.requestType).toBe("analysis");
  });

  test("rows with an unknown request type are skipped on load", async () => {
    await sql.unsafe(
      "INSERT INTO adaptive_routing_cells (pool_key, request_type, member) VALUES ('p', 'bogus', 'x/a')",
    );
    expect((await store.load(50)).some((r) => r.requestType === ("bogus" as never))).toBe(false);
  });
});
