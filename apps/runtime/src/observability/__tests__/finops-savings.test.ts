// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { parseBaselineModel, savingsReport } from "../finops.js";
import { createFinopsRouter } from "../../routes/finops.js";
import { createOperatorAuthorizer } from "../../middleware/operator-rbac.js";
import { createMetrics } from "../metrics.js";
import { EnvSchema } from "../../config/schema.js";

// Per million tokens: big 10/20, small 1/2, baseline = big.
const pricing = {
  "t/big": { prompt: 10, completion: 20 },
  "t/small": { prompt: 1, completion: 2 },
};
const baseline = { provider: "t", model: "big" };

describe("parseBaselineModel", () => {
  test.each([
    ["openai/gpt-4o", { provider: "openai", model: "gpt-4o" }],
    [" bedrock/eu.anthropic.claude/x ", { provider: "bedrock", model: "eu.anthropic.claude/x" }],
    ["gpt-4o", undefined],
    ["/gpt", undefined],
    ["openai/", undefined],
    ["", undefined],
  ])("%s", (input, expected) => {
    expect(parseBaselineModel(input)).toEqual(expected);
  });
});

describe("savingsReport", () => {
  test("a call on the baseline model saves nothing", () => {
    const r = savingsReport({
      baseline,
      usageByModel: { "t/big": { promptTokens: 1_000_000, completionTokens: 500_000 } },
      costByModel: { "t/big": 20 },
      cacheSavedByModel: {},
      pricing,
    });
    expect(r).toMatchObject({ actualCost: 20, baselineCost: 20, totalSavings: 0, savingsPercent: 0 });
  });

  test("routing to a cheaper model saves the price difference", () => {
    const r = savingsReport({
      baseline,
      usageByModel: { "t/small": { promptTokens: 1_000_000, completionTokens: 500_000 } },
      costByModel: { "t/small": 2 },
      cacheSavedByModel: {},
      pricing,
    });
    expect(r.baselineCost).toBe(20);
    expect(r.routingSavings).toBe(18);
    expect(r.cacheSavings).toBe(0);
    expect(r.totalSavings).toBe(18);
    expect(r.savingsPercent).toBe(90);
    expect(r.byModel[0]).toMatchObject({ model: "small", actualCost: 2, baselineCost: 20, savings: 18 });
  });

  test("a cache hit counts as its full baseline cost", () => {
    const r = savingsReport({
      baseline,
      usageByModel: {},
      costByModel: {},
      cacheSavedByModel: { "t/small": { promptTokens: 100_000, completionTokens: 50_000 } },
      pricing,
    });
    // 0.1M * 10 + 0.05M * 20 = 2, saved in full although the hit would have run on `small`.
    expect(r).toMatchObject({ actualCost: 0, baselineCost: 2, cacheSavings: 2, totalSavings: 2, savingsPercent: 100 });
    expect(r.routingSavings).toBe(0);
    expect(r.cache).toEqual({ hitPromptTokens: 100_000, hitCompletionTokens: 50_000 });
  });

  test("routing and cache savings add up", () => {
    const r = savingsReport({
      baseline,
      usageByModel: { "t/small": { promptTokens: 1_000_000, completionTokens: 0 } },
      costByModel: { "t/small": 1 },
      cacheSavedByModel: { "t/small": { promptTokens: 1_000_000, completionTokens: 0 } },
      pricing,
    });
    expect(r.routingSavings).toBe(9);
    expect(r.cacheSavings).toBe(10);
    expect(r.totalSavings).toBe(19);
    expect(r.baselineCost).toBe(20);
    expect(r.savingsPercent).toBe(95);
  });

  test("a dearer model than the baseline shows negative savings", () => {
    const r = savingsReport({
      baseline: { provider: "t", model: "small" },
      usageByModel: { "t/big": { promptTokens: 1_000_000, completionTokens: 0 } },
      costByModel: { "t/big": 10 },
      cacheSavedByModel: {},
      pricing,
    });
    expect(r.totalSavings).toBe(-9);
    expect(r.byModel[0]?.savings).toBe(-9);
  });

  test("no traffic gives zeros, not NaN", () => {
    const r = savingsReport({ baseline, usageByModel: {}, costByModel: {}, cacheSavedByModel: {}, pricing });
    expect(r).toMatchObject({ actualCost: 0, baselineCost: 0, totalSavings: 0, savingsPercent: 0, byModel: [] });
  });

  test("a model with unknown price (local) costs nothing and saves the full baseline cost", () => {
    const r = savingsReport({
      baseline,
      usageByModel: { "ollama/local": { promptTokens: 1_000_000, completionTokens: 0 } },
      costByModel: {},
      cacheSavedByModel: {},
      pricing,
    });
    expect(r.totalSavings).toBe(10);
  });
});

const viewer = createOperatorAuthorizer({
  authRequired: true,
  tokens: [{ token: "v", role: "viewer" }],
});
const headers = { Authorization: "Bearer v" };

describe("GET /admin/finops/savings", () => {
  test("is not available without a baseline model", async () => {
    const app = new Hono();
    app.route("/", createFinopsRouter({ metrics: createMetrics(true), operatorAuth: viewer }));
    const res = await app.request("/admin/finops/savings", { headers });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain(
      "FINOPS_BASELINE_MODEL",
    );
  });

  test("an invalid baseline is treated as not configured", async () => {
    const app = new Hono();
    app.route("/", createFinopsRouter({ baselineModel: "nonsense", operatorAuth: viewer }));
    expect((await app.request("/admin/finops/savings", { headers })).status).toBe(503);
  });

  test("requires the operator token", async () => {
    const app = new Hono();
    app.route("/", createFinopsRouter({ baselineModel: "t/big", operatorAuth: viewer }));
    expect((await app.request("/admin/finops/savings")).status).toBe(401);
  });

  test("reports routing and cache savings from the metrics", async () => {
    const metrics = createMetrics(true);
    metrics.recordLlmCall("t", "small", "ok", 1_000_000, 0, 1);
    metrics.recordCounter("aiperator_cache_saved_tokens_total", { provider: "t", model: "small", type: "prompt" }, 1_000_000);
    const app = new Hono();
    app.route("/", createFinopsRouter({ metrics, baselineModel: "t/big", pricing, operatorAuth: viewer }));
    const res = await app.request("/admin/finops/savings", { headers });
    expect(res.status).toBe(200);
    const { report } = (await res.json()) as { report: { routingSavings: number; cacheSavings: number; baselineModel: string } };
    expect(report).toMatchObject({ baselineModel: "t/big", routingSavings: 9, cacheSavings: 10 });
  });
});

describe("FINOPS_BASELINE_MODEL", () => {
  const parse = (value: string | undefined) =>
    EnvSchema.safeParse({ ...(value !== undefined ? { FINOPS_BASELINE_MODEL: value } : {}) });

  test("unset or blank leaves the report off", () => {
    for (const value of [undefined, "", "  "]) {
      const r = parse(value);
      expect(r.success && r.data.FINOPS_BASELINE_MODEL).toBeUndefined();
    }
  });

  test("a provider/model value is kept, trimmed", () => {
    const r = parse(" openai/gpt-4o ");
    expect(r.success && r.data.FINOPS_BASELINE_MODEL).toBe("openai/gpt-4o");
  });

  test("a value without a provider is rejected at startup", () => {
    for (const value of ["gpt-4o", "/gpt", "openai/"]) {
      expect(parse(value).success).toBe(false);
    }
  });
});
