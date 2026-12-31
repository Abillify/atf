// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/** Shared media store and scheduler lease against a real PostgreSQL (TEST_POSTGRES_URL). */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createDatabase, type Database } from "../../db/database.js";
import { MIGRATIONS } from "../../db/migrations.js";
import { claimSchedulerLease } from "../../db/scheduler-lease.js";
import { InMemoryMediaStore } from "../media-store.js";
import { SharedMediaStore } from "../shared-media-store.js";

const PG_URL = process.env["TEST_POSTGRES_URL"];

async function applyMigration(db: Database, version: number): Promise<void> {
  const m = MIGRATIONS.find((x) => x.version === version);
  if (m === undefined) throw new Error(`migration ${version} missing`);
  for (const stmt of m.statements) await db.query(stmt);
}

describe.skipIf(PG_URL === undefined || PG_URL === "")("shared media + scheduler lease (real Postgres)", () => {
  let db: Database;
  beforeAll(async () => {
    const created = await createDatabase(PG_URL ?? "");
    if (created === undefined) throw new Error("createDatabase returned undefined");
    db = created;
    await db.query("DROP TABLE IF EXISTS media_objects");
    await db.query("DROP TABLE IF EXISTS scheduler_leases");
    await applyMigration(db, 67);
    await applyMigration(db, 68);
  });
  beforeEach(async () => {
    await db.query("DELETE FROM media_objects");
    await db.query("DELETE FROM scheduler_leases");
  });
  afterAll(async () => {
    await db.close();
  });

  test("a link put on one replica resolves on another, byte for byte", async () => {
    const a = new SharedMediaStore(db, { local: new InMemoryMediaStore() });
    const b = new SharedMediaStore(db, { local: new InMemoryMediaStore() });
    const bytes = new Uint8Array(4096).map((_, i) => (i * 31) % 256);
    const id = a.put(bytes, "image/png");
    expect(id).toBeDefined();
    expect(b.get(id ?? "")).toBeUndefined();
    const fetched = await b.lookup(id ?? "");
    expect(fetched?.mediaType).toBe("image/png");
    expect(Buffer.from(fetched?.data ?? new Uint8Array()).equals(Buffer.from(bytes))).toBe(true);
  });

  test("expired rows are not served and are swept", async () => {
    const store = new SharedMediaStore(db, { local: new InMemoryMediaStore({ ttlSeconds: 1 }) });
    const id = store.put(new Uint8Array([1, 2, 3]), "image/jpeg") ?? "";
    await store.flush();
    await db.query("UPDATE media_objects SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
    const other = new SharedMediaStore(db);
    expect(await other.lookup(id)).toBeUndefined();
    expect(await other.sweep()).toBe(1);
  });

  test("a non-UUID id never reaches SQL", async () => {
    const store = new SharedMediaStore(db);
    expect(await store.lookup("x' OR 1=1 --")).toBeUndefined();
  });

  test("the lease grants one run per interval across holders", async () => {
    expect(await claimSchedulerLease(db, "job", 60_000, "a")).toBe(true);
    expect(await claimSchedulerLease(db, "job", 60_000, "b")).toBe(false);
    await db.query("UPDATE scheduler_leases SET last_run_at = now() - interval '2 minutes'");
    expect(await claimSchedulerLease(db, "job", 60_000, "b")).toBe(true);
  });

  test("concurrent claims: exactly one wins", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => claimSchedulerLease(db, "race", 60_000, `h${i}`)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
