// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Several replicas start at the same moment against an empty database.
 * `CREATE TABLE IF NOT EXISTS` is not safe against itself in PostgreSQL: two
 * sessions can both see no table and then collide in the catalog. Every table
 * the Runtime creates on first use has to survive that.
 *
 * Runs only with DATABASE_URL (see pg-integration.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDatabase, type Database } from "../database.js";
import { PostgresStoreFactory, resetPostgresStoreInit } from "../store/postgres-store.js";
import { PostgresInvocationLedger } from "../../transaction/ledger.js";
import { PG_SEMAPHORE_TABLE, PostgresConcurrencyLimiter } from "../../graph/distributed-semaphore.js";
import { createVectorStore } from "../../graph/vector-store.js";

const DB_URL = process.env.DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;
const REPLICAS = 8;
const ROUNDS = 5;

suite("first start of several replicas", () => {
  let admin: Database;
  let owner: Database;
  let replicas: Database[] = [];
  // A database of its own: the tables are dropped between the rounds.
  const name = `first_start_${process.pid}`;

  const connect = async (url: string): Promise<Database> => {
    const db = await createDatabase(url);
    if (db === undefined) throw new Error("no database");
    return db;
  };

  beforeAll(async () => {
    admin = await connect(DB_URL as string);
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(DB_URL as string);
    url.pathname = `/${name}`;
    owner = await connect(url.toString());
    replicas = await Promise.all(Array.from({ length: REPLICAS }, () => connect(url.toString())));
    await Promise.all(replicas.map((db) => db.query("SELECT 1")));
  });
  afterAll(async () => {
    await Promise.all([owner, ...replicas].map((db) => db?.close()));
    await admin?.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin?.close();
  });

  /** Runs `start` on all replicas at once, on an empty database, several times. */
  async function race(start: (db: Database, i: number) => Promise<unknown>): Promise<void> {
    for (let round = 0; round < ROUNDS; round++) {
      for (const table of ["store_kv", "store_counters", "invocation_ledger", "rag_documents", PG_SEMAPHORE_TABLE]) {
        await owner.query(`DROP TABLE IF EXISTS ${table}`);
      }
      await owner.query("DROP EXTENSION IF EXISTS vector");
      resetPostgresStoreInit();
      const results = await Promise.allSettled(replicas.map((db, i) => start(db, i)));
      const errors = results.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
      expect(errors).toEqual([]);
    }
  }

  test("key-value and counter store", async () => {
    await race(async (db, i) => {
      const factory = new PostgresStoreFactory({ db });
      const kv = factory.keyValue<string, number>("t");
      await kv.set(`k${i}`, i);
      expect(await kv.get(`k${i}`)).toBe(i);
      expect(await factory.counter<string>("t").incr(`c${i}`, 2, 60_000)).toBe(2);
    });
  }, 30_000);

  test("the counter adds up over all replicas and expired rows are dropped", async () => {
    resetPostgresStoreInit();
    const realNow = Date.now;
    try {
      const factories = replicas.map((db) => new PostgresStoreFactory({ db }));
      // Both windows are in the past or present of the real clock on purpose.
      await factories[0]?.counter<string>("sum").incr("old", 1, 1);
      const counts = await Promise.all(
        factories.flatMap((f) => [1, 2, 3].map(() => f.counter<string>("sum").incr("k", 1, 3_600_000))),
      );
      expect(Math.max(...counts)).toBe(REPLICAS * 3);
      expect(new Set(counts).size).toBe(REPLICAS * 3);
      Date.now = () => realNow() + 6 * 60_000;
      await factories[0]?.counter<string>("sum").incr("k2", 1, 3_600_000);
      await Bun.sleep(200);
      const left = await owner.query<{ key: string }>("SELECT key FROM store_counters WHERE namespace = 'sum'");
      expect(left.map((r) => r.key).sort()).toEqual(["sum:k", "sum:k2"]);
    } finally {
      Date.now = realNow;
    }
  }, 30_000);

  test("invocation ledger", async () => {
    await race((db, i) => new PostgresInvocationLedger(db).get(`none-${i}`));
  }, 30_000);

  test("concurrency limiter", async () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m), info() {}, error() {}, debug() {} };
    await race(async (db) => {
      const limiter = new PostgresConcurrencyLimiter(db, { maxConcurrent: REPLICAS }, logger as never);
      await (await limiter.acquire()).release();
    });
    expect(warnings).toEqual([]);
  }, 30_000);

  test("vector store", async () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m), info() {}, error() {}, debug() {} };
    await race(async (db) => {
      await createVectorStore({ enabled: true }, db, logger as never)?.query("c", [1, 0], 1);
    });
    // A replica that lost the race for the extension fell back to JSONB for good.
    expect(warnings).toEqual([]);
  }, 30_000);
});
