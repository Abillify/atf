// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Tests for the in-process executor behind replay, optimizer and release gate. */

import { describe, expect, test } from "bun:test";
import type { GraphEngineService } from "../../graph/graph-engine.js";
import type { RequestContext } from "../../types/monitoring.js";
import type { ChatCompletionChunk, TokenUsage } from "../../types/openai.js";
import { createReplayExecutor } from "../replay-executor.js";

const USAGE: TokenUsage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };

function engine(usage: TokenUsage, seen: RequestContext[] = []) {
  return {
    executeFlow: async (_flow, _messages, ctx, onChunk, onDone) => {
      seen.push(ctx);
      for (const content of ["4", "2"]) {
        await onChunk({ choices: [{ delta: { content } }] } as ChatCompletionChunk);
      }
      await onDone(usage);
    },
  } as Pick<GraphEngineService, "executeFlow">;
}

const open = () => ({ admit: async () => ({ allowed: true as const }) });

describe("createReplayExecutor", () => {
  test("reports text, token usage and cost, and suppresses side effects", async () => {
    const seen: RequestContext[] = [];
    const run = createReplayExecutor({
      graphEngine: engine({ ...USAGE, cost_usd: 0.004 }, seen),
      admission: open,
    });
    expect(await run("f", [])).toEqual({
      text: "42",
      usage: { ...USAGE, cost_usd: 0.004 },
      cost: 0.004,
    });
    expect(seen[0]?.suppressSideEffects).toBe(true);
  });

  test("an unpriced model has no cost instead of a cost of zero", async () => {
    const run = createReplayExecutor({ graphEngine: engine(USAGE), admission: open });
    expect(await run("f", [])).toEqual({ text: "42", usage: USAGE });
  });

  test("nothing runs without or against admission", async () => {
    const seen: RequestContext[] = [];
    const graphEngine = engine(USAGE, seen);
    await expect(
      createReplayExecutor({ graphEngine, admission: () => undefined })("f", []),
    ).rejects.toThrow("admission has not been configured");
    await expect(
      createReplayExecutor({
        graphEngine,
        admission: () => ({
          admit: async () => ({
            allowed: false,
            failure: { status: 403, code: "compliance", message: "denied" },
          }),
        }),
      })("f", []),
    ).rejects.toThrow("denied");
    expect(seen).toEqual([]);
  });
});
