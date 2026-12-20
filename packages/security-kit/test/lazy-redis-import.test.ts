// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Regression tests for the `importRedis` seam of the lazy Redis factories.
 *
 * Background (prod incident 2026-12-17): the Gate image installs dependencies
 * under `apps/gate/node_modules`, so the kit's bare `import("redis")` — which
 * resolves relative to the kit's own source — fails with ERR_MODULE_NOT_FOUND
 * there. Every DPoP proof verification then failed with
 * "the \"redis\" package is not installed" even though redis shipped in the
 * image. Services in that layout must inject a loader defined in their own
 * code; these tests pin that seam for both factories.
 */

import { describe, expect, it } from "bun:test";
import { createLazyRedisDpopReplayCache } from "../src/server/dpop-verifier.ts";
import { createLazyRedisRateLimitBackend } from "../src/rate-limit/redis.ts";

interface FakeClient {
  set(
    key: string,
    value: string,
    options: { NX: true; PX: number },
  ): Promise<unknown>;
  eval(
    script: string,
    options: { keys: string[]; arguments: (string | number)[] },
  ): Promise<unknown>;
  connect(): Promise<unknown>;
  on?(event: string, listener: (err: Error) => void): void;
  quit?(): Promise<unknown>;
}

function fakeRedisModule(client: FakeClient) {
  let createCalls = 0;
  return {
    get createCalls() {
      return createCalls;
    },
    createClient(_options: { url: string }) {
      createCalls += 1;
      return client;
    },
  };
}

const fakeClient = (setResult: unknown, evalResult: unknown): FakeClient => ({
  async set() {
    return setResult;
  },
  async eval() {
    return evalResult;
  },
  async connect() {
    return "ready";
  },
  async quit() {
    return "ok";
  },
});

describe("createLazyRedisDpopReplayCache importRedis seam", () => {
  it("uses the injected loader instead of resolving from the kit", async () => {
    const mod = fakeRedisModule(fakeClient("OK", []));
    const cache = createLazyRedisDpopReplayCache({
      redisUrl: "redis://ignored:6379",
      importRedis: async () => mod,
    });
    expect(await cache.remember("jti-1", Date.now() + 60_000)).toBe(true);
    expect(mod.createCalls).toBe(1);
    // Second use of the same jti is a replay (SET NX returned null).
    const mod2 = fakeRedisModule(fakeClient(null, []));
    const cache2 = createLazyRedisDpopReplayCache({
      redisUrl: "redis://ignored:6379",
      importRedis: async () => mod2,
    });
    expect(await cache2.remember("jti-1", Date.now() + 60_000)).toBe(false);
    await cache.close();
    await cache2.close();
  });

  it("reports the missing-package error when the injected loader fails", async () => {
    const cache = createLazyRedisDpopReplayCache({
      redisUrl: "redis://ignored:6379",
      importRedis: async () => {
        throw new Error("ERR_MODULE_NOT_FOUND");
      },
    });
    await expect(cache.remember("jti-1", Date.now() + 60_000)).rejects.toThrow(
      /"redis" package is not installed/,
    );
    // A failed connect is not cached — a later call retries the loader.
    let attempts = 0;
    const flaky = createLazyRedisDpopReplayCache({
      redisUrl: "redis://ignored:6379",
      importRedis: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("ERR_MODULE_NOT_FOUND");
        return fakeRedisModule(fakeClient("OK", []));
      },
    });
    await expect(flaky.remember("jti-2", Date.now() + 60_000)).rejects.toThrow(
      /"redis" package is not installed/,
    );
    expect(await flaky.remember("jti-2", Date.now() + 60_000)).toBe(true);
    expect(attempts).toBe(2);
  });
});

describe("createLazyRedisRateLimitBackend importRedis seam", () => {
  it("uses the injected loader instead of resolving from the kit", async () => {
    const mod = fakeRedisModule(fakeClient("OK", [1, 5, 0, 1000, 0]));
    const backend = createLazyRedisRateLimitBackend({
      redisUrl: "redis://ignored:6379",
      importRedis: async () => mod,
    });
    const result = await backend.take("k", { limit: 10, burstMs: 1000 }, 1);
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(5);
    expect(mod.createCalls).toBe(1);
    await backend.close();
  });

  it("reports the missing-package error when the injected loader fails", async () => {
    const backend = createLazyRedisRateLimitBackend({
      redisUrl: "redis://ignored:6379",
      importRedis: async () => {
        throw new Error("ERR_MODULE_NOT_FOUND");
      },
    });
    await expect(backend.take("k", { limit: 10, burstMs: 1000 }, 1)).rejects.toThrow(
      /"redis" package is not installed/,
    );
  });
});
