// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the per-key / per-provider request rate limits (T14.6,
 * src/observability/rate-limits.ts). DB-free and Redis-free: the counter is
 * injected, the limit list comes from a fake source.
 */

import { describe, test, expect } from "bun:test";
import {
  createInMemoryWindowCounter,
  ProviderBudgetFilter,
  RequestRateLimitEnforcer,
  RATE_WINDOW_MS,
  type WindowCounter,
} from "../rate-limits.js";
import {
  InMemoryTokenLimitStore,
  TokenLimitService,
  type LimitPeriod,
  type LimitScopeType,
  type TokenLimit,
  type TokenUsageTotals,
  type UsageAnalytics,
  type UsageSeriesPoint,
} from "../token-limits.js";
import type { Logger } from "../logger.js";

/** Minimal TokenLimit factory — only the fields the enforcer reads vary. */
function limit(overrides: {
  scopeType: LimitScopeType;
  scopeId?: string | null;
  limitRpm?: number;
  limitTpm?: number;
  limitTokens?: number;
  limitCost?: number;
  period?: LimitPeriod;
}): TokenLimit {
  return {
    id: `limit-${overrides.scopeType}-${overrides.scopeId ?? ""}-${
      overrides.limitRpm ?? 0
    }-${overrides.limitTpm ?? 0}`,
    scopeType: overrides.scopeType,
    scopeId: overrides.scopeId ?? null,
    model: null,
    period: overrides.period ?? "day",
    periodKind: "rolling",
    limitTokens: overrides.limitTokens ?? 0,
    limitCost: overrides.limitCost ?? 0,
    limitRpm: overrides.limitRpm ?? 0,
    limitTpm: overrides.limitTpm ?? 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const silentLogger: Logger = {
  debug(): void {},
  info(): void {},
  warn(): void {},
  error(): void {},
  child(): Logger {
    return silentLogger;
  },
};

function enforcerWith(
  limits: readonly TokenLimit[],
  options: {
    counter?: WindowCounter;
    replicas?: number;
    logger?: Logger;
  } = {},
): RequestRateLimitEnforcer {
  return new RequestRateLimitEnforcer(async () => limits, {
    // TTL 0 → every call re-reads the (fake, synchronous) source.
    limitsCacheMs: 0,
    counter: options.counter ?? createInMemoryWindowCounter(),
    ...(options.replicas !== undefined ? { replicas: options.replicas } : {}),
    logger: options.logger ?? silentLogger,
  });
}

describe("createInMemoryWindowCounter", () => {
  test("counts within one fixed window and reads without incrementing", async () => {
    const counter = createInMemoryWindowCounter();
    expect(await counter.add("k", 1, RATE_WINDOW_MS)).toBe(1);
    expect(await counter.add("k", 1, RATE_WINDOW_MS)).toBe(2);
    expect(await counter.add("k", 0, RATE_WINDOW_MS)).toBe(2);
    expect(await counter.add("k", 40, RATE_WINDOW_MS)).toBe(42);
    expect(await counter.add("other", 1, RATE_WINDOW_MS)).toBe(1);
  });
});

describe("RequestRateLimitEnforcer.check", () => {
  test("allows everything when no rate limit is configured", async () => {
    const enforcer = enforcerWith([]);
    const d = await enforcer.check({ apiKeyId: "k1", providers: ["openai"] });
    expect(d.allowed).toBe(true);
  });

  test("denies with 429 semantics once the key RPM cap is reached", async () => {
    const enforcer = enforcerWith([
      limit({ scopeType: "apiKey", scopeId: "k1", limitRpm: 2 }),
    ]);
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(true);
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(true);
    const denied = await enforcer.check({ apiKeyId: "k1" });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe("rpm");
    expect(denied.scope).toBe("apiKey 'k1'");
    expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  test("a key limit never counts requests of other keys", async () => {
    const enforcer = enforcerWith([
      limit({ scopeType: "apiKey", scopeId: "k1", limitRpm: 1 }),
    ]);
    expect((await enforcer.check({ apiKeyId: "k2" })).allowed).toBe(true);
    expect((await enforcer.check({ apiKeyId: "k2" })).allowed).toBe(true);
  });

  test("provider RPM counts only when the provider is a candidate", async () => {
    const enforcer = enforcerWith([
      limit({ scopeType: "provider", scopeId: "openai", limitRpm: 1 }),
    ]);
    // Request routing elsewhere → not counted, not denied.
    expect((await enforcer.check({ providers: ["anthropic"] })).allowed).toBe(
      true,
    );
    expect((await enforcer.check({ providers: ["openai"] })).allowed).toBe(true);
    const denied = await enforcer.check({ providers: ["openai"] });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe("rpm");
    expect(denied.scope).toBe("provider 'openai'");
  });

  test("denies on the TPM bucket accumulated from actual usage", async () => {
    const enforcer = enforcerWith([
      limit({ scopeType: "apiKey", scopeId: "k1", limitTpm: 100 }),
    ]);
    await enforcer.consume({ apiKeyId: "k1", tokens: 60 });
    // 60 ≤ 100 → still admitted.
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(true);
    await enforcer.consume({ apiKeyId: "k1", tokens: 60 });
    // 120 > 100 → denied until the minute bucket rolls over.
    const denied = await enforcer.check({ apiKeyId: "k1" });
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toBe("tpm");
  });

  test("consume is a no-op without TPM rules and ignores zero usage", async () => {
    const enforcer = enforcerWith([
      limit({ scopeType: "apiKey", scopeId: "k1", limitRpm: 5 }),
    ]);
    await enforcer.consume({ apiKeyId: "k1", tokens: 1_000_000 });
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(true);
    await enforcer.consume({ apiKeyId: "k1", tokens: 0 });
  });

  test("fails open when the limit source throws", async () => {
    const enforcer = new RequestRateLimitEnforcer(
      async () => {
        throw new Error("store down");
      },
      { limitsCacheMs: 0, logger: silentLogger },
    );
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(true);
    await enforcer.consume({ apiKeyId: "k1", tokens: 10 });
    expect(await enforcer.isProviderOverBudget("openai")).toBe(false);
  });

  test("invalidateLimits picks up operator changes immediately", async () => {
    let limits: readonly TokenLimit[] = [];
    const enforcer = new RequestRateLimitEnforcer(async () => limits, {
      limitsCacheMs: 60_000,
      counter: createInMemoryWindowCounter(),
      logger: silentLogger,
    });
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(true);
    limits = [limit({ scopeType: "apiKey", scopeId: "k1", limitRpm: 0 })];
    // Still the cached (empty) list.
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(true);
    enforcer.invalidateLimits();
    // rpm 0 means "unset" — still allowed, but the new list is in use:
    limits = [limit({ scopeType: "apiKey", scopeId: "k1", limitRpm: 1 })];
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(true);
    expect((await enforcer.check({ apiKeyId: "k1" })).allowed).toBe(false);
  });
});

describe("RequestRateLimitEnforcer replica warning", () => {
  test("warns once when REPLICAS > 1 without Redis or an injected counter", () => {
    const warnings: string[] = [];
    const logger: Logger = {
      ...silentLogger,
      warn(message: string): void {
        warnings.push(message);
      },
    };
    const enforcer = new RequestRateLimitEnforcer(async () => [], {
      replicas: 3,
      logger,
    });
    expect(enforcer.warnedAboutReplicas).toBe(true);
    expect(warnings.some((w) => w.includes("per-replica"))).toBe(true);
  });

  test("stays quiet at a single replica or with an injected counter", () => {
    expect(
      new RequestRateLimitEnforcer(async () => [], {
        replicas: 1,
        logger: silentLogger,
      }).warnedAboutReplicas,
    ).toBe(false);
    expect(
      new RequestRateLimitEnforcer(async () => [], {
        replicas: 4,
        counter: createInMemoryWindowCounter(),
        logger: silentLogger,
      }).warnedAboutReplicas,
    ).toBe(false);
  });
});

describe("ProviderBudgetFilter", () => {
  class StubAnalytics implements UsageAnalytics {
    constructor(private readonly totalsValue: TokenUsageTotals) {}
    async totals(): Promise<TokenUsageTotals> {
      return this.totalsValue;
    }
    async series(): Promise<UsageSeriesPoint[]> {
      return [];
    }
    async distinctModels(): Promise<string[]> {
      return [];
    }
    async byModel() {
      return {};
    }
  }

  function filterWith(
    limits: readonly TokenLimit[],
    totals: TokenUsageTotals,
  ): ProviderBudgetFilter {
    const store = new InMemoryTokenLimitStore();
    const service = new TokenLimitService(store, new StubAnalytics(totals));
    // Seed the store directly through upsert so combos stay unique.
    for (const l of limits) {
      void store.upsert({
        scopeType: l.scopeType,
        ...(l.scopeId !== null ? { scopeId: l.scopeId } : {}),
        period: l.period,
        limitTokens: l.limitTokens,
        limitCost: l.limitCost,
      });
    }
    return new ProviderBudgetFilter(service, undefined, 0, silentLogger);
  }

  const totals = (
    totalTokens: number,
    cost = 0,
  ): TokenUsageTotals => ({
    promptTokens: totalTokens,
    completionTokens: 0,
    totalTokens,
    cost,
  });

  test("everything is within budget before any rule exists", async () => {
    const filter = filterWith([], totals(999));
    expect(filter.isWithinBudget("openai")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(filter.configured).toBe(false);
  });

  test("an over-budget provider is filtered once the state refreshed", async () => {
    const filter = filterWith(
      [limit({ scopeType: "provider", scopeId: "openai", limitTokens: 100 })],
      totals(150),
    );
    // First call triggers the async refresh — fail-open until it lands.
    expect(filter.isWithinBudget("openai")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(filter.isWithinBudget("openai")).toBe(false);
    // Providers without an exhausted budget keep receiving traffic.
    expect(filter.isWithinBudget("anthropic")).toBe(true);
    expect(filter.configured).toBe(true);
  });

  test("a cost-exhausted provider is filtered too", async () => {
    const filter = filterWith(
      [limit({ scopeType: "provider", scopeId: "openai", limitCost: 10 })],
      totals(10, 12),
    );
    filter.isWithinBudget("openai");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(filter.isWithinBudget("openai")).toBe(false);
  });

  test("stays fail-open when the store throws", async () => {
    const throwingService = {
      listWithConsumption: async () => {
        throw new Error("db down");
      },
    } as unknown as TokenLimitService;
    const filter = new ProviderBudgetFilter(
      throwingService,
      undefined,
      0,
      silentLogger,
    );
    expect(filter.isWithinBudget("openai")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(filter.isWithinBudget("openai")).toBe(true);
  });
});
