// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Model catalog tests (T14.7): parsing of both accepted formats, lookup
 * precedence, and the three consumer integrations (cost, context window,
 * capabilities) including the AK guarantee that an unset catalog changes
 * nothing.
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
  parseModelCatalog,
  setModelCatalog,
  type ModelCatalog,
} from "../model-catalog.js";
import { estimateCost, getModelPricing, resolveModelPrice } from "../../observability/cost.js";
import { resolveContextWindow } from "../../graph/context-window.js";
import { getModelCapabilities } from "../../graph/model-capabilities.js";

afterEach(() => {
  setModelCatalog(undefined);
});

describe("parseModelCatalog", () => {
  it("reads the ATF native shape keyed by provider/model", () => {
    const catalog = parseModelCatalog(
      JSON.stringify({
        "openai/gpt-9": {
          prompt: 5,
          completion: 20,
          cacheRead: 0.5,
          cacheWrite: 6.25,
          contextLength: 400_000,
          maxOutputTokens: 32_000,
          vision: true,
          tools: true,
          structuredOutput: true,
          reasoning: false,
        },
      }),
    );
    expect(catalog.size).toBe(1);
    const entry = catalog.entry("openai", "gpt-9");
    expect(entry?.prompt).toBe(5);
    expect(entry?.completion).toBe(20);
    expect(entry?.cacheRead).toBe(0.5);
    expect(entry?.cacheWrite).toBe(6.25);
    expect(entry?.contextLength).toBe(400_000);
    expect(entry?.maxOutputTokens).toBe(32_000);
    expect(entry?.vision).toBe(true);
    expect(entry?.tools).toBe(true);
    expect(entry?.structuredOutput).toBe(true);
    expect(entry?.reasoning).toBe(false);
  });

  it("unwraps an optional top-level models object", () => {
    const catalog = parseModelCatalog(
      JSON.stringify({ models: { "acme/llm": { prompt: 1, completion: 2 } } }),
    );
    expect(catalog.size).toBe(1);
    expect(catalog.entry("acme", "llm")?.prompt).toBe(1);
  });

  it("reads the per-token format and scales per-token prices to per-1M", () => {
    const catalog = parseModelCatalog(
      JSON.stringify({
        "vendor/model-x": {
          input_cost_per_token: 2.5e-6,
          output_cost_per_token: 1e-5,
          cache_read_input_token_cost: 1.25e-7,
          cache_creation_input_token_cost: 3e-6,
          max_input_tokens: 200000,
          max_output_tokens: 8192,
          supports_vision: true,
          supports_function_calling: true,
          supports_response_schema: false,
          supports_reasoning: true,
        },
      }),
    );
    const entry = catalog.entry("vendor", "model-x");
    expect(entry?.prompt).toBe(2.5);
    expect(entry?.completion).toBe(10);
    expect(entry?.cacheRead).toBe(0.125);
    expect(entry?.cacheWrite).toBe(3);
    expect(entry?.contextLength).toBe(200_000);
    expect(entry?.maxOutputTokens).toBe(8_192);
    expect(entry?.vision).toBe(true);
    expect(entry?.tools).toBe(true);
    expect(entry?.structuredOutput).toBe(false);
    expect(entry?.reasoning).toBe(true);
  });

  it("prefers ATF field names over per-token ones in a mixed row", () => {
    const catalog = parseModelCatalog(
      JSON.stringify({
        "m/mixed": { prompt: 7, input_cost_per_token: 99e-6, completion: 8 },
      }),
    );
    expect(catalog.entry("m", "mixed")?.prompt).toBe(7);
  });

  it("looks up provider/model first and falls back to the bare model key", () => {
    const catalog = parseModelCatalog(
      JSON.stringify({
        "gpt-9": { prompt: 1, completion: 2 },
        "openai/gpt-9": { prompt: 3, completion: 4 },
      }),
    );
    expect(catalog.entry("openai", "gpt-9")?.prompt).toBe(3);
    expect(catalog.entry("other", "gpt-9")?.prompt).toBe(1);
    expect(catalog.entry("openai", "unknown")).toBeUndefined();
  });

  it("skips rows without any recognised field", () => {
    const catalog = parseModelCatalog(
      JSON.stringify({
        "a/b": { description: "no machine-readable fields" },
        "c/d": "not an object",
        "e/f": { prompt: 2, completion: 4 },
      }),
    );
    expect(catalog.size).toBe(1);
    expect(catalog.entry("e", "f")?.prompt).toBe(2);
  });

  it("throws on invalid JSON and on a non-object document", () => {
    expect(() => parseModelCatalog("{not json")).toThrow(/not valid JSON/);
    expect(() => parseModelCatalog("[1,2]")).toThrow(/must contain a JSON object/);
  });
});

describe("cost integration", () => {
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 };

  it("AK: without a catalog the cost is the built-in table value", () => {
    expect(estimateCost("openai", "gpt-4o", usage)).toBe(12.5);
    expect(estimateCost("openai", "gpt-4o", usage, {})).toBe(12.5);
  });

  it("catalog price beats the built-in table but loses to an override", () => {
    const catalog = parseModelCatalog(
      JSON.stringify({ "openai/gpt-4o": { prompt: 1, completion: 1 } }),
    );
    setModelCatalog(catalog);
    expect(estimateCost("openai", "gpt-4o", usage)).toBe(2);
    expect(
      estimateCost("openai", "gpt-4o", usage, { "openai/gpt-4o": { prompt: 9, completion: 9 } }),
    ).toBe(18);
  });

  it("a catalog row prices models the built-in table does not know", () => {
    setModelCatalog(
      parseModelCatalog(
        JSON.stringify({ "custom/llm-v1": { prompt: 4, completion: 16 } }),
      ),
    );
    expect(estimateCost("custom", "llm-v1", usage)).toBe(20);
    expect(getModelPricing("custom", "llm-v1")).toEqual({ prompt: 4, completion: 16 });
  });

  it("a half price (only one side) never shadows the built-in table", () => {
    setModelCatalog(
      parseModelCatalog(JSON.stringify({ "openai/gpt-4o": { prompt: 99 } })),
    );
    expect(resolveModelPrice("openai", "gpt-4o").prompt).toBe(2.5);
  });

  it("cached prompt tokens bill at cacheRead when both price and report exist", () => {
    setModelCatalog(
      parseModelCatalog(
        JSON.stringify({
          "openai/gpt-4o": { prompt: 10, completion: 10, cacheRead: 1 },
        }),
      ),
    );
    const cachedUsage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 500_000 },
    };
    // 500k fresh @10 + 500k cached @1 = 5 + 0.5.
    expect(estimateCost("openai", "gpt-4o", cachedUsage)).toBe(5.5);
    // Without a cache price the breakdown is ignored — old arithmetic.
    setModelCatalog(
      parseModelCatalog(JSON.stringify({ "openai/gpt-4o": { prompt: 10, completion: 10 } })),
    );
    expect(estimateCost("openai", "gpt-4o", cachedUsage)).toBe(10);
  });

  it("cache-creation tokens bill at cacheWrite when reported", () => {
    setModelCatalog(
      parseModelCatalog(
        JSON.stringify({
          "anthropic/claude-new": { prompt: 3, completion: 15, cacheWrite: 3.75 },
        }),
      ),
    );
    const writeUsage = {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0, cache_creation_input_tokens: 100_000 },
    };
    // 1M prompt @3 + 100k write @3.75 = 3 + 0.375.
    expect(estimateCost("anthropic", "claude-new", writeUsage)).toBe(3.375);
  });
});

describe("context-window integration", () => {
  it("AK: without a catalog resolution is unchanged", () => {
    expect(
      resolveContextWindow({ provider: "anthropic", model: "claude-x", parameters: {} }),
    ).toBe(200_000);
    expect(
      resolveContextWindow({ provider: "openai", model: "totally-unknown", parameters: {} }),
    ).toBeUndefined();
  });

  it("catalog window fills unknown models but loses to parameters.contextLength", () => {
    setModelCatalog(
      parseModelCatalog(
        JSON.stringify({ "local/loaded-model": { contextLength: 65_536 } }),
      ),
    );
    expect(
      resolveContextWindow({ provider: "local", model: "loaded-model", parameters: {} }),
    ).toBe(65_536);
    expect(
      resolveContextWindow({
        provider: "local",
        model: "loaded-model",
        parameters: { contextLength: 8_192 },
      }),
    ).toBe(8_192);
  });

  it("catalog window overrides the capability registry", () => {
    setModelCatalog(
      parseModelCatalog(
        JSON.stringify({ "anthropic/claude-x": { contextLength: 1_000_000 } }),
      ),
    );
    expect(
      resolveContextWindow({ provider: "anthropic", model: "claude-x", parameters: {} }),
    ).toBe(1_000_000);
  });
});

describe("capability integration", () => {
  it("AK: without a catalog capabilities are unchanged", () => {
    const caps = getModelCapabilities("openai", "gpt-4o");
    expect(caps.visionInput).toBe(true);
    expect(caps.reasoning).toBe(false);
  });

  it("catalog declares vision/tools/reasoning for unknown models", () => {
    setModelCatalog(
      parseModelCatalog(
        JSON.stringify({
          "local/loaded-model": { vision: true, tools: true, reasoning: true },
        }),
      ),
    );
    const caps = getModelCapabilities("local", "loaded-model");
    expect(caps.visionInput).toBe(true);
    expect(caps.toolCalling).toBe(true);
    expect(caps.reasoning).toBe(true);
  });

  it("structuredOutput true upgrades only the safe default, false forces prompt_validate", () => {
    setModelCatalog(
      parseModelCatalog(
        JSON.stringify({
          "mystery/model-a": { structuredOutput: true },
          "anthropic/claude-y": { structuredOutput: true },
          "anthropic/claude-x": { structuredOutput: false },
        }),
      ),
    );
    // Unknown provider (safe default) is upgraded to the enforced path…
    expect(getModelCapabilities("mystery", "model-a").structuredOutput).toBe(
      "response_format",
    );
    // A native generateObject provider is never downgraded by `true`…
    expect(getModelCapabilities("anthropic", "claude-y").structuredOutput).toBe(
      "generateObject",
    );
    // …and `false` explicitly forces the safe universal path.
    expect(getModelCapabilities("anthropic", "claude-x").structuredOutput).toBe(
      "prompt_validate",
    );
  });

  it("engine-strategy fields stay engine-owned despite catalog values", () => {
    const catalog: ModelCatalog = parseModelCatalog(
      JSON.stringify({ "anthropic/claude-x": { vision: false } }),
    );
    setModelCatalog(catalog);
    const caps = getModelCapabilities("anthropic", "claude-x");
    expect(caps.visionInput).toBe(false);
    // Not catalog-overridable:
    expect(caps.promptCache).toBe("anthropic");
    expect(caps.allowSystemInMessages).toBe(true);
  });
});
