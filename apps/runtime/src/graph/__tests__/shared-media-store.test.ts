// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { describe, expect, test } from "bun:test";
import type { Database } from "../../db/database.js";
import { InMemoryMediaStore } from "../media-store.js";
import { SharedMediaStore } from "../shared-media-store.js";
import { createMediaRouter } from "../../routes/media.js";

/** Minimal stand-in for media_objects: INSERT, SELECT and DELETE by the store's SQL. */
function fakeDb(fail = false): Database & { rows: Map<string, { mediaType: string; b64: string }> } {
  const rows = new Map<string, { mediaType: string; b64: string }>();
  const db: Database & { rows: typeof rows } = {
    rows,
    async withOperator<T>(cb: (inner: Database) => Promise<T>): Promise<T> {
      return cb(db);
    },
    async query<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
      if (fail) throw new Error("db down");
      if (text.includes("INSERT INTO media_objects")) {
        rows.set(String(params[0]), { mediaType: String(params[1]), b64: String(params[2]) });
        return [];
      }
      if (text.includes("FROM media_objects")) {
        const r = rows.get(String(params[0]));
        return (r === undefined ? [] : [{ media_type: r.mediaType, data_b64: r.b64 }]) as T[];
      }
      return [];
    },
    async close() {},
  };
  return db;
}

describe("SharedMediaStore", () => {
  test("put writes through and another replica fetches it", async () => {
    const db = fakeDb();
    const a = new SharedMediaStore(db);
    const id = a.put(new Uint8Array([9, 8, 7]), "image/png") ?? "";
    await a.flush();
    const b = new SharedMediaStore(db);
    expect(b.get(id)).toBeUndefined();
    expect(Array.from((await b.lookup(id))?.data ?? [])).toEqual([9, 8, 7]);
  });

  test("a failed write keeps the local copy", async () => {
    const store = new SharedMediaStore(fakeDb(true), { missRetryDelaysMs: [] });
    const id = store.put(new Uint8Array([1]), "image/png") ?? "";
    await store.flush();
    expect(store.get(id)?.mediaType).toBe("image/png");
    expect((await store.lookup(id))?.mediaType).toBe("image/png");
  });

  test("oversized payloads are rejected before any write", async () => {
    const db = fakeDb();
    const store = new SharedMediaStore(db, { local: new InMemoryMediaStore({ maxItemBytes: 2 }) });
    expect(store.put(new Uint8Array([1, 2, 3]), "image/png")).toBeUndefined();
    await store.flush();
    expect(db.rows.size).toBe(0);
  });

  test("the media route serves a link minted on another replica", async () => {
    const db = fakeDb();
    const id = new SharedMediaStore(db).put(new Uint8Array([4, 5]), "image/png") ?? "";
    await new Promise((r) => setTimeout(r, 0));
    const res = await createMediaRouter(new SharedMediaStore(db, { missRetryDelaysMs: [] })).request(`/v1/media/${id}.png`);
    expect(res.status).toBe(200);
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([4, 5]);
  });
});
