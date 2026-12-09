// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  buildPoolCandidateChain,
  poolUsesPrefixAffinity,
  prefixAffinityKey,
  PREFIX_AFFINITY_MESSAGE_COUNT,
  resetPoolCursors,
} from "../model-pool.js";
import type { LlmConfig } from "../../types/flow.js";

const A: LlmConfig = { provider: "gpuvllm", model: "qwen-a" };
const B: LlmConfig = { provider: "macminilmstudio", model: "gemma-b" };
const C: LlmConfig = { provider: "awseu", model: "haiku-c" };

function prefixPool(): LlmConfig {
  return { ...A, pool: { strategy: "prefix-affinity", candidates: [A, B, C] } };
}

function msg(role: "system" | "user" | "assistant", text: string): ModelMessage {
  return { role, content: text } as ModelMessage;
}

describe("prefixAffinityKey", () => {
  test("is stable for the same prompt prefix", () => {
    const messages = [msg("user", "Hallo"), msg("assistant", "Hi"), msg("user", "Weiter")];
    const k1 = prefixAffinityKey("SYS", messages);
    const k2 = prefixAffinityKey("SYS", [...messages]);
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
  });

  test("differs when the system prompt or a hashed message differs", () => {
    const messages = [msg("user", "Hallo")];
    expect(prefixAffinityKey("SYS A", messages)).not.toBe(
      prefixAffinityKey("SYS B", messages),
    );
    expect(prefixAffinityKey("SYS", [msg("user", "Hallo")])).not.toBe(
      prefixAffinityKey("SYS", [msg("user", "Guten Tag")]),
    );
  });

  test("only the first N messages contribute to the key", () => {
    const base: ModelMessage[] = [];
    for (let i = 0; i < PREFIX_AFFINITY_MESSAGE_COUNT; i++) {
      base.push(msg(i % 2 === 0 ? "user" : "assistant", `m${i}`));
    }
    const withTail = [...base, msg("user", "späte Nachricht")];
    expect(prefixAffinityKey("SYS", base)).toBe(prefixAffinityKey("SYS", withTail));
    // Changing one of the FIRST messages does move the key.
    const changed = [...base];
    changed[0] = msg("user", "ander");
    expect(prefixAffinityKey("SYS", base)).not.toBe(prefixAffinityKey("SYS", changed));
  });

  test("non-text parts are skipped, roles contribute", () => {
    const text = [msg("user", "nur text")];
    const withImage = [
      {
        role: "user",
        content: [
          { type: "text", text: "nur text" },
          { type: "file", data: "AAAA", mediaType: "image/png" },
        ],
      } as unknown as ModelMessage,
    ];
    expect(prefixAffinityKey(undefined, text)).toBe(
      prefixAffinityKey(undefined, withImage),
    );
    // Same text under a different role hashes differently.
    expect(prefixAffinityKey(undefined, [msg("user", "x")])).not.toBe(
      prefixAffinityKey(undefined, [msg("assistant", "x")]),
    );
  });
});

describe("poolUsesPrefixAffinity", () => {
  test("detects the strategy on the pool and in nested sub-pools", () => {
    expect(poolUsesPrefixAffinity(A)).toBe(false);
    expect(poolUsesPrefixAffinity(prefixPool())).toBe(true);
    const nested: LlmConfig = {
      ...A,
      pool: {
        strategy: "fallback",
        candidates: [{ ...B, pool: { strategy: "prefix-affinity", candidates: [B, C] } }],
      },
    };
    expect(poolUsesPrefixAffinity(nested)).toBe(true);
    const plain: LlmConfig = {
      ...A,
      pool: { strategy: "round-robin", candidates: [A, B] },
    };
    expect(poolUsesPrefixAffinity(plain)).toBe(false);
  });
});

describe("prefix-affinity strategy", () => {
  test("the same key always selects the same primary", () => {
    resetPoolCursors();
    const config = prefixPool();
    const key = "flow/node/pa";
    const first = buildPoolCandidateChain(config, key, {
      affinityKey: "conv-prefix-1",
    })[0]?.model;
    for (let i = 0; i < 5; i++) {
      expect(
        buildPoolCandidateChain(config, key, { affinityKey: "conv-prefix-1" })[0]?.model,
      ).toBe(first);
    }
  });

  test("different keys spread across the members", () => {
    resetPoolCursors();
    const config = prefixPool();
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const primary = buildPoolCandidateChain(config, "flow/node/pa-spread", {
        affinityKey: `prefix-${i}`,
      })[0]?.model;
      if (primary !== undefined) seen.add(primary);
    }
    expect(seen).toEqual(new Set(["qwen-a", "gemma-b", "haiku-c"]));
  });

  test("the failover chain follows hashing order and keeps every member", () => {
    resetPoolCursors();
    const config = prefixPool();
    const chain = buildPoolCandidateChain(config, "flow/node/pa-chain", {
      affinityKey: "prefix-x",
    });
    expect(chain).toHaveLength(3);
    expect(new Set(chain.map((c) => c.model))).toEqual(
      new Set(["qwen-a", "gemma-b", "haiku-c"]),
    );
    // Deterministic: the same key yields the identical chain again.
    expect(
      buildPoolCandidateChain(config, "flow/node/pa-chain", {
        affinityKey: "prefix-x",
      }),
    ).toEqual(chain);
  });

  test("a busy hashed target gives way to the next hashed member", () => {
    resetPoolCursors();
    const config = prefixPool();
    const key = "flow/node/pa-busy";
    const free = buildPoolCandidateChain(config, key, { affinityKey: "prefix-b" });
    const hashed = free[0]?.model;
    expect(hashed).toBeDefined();
    const busy = buildPoolCandidateChain(config, key, {
      affinityKey: "prefix-b",
      isBusy: (candidate) => candidate.model === hashed,
    });
    expect(busy[0]?.model).not.toBe(hashed);
    // The busy member stays a failover, in the hashing order behind the free ones.
    expect(busy.map((c) => c.model)).toEqual([
      free[1]?.model,
      free[2]?.model,
      hashed,
    ]);
  });

  test("without an affinity key the strategy orders like fallback", () => {
    resetPoolCursors();
    const config = prefixPool();
    const chain = buildPoolCandidateChain(config, "flow/node/pa-nokey");
    expect(chain.map((c) => c.model)).toEqual(["qwen-a", "gemma-b", "haiku-c"]);
  });

  test("unavailable members are skipped before the hashed primary", () => {
    resetPoolCursors();
    const config = prefixPool();
    const key = "flow/node/pa-avail";
    const full = buildPoolCandidateChain(config, key, { affinityKey: "prefix-a" });
    const hashed = full[0]?.model;
    const chain = buildPoolCandidateChain(config, key, {
      affinityKey: "prefix-a",
      isAvailable: (candidate) => candidate.model !== hashed,
    });
    expect(chain).toHaveLength(2);
    expect(chain[0]?.model).not.toBe(hashed);
  });

  test("a nested prefix-affinity sub-pool rotates by key inside an outer fallback", () => {
    resetPoolCursors();
    const config: LlmConfig = {
      ...A,
      pool: {
        strategy: "fallback",
        candidates: [
          { ...A, pool: { strategy: "prefix-affinity", candidates: [A, B] } },
          C,
        ],
      },
    };
    const key = "flow/node/pa-nested";
    const first = buildPoolCandidateChain(config, key, { affinityKey: "p1" });
    expect(first).toHaveLength(3);
    expect(first[2]?.model).toBe("haiku-c");
    for (let i = 0; i < 4; i++) {
      expect(
        buildPoolCandidateChain(config, key, { affinityKey: "p1" }),
      ).toEqual(first);
    }
  });

  test("other strategies ignore the affinity key", () => {
    resetPoolCursors();
    const config: LlmConfig = { ...A, pool: { strategy: "fallback", candidates: [A, B, C] } };
    const chain = buildPoolCandidateChain(config, "flow/node/fb-ignores", {
      affinityKey: "whatever",
    });
    expect(chain.map((c) => c.model)).toEqual(["qwen-a", "gemma-b", "haiku-c"]);
  });
});
