// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the `complexity` pool strategy in `model-shortcuts.yaml` (T14.3):
 * parsing (`qualityTier` per member, the `complexity:` block), expansion onto
 * the runtime pool, the stickiness rule and the Zod schema.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  clearModelShortcutsCache,
  loadModelShortcuts,
  resolveModelShortcuts,
} from "../model-shortcuts.js";
import { LlmConfigSchema } from "../validate.js";
import {
  ProviderInstancesSchema,
  setProviderRegistry,
} from "../../../config/providers.js";
import type { LlmConfig } from "../../../types/flow.js";

const YAML = `
engines:
  local: { provider: localgpu }
  cloud: { provider: cloudeu }
modelPresets:
  small: { model: small-7b }
  big: { model: big-70b }
  top: { model: top-frontier }
shortcuts:
  small-only: { engine: local, model: small }
  smart:
    pool:
      strategy: complexity
      complexity:
        tiers: { simple: 1, reasoning: 3, medium: 99, complex: 0 }
        keywords:
          complex: ["contract review", "  ", 7]
          reasoning: ["formal proof"]
          bogus: ["ignored"]
      members:
        - { engine: local, model: small, qualityTier: 1 }
        - { engine: cloud, model: big, qualityTier: 3 }
        - { shortcut: small-only, qualityTier: 2 }
        - { engine: cloud, model: top, qualityTier: 11 }
  sticky-smart:
    pool:
      strategy: complexity
      sticky: conversation
      members:
        - { engine: local, model: small, qualityTier: 1 }
        - { engine: cloud, model: big, qualityTier: 3 }
  untiered:
    pool:
      strategy: complexity
      members:
        - { engine: local, model: small }
        - { engine: cloud, model: big }
  tidy:
    pool:
      strategy: complexity
      members:
        - { engine: local, model: small, qualityTier: 1 }
        - { engine: cloud, model: big, qualityTier: 3 }
`;

let dir: string;
let stderr: string[];
let realWrite: typeof process.stderr.write;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-shortcuts-"));
  fs.writeFileSync(path.join(dir, "model-shortcuts.yaml"), YAML);
  clearModelShortcutsCache();
  stderr = [];
  realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
});

afterEach(() => {
  process.stderr.write = realWrite;
  fs.rmSync(dir, { recursive: true, force: true });
  clearModelShortcutsCache();
});

function expand(shortcut: string): LlmConfig {
  const data = loadModelShortcuts(dir);
  if (data === null) throw new Error("shortcuts did not load");
  const raw: Record<string, unknown> = {
    nodes: [{ id: "n1", type: "llm", llm: { shortcut } }],
  };
  resolveModelShortcuts(raw, data, "f");
  const llm = (raw.nodes as Array<{ llm: LlmConfig }>)[0]?.llm;
  if (llm === undefined) throw new Error("no llm");
  return llm;
}

const warnings = (): string[] =>
  stderr.flatMap((line) => line.split("\n")).filter((l) => l.includes('"warn"'));

describe("parsing and expansion", () => {
  test("the strategy and member tiers reach the runtime pool", () => {
    const llm = expand("smart");
    expect(llm.pool?.strategy).toBe("complexity");
    expect(llm.pool?.candidates.map((c) => [c.model, c.qualityTier])).toEqual([
      ["small-7b", 1],
      ["big-70b", 3],
      ["small-7b", 2], // a referenced shortcut carries the member's tier
      ["top-frontier", undefined], // tier 11 is out of range and dropped
    ]);
  });

  test("the complexity block keeps usable entries and drops the rest", () => {
    const llm = expand("smart");
    expect(llm.pool?.complexity).toEqual({
      // medium 99 and complex 0 are out of range; simple and reasoning stay.
      tiers: { simple: 1, reasoning: 3 },
      // blank and non-string keywords and unknown levels are dropped.
      keywords: { complex: ["contract review"], reasoning: ["formal proof"] },
    });
  });

  test("a pool without a complexity block has none", () => {
    expect(expand("tidy").pool?.complexity).toBeUndefined();
  });

  test("the expanded config validates", () => {
    setProviderRegistry(
      ProviderInstancesSchema.parse([
        { name: "localgpu", protocol: "openai" },
        { name: "cloudeu", protocol: "openai" },
      ]),
    );
    try {
      expect(() => LlmConfigSchema.parse(expand("smart"))).not.toThrow();
    } finally {
      setProviderRegistry([]);
    }
  });
});

describe("authoring warnings", () => {
  test("sticky on a complexity pool is ignored with a warning", () => {
    const llm = expand("sticky-smart");
    expect(llm.pool?.sticky).toBeUndefined();
    expect(warnings().some((w) => w.includes("stickiness is ignored"))).toBe(true);
  });

  test("a complexity pool without any tier warns and keeps configured order", () => {
    const llm = expand("untiered");
    expect(llm.pool?.strategy).toBe("complexity");
    expect(warnings().some((w) => w.includes("no member declares a qualityTier"))).toBe(true);
  });

  test("a well-formed pool produces no warning", () => {
    expand("tidy");
    expect(warnings()).toEqual([]);
  });
});

describe("schema", () => {
  const candidate = (extra: Record<string, unknown> = {}) => ({
    provider: "openai",
    model: "m",
    ...extra,
  });
  const withPool = (pool: Record<string, unknown>) => ({
    provider: "openai",
    model: "m",
    pool,
  });

  test("accepts a complexity pool with tiers, keywords and member tiers", () => {
    expect(() =>
      LlmConfigSchema.parse(
        withPool({
          strategy: "complexity",
          complexity: {
            tiers: { simple: 1, reasoning: 4 },
            keywords: { complex: ["contract review"] },
          },
          candidates: [candidate({ qualityTier: 1 }), candidate({ qualityTier: 3 })],
        }),
      ),
    ).not.toThrow();
  });

  test("rejects a member tier outside 1–10 and a non-integer tier", () => {
    for (const qualityTier of [0, 11, 1.5]) {
      expect(() =>
        LlmConfigSchema.parse(
          withPool({ strategy: "complexity", candidates: [candidate({ qualityTier })] }),
        ),
      ).toThrow();
    }
  });

  test("rejects a tier-table value outside 1–10 and an over-long keyword", () => {
    expect(() =>
      LlmConfigSchema.parse(
        withPool({
          strategy: "complexity",
          complexity: { tiers: { simple: 0 } },
          candidates: [candidate()],
        }),
      ),
    ).toThrow();
    expect(() =>
      LlmConfigSchema.parse(
        withPool({
          strategy: "complexity",
          complexity: { keywords: { simple: ["x".repeat(65)] } },
          candidates: [candidate()],
        }),
      ),
    ).toThrow();
  });

  test("existing pools without the new fields still validate (regression)", () => {
    expect(() =>
      LlmConfigSchema.parse(
        withPool({ strategy: "round-robin", candidates: [candidate(), candidate()] }),
      ),
    ).not.toThrow();
  });
});
