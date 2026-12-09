// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
  AdaptiveRouter,
  type CellDelta,
  type CellRow,
  type RandomSource,
} from "../adaptive-router.js";
import { AdaptivePersistence, type AdaptiveStateStore } from "../adaptive-store.js";
import type { LlmConfig } from "../../types/flow.js";

const A: LlmConfig = { provider: "p", model: "a" };
const rng: RandomSource = () => 0.5;

/** In-memory store with the same additive semantics as the SQL. */
class FakeStore implements AdaptiveStateStore {
  rows = new Map<string, CellRow>();
  failWrites = false;
  failReads = false;
  writes = 0;
  private key(r: { poolKey: string; requestType: string; member: string }): string {
    return `${r.poolKey}|${r.requestType}|${r.member}`;
  }
  async load(limit: number): Promise<CellRow[]> {
    if (this.failReads) throw new Error("read down");
    return [...this.rows.values()].slice(0, limit);
  }
  async applyDeltas(deltas: readonly CellDelta[]): Promise<void> {
    if (this.failWrites) throw new Error("write down");
    if (deltas.length > 0) this.writes += 1;
    for (const d of deltas) {
      const k = this.key(d);
      const prev = this.rows.get(k) ?? { ...d, alpha: 1, beta: 1 };
      this.rows.set(k, {
        poolKey: d.poolKey,
        requestType: d.requestType,
        member: d.member,
        alpha: Math.max(1, prev.alpha + d.dAlpha),
        beta: Math.max(1, prev.beta + d.dBeta),
      });
    }
  }
}

function learn(router: AdaptiveRouter, id: string, rating: "up" | "down"): void {
  router.select({ poolKey: "pool", requestType: "code", candidates: [A], rng, executionId: id });
  router.recordReward(id, { source: "feedback", rating });
}

describe("AdaptivePersistence", () => {
  test("flushes changes as deltas and a second process picks them up", async () => {
    const store = new FakeStore();
    const r1 = new AdaptiveRouter();
    const r2 = new AdaptiveRouter();
    learn(r1, "e1", "up");
    learn(r1, "e2", "up");
    learn(r1, "e3", "down");
    await new AdaptivePersistence(r1, store, undefined).syncOnce();
    expect(store.rows.get("pool|code|p/a")).toMatchObject({ alpha: 3, beta: 2 });

    await new AdaptivePersistence(r2, store, undefined).syncOnce();
    expect(r2.posterior("pool", "code", "p/a")).toEqual({ alpha: 3, beta: 2 });
  });

  test("replicas learning at the same time add up instead of overwriting", async () => {
    const store = new FakeStore();
    const r1 = new AdaptiveRouter();
    const r2 = new AdaptiveRouter();
    const p1 = new AdaptivePersistence(r1, store, undefined);
    const p2 = new AdaptivePersistence(r2, store, undefined);
    learn(r1, "a1", "up");
    learn(r2, "b1", "up");
    learn(r2, "b2", "up");
    await p1.syncOnce();
    await p2.syncOnce();
    await p1.syncOnce();
    expect(store.rows.get("pool|code|p/a")).toMatchObject({ alpha: 4, beta: 1 });
    expect(r1.posterior("pool", "code", "p/a")).toEqual({ alpha: 4, beta: 1 });
    expect(r2.posterior("pool", "code", "p/a")).toEqual({ alpha: 4, beta: 1 });
  });

  test("a re-rating is stored as the difference", async () => {
    const store = new FakeStore();
    const router = new AdaptiveRouter();
    const p = new AdaptivePersistence(router, store, undefined);
    learn(router, "e", "up");
    await p.syncOnce();
    router.recordReward("e", { source: "feedback", rating: "down" });
    await p.syncOnce();
    expect(store.rows.get("pool|code|p/a")).toMatchObject({ alpha: 1, beta: 2 });
  });

  test("a failed write keeps the changes for the next round", async () => {
    const store = new FakeStore();
    const warnings: string[] = [];
    const router = new AdaptiveRouter();
    const p = new AdaptivePersistence(router, store, { warn: (m: string) => void warnings.push(m) });
    learn(router, "e", "up");
    store.failWrites = true;
    await p.syncOnce();
    expect(store.rows.size).toBe(0);
    expect(warnings).toHaveLength(1);
    // Local learning is intact even though the store is down.
    expect(router.posterior("pool", "code", "p/a")).toEqual({ alpha: 2, beta: 1 });
    store.failWrites = false;
    await p.syncOnce();
    expect(store.rows.get("pool|code|p/a")).toMatchObject({ alpha: 2, beta: 1 });
    expect(router.posterior("pool", "code", "p/a")).toEqual({ alpha: 2, beta: 1 });
  });

  test("a failed read leaves local state alone", async () => {
    const store = new FakeStore();
    const router = new AdaptiveRouter();
    const p = new AdaptivePersistence(router, store, { warn: () => {} });
    learn(router, "e", "up");
    store.failReads = true;
    await p.syncOnce();
    expect(router.posterior("pool", "code", "p/a")).toEqual({ alpha: 2, beta: 1 });
  });

  test("starts on the first adaptive call, not before", async () => {
    const store = new FakeStore();
    store.rows.set("pool|code|p/a", { poolKey: "pool", requestType: "code", member: "p/a", alpha: 9, beta: 1 });
    const router = new AdaptiveRouter();
    const p = new AdaptivePersistence(router, store, undefined, { intervalMs: 3_600_000 });
    p.attach();
    expect(router.posterior("pool", "code", "p/a")).toEqual({ alpha: 1, beta: 1 });
    router.select({ poolKey: "pool", requestType: "code", candidates: [A], rng });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(router.posterior("pool", "code", "p/a")).toEqual({ alpha: 9, beta: 1 });
    await p.stop();
  });

  test("stop writes the remaining changes and detaches", async () => {
    const store = new FakeStore();
    const router = new AdaptiveRouter();
    const p = new AdaptivePersistence(router, store, undefined, { intervalMs: 3_600_000 });
    p.attach();
    learn(router, "e", "up");
    await p.stop();
    expect(store.rows.get("pool|code|p/a")).toMatchObject({ alpha: 2, beta: 1 });
    expect(router.onUse).toBeUndefined();
  });

  test("unflushed local changes survive a merge of older shared state", async () => {
    const router = new AdaptiveRouter();
    learn(router, "e", "up"); // local +1 alpha, not flushed
    router.mergeRemote([{ poolKey: "pool", requestType: "code", member: "p/a", alpha: 5, beta: 2 }]);
    expect(router.posterior("pool", "code", "p/a")).toEqual({ alpha: 6, beta: 2 });
  });

  test("nothing is written when nothing changed", async () => {
    const store = new FakeStore();
    await new AdaptivePersistence(new AdaptiveRouter(), store, undefined).syncOnce();
    expect(store.writes).toBe(0);
  });
});
