// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Rule-based request complexity classifier (`complexity` pool strategy).
 *
 * Rates one request as `simple`, `medium`, `complex` or `reasoning` from
 * cheap, local signals — no model call, no I/O, deterministic, well under a
 * millisecond for ordinary prompts. The pool strategy maps the level to a
 * quality tier (see `model-pool.ts`), so a greeting does not occupy the big
 * model and a proof does not land on the small one.
 *
 * Signals and their points (German and English wording is covered):
 *
 *   length     characters of the last user message:
 *              < 200 → 0, < 800 → 1, < 3000 → 2, otherwise 3
 *   code       a fenced code block, a pasted stack trace, or at least two
 *              distinct code markers (keywords, arrows/braces/semicolons,
 *              SQL) → 2
 *   questions  question marks: 2–3 → 1, 4 or more → 2
 *   analysis   distinct analysis/planning words (analyse, compare, design,
 *              architecture, trade-off, …): 2 each, at most 4
 *   reasoning  distinct reasoning words (prove, derive, step by step,
 *              theorem, …): 4 each, at most 8
 *   tools      the node offers tools → 1
 *   images     the last user message carries an image → 1
 *
 * Level by total score: < 2 simple, < 4 medium, < 7 complex, otherwise
 * reasoning. An operator keyword override (`keywords` in the pool config)
 * replaces the computed level: the highest level among the matching keywords
 * wins.
 *
 * The result carries counts and rule ids only — never the user's text — so it
 * is safe to put in a debug trace.
 */

import type { ModelMessage } from "ai";
import type { ComplexityLevel, LlmPoolComplexityConfig } from "../types/flow.js";

export const COMPLEXITY_LEVELS: readonly ComplexityLevel[] = [
  "simple",
  "medium",
  "complex",
  "reasoning",
];

/** Quality tier each level asks for unless the pool overrides it. */
export const DEFAULT_COMPLEXITY_TIERS: Readonly<Record<ComplexityLevel, number>> =
  { simple: 1, medium: 2, complex: 3, reasoning: 4 };

/** Score at which a request stops being `simple`, `medium`, `complex`. */
export const COMPLEXITY_THRESHOLDS = { medium: 2, complex: 4, reasoning: 7 } as const;

/** Only this many leading characters are scanned for patterns. */
export const COMPLEXITY_MAX_SCAN_CHARS = 20_000;

export interface ComplexitySignals {
  /** Characters of the last user message (before truncation for scanning). */
  chars: number;
  /** A fenced code block, or two or more distinct code-marker families. */
  code: boolean;
  /** Question marks in the message. */
  questions: number;
  /** Ids of the analysis/planning rules that matched. */
  analysis: string[];
  /** Ids of the reasoning rules that matched. */
  reasoning: string[];
  /** The node offers tools. */
  tools: boolean;
  /** The last user message carries an image. */
  images: boolean;
}

export interface ComplexityClassification {
  level: ComplexityLevel;
  score: number;
  signals: ComplexitySignals;
  /** Set when an operator keyword replaced the computed level. */
  override?: { level: ComplexityLevel; keyword: string };
}

export interface ComplexityInput {
  /** Text of the last user message. */
  text: string;
  hasTools?: boolean;
  hasImages?: boolean;
}

interface Rule {
  id: string;
  pattern: RegExp;
}

// `(?<!\p{L})` is a Unicode-aware word start (JS `\b` does not know umlauts).
// Stems have no trailing guard so inflections (analysiere, analysieren,
// analyzing) match; short words carry an explicit end guard.
const rule = (id: string, source: string): Rule => ({
  id,
  pattern: new RegExp(`(?<!\\p{L})(?:${source})`, "iu"),
});

const ANALYSIS_RULES: readonly Rule[] = [
  rule("analyse", "analy[sz]"),
  rule("compare", "compar|vergleich|gegenüberstell"),
  rule("evaluate", "evaluat|bewert|beurteil"),
  rule("tradeoff", "trade-?offs?|pros and cons|vor- und nachteile|abwägung"),
  rule("architecture", "architect|architektur"),
  rule("design", "design(?!\\p{L})|entwirf|entwurf|konzipier|konzept"),
  rule("strategy", "strateg|roadmap"),
  rule("plan", "plan(?:s|ning|e|en|ung)?(?!\\p{L})|planung"),
  rule("refactor", "refactor|refaktor"),
  rule("optimise", "optimi[sz]"),
  rule("rootcause", "root cause|ursachenanalyse|grundursache"),
  rule("depth", "in[- ]depth|detailed|ausführlich|detailliert"),
];

const REASONING_RULES: readonly Rule[] = [
  rule("prove", "prove(?!\\p{L})|proof(?!\\p{L})|beweis"),
  rule("derive", "derive(?!\\p{L})|derivation|herleit|leite .{0,40}?her(?!\\p{L})"),
  rule("theorem", "theorem|lemma|corollary|satz von"),
  rule("stepwise", "step[- ]by[- ]step|schritt für schritt|schrittweise"),
  rule(
    "think",
    "think (?:carefully|hard|deeply)|denke (?:gründlich|sorgfältig|genau)|überlege genau",
  ),
  rule("puzzle", "puzzle|riddle|rätsel"),
  rule("math", "equation|integral(?!\\p{L})|differential|gleichung"),
  rule(
    "logic",
    "reason(?:ing)? (?:about|through)|logical(?:ly)? (?:reason|deduc)|schlussfolger|logisch(?:e|er|en)? schluss",
  ),
];

const FENCE = /```/u;
const CODE_FAMILIES: readonly RegExp[] = [
  /(?<![\p{L}])(?:function|def|class|import|export|const|let|var|return|async|await|public|private|static|void|interface|struct)(?![\p{L}])\s*[\p{L}_({<]/u,
  /=>|::|->|<\/?[a-z][a-z0-9]*>|[{};]\s*$/imu,
  /(?<![\p{L}])(?:select|insert|update|delete)(?![\p{L}])[^.\n]{0,80}?(?<![\p{L}])(?:from|into|set|where)(?![\p{L}])/iu,
];
/** A pasted stack trace is a strong signal on its own. */
const STACK_TRACE =
  /^\s*(?:at\s+[\w$.<>]+\s*\(|Traceback \(most recent call last\)|[\w.]+(?:Exception|Error):)/mu;

/** Level → rank, for comparing levels. */
function rank(level: ComplexityLevel): number {
  return COMPLEXITY_LEVELS.indexOf(level);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function levelOf(score: number): ComplexityLevel {
  if (score >= COMPLEXITY_THRESHOLDS.reasoning) return "reasoning";
  if (score >= COMPLEXITY_THRESHOLDS.complex) return "complex";
  if (score >= COMPLEXITY_THRESHOLDS.medium) return "medium";
  return "simple";
}

/**
 * The highest-level operator keyword contained in `text`, if any. Matching is
 * case-insensitive and respects word boundaries on both sides.
 */
function keywordOverride(
  text: string,
  keywords: LlmPoolComplexityConfig["keywords"],
): { level: ComplexityLevel; keyword: string } | undefined {
  if (keywords === undefined) return undefined;
  let best: { level: ComplexityLevel; keyword: string } | undefined;
  for (const level of COMPLEXITY_LEVELS) {
    for (const keyword of keywords[level] ?? []) {
      if (keyword === "") continue;
      if (best !== undefined && rank(best.level) >= rank(level)) continue;
      const pattern = new RegExp(
        `(?<!\\p{L})${escapeRegExp(keyword)}(?!\\p{L})`,
        "iu",
      );
      if (pattern.test(text)) best = { level, keyword };
    }
  }
  return best;
}

/** Rates one request. Pure and deterministic. */
export function classifyComplexity(
  input: ComplexityInput,
  keywords?: LlmPoolComplexityConfig["keywords"],
): ComplexityClassification {
  const text = input.text.slice(0, COMPLEXITY_MAX_SCAN_CHARS);
  const chars = input.text.length;

  const analysis = ANALYSIS_RULES.filter((r) => r.pattern.test(text)).map(
    (r) => r.id,
  );
  const reasoning = REASONING_RULES.filter((r) => r.pattern.test(text)).map(
    (r) => r.id,
  );
  const code =
    FENCE.test(text) ||
    STACK_TRACE.test(text) ||
    CODE_FAMILIES.filter((f) => f.test(text)).length >= 2;
  let questions = 0;
  for (const ch of text) if (ch === "?" || ch === "？") questions += 1;

  const lengthPoints = chars < 200 ? 0 : chars < 800 ? 1 : chars < 3000 ? 2 : 3;
  const questionPoints = questions >= 4 ? 2 : questions >= 2 ? 1 : 0;
  const score =
    lengthPoints +
    (code ? 2 : 0) +
    questionPoints +
    Math.min(4, analysis.length * 2) +
    Math.min(8, reasoning.length * 4) +
    (input.hasTools === true ? 1 : 0) +
    (input.hasImages === true ? 1 : 0);

  const signals: ComplexitySignals = {
    chars,
    code,
    questions,
    analysis,
    reasoning,
    tools: input.hasTools === true,
    images: input.hasImages === true,
  };
  const override = keywordOverride(text, keywords);
  return {
    level: override?.level ?? levelOf(score),
    score,
    signals,
    ...(override !== undefined ? { override } : {}),
  };
}

/** Quality tier a level asks for under `config` (defaults for what it omits). */
export function complexityTargetTier(
  config: LlmPoolComplexityConfig | undefined,
  level: ComplexityLevel,
): number {
  return config?.tiers?.[level] ?? DEFAULT_COMPLEXITY_TIERS[level];
}

/**
 * Text and image presence of the LAST user message of a model-message list,
 * the input the classifier needs. Tool results and assistant turns are not
 * part of "what the user is asking now".
 */
export function lastUserMessageFeatures(messages: readonly ModelMessage[]): {
  text: string;
  hasImages: boolean;
} {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message === undefined || message.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return { text: content, hasImages: false };
    const texts: string[] = [];
    let hasImages = false;
    for (const part of content) {
      if (part.type === "text") texts.push(part.text);
      else if (part.type === "image") hasImages = true;
      else if (
        part.type === "file" &&
        typeof part.mediaType === "string" &&
        part.mediaType.startsWith("image/")
      ) {
        hasImages = true;
      }
    }
    return { text: texts.join("\n"), hasImages };
  }
  return { text: "", hasImages: false };
}
