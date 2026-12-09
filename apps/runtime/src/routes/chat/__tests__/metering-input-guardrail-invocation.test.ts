// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the model-classifier invocation modes (T1.2,
 * INPUT_GUARDRAIL_MODEL_INVOCATION) inside `evaluateInputGuardrail`.
 *
 * `gray-zone` (default, historical) only calls the model once the heuristic
 * reaches `inputGuardrailModelMinScore` — reworded injections the regex
 * misses never get a model opinion. `always` calls it for every request,
 * `sample` on a random fraction (deterministic here via the injectable
 * random source). The combination stays max(heuristic, model) in every mode,
 * and the default mode must be bit-identical to the historical behaviour.
 */

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { evaluateInputGuardrail } from "../metering.js";
import { InputGuardrail } from "../../../graph/input-guardrails.js";
import type {
  ModelClassifierResult,
  ModelInputClassify,
} from "../../../graph/input-guardrail-model.js";
import type { RequestContext } from "../../../types/monitoring.js";

const BASE_REQUEST_CTX: RequestContext = {
  ssoToken: "test-token",
  executionId: "exec-1",
};

/** Benign text: the heuristic scan scores it 0 (below every minScore > 0). */
const BENIGN = [{ role: "user", content: "hello world" }] as never;

const BENIGN_RESULT: ModelClassifierResult = {
  score: 0,
  isInjection: false,
};

interface RunOpts {
  invocation?: "gray-zone" | "always" | "sample";
  sampleRate?: number;
  random?: () => number;
  minScore?: number;
  mode?: "flag" | "block";
  classifyResult?: ModelClassifierResult;
}

/**
 * Runs evaluateInputGuardrail inside a Hono context and reports whether the
 * model classifier was invoked and how the request ended.
 */
async function run(opts: RunOpts): Promise<{
  classifyCalls: number;
  blocked: boolean;
}> {
  let classifyCalls = 0;
  const classify: ModelInputClassify = async () => {
    classifyCalls++;
    return opts.classifyResult ?? BENIGN_RESULT;
  };
  const app = new Hono();
  let outcome: Awaited<ReturnType<typeof evaluateInputGuardrail>> | undefined;
  app.get("/", async (c) => {
    outcome = await evaluateInputGuardrail({
      messages: BENIGN,
      flowId: "f1",
      requestCtx: BASE_REQUEST_CTX,
      ctx: c,
      inputGuardrail: new InputGuardrail(),
      inputGuardrailMode: opts.mode ?? "flag",
      inputGuardrailClassify: classify,
      inputGuardrailModelMinScore: opts.minScore ?? 0.3,
      ...(opts.invocation !== undefined
        ? { inputGuardrailModelInvocation: opts.invocation }
        : {}),
      ...(opts.sampleRate !== undefined
        ? { inputGuardrailModelSampleRate: opts.sampleRate }
        : {}),
      ...(opts.random !== undefined ? { inputGuardrailRandom: opts.random } : {}),
    });
    if (outcome.blocked) return outcome.response;
    return c.json({ ok: true });
  });
  await app.request("/");
  if (outcome === undefined) throw new Error("evaluateInputGuardrail not run");
  return { classifyCalls, blocked: outcome.blocked };
}

describe("evaluateInputGuardrail — model invocation modes (T1.2)", () => {
  it("gray-zone default: benign heuristic score below minScore → model NOT called", async () => {
    const r = await run({});
    expect(r.classifyCalls).toBe(0);
    expect(r.blocked).toBe(false);
  });

  it("gray-zone explicit: identical to the default (bit-identical default behaviour)", async () => {
    const r = await run({ invocation: "gray-zone" });
    expect(r.classifyCalls).toBe(0);
  });

  it("gray-zone with minScore 0: model runs on every request (historical escape hatch)", async () => {
    const r = await run({ minScore: 0 });
    expect(r.classifyCalls).toBe(1);
  });

  it("always: model runs even though the heuristic scored 0 < minScore", async () => {
    const r = await run({ invocation: "always" });
    expect(r.classifyCalls).toBe(1);
  });

  it("always: model verdict still combines as max() and blocks in block mode", async () => {
    const r = await run({
      invocation: "always",
      mode: "block",
      classifyResult: { score: 0.95, isInjection: true },
    });
    expect(r.classifyCalls).toBe(1);
    expect(r.blocked).toBe(true);
  });

  it("sample: random below the rate → model runs", async () => {
    const r = await run({
      invocation: "sample",
      sampleRate: 0.5,
      random: () => 0.4,
    });
    expect(r.classifyCalls).toBe(1);
  });

  it("sample: random at or above the rate → model does not run", async () => {
    const r = await run({
      invocation: "sample",
      sampleRate: 0.5,
      random: () => 0.5,
    });
    expect(r.classifyCalls).toBe(0);
  });

  it("sample rate 0 (default): model never runs regardless of the draw", async () => {
    const r = await run({ invocation: "sample", random: () => 0 });
    expect(r.classifyCalls).toBe(0);
  });

  it("sample rate 1: model runs on every request", async () => {
    const r = await run({
      invocation: "sample",
      sampleRate: 1,
      random: () => 0.999,
    });
    expect(r.classifyCalls).toBe(1);
  });
});
