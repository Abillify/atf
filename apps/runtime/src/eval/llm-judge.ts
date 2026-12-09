// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { createHash } from "node:crypto";
import { generateObject, generateText, type LanguageModel } from "ai";
import { z } from "zod";
import type {
  EvalMessage,
  Judge,
  JudgeVerdict,
  RubricCriterion,
} from "./eval-runner.js";

/**
 * Judge protocol version recorded on every verdict (T2.3). Bump when the
 * prompts, parsing or scoring maths change so verdicts stay comparable.
 */
export const JUDGE_VERSION = "judge-v2";

/** Legacy judge model shape: a single `invoke(prompt)` returning text or `{ content }`. */
export interface JudgeModel { invoke(input: string): Promise<unknown>; }

/** Minimal subset of the AI SDK `generateText` used here (injectable for tests). */
export type JudgeGenerateTextFn = (args: {
  model: LanguageModel;
  system: string;
  prompt: string;
}) => Promise<{ text: string }>;

/** Minimal subset of the AI SDK `generateObject` used by rubric mode (injectable for tests). */
export type JudgeGenerateObjectFn = (args: {
  model: LanguageModel;
  schema: unknown;
  system: string;
  prompt: string;
}) => Promise<{ object: unknown }>;

export interface LlmJudgeOptions {
  generate?: JudgeGenerateTextFn;
  generateObject?: JudgeGenerateObjectFn;
}

const JUDGE_SYSTEM_PROMPT =
  "You are a strict evaluator. You get a conversation, the assistant's response, " +
  "the evaluation criteria and optionally a reference answer. Rate how well the " +
  "response meets the criteria on a scale from 0 (not at all) to 1 (fully). " +
  'Reply with ONLY a JSON object: {"score": <number between 0 and 1>, "reasoning": "<one or two sentences>"}';

function textFrom(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "content" in value) {
    const content = (value as { content: unknown }).content;
    return typeof content === "string" ? content : JSON.stringify(content);
  }
  return String(value);
}

/** SHA-256 (hex) over the exact prompt a judge call sends — verdict provenance. */
function promptHash(system: string, prompt: string): string {
  return createHash("sha256").update(`${system}\n\n${prompt}`).digest("hex");
}

/** Best-effort stable identifier of the judge model for verdict provenance. */
function judgeModelId(model: unknown): string {
  if (typeof model === "string") return model;
  if (model !== null && typeof model === "object") {
    const id = (model as { modelId?: unknown }).modelId;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return "unknown";
}

/** An AI SDK model: a model id string or a provider model object. */
function isLanguageModel(model: unknown): model is LanguageModel {
  if (typeof model === "string") return model.length > 0;
  return (
    model !== null &&
    typeof model === "object" &&
    "doGenerate" in model &&
    typeof (model as { doGenerate: unknown }).doGenerate === "function"
  );
}

/**
 * Reads the score from a judge reply. Reasoning models may prefix the answer
 * with a `<think>` block — dropped first so a number inside it can't be taken
 * for the verdict. Returns undefined when the reply carries no score.
 */
export function parseJudgeReply(raw: string): JudgeVerdict | undefined {
  const text = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*<\/think>/i, "")
    .trim();
  for (const candidate of text.match(/\{[\s\S]*?\}/g) ?? []) {
    try {
      const parsed = JSON.parse(candidate) as { score?: unknown; reasoning?: unknown };
      const score = typeof parsed.score === "string" ? Number(parsed.score) : parsed.score;
      if (typeof score === "number" && Number.isFinite(score)) {
        return {
          score: Math.max(0, Math.min(1, score)),
          reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning : text.slice(0, 2000),
        };
      }
    } catch {
      // not JSON — try the next candidate / the plain-text form
    }
  }
  const match = text.match(/score"?\s*[:=]\s*(\d+(?:\.\d+)?)/i) ?? text.match(/^(0(?:\.\d+)?|1(?:\.0+)?)\b/);
  if (match?.[1] === undefined) return undefined;
  return { score: Math.max(0, Math.min(1, Number(match[1]))), reasoning: text.slice(0, 2000) };
}

/** Send one judge prompt to either model shape and return the raw reply text. */
async function replyText(
  model: unknown,
  system: string,
  prompt: string,
  generate: JudgeGenerateTextFn,
): Promise<string> {
  if (isLanguageModel(model)) {
    return (await generate({ model, system, prompt })).text;
  }
  if (typeof (model as Partial<JudgeModel> | null)?.invoke === "function") {
    return textFrom(await (model as JudgeModel).invoke(`${system}\n\n${prompt}`));
  }
  throw new Error("No compatible judge model is configured.");
}

// --- Rubric mode (T2.3) ------------------------------------------------------

const RUBRIC_SYSTEM_PROMPT =
  "You are a strict evaluator. You get a conversation, the assistant's response, " +
  "an overall criteria description and a rubric of weighted criteria. Grade the " +
  "response on EACH rubric criterion separately from 0 (not at all) to 1 (fully), " +
  "using exactly the criterion ids listed in `rubric`. " +
  'Reply with ONLY a JSON object: {"criteria": [{"id": "<criterion id>", '
  + '"score": <number between 0 and 1>, "reasoning": "<one sentence>"}]}';

const rubricReplySchema = z.object({
  criteria: z.array(
    z.object({
      id: z.string(),
      score: z.number(),
      reasoning: z.string().optional(),
    }),
  ),
});

/**
 * Weighted mean of per-criterion scores (T2.3 rubric mode). Every rubric
 * criterion must have exactly one grade; a missing or non-finite grade throws
 * so the eval records a judge error instead of a fake score.
 */
export function weightedRubricScore(
  rubric: readonly RubricCriterion[],
  grades: ReadonlyMap<string, number>,
): number {
  let total = 0;
  let weightSum = 0;
  for (const criterion of rubric) {
    const score = grades.get(criterion.id);
    if (score === undefined || !Number.isFinite(score)) {
      throw new Error(`Rubric grade missing for criterion "${criterion.id}".`);
    }
    total += criterion.weight * Math.max(0, Math.min(1, score));
    weightSum += criterion.weight;
  }
  if (weightSum <= 0) throw new Error("Rubric criteria must have positive weights.");
  return total / weightSum;
}

// --- Pairwise mode (T2.3) ----------------------------------------------------

const PAIRWISE_SYSTEM_PROMPT =
  "You are a strict evaluator. You get a conversation and two candidate answers " +
  "to it (\"first\" and \"second\") plus the evaluation criteria. Decide which " +
  "answer satisfies the criteria better. The order of presentation carries no " +
  "meaning — judge only the content. " +
  'Reply with ONLY a JSON object: {"winner": "first" | "second" | "tie", '
  + '"reasoning": "<one or two sentences>"}';

/** Which of the two compared answers won (`a`/`b` refer to the caller's pair). */
export type PairwiseWinner = "a" | "b" | "tie";

export interface PairwiseJudgeInput {
  criteria: string;
  messages: EvalMessage[];
  responseA: string;
  responseB: string;
}

export interface PairwiseVerdict {
  winner: PairwiseWinner;
  reasoning?: string;
  judge_version: string;
  judge_model: string;
  /** SHA-256 of the prompt in each presentation order. */
  prompt_hashes: { forward: string; reverse: string };
  /** Per-order winner mapped back to the caller's A/B pair (traceability). */
  orders: { forward: PairwiseWinner; reverse: PairwiseWinner };
}

export type PairwiseJudge = (input: PairwiseJudgeInput) => Promise<PairwiseVerdict>;

/** Reads the winner from a pairwise reply. Undefined when it carries none. */
export function parsePairwiseReply(
  raw: string,
): { winner: "first" | "second" | "tie"; reasoning?: string } | undefined {
  const text = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^[\s\S]*<\/think>/i, "")
    .trim();
  for (const candidate of text.match(/\{[\s\S]*?\}/g) ?? []) {
    try {
      const parsed = JSON.parse(candidate) as { winner?: unknown; reasoning?: unknown };
      const winner = typeof parsed.winner === "string" ? parsed.winner.toLowerCase() : "";
      if (winner === "first" || winner === "second" || winner === "tie") {
        return {
          winner,
          reasoning: typeof parsed.reasoning === "string" ? parsed.reasoning : text.slice(0, 2000),
        };
      }
    } catch {
      // not JSON — try the next candidate
    }
  }
  const match = text.match(/winner"?\s*[:=]\s*"?(first|second|tie)/i);
  if (match?.[1] === undefined) return undefined;
  return { winner: match[1].toLowerCase() as "first" | "second" | "tie", reasoning: text.slice(0, 2000) };
}

function pairwisePrompt(
  criteria: string,
  messages: EvalMessage[],
  first: string,
  second: string,
): string {
  return JSON.stringify({ criteria, messages, first, second });
}

/**
 * Pairwise judge (T2.3): compares two answers with BOTH presentation orders
 * (A/B and B/A) to cancel position bias. Both orders agreeing decide the
 * winner; contradictory orders yield `tie` — never an arbitrary pick.
 */
export function createPairwiseJudge(
  model: unknown,
  opts: LlmJudgeOptions = {},
): PairwiseJudge {
  const generate = opts.generate ?? (generateText as unknown as JudgeGenerateTextFn);
  return async ({ criteria, messages, responseA, responseB }) => {
    const forwardPrompt = pairwisePrompt(criteria, messages, responseA, responseB);
    const reversePrompt = pairwisePrompt(criteria, messages, responseB, responseA);
    const forwardRaw = await replyText(model, PAIRWISE_SYSTEM_PROMPT, forwardPrompt, generate);
    const reverseRaw = await replyText(model, PAIRWISE_SYSTEM_PROMPT, reversePrompt, generate);
    const forward = parsePairwiseReply(forwardRaw);
    const reverse = parsePairwiseReply(reverseRaw);
    if (forward === undefined) {
      throw new Error(`Pairwise judge reply contained no winner: ${forwardRaw.slice(0, 300)}`);
    }
    if (reverse === undefined) {
      throw new Error(`Pairwise judge reply contained no winner: ${reverseRaw.slice(0, 300)}`);
    }
    const forwardWinner: PairwiseWinner =
      forward.winner === "first" ? "a" : forward.winner === "second" ? "b" : "tie";
    // In the reverse order "first" is responseB, so the mapping flips.
    const reverseWinner: PairwiseWinner =
      reverse.winner === "first" ? "b" : reverse.winner === "second" ? "a" : "tie";
    const winner: PairwiseWinner =
      forwardWinner === reverseWinner ? forwardWinner : "tie";
    return {
      winner,
      reasoning: forward.reasoning,
      judge_version: JUDGE_VERSION,
      judge_model: judgeModelId(model),
      prompt_hashes: {
        forward: promptHash(PAIRWISE_SYSTEM_PROMPT, forwardPrompt),
        reverse: promptHash(PAIRWISE_SYSTEM_PROMPT, reversePrompt),
      },
      orders: { forward: forwardWinner, reverse: reverseWinner },
    };
  };
}

/**
 * Creates a judge from an injected model — an AI SDK model (what
 * `createLlmProvider` returns) or a legacy `{ invoke }` model. Throws instead of
 * scoring 0 when there is no usable model or the reply has no score, so the
 * eval records a judge error rather than a fake failing grade.
 *
 * Modes (T2.3): the classic holistic single-score mode stays the default and
 * is unchanged; passing `rubric` in the judge input switches to per-criterion
 * structured grading with a weighted-mean score. Every verdict carries
 * `judge_version`, the judge model id and a hash of the exact prompt.
 */
export function createLlmJudge(model: unknown, opts: LlmJudgeOptions = {}): Judge {
  const generate = opts.generate ?? (generateText as unknown as JudgeGenerateTextFn);
  const generateObj =
    opts.generateObject ?? (generateObject as unknown as JudgeGenerateObjectFn);
  return async ({ criteria, response, expected, messages, rubric }) => {
    if (rubric !== undefined && rubric.length > 0) {
      const prompt = JSON.stringify({
        criteria,
        rubric: rubric.map((r) => ({ id: r.id, description: r.description })),
        messages,
        response,
        ...(expected !== undefined ? { expected } : {}),
      });
      const { object } = await generateObj({
        // The injected `generateObject` is the AI SDK function (or a test stub);
        // the model arrives untyped here, same as on the classic text path.
        model: model as LanguageModel,
        schema: rubricReplySchema,
        system: RUBRIC_SYSTEM_PROMPT,
        prompt,
      });
      const parsed = rubricReplySchema.safeParse(object);
      if (!parsed.success) {
        throw new Error(
          `Rubric judge reply was not structured: ${parsed.error.issues[0]?.message ?? "invalid"}`,
        );
      }
      const grades = new Map<string, number>();
      const reasons: string[] = [];
      for (const grade of parsed.data.criteria) {
        if (grades.has(grade.id)) {
          throw new Error(`Rubric judge returned duplicate grades for "${grade.id}".`);
        }
        grades.set(grade.id, grade.score);
        if (grade.reasoning !== undefined) reasons.push(`${grade.id}: ${grade.reasoning}`);
      }
      return {
        score: weightedRubricScore(rubric, grades),
        reasoning: reasons.join("; ").slice(0, 2000),
        judge_version: JUDGE_VERSION,
        judge_model: judgeModelId(model),
        prompt_hash: promptHash(RUBRIC_SYSTEM_PROMPT, prompt),
      };
    }
    const prompt = JSON.stringify({ criteria, messages, response, ...(expected !== undefined ? { expected } : {}) });
    const raw = await replyText(model, JUDGE_SYSTEM_PROMPT, prompt, generate);
    const verdict = parseJudgeReply(raw);
    if (verdict === undefined) {
      throw new Error(`Judge reply contained no score: ${raw.slice(0, 300)}`);
    }
    return {
      ...verdict,
      judge_version: JUDGE_VERSION,
      judge_model: judgeModelId(model),
      prompt_hash: promptHash(JUDGE_SYSTEM_PROMPT, prompt),
    };
  };
}

/** Public builds have no provider credentials; callers must inject a model to enable judging. */
export function createLlmJudgeFromConfig(_model: unknown, _config?: unknown): Judge | undefined { return undefined; }
