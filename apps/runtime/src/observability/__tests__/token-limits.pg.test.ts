// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Usage filter of a flow limit against a REAL Postgres: the usage of a canary
 * version (`flow@2`) counts towards its flow, that of a flow with a similar
 * name does not. Env-gated via TEST_POSTGRES_URL like `audit-log.pg.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { wrapBunSql, type Database } from "../../db/database.js";
import { PostgresUsageAnalytics } from "../token-limits.js";

const PG_URL = process.env["TEST_POSTGRES_URL"];
const SCHEMA = "token_limits_pg_test";

describe.skipIf(!PG_URL)("PostgresUsageAnalytics", () => {
  let sql: InstanceType<typeof Bun.SQL>;
  let db: Database;

  beforeAll(async () => {
    sql = new Bun.SQL(PG_URL as string, { max: 1 });
    db = wrapBunSql(sql);
    await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await db.query(`CREATE SCHEMA ${SCHEMA}`);
    await db.query(`SET search_path TO ${SCHEMA}`);
    await db.query(
      `CREATE TABLE cost_ledger (
         flow_id TEXT, prompt_tokens INTEGER, completion_tokens INTEGER,
         cost NUMERIC, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
    );
    for (const [flowId, tokens] of [
      ["support", 100],
      ["support@2", 20],
      ["support-eu", 3],
      ["support_x@2", 4],
    ] as const) {
      await db.query(
        `INSERT INTO cost_ledger (flow_id, prompt_tokens, completion_tokens, cost)
         VALUES ($1, $2, 0, 0)`,
        [flowId, tokens],
      );
    }
  });

  afterAll(async () => {
    await db.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await sql.end();
  });

  test("a flow's usage includes its versions, not similarly named flows", async () => {
    const totals = await new PostgresUsageAnalytics(db).totals(
      { scopeType: "flow", scopeId: "support" },
      "2000-01-01T00:00:00Z",
    );
    expect(totals.totalTokens).toBe(120);
  });
});
