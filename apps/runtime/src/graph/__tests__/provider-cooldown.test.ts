// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the per-member cooldown (`cooldown`, T14.2):
 * `src/graph/provider-cooldown.ts` plus its wiring in `llm-factory.ts`
 * (fetch layer), `endpoint-load.ts` (`poolLoadOptions` demotion) and
 * `handlers/llm-candidate-loop.ts` (skip while another candidate remains).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { AppConfig } from "../../config/index.js";
import {
  ProviderInstancesSchema,
  setProviderRegistry,
} from "../../config/providers.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type { FlowDefinition, LlmConfig } from "../../types/flow.js";
import type { FlowRegistry } from "../flow-parser.js";
import { createGraphEngine } from "../graph-engine.js";
import {
  COOLDOWN_DEFAULT_MAX_MS,
  COOLDOWN_DEFAULT_MIN_MS,
  COOLDOWN_MAX_TRACKED,
  cooldownRemainingMs,
  cooldownSettings,
  cooldownSnapshot,
  cooldownStatus,
  isMemberCoolingDown,
  parseRetryAfterMs,
  recordProviderResponse,
  resetProviderCooldowns,
  withProviderCooldown,
} from "../provider-cooldown.js";
import { poolLoadOptions, resetEndpointLoad } from "../endpoint-load.js";

function register(
  cooldown: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
): void {
  setProviderRegistry(
    ProviderInstancesSchema.parse([
      {
        name: "llm",
        protocol: "openai",
        url: "http://llm.example.test/v1",
        ...(cooldown !== undefined ? { cooldown } : {}),
        ...extra,
      },
    ]),
  );
}

const h = (init: Record<string, string> = {}): Headers => new Headers(init);

beforeEach(() => {
  resetProviderCooldowns();
  resetEndpointLoad();
});

afterEach(() => {
  setProviderRegistry([]);
  resetProviderCooldowns();
  resetEndpointLoad();
});

describe("provider config", () => {
  test("`cooldown: {}` enables the defaults", () => {
    register({});
    expect(cooldownSettings("llm")).toEqual({
      statuses: new Set([429, 503]),
      minMs: COOLDOWN_DEFAULT_MIN_MS,
      maxMs: COOLDOWN_DEFAULT_MAX_MS,
    });
  });

  test("parses camelCase and snake_case and de-duplicates statuses", () => {
    const [a, b] = ProviderInstancesSchema.parse([
      {
        name: "a",
        protocol: "openai",
        cooldown: { onStatus: [429, 429, 502], minMs: 100, maxMs: 900 },
      },
      {
        name: "b",
        protocol: "openai",
        cooldown: { on_status: [503], min_ms: 7, max_ms: 70 },
      },
    ]);
    expect(a?.cooldown).toEqual({
      onStatus: [429, 502],
      minMs: 100,
      maxMs: 900,
    });
    expect(b?.cooldown).toEqual({ onStatus: [503], minMs: 7, maxMs: 70 });
  });

  test("rejects 400: a request error is not a provider health signal", () => {
    expect(() =>
      ProviderInstancesSchema.parse([
        { name: "a", protocol: "openai", cooldown: { onStatus: [400] } },
      ]),
    ).toThrow(/400/);
  });

  test("rejects non-error statuses, empty lists and an inverted range", () => {
    for (const cooldown of [
      { onStatus: [200] },
      { onStatus: [600] },
      { onStatus: [] },
      { minMs: 900, maxMs: 100 },
    ]) {
      expect(() =>
        ProviderInstancesSchema.parse([
          { name: "a", protocol: "openai", cooldown },
        ]),
      ).toThrow();
    }
  });

  test("a floor above the default ceiling raises the ceiling", () => {
    register({ minMs: 300_000 });
    expect(cooldownSettings("llm")?.maxMs).toBe(300_000);
  });

  test("a provider without the field has no settings", () => {
    register(undefined);
    expect(cooldownSettings("llm")).toBeUndefined();
  });
});

describe("parseRetryAfterMs", () => {
  const NOW = Date.parse("2026-12-09T10:00:00Z");

  test("delta-seconds", () => {
    expect(parseRetryAfterMs(h({ "retry-after": "12" }), NOW)).toBe(12_000);
    expect(parseRetryAfterMs(h({ "retry-after": " 0 " }), NOW)).toBe(0);
  });

  test("HTTP date, relative to now; a past date is zero", () => {
    expect(
      parseRetryAfterMs(
        h({ "retry-after": "Wed, 09 Dec 2026 10:00:30 GMT" }),
        NOW,
      ),
    ).toBe(30_000);
    expect(
      parseRetryAfterMs(
        h({ "retry-after": "Wed, 09 Dec 2026 09:59:00 GMT" }),
        NOW,
      ),
    ).toBe(0);
  });

  test("retry-after-ms wins over retry-after", () => {
    expect(
      parseRetryAfterMs(
        h({ "retry-after-ms": "250", "retry-after": "9" }),
        NOW,
      ),
    ).toBe(250);
  });

  test("absent, negative or unparsable values give no hint", () => {
    expect(parseRetryAfterMs(h(), NOW)).toBeUndefined();
    expect(parseRetryAfterMs(h({ "retry-after": "-5" }), NOW)).toBeUndefined();
    expect(parseRetryAfterMs(h({ "retry-after": "soon" }), NOW)).toBeUndefined();
    expect(
      parseRetryAfterMs(h({ "retry-after-ms": "-1", "retry-after": "x" }), NOW),
    ).toBeUndefined();
  });
});

describe("recordProviderResponse", () => {
  const T0 = 1_000_000;

  test("is a no-op for a provider without the field", () => {
    register(undefined);
    recordProviderResponse("llm", "m", 429, h({ "retry-after": "30" }), T0);
    expect(isMemberCoolingDown("llm", "m", T0 + 1)).toBe(false);
    expect(cooldownSnapshot(T0)).toEqual([]);
  });

  test("a 429 with Retry-After cools the member for that long", () => {
    register({ minMs: 1_000, maxMs: 60_000 });
    recordProviderResponse("llm", "m", 429, h({ "retry-after": "10" }), T0);
    expect(cooldownRemainingMs("llm", "m", T0)).toBe(10_000);
    expect(isMemberCoolingDown("llm", "m", T0 + 9_999)).toBe(true);
    expect(isMemberCoolingDown("llm", "m", T0 + 10_000)).toBe(false);
  });

  test("clamps a long hint to maxMs and a short one to minMs", () => {
    register({ minMs: 2_000, maxMs: 30_000 });
    recordProviderResponse("llm", "long", 429, h({ "retry-after": "9999" }), T0);
    recordProviderResponse("llm", "short", 429, h({ "retry-after": "0" }), T0);
    expect(cooldownRemainingMs("llm", "long", T0)).toBe(30_000);
    expect(cooldownRemainingMs("llm", "short", T0)).toBe(2_000);
  });

  test("without a hint the member cools for minMs", () => {
    register({ minMs: 4_000 });
    recordProviderResponse("llm", "m", 503, h(), T0);
    expect(cooldownRemainingMs("llm", "m", T0)).toBe(4_000);
  });

  test("cooldownStatus names the status that started the cooldown", () => {
    register({ minMs: 30_000 });
    expect(cooldownStatus("llm", "m")).toBeUndefined();
    recordProviderResponse("llm", "m", 503, h());
    expect(cooldownStatus("llm", "m")).toBe(503);
  });

  test("statuses outside the configured set never start a cooldown", () => {
    register({});
    for (const status of [400, 401, 404, 422, 500, 502]) {
      recordProviderResponse("llm", "m", status, h({ "retry-after": "30" }), T0);
    }
    expect(isMemberCoolingDown("llm", "m", T0)).toBe(false);
  });

  test("an operator-chosen status list replaces the defaults", () => {
    register({ onStatus: [502], minMs: 1_000 });
    recordProviderResponse("llm", "m", 429, h(), T0);
    expect(isMemberCoolingDown("llm", "m", T0)).toBe(false);
    recordProviderResponse("llm", "m", 502, h(), T0);
    expect(isMemberCoolingDown("llm", "m", T0)).toBe(true);
  });

  test("a successful answer ends the cooldown", () => {
    register({ minMs: 5_000 });
    recordProviderResponse("llm", "m", 429, h(), T0);
    expect(isMemberCoolingDown("llm", "m", T0)).toBe(true);
    recordProviderResponse("llm", "m", 200, h(), T0 + 100);
    expect(isMemberCoolingDown("llm", "m", T0 + 100)).toBe(false);
  });

  test("a later, shorter answer never shortens an active cooldown", () => {
    register({ minMs: 1_000, maxMs: 60_000 });
    recordProviderResponse("llm", "m", 429, h({ "retry-after": "30" }), T0);
    recordProviderResponse("llm", "m", 429, h({ "retry-after": "2" }), T0 + 500);
    expect(cooldownRemainingMs("llm", "m", T0 + 500)).toBe(29_500);
    // A longer one extends it.
    recordProviderResponse("llm", "m", 429, h({ "retry-after": "50" }), T0 + 500);
    expect(cooldownRemainingMs("llm", "m", T0 + 500)).toBe(50_000);
  });

  test("is keyed by member: a sibling model on the same endpoint is unaffected", () => {
    register({});
    recordProviderResponse("llm", "big", 429, h(), T0);
    expect(isMemberCoolingDown("llm", "big", T0)).toBe(true);
    expect(isMemberCoolingDown("llm", "small", T0)).toBe(false);
  });

  test("tracked members are bounded", () => {
    register({ minMs: 60_000 });
    for (let i = 0; i < COOLDOWN_MAX_TRACKED + 50; i += 1) {
      recordProviderResponse("llm", `m${i}`, 429, h(), T0 + i);
    }
    expect(cooldownSnapshot(T0).length).toBeLessThanOrEqual(COOLDOWN_MAX_TRACKED);
  });

  test("removing the field from the config ends its effect", () => {
    register({});
    recordProviderResponse("llm", "m", 429, h(), T0);
    expect(isMemberCoolingDown("llm", "m", T0)).toBe(true);
    register(undefined);
    expect(isMemberCoolingDown("llm", "m", T0)).toBe(false);
  });
});

describe("fetch wrapper", () => {
  test("returns the base fetch unchanged without the field (regression)", () => {
    register(undefined);
    const base = (async () => new Response("ok")) as unknown as typeof fetch;
    expect(withProviderCooldown("llm", "m", base)).toBe(base);
  });

  test("passes the response through untouched and records the cooldown", async () => {
    register({ minMs: 1_000, maxMs: 60_000 });
    const response = new Response("slow down", {
      status: 429,
      headers: { "retry-after": "7" },
    });
    const base = (async () => response) as unknown as typeof fetch;
    const wrapped = withProviderCooldown("llm", "m", base);
    const seen = await wrapped("http://llm.example.test/v1/chat/completions");
    expect(seen).toBe(response);
    expect(await seen.text()).toBe("slow down");
    const remaining = cooldownRemainingMs("llm", "m");
    expect(remaining).toBeGreaterThan(6_000);
    expect(remaining).toBeLessThanOrEqual(7_000);
  });

  test("a network error propagates and records nothing", async () => {
    register({});
    const base = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    const wrapped = withProviderCooldown("llm", "m", base);
    await expect(wrapped("http://x/")).rejects.toThrow("ECONNRESET");
    expect(isMemberCoolingDown("llm", "m")).toBe(false);
  });
});

describe("pool demotion", () => {
  test("a cooling member is reported busy, its sibling model is not", async () => {
    register({ minMs: 30_000 });
    recordProviderResponse("llm", "big", 429, h());
    const options = await poolLoadOptions(["llm"]);
    expect(options).toBeDefined();
    expect(options?.isBusy({ provider: "llm", model: "big" })).toBe(true);
    expect(options?.isBusy({ provider: "llm", model: "small" })).toBe(false);
  });

  test("without the field poolLoadOptions stays undefined (regression)", async () => {
    register(undefined);
    expect(await poolLoadOptions(["llm"])).toBeUndefined();
  });
});

describe("candidate loop", () => {
  const baseConfig: AppConfig = {
    port: 3000,
    flowsDir: "./flows",
    monitoringTransport: "sse",
    mcpServers: [],
    corsOrigins: ["*"],
    monitoringAuthRequired: false,
    logLevel: "error",
    maxToolSteps: 5,
    maxConcurrentExecutions: 50,
    defaultLlm: { provider: "llm", model: "primary-model" },
    fallbackLlm: { provider: "other", model: "fallback-model" },
  };
  const flow: FlowDefinition = {
    id: "cooldown-flow",
    name: "Cooldown flow",
    nodes: [{ id: "llm-1", type: "llm" }],
    edges: [],
  };
  const registry: FlowRegistry = {
    get: (id) => (id === flow.id ? flow : undefined),
    list: () => [flow],
  };

  function okModel(label: string, calls: string[]) {
    return new MockLanguageModelV3({
      doStream: async () => {
        calls.push(label);
        return {
          stream: new ReadableStream({
            start(controller: ReadableStreamDefaultController<unknown>) {
              controller.enqueue({ type: "text-start", id: "1" });
              controller.enqueue({ type: "text-delta", id: "1", delta: label });
              controller.enqueue({ type: "text-end", id: "1" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop" as const, raw: "stop" },
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: undefined,
                    cacheRead: undefined,
                    cacheWrite: undefined,
                  },
                  outputTokens: {
                    total: 1,
                    text: undefined,
                    reasoning: undefined,
                  },
                },
              });
              controller.close();
            },
          }),
        } as unknown as import("@ai-sdk/provider").LanguageModelV3StreamResult;
      },
    });
  }

  async function run(): Promise<{
    calls: string[];
    diagnostics: Array<{ code: string; details?: Record<string, unknown> }>;
  }> {
    const calls: string[] = [];
    const debugStore = new InMemoryDebugTraceStore();
    const engine = createGraphEngine(baseConfig, {
      flowRegistry: registry,
      llmProviderFactory: (candidate: LlmConfig) =>
        okModel(`${candidate.provider}/${candidate.model}`, calls),
    });
    engine.setDebugStore?.(debugStore);
    await engine.executeFlow(
      "cooldown-flow",
      [{ role: "user", content: "hi" }],
      { ssoToken: "a.b.c", executionId: "exec-cooldown" },
      async () => {},
      async () => {},
    );
    const node = debugStore
      .getTrace("exec-cooldown")
      ?.nodes.find((entry) => entry.node_id === "llm-1");
    return {
      calls,
      diagnostics: (node?.diagnostics ?? []) as Array<{
        code: string;
        details?: Record<string, unknown>;
      }>,
    };
  }

  function registerBoth(cooldown: Record<string, unknown> | undefined): void {
    setProviderRegistry(
      ProviderInstancesSchema.parse([
        {
          name: "llm",
          protocol: "openai",
          url: "http://llm.example.test/v1",
          ...(cooldown !== undefined ? { cooldown } : {}),
        },
        { name: "other", protocol: "openai", url: "http://other.example.test/v1" },
      ]),
    );
  }

  test("a cooling primary is skipped in favour of the fallback", async () => {
    registerBoth({ minMs: 30_000 });
    recordProviderResponse("llm", "primary-model", 429, h());
    const { calls, diagnostics } = await run();
    expect(calls).toEqual(["other/fallback-model"]);
    const skip = diagnostics.find((d) => d.code === "llm_provider_cooldown");
    expect(skip?.details).toMatchObject({
      provider: "llm",
      model: "primary-model",
      status: 429,
    });
    expect(Number(skip?.details?.retry_in_ms)).toBeGreaterThan(0);
  });

  test("when every candidate is cooling the first is still tried (no new error)", async () => {
    setProviderRegistry(
      ProviderInstancesSchema.parse([
        {
          name: "llm",
          protocol: "openai",
          url: "http://llm.example.test/v1",
          cooldown: { minMs: 30_000 },
        },
        {
          name: "other",
          protocol: "openai",
          url: "http://other.example.test/v1",
          cooldown: { minMs: 30_000 },
        },
      ]),
    );
    recordProviderResponse("llm", "primary-model", 429, h());
    recordProviderResponse("other", "fallback-model", 429, h());
    const { calls, diagnostics } = await run();
    // The primary has a later candidate, but that one cools too: so nothing is
    // skipped and the request goes to the primary as without a cooldown.
    expect(calls).toEqual(["llm/primary-model"]);
    expect(diagnostics.map((d) => d.code)).not.toContain(
      "llm_provider_cooldown",
    );
  });

  test("without the field nothing is skipped (regression)", async () => {
    registerBoth(undefined);
    recordProviderResponse("llm", "primary-model", 429, h());
    const { calls, diagnostics } = await run();
    expect(calls).toEqual(["llm/primary-model"]);
    expect(diagnostics.map((d) => d.code)).not.toContain(
      "llm_provider_cooldown",
    );
  });

  test("an expired cooldown no longer skips the member", async () => {
    registerBoth({ minMs: 1 });
    recordProviderResponse("llm", "primary-model", 429, h(), Date.now() - 1_000);
    const { calls } = await run();
    expect(calls).toEqual(["llm/primary-model"]);
  });
});
