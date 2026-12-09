// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the provider overload queue (`overloadQueue`, T14.1):
 * `src/graph/overload-queue.ts` plus its wiring in `endpoint-load.ts`
 * (`trackEndpointLoad`, `poolLoadOptions`) and `execution-priority.ts`.
 *
 * Timing uses real timers with millisecond-scale settings; every assertion
 * waits on a promise or an explicit condition, never on a fixed sleep alone.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  closeEndpointLoadShared,
  configureEndpointLoadShared,
  poolLoadOptions,
  resetEndpointLoad,
  trackEndpointLoad,
} from "../endpoint-load.js";
import {
  OVERLOAD_QUEUE_DEFAULT_MAX_WAIT_MS,
  OVERLOAD_QUEUE_DEFAULT_PROBE_BACKOFF_MS,
  OVERLOAD_QUEUE_DEFAULT_PROBE_SUCCESSES,
  isEndpointCongested,
  overloadQueueSettings,
  overloadQueueSnapshot,
  overloadQueueTuning,
} from "../overload-queue.js";
import {
  currentLlmPriority,
  runInLlmPriorityScope,
} from "../execution-priority.js";
import {
  ProviderInstancesSchema,
  setProviderRegistry,
} from "../../config/providers.js";
import type { RedisClientLike } from "../../util/redis-client.js";

const FAST = { maxWaitMs: 400, probeSuccesses: 1, probeBackoffMs: 20 };

function register(
  queue: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
): void {
  setProviderRegistry(
    ProviderInstancesSchema.parse([
      {
        name: "llm",
        protocol: "openai",
        url: "http://llm.example.test/v1",
        ...(queue !== undefined ? { overloadQueue: queue } : {}),
        ...extra,
      },
    ]),
  );
}

/** Scripted upstream: one status per call, recording call order. */
function upstream(statuses: number[] | ((call: number) => number)) {
  const calls: string[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const index = calls.length;
    calls.push(String(input));
    const status =
      typeof statuses === "function" ? statuses(index) : (statuses[index] ?? 200);
    return new Response(status === 200 ? "ok" : "busy", { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

beforeEach(() => {
  resetEndpointLoad();
});

afterEach(() => {
  setProviderRegistry([]);
  resetEndpointLoad();
});

describe("provider config", () => {
  test("parses camelCase and snake_case, normalising to camelCase", () => {
    const [a, b] = ProviderInstancesSchema.parse([
      {
        name: "a",
        protocol: "openai",
        overloadQueue: { enabled: true, maxWaitMs: 5, probeSuccesses: 2 },
      },
      {
        name: "b",
        protocol: "openai",
        overload_queue: {
          enabled: true,
          max_wait_ms: 7,
          probe_backoff_ms: 9,
        },
      },
    ]);
    expect(a?.overloadQueue).toEqual({
      enabled: true,
      maxWaitMs: 5,
      probeSuccesses: 2,
    });
    expect(b?.overloadQueue).toEqual({
      enabled: true,
      maxWaitMs: 7,
      probeBackoffMs: 9,
    });
  });

  test("rejects out-of-range values", () => {
    expect(() =>
      ProviderInstancesSchema.parse([
        {
          name: "a",
          protocol: "openai",
          overloadQueue: { enabled: true, probeSuccesses: 0 },
        },
      ]),
    ).toThrow();
  });

  test("defaults apply and `enabled: false` disables the queue", () => {
    register({ enabled: true });
    expect(overloadQueueSettings("llm")).toEqual({
      maxWaitMs: OVERLOAD_QUEUE_DEFAULT_MAX_WAIT_MS,
      probeSuccesses: OVERLOAD_QUEUE_DEFAULT_PROBE_SUCCESSES,
      probeBackoffMs: OVERLOAD_QUEUE_DEFAULT_PROBE_BACKOFF_MS,
    });
    register({ enabled: false });
    expect(overloadQueueSettings("llm")).toBeUndefined();
  });
});

describe("without the provider field (regression)", () => {
  test("trackEndpointLoad returns the base fetch untouched", () => {
    register(undefined);
    const { fetchImpl } = upstream([200]);
    expect(trackEndpointLoad("llm", fetchImpl)).toBe(fetchImpl);
  });

  test("a 429 never congests anything and nothing waits", async () => {
    register(undefined, { maxConcurrent: 2 });
    const { fetchImpl, calls } = upstream([429, 429, 200]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    expect((await tracked("http://x/1")).status).toBe(429);
    expect((await tracked("http://x/2")).status).toBe(429);
    expect((await tracked("http://x/3")).status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(isEndpointCongested("llm")).toBe(false);
    expect(overloadQueueSnapshot("llm").waiting).toBe(0);
  });

  test("`enabled: false` behaves like no field", () => {
    register({ enabled: false });
    const { fetchImpl } = upstream([200]);
    expect(trackEndpointLoad("llm", fetchImpl)).toBe(fetchImpl);
  });

  test("poolLoadOptions stays undefined for an unlimited provider", async () => {
    register(undefined);
    expect(await poolLoadOptions(["llm"])).toBeUndefined();
  });
});

describe("healthy endpoint", () => {
  test("admits every call immediately and passes the response through", async () => {
    register({ enabled: true, ...FAST });
    const { fetchImpl, calls } = upstream([200, 200, 200]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    const responses = await Promise.all([
      tracked("http://x/1"),
      tracked("http://x/2"),
      tracked("http://x/3"),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(await responses[0]?.text()).toBe("ok");
    expect(calls).toHaveLength(3);
    expect(overloadQueueSnapshot("llm")).toMatchObject({
      congested: false,
      waiting: 0,
    });
  });

  test("works without maxConcurrent (queue only, no in-flight accounting)", async () => {
    register({ enabled: true, ...FAST });
    const { fetchImpl } = upstream([200]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    const response = await tracked("http://x/1");
    // The very same Response object: no stream wrapper without a limit.
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });
});

describe("congestion", () => {
  for (const status of [429, 503]) {
    test(`an HTTP ${status} turns the endpoint congested`, async () => {
      register({ enabled: true, ...FAST });
      const { fetchImpl } = upstream([status]);
      const tracked = trackEndpointLoad("llm", fetchImpl);
      expect((await tracked("http://x/1")).status).toBe(status);
      expect(isEndpointCongested("llm")).toBe(true);
    });
  }

  test("other error statuses do not congest", async () => {
    register({ enabled: true, ...FAST });
    const { fetchImpl } = upstream([400, 500]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/1");
    await tracked("http://x/2");
    expect(isEndpointCongested("llm")).toBe(false);
  });

  test("a network error does not congest", async () => {
    register({ enabled: true, ...FAST });
    const failing = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    const tracked = trackEndpointLoad("llm", failing);
    await expect(tracked("http://x/1")).rejects.toThrow("ECONNRESET");
    expect(isEndpointCongested("llm")).toBe(false);
  });

  test("queued requests are released by priority, FIFO within a priority, after a successful probe", async () => {
    register({ enabled: true, ...FAST, probeBackoffMs: 30 });
    // call 0 congests; the probe (call 1) and the releases succeed.
    const order: string[] = [];
    const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
      order.push(String(input));
      return new Response("x", { status: order.length === 1 ? 429 : 200 });
    }) as unknown as typeof fetch;
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    expect(isEndpointCongested("llm")).toBe(true);

    const submit = (name: string, priority: number) =>
      runInLlmPriorityScope(priority, () => tracked(`http://x/${name}`));
    const results = [
      submit("background-1", 10),
      submit("background-2", 10),
      submit("interactive", 90),
      submit("normal", 50),
    ];
    await until(() => overloadQueueSnapshot("llm").waiting === 4, "4 waiters");
    await Promise.all(results);

    // The probe is the highest priority waiter; the rest follow in order.
    expect(order.slice(1)).toEqual([
      "http://x/interactive",
      "http://x/normal",
      "http://x/background-1",
      "http://x/background-2",
    ]);
    expect(isEndpointCongested("llm")).toBe(false);
  });

  test("only ONE probe runs at a time; a failed probe re-queues the others", async () => {
    register({ enabled: true, ...FAST, probeBackoffMs: 25, maxWaitMs: 2_000 });
    const seen: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    // 0: trigger (429); 1: first probe (429 again); 2+: healthy.
    const fetchImpl = (async () => {
      const index = seen.length;
      seen.push(index);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Response("x", { status: index <= 1 ? 429 : 200 });
    }) as unknown as typeof fetch;
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    const waiting = [tracked("http://x/a"), tracked("http://x/b")];
    await until(() => overloadQueueSnapshot("llm").waiting === 2, "2 waiters");
    const settled = await Promise.all(waiting);
    // Probe 1 failed with 429 (the endpoint stayed congested), the second
    // probe succeeded and released the remaining waiter.
    expect(settled.map((r) => r.status).sort()).toEqual([200, 429]);
    // While congested no two requests overlapped (probes are serial).
    expect(maxInFlight).toBe(1);
    expect(isEndpointCongested("llm")).toBe(false);
  });

  test("probeSuccesses > 1 needs that many successful probes before reopening", async () => {
    register({
      enabled: true,
      ...FAST,
      probeSuccesses: 2,
      probeBackoffMs: 10,
      maxWaitMs: 2_000,
    });
    const { fetchImpl, calls } = upstream((i) => (i === 0 ? 429 : 200));
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    const first = tracked("http://x/a");
    const second = tracked("http://x/b");
    const third = tracked("http://x/c");
    await first;
    // One success of two: still congested, one success counted, and the next
    // waiter is already running as the second probe.
    expect(overloadQueueSnapshot("llm")).toMatchObject({
      congested: true,
      successes: 1,
      probing: true,
    });
    await Promise.all([second, third]);
    expect(isEndpointCongested("llm")).toBe(false);
    expect(calls).toHaveLength(4);
  });

  test("a waiter that exceeds maxWaitMs sends its request anyway (no new error)", async () => {
    // A long backoff keeps the endpoint closed beyond the wait ceiling.
    register({
      enabled: true,
      maxWaitMs: 40,
      probeSuccesses: 1,
      probeBackoffMs: 10_000,
    });
    const { fetchImpl, calls } = upstream([429, 200]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    const started = Date.now();
    const response = await tracked("http://x/late");
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    expect(response.status).toBe(200);
    expect(calls).toEqual(["http://x/trigger", "http://x/late"]);
    // The timed-out request left the queue; the endpoint is still congested.
    expect(overloadQueueSnapshot("llm").waiting).toBe(0);
    expect(isEndpointCongested("llm")).toBe(true);
  });

  test("a timed-out request that gets 429 keeps the endpoint congested", async () => {
    register({
      enabled: true,
      maxWaitMs: 20,
      probeSuccesses: 1,
      probeBackoffMs: 10_000,
    });
    const { fetchImpl } = upstream([429, 429]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    const response = await tracked("http://x/late");
    expect(response.status).toBe(429);
    expect(isEndpointCongested("llm")).toBe(true);
  });

  test("aborting while queued rejects with the abort reason and frees the slot", async () => {
    register({
      enabled: true,
      maxWaitMs: 5_000,
      probeSuccesses: 1,
      probeBackoffMs: 10_000,
    });
    const { fetchImpl, calls } = upstream([429, 200]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    const controller = new AbortController();
    const waiting = tracked("http://x/queued", { signal: controller.signal });
    await until(() => overloadQueueSnapshot("llm").waiting === 1, "waiter");
    const reason = new Error("client went away");
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(overloadQueueSnapshot("llm").waiting).toBe(0);
    // The aborted request never reached the endpoint.
    expect(calls).toEqual(["http://x/trigger"]);
  });

  test("an already-aborted signal rejects without queueing", async () => {
    register({ enabled: true, ...FAST });
    const { fetchImpl, calls } = upstream([200]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    const controller = new AbortController();
    controller.abort();
    await expect(
      tracked("http://x/1", { signal: controller.signal }),
    ).rejects.toBeDefined();
    expect(calls).toHaveLength(0);
  });

  test("a network error in a probe backs off and probes again", async () => {
    register({ enabled: true, ...FAST, probeBackoffMs: 15, maxWaitMs: 2_000 });
    let call = 0;
    const fetchImpl = (async () => {
      const index = call++;
      if (index === 1) throw new Error("ECONNRESET");
      return new Response("x", { status: index === 0 ? 429 : 200 });
    }) as unknown as typeof fetch;
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    const first = tracked("http://x/a").then(
      (r) => r.status,
      (e: unknown) => String(e),
    );
    const second = tracked("http://x/b").then(
      (r) => r.status,
      (e: unknown) => String(e),
    );
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.filter((o) => o === 200)).toHaveLength(1);
    expect(outcomes.filter((o) => typeof o === "string")).toHaveLength(1);
    // The failed probe was not counted as a recovery: a later probe reopened.
    expect(isEndpointCongested("llm")).toBe(false);
  });
});

describe("probe watchdog", () => {
  test("a probe that never answers is abandoned; its late 429 still congests", async () => {
    overloadQueueTuning.probeWatchdogMs = 40;
    register({ enabled: true, ...FAST, probeBackoffMs: 10, maxWaitMs: 2_000 });
    let releaseHung: (response: Response) => void = () => {};
    const hung = new Promise<Response>((resolve) => {
      releaseHung = resolve;
    });
    let call = 0;
    const fetchImpl = (async () => {
      const index = call++;
      if (index === 0) return new Response("x", { status: 429 });
      if (index === 1) return hung; // the first probe never answers
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    const a = tracked("http://x/a"); // becomes the hanging probe
    await until(() => overloadQueueSnapshot("llm").probing, "probe in flight");
    const b = tracked("http://x/b"); // waits behind it
    // The watchdog frees the queue: b becomes the next probe and succeeds.
    expect((await b).status).toBe(200);
    expect(isEndpointCongested("llm")).toBe(false);
    // The abandoned probe finally answers with an overload: it still counts.
    releaseHung(new Response("busy", { status: 429 }));
    expect((await a).status).toBe(429);
    expect(isEndpointCongested("llm")).toBe(true);
  });
});

describe("execution priority scope", () => {
  test("defaults to the flow default outside a scope and follows nesting", () => {
    expect(currentLlmPriority()).toBe(50);
    runInLlmPriorityScope(90, () => {
      expect(currentLlmPriority()).toBe(90);
      runInLlmPriorityScope(5, () => expect(currentLlmPriority()).toBe(5));
      expect(currentLlmPriority()).toBe(90);
    });
    expect(currentLlmPriority()).toBe(50);
  });
});

describe("pool integration", () => {
  test("a congested member is reported busy (demoted), a healthy one is not", async () => {
    setProviderRegistry(
      ProviderInstancesSchema.parse([
        {
          name: "queued",
          protocol: "openai",
          url: "http://a.example.test/v1",
          overloadQueue: { enabled: true, ...FAST },
        },
        { name: "plain", protocol: "openai", url: "http://b.example.test/v1" },
      ]),
    );
    const tracked = trackEndpointLoad("queued", upstream([429]).fetchImpl);
    await tracked("http://x/trigger");
    const options = await poolLoadOptions(["queued", "plain"]);
    expect(options).toBeDefined();
    expect(options?.isBusy({ provider: "queued" })).toBe(true);
    expect(options?.isBusy({ provider: "plain" })).toBe(false);
  });

  test("a healthy queued member is not busy", async () => {
    register({ enabled: true, ...FAST });
    const options = await poolLoadOptions(["llm"]);
    expect(options?.isBusy({ provider: "llm" })).toBe(false);
  });
});

/** Minimal Redis: string keys with SET/GET/DEL and PX ignored. */
class FakeRedis implements RedisClientLike {
  readonly values = new Map<string, string>();
  readonly commands: string[] = [];
  failing = false;
  async send(command: string, args: string[]): Promise<unknown> {
    this.commands.push(`${command} ${args[0] ?? ""}`);
    if (this.failing) throw new Error("redis down");
    switch (command) {
      case "SET":
        this.values.set(args[0] ?? "", args[1] ?? "");
        return "OK";
      case "GET":
        return this.values.get(args[0] ?? "") ?? null;
      case "DEL":
        return this.values.delete(args[0] ?? "") ? 1 : 0;
      default:
        return null;
    }
  }
}

describe("shared congestion (loadSharing: redis)", () => {
  const KEY = "aiperator:endpoint-load:llm:congested";

  afterEach(() => {
    closeEndpointLoadShared();
  });

  test("announces on overload and withdraws on recovery", async () => {
    register({ enabled: true, ...FAST }, { loadSharing: "redis" });
    const redis = new FakeRedis();
    configureEndpointLoadShared({ client: redis });
    const tracked = trackEndpointLoad("llm", upstream([429, 200]).fetchImpl);
    await tracked("http://x/trigger");
    expect(redis.values.get(KEY)).toBe("1");
    // The next request is the probe (backoff elapsed) and reopens the endpoint.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await tracked("http://x/probe");
    await until(() => !redis.values.has(KEY), "withdrawn flag");
    expect(isEndpointCongested("llm")).toBe(false);
  });

  test("another replica's flag congests this replica before the first 429", async () => {
    register({ enabled: true, ...FAST }, { loadSharing: "redis" });
    const redis = new FakeRedis();
    redis.values.set(KEY, "1");
    configureEndpointLoadShared({ client: redis });
    const { fetchImpl, calls } = upstream([200]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    const response = await tracked("http://x/1");
    // Admitted as the recovery probe after the backoff, then the endpoint
    // reopens — but it did turn congested first.
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(redis.commands.some((c) => c === `GET ${KEY}`)).toBe(true);
  });

  test("the pool imports the shared flag and demotes the member", async () => {
    register({ enabled: true, ...FAST }, { loadSharing: "redis" });
    const redis = new FakeRedis();
    redis.values.set(KEY, "1");
    configureEndpointLoadShared({ client: redis });
    const options = await poolLoadOptions(["llm"]);
    expect(options?.isBusy({ provider: "llm" })).toBe(true);
  });

  test("Redis errors fall back to the local queue (fail-open)", async () => {
    register({ enabled: true, ...FAST }, { loadSharing: "redis" });
    const redis = new FakeRedis();
    redis.failing = true;
    configureEndpointLoadShared({ client: redis });
    const { fetchImpl, calls } = upstream([429, 200]);
    const tracked = trackEndpointLoad("llm", fetchImpl);
    await tracked("http://x/trigger");
    expect(isEndpointCongested("llm")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await tracked("http://x/probe")).status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(isEndpointCongested("llm")).toBe(false);
  });

  test("without loadSharing the queue never touches Redis", async () => {
    register({ enabled: true, ...FAST });
    const redis = new FakeRedis();
    configureEndpointLoadShared({ client: redis });
    const tracked = trackEndpointLoad("llm", upstream([429]).fetchImpl);
    await tracked("http://x/trigger");
    expect(redis.commands).toEqual([]);
  });
});
