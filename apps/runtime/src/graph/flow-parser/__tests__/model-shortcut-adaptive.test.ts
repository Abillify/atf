// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the `adaptive` pool strategy in `model-shortcuts.yaml` (T14.4):
 * parsing of the `adaptive:` block, expansion onto the runtime pool, the
 * stickiness rule and the Zod schema.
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
shortcuts:
  learn:
    pool:
      strategy: adaptive
      adaptive: { maxExploreShare: 0.25, costWeight: 0.5, bogus: 1 }
      members:
        - { engine: local, model: small }
        - { engine: cloud, model: big }
  learn-bad:
    pool:
      strategy: adaptive
      adaptive: { maxExploreShare: 3, costWeight: -1 }
      members:
        - { engine: local, model: small }
        - { engine: cloud, model: big }
  learn-sticky:
    pool:
      strategy: adaptive
      sticky: conversation
      members:
        - { engine: local, model: small }
        - { engine: cloud, model: big }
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


describe("adaptive pool shortcut", () => {
  test("the strategy and settings reach the runtime pool", () => {
    const llm = expand("learn");
    expect(llm.pool?.strategy).toBe("adaptive");
    expect(llm.pool?.adaptive).toEqual({ maxExploreShare: 0.25, costWeight: 0.5 });
  });

  test("out-of-range settings are dropped", () => {
    expect(expand("learn-bad").pool?.adaptive).toBeUndefined();
  });

  test("sticky is ignored with a warning", () => {
    const llm = expand("learn-sticky");
    expect(llm.pool?.sticky).toBeUndefined();
    expect(warnings().some((w) => w.includes("adaptive") && w.includes("sticky"))).toBe(true);
  });

  test("the expanded config validates, and bad settings are rejected by the schema", () => {
    setProviderRegistry(
      ProviderInstancesSchema.parse([
        { name: "localgpu", protocol: "openai" },
        { name: "cloudeu", protocol: "openai" },
      ]),
    );
    try {
      expect(() => LlmConfigSchema.parse(expand("learn"))).not.toThrow();
      const bad = expand("learn");
      if (bad.pool !== undefined) bad.pool.adaptive = { maxExploreShare: 2 };
      expect(() => LlmConfigSchema.parse(bad)).toThrow();
    } finally {
      setProviderRegistry([]);
    }
  });
});
