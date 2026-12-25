// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `PostgresEvalCaseStore` against a real database: the SQL of migrations 65 and 66, the
 * round trip and the erasure. Env-gated via TEST_POSTGRES_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { MIGRATIONS } from "../../db/migrations.js";
import { wrapBunSql, type Database } from "../../db/database.js";
import { evalCasesRetentionTarget } from "../../observability/retention-db-targets.js";
import { createEvalCaseStore } from "../eval-case-store.js";
import type { StudioEvalCase } from "../studio-eval-case.js";

const PG_URL = process.env["TEST_POSTGRES_URL"];

const evalCase = (over: Partial<StudioEvalCase>): StudioEvalCase => ({
  id: "a",
  flowId: "helpdesk",
  prompt: "How?",
  expected: "Like this",
  createdBy: "op",
  tenantId: "acme",
  createdAt: "2026-01-01T00:00:00.123Z",
  ...over,
});

describe.skipIf(PG_URL === undefined || PG_URL === "")("PostgresEvalCaseStore (postgres)", () => {
  let sql: InstanceType<typeof Bun.SQL>;
  let db: Database;

  beforeAll(async () => {
    sql = new Bun.SQL(PG_URL ?? "");
    db = wrapBunSql(sql);
    await sql.unsafe("DROP TABLE IF EXISTS eval_cases");
    for (const { statements } of MIGRATIONS.filter((m) => m.version === 65 || m.version === 66)) {
      for (const statement of statements) await sql.unsafe(statement);
    }
  });
  beforeEach(async () => {
    await sql.unsafe("DELETE FROM eval_cases");
  });
  afterAll(async () => {
    await sql?.unsafe("DELETE FROM eval_cases").catch(() => {});
    await sql?.close();
  });

  test("a restarted Runtime lists what was saved, newest first and unchanged", async () => {
    const cases = [
      evalCase({ id: "new", createdAt: "2026-01-03T00:00:00.000Z", expected: { contains: ["a"] }, actual: null }),
      evalCase({ id: "mid", createdAt: "2026-01-02T00:00:00.000Z", expected: "[1]", actual: '{"a":1}' }),
      evalCase({ id: "old" }),
      (({ expected: _, ...checksOnly }) => checksOnly)(
        evalCase({ id: "checks", createdAt: "2025-12-31T00:00:00.000Z", assert: [{ type: "maxCost", value: 1 }] }),
      ),
    ];
    const before = createEvalCaseStore(db);
    for (const c of [...cases].reverse()) await before.add(c);
    expect(await createEvalCaseStore(db).list()).toEqual(cases);
  });

  test("remove says whether the case existed", async () => {
    const store = createEvalCaseStore(db);
    await store.add(evalCase({}));
    expect(await store.remove("a")).toBe(true);
    expect(await store.remove("a")).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  test("a case that could not be stored is an error", async () => {
    const store = createEvalCaseStore(db);
    await store.add(evalCase({}));
    await expect(store.add(evalCase({}))).rejects.toThrow();
  });

  test("erasure removes the author's cases in the tenant only", async () => {
    const store = createEvalCaseStore(db);
    await store.add(evalCase({ id: "1" }));
    await store.add(evalCase({ id: "2", createdBy: "other" }));
    await store.add(evalCase({ id: "3", tenantId: "globex" }));
    const target = evalCasesRetentionTarget(db);
    expect(await target.eraseSubject?.({ tenantId: "acme", userId: "op" })).toBe(1);
    expect((await store.list()).map((c) => c.id).sort()).toEqual(["2", "3"]);
    expect(await target.eraseSubject?.({ tenantId: "acme" })).toBe(1);
    expect(target.purgeOlderThan).toBeUndefined();
  });
});
