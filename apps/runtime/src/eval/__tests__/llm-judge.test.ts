// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";
import { formatReport, runEval, type EvalDataset, type FlowExecutor, type Judge, type RubricCriterion } from "../eval-runner.js";
import {
  createLlmJudge,
  createPairwiseJudge,
  JUDGE_VERSION,
  weightedRubricScore,
} from "../llm-judge.js";

function at<T>(values: readonly T[], index: number): T {
  const value = values[index];
  if (value === undefined) throw new Error(`expected an element at index ${index}`);
  return value;
}
const executor = (text: string): FlowExecutor => async () => ({ text });
const dataset = (criteria: string, threshold?: number): EvalDataset => ({
  name: "judge-test",
  cases: [{
    id: "c1",
    flow: "f",
    messages: [{ role: "user", content: "hi" }],
    assert: [{ type: "llmJudge", criteria, ...(threshold === undefined ? {} : { threshold }) }],
  }],
});

describe("runEval with llmJudge", () => {
  it("passes when the judge score meets the threshold and records the score", async () => {
    const judge: Judge = async () => ({ score: 0.9, reasoning: "good" });
    const report = await runEval(dataset("is it helpful?"), executor("a helpful answer"), { judge });
    expect(report.passed).toBe(1);
    expect(at(report.cases, 0).score).toBe(0.9);
    expect(report.avgScore).toBe(0.9);
  });
  it("fails when the score is below the threshold and surfaces the reasoning", async () => {
    const judge: Judge = async () => ({ score: 0.3, reasoning: "off topic" });
    const report = await runEval(dataset("is it helpful?", 0.7), executor("nope"), { judge });
    expect(report.failed).toBe(1);
    expect(at(at(report.cases, 0).assertions, 0).detail).toContain("off topic");
    expect(formatReport(report)).toContain("avg score");
  });
  it("fails llmJudge assertions when no judge is configured", async () => {
    const report = await runEval(dataset("is it helpful?"), executor("x"));
    expect(report.failed).toBe(1);
    expect(at(at(report.cases, 0).assertions, 0).detail).toContain("requires a judge");
  });
  it("respects a per-assertion threshold override", async () => {
    const judge: Judge = async () => ({ score: 0.6, reasoning: "ok" });
    expect((await runEval(dataset("crit", 0.5), executor("x"), { judge })).passed).toBe(1);
    expect((await runEval(dataset("crit", 0.8), executor("x"), { judge })).failed).toBe(1);
  });
  it("clamps out-of-range judge scores into [0,1]", async () => {
    const judge: Judge = async () => ({ score: 1.5, reasoning: "too high" });
    expect(at((await runEval(dataset("crit"), executor("x"), { judge })).cases, 0).score).toBe(1);
  });
  it("combines judge and non-judge assertions in one case", async () => {
    const judge: Judge = async () => ({ score: 0.95, reasoning: "great" });
    const mixed: EvalDataset = { cases: [{
      id: "mix",
      flow: "f",
      messages: [{ role: "user", content: "hi" }],
      assert: [{ type: "contains", value: "Paris" }, { type: "llmJudge", criteria: "accurate?" }],
    }] };
    const report = await runEval(mixed, executor("The capital is Paris."), { judge });
    expect(report.passed).toBe(1);
    expect(at(report.cases, 0).score).toBe(0.95);
  });
});

describe("createLlmJudge", () => {
  const input = { criteria: "helpful?", response: "Paris.", messages: [{ role: "user" as const, content: "Capital of France?" }] };
  // Any object with doGenerate counts as an AI SDK model; `generate` is stubbed.
  const aiModel = { doGenerate: async () => ({}) } as unknown;

  it("judges with an AI SDK model (what createLlmProvider returns)", async () => {
    const calls: string[] = [];
    const judge = createLlmJudge(aiModel, {
      generate: async ({ prompt }) => {
        calls.push(prompt);
        return { text: '{"score": 0.8, "reasoning": "correct and short"}' };
      },
    });
    const verdict = await judge(input);
    expect(verdict.score).toBe(0.8);
    expect(verdict.reasoning).toBe("correct and short");
    expect(calls[0]).toContain("Paris.");
  });

  it("ignores a <think> block before the verdict", async () => {
    const judge = createLlmJudge(aiModel, {
      generate: async () => ({ text: '<think>score: 0 maybe?</think>\n{"score": 0.9, "reasoning": "fine"}' }),
    });
    expect((await judge(input)).score).toBe(0.9);
  });

  it("still supports a legacy { invoke } model and the plain `score: x` form", async () => {
    const judge = createLlmJudge({ invoke: async () => ({ content: "Score: 0.6 — mostly right" }) });
    expect((await judge(input)).score).toBe(0.6);
  });

  it("throws instead of scoring 0 when the reply has no score", async () => {
    const judge = createLlmJudge(aiModel, { generate: async () => ({ text: "I think it is good." }) });
    await expect(judge(input)).rejects.toThrow("no score");
  });

  it("throws instead of scoring 0 without a usable model", async () => {
    await expect(createLlmJudge({})(input)).rejects.toThrow("No compatible judge model");
  });

  it("an unusable judge becomes a judge error in the eval, not a 0 score", async () => {
    const report = await runEval(dataset("crit"), executor("x"), { judge: createLlmJudge({}) });
    expect(at(report.cases, 0).score).toBeUndefined();
    expect(at(at(report.cases, 0).assertions, 0).detail).toContain("judge error");
  });
});

// --- Rubric mode (T2.3) -------------------------------------------------------

describe("createLlmJudge rubric mode", () => {
  const aiModel = { doGenerate: async () => ({}) } as unknown;
  const rubric: RubricCriterion[] = [
    { id: "accuracy", description: "Is it accurate?", weight: 2 },
    { id: "style", description: "Is it well written?", weight: 1 },
  ];
  const input = {
    criteria: "overall quality",
    response: "Paris.",
    messages: [{ role: "user" as const, content: "Capital of France?" }],
    rubric,
  };

  it("scores the weighted mean over per-criterion grades (2/3 by hand)", async () => {
    const judge = createLlmJudge(aiModel, {
      generateObject: async () => ({
        object: {
          criteria: [
            { id: "accuracy", score: 1, reasoning: "correct" },
            { id: "style", score: 0, reasoning: "curt" },
          ],
        },
      }),
    });
    const verdict = await judge(input);
    // (2*1 + 1*0) / (2+1) = 2/3 — weighted, not a plain mean (0.5).
    expect(verdict.score).toBeCloseTo(2 / 3, 10);
    expect(verdict.reasoning).toContain("accuracy: correct");
    expect(verdict.reasoning).toContain("style: curt");
  });

  it("clamps per-criterion grades into [0,1] before weighting", async () => {
    const judge = createLlmJudge(aiModel, {
      generateObject: async () => ({
        object: { criteria: [{ id: "accuracy", score: 5 }, { id: "style", score: -2 }] },
      }),
    });
    expect((await judge(input)).score).toBeCloseTo(2 / 3, 10);
  });

  it("throws when a rubric criterion has no grade", async () => {
    const judge = createLlmJudge(aiModel, {
      generateObject: async () => ({ object: { criteria: [{ id: "accuracy", score: 1 }] } }),
    });
    await expect(judge(input)).rejects.toThrow('grade missing for criterion "style"');
  });

  it("throws on duplicate grades for one criterion", async () => {
    const judge = createLlmJudge(aiModel, {
      generateObject: async () => ({
        object: {
          criteria: [
            { id: "accuracy", score: 1 },
            { id: "accuracy", score: 0 },
            { id: "style", score: 1 },
          ],
        },
      }),
    });
    await expect(judge(input)).rejects.toThrow("duplicate grades");
  });

  it("throws when the structured reply does not match the schema", async () => {
    const judge = createLlmJudge(aiModel, {
      generateObject: async () => ({ object: { criteria: "not a list" } }),
    });
    await expect(judge(input)).rejects.toThrow("not structured");
  });

  it("weightedRubricScore rejects non-positive total weight", () => {
    expect(() =>
      weightedRubricScore([{ id: "a", description: "a", weight: 0 }], new Map([["a", 1]])),
    ).toThrow("positive weights");
  });
});

// --- Pairwise mode (T2.3) -----------------------------------------------------

describe("createPairwiseJudge", () => {
  const aiModel = { doGenerate: async () => ({}) } as unknown;
  const base = {
    criteria: "which answer is better?",
    messages: [{ role: "user" as const, content: "Capital of France?" }],
    responseA: "Paris. GOLD",
    responseB: "London.",
  };

  /** Stub that always picks the answer containing GOLD, ignoring position. */
  const contentStub = async ({ prompt }: { prompt: string }) => {
    const p = JSON.parse(prompt) as { first: string; second: string };
    const winner = p.first.includes("GOLD") ? "first" : p.second.includes("GOLD") ? "second" : "tie";
    return { text: JSON.stringify({ winner, reasoning: "gold standard" }) };
  };

  it("returns the content winner with both orders agreeing", async () => {
    const judge = createPairwiseJudge(aiModel, { generate: contentStub });
    const verdict = await judge(base);
    expect(verdict.winner).toBe("a");
    expect(verdict.orders).toEqual({ forward: "a", reverse: "a" });
    expect(verdict.judge_version).toBe(JUDGE_VERSION);
  });

  it("proves the position swap: both orders are prompted with swapped answers", async () => {
    const prompts: Array<{ first: string; second: string }> = [];
    const judge = createPairwiseJudge(aiModel, {
      generate: async ({ prompt }) => {
        prompts.push(JSON.parse(prompt) as { first: string; second: string });
        return { text: '{"winner": "tie"}' };
      },
    });
    await judge(base);
    expect(prompts).toHaveLength(2);
    expect(at(prompts, 0).first).toContain("GOLD");
    expect(at(prompts, 1).first).not.toContain("GOLD");
    expect(at(prompts, 1).second).toContain("GOLD");
  });

  it("a position-biased judge (always first) yields tie, never an arbitrary winner", async () => {
    const judge = createPairwiseJudge(aiModel, {
      generate: async () => ({ text: '{"winner": "first"}' }),
    });
    const verdict = await judge(base);
    // Forward: first=A → a; reverse: first=B → b. Contradiction → tie.
    expect(verdict.orders).toEqual({ forward: "a", reverse: "b" });
    expect(verdict.winner).toBe("tie");
  });

  it("returns b when the second answer wins in both orders", async () => {
    const judge = createPairwiseJudge(aiModel, {
      generate: async ({ prompt }) => {
        const p = JSON.parse(prompt) as { second: string };
        return { text: JSON.stringify({ winner: p.second.includes("GOLD") ? "second" : "first" }) };
      },
    });
    const verdict = await judge({ ...base, responseA: "London.", responseB: "Paris. GOLD" });
    expect(verdict.winner).toBe("b");
  });

  it("records distinct prompt hashes per order for provenance", async () => {
    const judge = createPairwiseJudge(aiModel, { generate: contentStub });
    const verdict = await judge(base);
    expect(verdict.prompt_hashes.forward).toMatch(/^[0-9a-f]{64}$/);
    expect(verdict.prompt_hashes.reverse).toMatch(/^[0-9a-f]{64}$/);
    expect(verdict.prompt_hashes.forward).not.toBe(verdict.prompt_hashes.reverse);
  });

  it("throws when a reply carries no winner", async () => {
    const judge = createPairwiseJudge(aiModel, {
      generate: async () => ({ text: "Both are fine I guess." }),
    });
    await expect(judge(base)).rejects.toThrow("no winner");
  });
});

// --- Verdict provenance metadata (T2.3) ----------------------------------------

describe("judge verdict provenance", () => {
  it("classic verdicts carry version, model id and a deterministic prompt hash", async () => {
    const model = { doGenerate: async () => ({}), modelId: "gpt-judge-9" } as unknown;
    const judge = createLlmJudge(model, {
      generate: async () => ({ text: '{"score": 0.5}' }),
    });
    const input = {
      criteria: "c",
      response: "r",
      messages: [{ role: "user" as const, content: "q" }],
    };
    const v1 = await judge(input);
    const v2 = await judge(input);
    expect(v1.judge_version).toBe("judge-v2");
    expect(v1.judge_model).toBe("gpt-judge-9");
    expect(v1.prompt_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(v2.prompt_hash).toBe(v1.prompt_hash);
    const v3 = await judge({ ...input, response: "different" });
    expect(v3.prompt_hash).not.toBe(v1.prompt_hash);
  });
});
