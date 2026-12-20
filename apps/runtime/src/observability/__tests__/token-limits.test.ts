// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for configurable token limits + consumption
 * (src/observability/token-limits.ts). DB-free: uses the in-memory store and a
 * stub analytics.
 */

import { describe, test, expect } from "bun:test";
import {
  InMemoryTokenLimitStore,
  TokenLimitService,
  TokenLimitEnforcer,
  parseLimitInput,
  periodWindowStart,
  type UsageAnalytics,
  type TokenUsageTotals,
  type UsageSeriesPoint,
} from "../token-limits.js";

const zero: TokenUsageTotals = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  cost: 0,
};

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

/** Analytics returning a fixed total-token count (cost ignored). */
function analyticsWithTokens(totalTokens: number): UsageAnalytics {
  return new StubAnalytics({
    promptTokens: totalTokens,
    completionTokens: 0,
    totalTokens,
    cost: 0,
  });
}

describe("parseLimitInput", () => {
  test("accepts a valid global limit", () => {
    const r = parseLimitInput({
      scopeType: "global",
      period: "day",
      limitTokens: 1000,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.scopeId).toBeNull();
      expect(r.value.model).toBeNull();
      expect(r.value.limitTokens).toBe(1000);
    }
  });

  test("requires a scopeId for user/flow scopes", () => {
    const r = parseLimitInput({
      scopeType: "user",
      period: "week",
      limitTokens: 5,
    });
    expect(r.ok).toBe(false);
  });

  test("requires a scopeId for the new apiKey/tenant/provider scopes", () => {
    for (const scopeType of ["apiKey", "tenant", "provider"] as const) {
      expect(
        parseLimitInput({
          scopeType,
          period: "day",
          limitTokens: 5,
        }).ok,
      ).toBe(false);
      expect(
        parseLimitInput({
          scopeType,
          scopeId: "x",
          period: "day",
          limitTokens: 5,
        }).ok,
      ).toBe(true);
    }
  });

  test("rejects bad period / non-positive limit", () => {
    expect(
      parseLimitInput({ scopeType: "global", period: "year", limitTokens: 1 })
        .ok,
    ).toBe(false);
    expect(
      parseLimitInput({ scopeType: "global", period: "day", limitTokens: 0 })
        .ok,
    ).toBe(false);
  });

  test("normalises an empty model to null (all models)", () => {
    const r = parseLimitInput({
      scopeType: "flow",
      scopeId: "helpdesk",
      model: "",
      period: "month",
      limitTokens: 42,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.model).toBeNull();
  });

  test("defaults periodKind to rolling, accepts calendar", () => {
    const rolling = parseLimitInput({
      scopeType: "global",
      period: "day",
      limitTokens: 10,
    });
    expect(rolling.ok && rolling.value.periodKind).toBe("rolling");
    const calendar = parseLimitInput({
      scopeType: "global",
      period: "month",
      periodKind: "calendar",
      limitTokens: 10,
    });
    expect(calendar.ok && calendar.value.periodKind).toBe("calendar");
    expect(
      parseLimitInput({
        scopeType: "global",
        period: "day",
        periodKind: "fiscal",
        limitTokens: 10,
      }).ok,
    ).toBe(false);
  });

  test("a cost-only rule is valid; zero token AND zero cost is not", () => {
    const costOnly = parseLimitInput({
      scopeType: "flow",
      scopeId: "f",
      period: "month",
      limitTokens: 0,
      limitCost: 25,
    });
    expect(costOnly.ok).toBe(true);
    if (costOnly.ok) {
      expect(costOnly.value.limitTokens).toBe(0);
      expect(costOnly.value.limitCost).toBe(25);
    }
    expect(
      parseLimitInput({
        scopeType: "global",
        period: "day",
        limitTokens: 0,
        limitCost: 0,
      }).ok,
    ).toBe(false);
    expect(
      parseLimitInput({
        scopeType: "global",
        period: "day",
        limitTokens: 10,
        limitCost: -1,
      }).ok,
    ).toBe(false);
  });

  test("rate caps are apiKey/provider only", () => {
    const ok = parseLimitInput({
      scopeType: "apiKey",
      scopeId: "key-1",
      period: "day",
      limitTokens: 10,
      limitRpm: 60,
      limitTpm: 100_000,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.limitRpm).toBe(60);
      expect(ok.value.limitTpm).toBe(100_000);
    }
    expect(
      parseLimitInput({
        scopeType: "user",
        scopeId: "u",
        period: "day",
        limitTokens: 10,
        limitRpm: 5,
      }).ok,
    ).toBe(false);
    expect(
      parseLimitInput({
        scopeType: "flow",
        scopeId: "f",
        period: "day",
        limitTokens: 10,
        limitTpm: 5,
      }).ok,
    ).toBe(false);
    expect(
      parseLimitInput({
        scopeType: "provider",
        scopeId: "p",
        period: "day",
        limitTokens: 10,
        limitRpm: -1,
      }).ok,
    ).toBe(false);
  });
});

describe("periodWindowStart", () => {
  test("computes rolling windows back from now", () => {
    const now = 1_000_000_000_000;
    expect(periodWindowStart("day", now).getTime()).toBe(now - 864e5);
    expect(periodWindowStart("week", now).getTime()).toBe(now - 7 * 864e5);
    expect(periodWindowStart("month", now).getTime()).toBe(now - 30 * 864e5);
  });

  test("calendar day is local midnight in the configured zone", () => {
    // 2026-03-15 10:30 UTC.
    const now = Date.UTC(2026, 2, 15, 10, 30);
    expect(periodWindowStart("day", now, "calendar", "UTC").getTime()).toBe(
      Date.UTC(2026, 2, 15),
    );
    // Same instant in Europe/Berlin: on 2026-03-15 CET applies (UTC+1), so
    // local midnight is 23:00 UTC of the previous day.
    const berlin = periodWindowStart("day", now, "calendar", "Europe/Berlin");
    expect(berlin.getTime()).toBe(Date.UTC(2026, 2, 14, 23, 0));
  });

  test("calendar week starts at local Monday", () => {
    // 2026-03-18 is a Wednesday.
    const now = Date.UTC(2026, 2, 18, 12);
    const start = periodWindowStart("week", now, "calendar", "UTC");
    expect(start.getTime()).toBe(Date.UTC(2026, 2, 16)); // Monday
  });

  test("calendar month starts on the 1st", () => {
    const now = Date.UTC(2026, 6, 31, 23, 59);
    expect(periodWindowStart("month", now, "calendar", "UTC").getTime()).toBe(
      Date.UTC(2026, 6, 1),
    );
  });

  test("calendar windows differ from rolling for the same instant", () => {
    const now = Date.UTC(2026, 2, 15, 10, 30);
    const rolling = periodWindowStart("day", now, "rolling", "UTC").getTime();
    const calendar = periodWindowStart("day", now, "calendar", "UTC").getTime();
    expect(calendar).toBeGreaterThan(rolling);
  });
});

describe("InMemoryTokenLimitStore", () => {
  test("upsert updates the existing rule for the same combo", async () => {
    const store = new InMemoryTokenLimitStore();
    const a = await store.upsert({
      scopeType: "global",
      period: "day",
      limitTokens: 100,
    });
    const b = await store.upsert({
      scopeType: "global",
      period: "day",
      limitTokens: 250,
    });
    expect(b.id).toBe(a.id); // same combo → same row
    expect(b.limitTokens).toBe(250);
    expect((await store.list()).length).toBe(1);
  });

  test("different combos create separate rules", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "global",
      period: "day",
      limitTokens: 100,
    });
    await store.upsert({
      scopeType: "user",
      scopeId: "u1",
      period: "day",
      limitTokens: 100,
    });
    await store.upsert({
      scopeType: "flow",
      scopeId: "helpdesk",
      model: "gpt-4o",
      period: "month",
      limitTokens: 100,
    });
    expect((await store.list()).length).toBe(3);
  });

  test("update by id and remove", async () => {
    const store = new InMemoryTokenLimitStore();
    const created = await store.upsert({
      scopeType: "global",
      period: "day",
      limitTokens: 100,
    });
    const updated = await store.update(created.id, {
      scopeType: "global",
      period: "week",
      limitTokens: 999,
    });
    expect(updated?.period).toBe("week");
    expect(updated?.limitTokens).toBe(999);
    expect(await store.remove(created.id)).toBe(true);
    expect(await store.remove(created.id)).toBe(false);
  });

  test("round-trips the new periodKind/cost/rate fields", async () => {
    const store = new InMemoryTokenLimitStore();
    const created = await store.upsert({
      scopeType: "apiKey",
      scopeId: "key-1",
      period: "month",
      periodKind: "calendar",
      limitTokens: 1000,
      limitCost: 50,
      limitRpm: 30,
      limitTpm: 200_000,
    });
    expect(created.periodKind).toBe("calendar");
    expect(created.limitCost).toBe(50);
    expect(created.limitRpm).toBe(30);
    expect(created.limitTpm).toBe(200_000);
    const [listed] = await store.list();
    expect(listed?.periodKind).toBe("calendar");
    expect(listed?.limitCost).toBe(50);
  });

  test("rolling and calendar rules for the same combo coexist", async () => {
    const store = new InMemoryTokenLimitStore();
    const rolling = await store.upsert({
      scopeType: "flow",
      scopeId: "f1",
      period: "day",
      periodKind: "rolling",
      limitTokens: 100,
    });
    const calendar = await store.upsert({
      scopeType: "flow",
      scopeId: "f1",
      period: "day",
      periodKind: "calendar",
      limitTokens: 200,
    });
    expect(calendar.id).not.toBe(rolling.id);
    expect((await store.list()).length).toBe(2);
  });
});

describe("TokenLimitService.listWithConsumption", () => {
  test("pairs each limit with its consumption + fraction", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "global",
      period: "day",
      limitTokens: 1000,
    });
    const analytics = new StubAnalytics({
      promptTokens: 200,
      completionTokens: 50,
      totalTokens: 250,
      cost: 0.01,
    });
    const service = new TokenLimitService(store, analytics);
    const [c] = await service.listWithConsumption();
    expect(c?.used.totalTokens).toBe(250);
    expect(c?.usedFraction).toBeCloseTo(0.25, 6);
    expect(typeof c?.windowStart).toBe("string");
  });

  test("usedFraction is 0 when a limit is somehow 0", async () => {
    const store = new InMemoryTokenLimitStore();
    // parseLimitInput blocks 0, but the service must not divide by zero.
    await store.upsert({ scopeType: "global", period: "day", limitTokens: 1 });
    const [only] = await store.list();
    if (only === undefined) throw new Error("expected a stored limit");
    await store.update(only.id, {
      scopeType: "global",
      period: "day",
      limitTokens: 1,
    });
    const service = new TokenLimitService(store, new StubAnalytics(zero));
    const [c] = await service.listWithConsumption();
    expect(c?.usedFraction).toBe(0);
  });
});

describe("TokenLimitEnforcer", () => {
  test("admits when no limits are configured", async () => {
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(
        new InMemoryTokenLimitStore(),
        analyticsWithTokens(999),
      ),
    );
    expect(await enforcer.check({ userId: "u1", flowId: "f1" })).toBeNull();
  });

  test("blocks when a global limit is exhausted", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "global",
      period: "day",
      limitTokens: 100,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    const v = await enforcer.check({ userId: "u1", flowId: "f1" });
    expect(v).not.toBeNull();
    expect(v?.usedTokens).toBe(150);
    expect(v?.limitTokens).toBe(100);
    expect(v?.limit.scopeType).toBe("global");
  });

  test("admits when under the limit", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "global",
      period: "day",
      limitTokens: 1000,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    expect(await enforcer.check({ userId: "u1", flowId: "f1" })).toBeNull();
  });

  test("a user limit only applies to the matching user", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "user",
      scopeId: "alice",
      period: "day",
      limitTokens: 100,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    expect(await enforcer.check({ userId: "bob", flowId: "f1" })).toBeNull();
    expect(
      await enforcer.check({ userId: "alice", flowId: "f1" }),
    ).not.toBeNull();
  });

  test("a flow limit also binds the canary and A/B versions of that flow", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "flow",
      scopeId: "support",
      period: "day",
      limitTokens: 100,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    for (const flowId of ["support", "support@2"]) {
      expect(await enforcer.check({ flowId })).not.toBeNull();
    }
    expect(await enforcer.check({ flowId: "support-eu" })).toBeNull();
  });

  test("a model-specific limit only applies when the request uses that model", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "global",
      model: "gpt-4o",
      period: "day",
      limitTokens: 100,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    // Request that can't use gpt-4o → not enforced.
    expect(
      await enforcer.check({ flowId: "f1", models: ["claude-sonnet"] }),
    ).toBeNull();
    // Request that can use gpt-4o → blocked.
    expect(
      await enforcer.check({
        flowId: "f1",
        models: ["claude-sonnet", "gpt-4o"],
      }),
    ).not.toBeNull();
    // No model info → model-specific limit skipped.
    expect(await enforcer.check({ flowId: "f1" })).toBeNull();
  });

  test("a tenant limit only applies to the matching tenant", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "tenant",
      scopeId: "acme",
      period: "day",
      limitTokens: 100,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    expect(
      await enforcer.check({ tenantId: "other", flowId: "f1" }),
    ).toBeNull();
    const v = await enforcer.check({ tenantId: "acme", flowId: "f1" });
    expect(v).not.toBeNull();
    expect(v?.limit.scopeType).toBe("tenant");
  });

  test("an apiKey limit only applies to the matching key", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "apiKey",
      scopeId: "key-1",
      period: "day",
      limitTokens: 100,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    expect(
      await enforcer.check({ apiKeyId: "key-2", flowId: "f1" }),
    ).toBeNull();
    // A key-less request never matches a key-scoped limit.
    expect(await enforcer.check({ flowId: "f1" })).toBeNull();
    const v = await enforcer.check({ apiKeyId: "key-1", flowId: "f1" });
    expect(v).not.toBeNull();
    expect(v?.limit.scopeType).toBe("apiKey");
  });

  test("a cost cap fires with dimension 'cost'", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "flow",
      scopeId: "f1",
      period: "month",
      limitTokens: 0,
      limitCost: 10,
    });
    const analytics = new StubAnalytics({
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
      cost: 12,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analytics),
    );
    const v = await enforcer.check({ flowId: "f1" });
    expect(v).not.toBeNull();
    expect(v?.dimension).toBe("cost");
    expect(v?.usedCost).toBe(12);
    expect(v?.limitCost).toBe(10);
  });

  test("the token cap wins the dimension when both are exhausted", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "global",
      period: "day",
      limitTokens: 100,
      limitCost: 5,
    });
    const analytics = new StubAnalytics({
      promptTokens: 200,
      completionTokens: 0,
      totalTokens: 200,
      cost: 9,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analytics),
    );
    const v = await enforcer.check({ flowId: "f1" });
    expect(v?.dimension).toBe("tokens");
  });

  test("a provider budget is a filter: one healthy provider still admits", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "provider",
      scopeId: "openai",
      period: "day",
      limitTokens: 100,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    // openai is over budget but anthropic is a candidate → admitted (filter).
    expect(
      await enforcer.check({ flowId: "f1", providers: ["openai", "anthropic"] }),
    ).toBeNull();
    // Only openai available → every candidate over budget → deny.
    const v = await enforcer.check({
      flowId: "f1",
      providers: ["openai"],
    });
    expect(v).not.toBeNull();
    expect(v?.limit.scopeType).toBe("provider");
  });

  test("a provider budget with no candidate providers never blocks", async () => {
    const store = new InMemoryTokenLimitStore();
    await store.upsert({
      scopeType: "provider",
      scopeId: "openai",
      period: "day",
      limitTokens: 100,
    });
    const enforcer = new TokenLimitEnforcer(
      new TokenLimitService(store, analyticsWithTokens(150)),
    );
    // No provider info in the request → provider limits are skipped entirely.
    expect(await enforcer.check({ flowId: "f1" })).toBeNull();
  });
});
