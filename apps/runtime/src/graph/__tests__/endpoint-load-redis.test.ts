// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the shared (Redis) endpoint-load backend of
 * `src/graph/endpoint-load.ts` (T7.1).
 *
 * A fake in-memory Redis implements the sorted-set commands AND emulates the
 * server-side EVAL of the reconcile script (TTL prune, heartbeat/re-add of
 * this replica's entries, removal of stale own members, total+own counts),
 * mirroring SYNC_LUA in endpoint-load.ts exactly — it is dispatched by
 * argument shape since the fake never parses Lua. A second "replica" is
 * simulated by pre-seeding the fake with members under a foreign process
 * prefix.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  PROBE_CACHE_MS,
  SHARED_TTL_MS,
  acquireEndpointSlot,
  claimEndpoint,
  closeEndpointLoadShared,
  configureEndpointLoadShared,
  endpointLoad,
  isEndpointBusy,
  poolLoadOptions,
  refreshEndpointLoad,
  resetEndpointLoad,
} from "../endpoint-load.js";
import {
  ProviderInstancesSchema,
  setProviderRegistry,
} from "../../config/providers.js";
import type { RedisClientLike } from "../../util/redis-client.js";

/** Multi-key sorted-set Redis with the SYNC_LUA EVAL emulated exactly. */
class FakeRedis implements RedisClientLike {
  private sets = new Map<string, Map<string, number>>();
  /** Every (command, key) pair seen, for "never touched" assertions. */
  readonly seen: string[] = [];
  closed = false;

  private set(key: string): Map<string, number> {
    let s = this.sets.get(key);
    if (s === undefined) {
      s = new Map<string, number>();
      this.sets.set(key, s);
    }
    return s;
  }

  async send(command: string, args: string[]): Promise<unknown> {
    this.seen.push(`${command} ${args[0] ?? ""}`);
    switch (command) {
      case "ZADD": {
        const [, score, member] = args;
        if (member === undefined) throw new Error("ZADD requires a member");
        this.set(args[0] ?? "").set(member, Number(score));
        return 1;
      }
      case "ZREM": {
        const member = args[1];
        if (member === undefined) throw new Error("ZREM requires a member");
        return this.set(args[0] ?? "").delete(member) ? 1 : 0;
      }
      case "ZCARD":
        return this.set(args[0] ?? "").size;
      case "ZRANGE":
        return [...this.set(args[0] ?? "").keys()];
      case "EVAL": {
        // args = [script, numkeys, key, now, ttlMs, prefix, ...members]
        const key = args[2] ?? "";
        const now = Number(args[3]);
        const ttlMs = Number(args[4]);
        const prefix = args[5] ?? "";
        const members = args.slice(6);
        const s = this.set(key);
        for (const [m, score] of [...s]) {
          if (score <= now - ttlMs) s.delete(m);
        }
        const keep = new Set(members);
        for (const m of members) s.set(m, now);
        let own = 0;
        for (const m of [...s.keys()]) {
          if (m.startsWith(prefix)) {
            if (!keep.has(m)) s.delete(m);
            else own += 1;
          }
        }
        return [s.size, own];
      }
      default:
        return null;
    }
  }

  members(key: string): Map<string, number> {
    return new Map(this.sets.get(key) ?? []);
  }

  close(): void {
    this.closed = true;
  }
}

class BrokenRedis implements RedisClientLike {
  async send(): Promise<unknown> {
    throw new Error("redis down");
  }
}

/** Flush the fire-and-forget mirror writes. */
async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const INFLIGHT = "aiperator:endpoint-load:shared1:inflight";
const CLAIMS = "aiperator:endpoint-load:shared1:claims";

beforeEach(() => {
  resetEndpointLoad();
  setProviderRegistry(
    ProviderInstancesSchema.parse([
      {
        name: "shared1",
        protocol: "openai",
        url: "http://192.0.2.10:8000/v1",
        maxConcurrent: 1,
        loadSharing: "redis",
      },
      {
        name: "sharedprobe",
        protocol: "openai",
        url: "http://192.0.2.11:8000/v1",
        maxConcurrent: 1,
        loadProbe: "llama-slots",
        load_sharing: "redis",
      },
      {
        name: "local1",
        protocol: "openai",
        url: "http://192.0.2.4/v1",
        maxConcurrent: 1,
      },
    ]),
  );
});

afterEach(() => {
  closeEndpointLoadShared();
  setProviderRegistry([]);
  resetEndpointLoad();
});

describe("provider config", () => {
  test("parses camelCase and snake_case loadSharing", () => {
    const [a, b, c] = ProviderInstancesSchema.parse([
      { name: "a", protocol: "openai", loadSharing: "redis" },
      { name: "b", protocol: "openai", load_sharing: "redis" },
      { name: "c", protocol: "openai" },
    ]);
    expect(a?.loadSharing).toBe("redis");
    expect(b?.loadSharing).toBe("redis");
    expect(c?.loadSharing).toBeUndefined();
  });

  test("rejects unknown sharing backends", () => {
    expect(() =>
      ProviderInstancesSchema.parse([
        { name: "a", protocol: "openai", loadSharing: "memcached" },
      ]),
    ).toThrow();
  });
});

describe("disabled by default", () => {
  test("without configure the accounting never touches Redis", async () => {
    const redis = new FakeRedis();
    claimEndpoint("shared1");
    const release = acquireEndpointSlot("shared1");
    await refreshEndpointLoad(["shared1", "local1"]);
    expect(redis.seen).toEqual([]);
    release();
  });

  test("a configured backend stays silent for providers without the field", async () => {
    const redis = new FakeRedis();
    configureEndpointLoadShared({ client: redis });
    claimEndpoint("local1");
    const release = acquireEndpointSlot("local1");
    await refreshEndpointLoad(["local1"]);
    expect(redis.seen).toEqual([]);
    release();
    expect(isEndpointBusy("local1")).toBe(false);
  });

  test("configure without a URL or client keeps the state local", () => {
    configureEndpointLoadShared({ client: new FakeRedis() });
    configureEndpointLoadShared({});
    const release = acquireEndpointSlot("shared1");
    expect(isEndpointBusy("shared1")).toBe(true);
    release();
  });
});

describe("shared accounting", () => {
  test("in-flight entries and claims mirror to Redis and are removed again", async () => {
    const redis = new FakeRedis();
    configureEndpointLoadShared({ client: redis });
    claimEndpoint("shared1");
    await settled();
    expect(redis.members(CLAIMS).size).toBe(1);

    const release = acquireEndpointSlot("shared1");
    await settled();
    // The claim was consumed, the request is mirrored as in flight.
    expect(redis.members(CLAIMS).size).toBe(0);
    expect(redis.members(INFLIGHT).size).toBe(1);

    release();
    await settled();
    expect(redis.members(INFLIGHT).size).toBe(0);
  });

  test("another replica's in-flight request makes the endpoint busy", async () => {
    const redis = new FakeRedis();
    const now = Date.now();
    redis.seen.length = 0;
    // Foreign replica "other" holds one request on the shared endpoint.
    await redis.send("ZADD", [INFLIGHT, String(now), "other:7"]);
    configureEndpointLoadShared({ client: redis });
    expect(isEndpointBusy("shared1")).toBe(false); // not synced yet
    await refreshEndpointLoad(["shared1"]);
    expect(isEndpointBusy("shared1")).toBe(true);
    expect(endpointLoad("shared1").remote).toEqual({ inflight: 1, claims: 0 });
  });

  test("own entries are not double counted and get heartbeated", async () => {
    const redis = new FakeRedis();
    configureEndpointLoadShared({ client: redis });
    const release = acquireEndpointSlot("shared1");
    await settled();
    await refreshEndpointLoad(["shared1"]);
    expect(endpointLoad("shared1").remote).toEqual({ inflight: 0, claims: 0 });
    expect(isEndpointBusy("shared1")).toBe(true); // from the local entry only
    // The sync re-scored our member to "now".
    const scores = [...redis.members(INFLIGHT).values()];
    expect(scores.length).toBe(1);
    const score = scores[0] ?? Number.NaN;
    expect(Math.abs(score - Date.now())).toBeLessThan(2_000);
    release();
  });

  test("a foreign claim expires via the shared TTL", async () => {
    const redis = new FakeRedis();
    // Foreign entry older than the shared TTL: reaped by the next sync.
    await redis.send("ZADD", [
      CLAIMS,
      String(Date.now() - SHARED_TTL_MS - 1),
      "other:1",
    ]);
    configureEndpointLoadShared({ client: redis });
    await refreshEndpointLoad(["shared1"]);
    expect(endpointLoad("shared1").remote).toEqual({ inflight: 0, claims: 0 });
    expect(isEndpointBusy("shared1")).toBe(false);
    expect(redis.members(CLAIMS).size).toBe(0);
  });

  test("a stale local claim is removed from the mirror on the next sync", async () => {
    const redis = new FakeRedis();
    configureEndpointLoadShared({ client: redis });
    const past = Date.now() - 10;
    claimEndpoint("shared1", past);
    await settled();
    expect(redis.members(CLAIMS).size).toBe(1);
    // The claim expired locally (CLAIM_TTL_MS) without becoming a request.
    await refreshEndpointLoad(["shared1"], undefined, past + 10_000);
    expect(redis.members(CLAIMS).size).toBe(0);
  });

  test("with a probe configured, a foreign claim still marks the endpoint busy", async () => {
    const redis = new FakeRedis();
    const now = Date.now();
    await redis.send("ZADD", [
      "aiperator:endpoint-load:sharedprobe:claims",
      String(now),
      "other:3",
    ]);
    configureEndpointLoadShared({ client: redis });
    const idleFetch = (async () =>
      new Response(JSON.stringify([{ id: 0, is_processing: false }]), {
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
    await refreshEndpointLoad(["sharedprobe"], idleFetch);
    // The probe reports the slot idle (the foreign claim never reached the
    // server), but the shared claim count fills the capacity.
    expect(isEndpointBusy("sharedprobe")).toBe(true);
  });

  test("poolLoadOptions sees the cluster-wide load", async () => {
    const redis = new FakeRedis();
    await redis.send("ZADD", [INFLIGHT, String(Date.now()), "other:9"]);
    configureEndpointLoadShared({ client: redis });
    const load = await poolLoadOptions(["shared1"]);
    expect(load?.isBusy({ provider: "shared1" })).toBe(true);
  });

  test("the sync is cached and shared like the probe", async () => {
    const redis = new FakeRedis();
    configureEndpointLoadShared({ client: redis });
    await Promise.all([
      refreshEndpointLoad(["shared1"]),
      refreshEndpointLoad(["shared1"]),
    ]);
    await refreshEndpointLoad(["shared1"]);
    const evals = redis.seen.filter((entry) => entry.startsWith("EVAL"));
    // One combined sync round per cache period: two sets (inflight, claims).
    expect(evals.length).toBe(2);
  });
});

describe("fail-open", () => {
  test("a broken Redis keeps the local accounting and never throws", async () => {
    configureEndpointLoadShared({ client: new BrokenRedis() });
    claimEndpoint("shared1");
    const release = acquireEndpointSlot("shared1");
    await refreshEndpointLoad(["shared1"]);
    expect(isEndpointBusy("shared1")).toBe(true);
    expect(endpointLoad("shared1").remote).toEqual({ inflight: 0, claims: 0 });
    release();
    await refreshEndpointLoad(["shared1"]);
    expect(isEndpointBusy("shared1")).toBe(false);
  });

  test("a Redis that recovers resumes sharing", async () => {
    const broken = new BrokenRedis();
    configureEndpointLoadShared({ client: broken });
    await refreshEndpointLoad(["shared1"]);
    expect(endpointLoad("shared1").remote).toEqual({ inflight: 0, claims: 0 });
    const redis = new FakeRedis();
    await redis.send("ZADD", [INFLIGHT, String(Date.now()), "other:2"]);
    configureEndpointLoadShared({ client: redis });
    // The failed sync is cached for one cache period (no hammering); after it
    // expires the next refresh retries and picks up the foreign entry.
    await refreshEndpointLoad(["shared1"], undefined, Date.now() + PROBE_CACHE_MS + 5);
    expect(isEndpointBusy("shared1")).toBe(true);
  });
});

describe("close", () => {
  test("closeEndpointLoadShared releases the client and disables sharing", async () => {
    const redis = new FakeRedis();
    configureEndpointLoadShared({ client: redis });
    closeEndpointLoadShared();
    expect(redis.closed).toBe(true);
    const release = acquireEndpointSlot("shared1");
    await settled();
    expect(redis.seen.filter((e) => e.startsWith("ZADD"))).toEqual([]);
    release();
  });
});
