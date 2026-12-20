// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Self-optimizing flow loop (`src/graph/flow-optimizer.ts`)
 *
 * Closes the feedback loop between production traffic, quality evaluation, and
 * flow configuration. The optimizer mines recent production snapshots into an
 * eval dataset, generates improved prompt variants for a target node via an LLM,
 * evaluates each variant against the dataset using a judge, and reports the
 * winner when it clears a configurable improvement threshold.
 *
 * Architecture:
 *
 *   ┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
 *   │  ReplayStore    │───▶│  EvalDataset     │───▶│  runEval()      │
 *   │ (production     │    │ (buildAutoEval)  │    │ (judge score)   │
 *   │  snapshots)     │    └──────────────────┘    └────────┬────────┘
 *   └─────────────────┘                                     │
 *                                                           ▼
 *   ┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
 *   │  FlowStore      │◀───│  PromptVariant   │◀───│  PromptVariant  │
 *   │ (stageVersion)  │    │  Generator       │    │  Generator LLM  │
 *   │                 │    └──────────────────┘    └─────────────────┘
 *   └─────────────────┘
 *
 * The optimizer never changes the live `published` definition on its own
 * (ADR 0012, amendment). With `autoPromote` it stages the winner as an
 * unpublished version and hands it to the candidate release: release gate →
 * signed receipt → canary. Publishing it takes a human, through `promote()`
 * or by rolling forward to the staged version with the flows API.
 *
 * All I/O is injected, so the core logic is fully unit-testable with fakes.
 *
 * No `any` at module boundaries.
 */

import { alertOptimizerRecommendation } from "../alerting/optimizer-recommendation-alert.js";
import type { FlowDefinition } from "../types/flow.js";
import { isMetadataOnlySnapshot, type ReplayStore } from "./replay.js";
import type { FlowStore } from "./flow-store.js";
import type { FlowExecutor } from "../eval/eval-runner.js";
import type { Judge, EvalCase, CaseResult } from "../eval/eval-runner.js";
import type { PairwiseJudge } from "../eval/llm-judge.js";
import type { Logger } from "../observability/logger.js";
import { buildAutoEvalDataset, verdictOf } from "../eval/auto-eval.js";
import type { ExecutionFeedback, ExecutionFeedbackStore } from "../feedback/execution-feedback.js";
import { runEval } from "../eval/eval-runner.js";
import {
  generatePromptVariants,
  generateStructuralVariants,
  generateReflectiveVariants,
  applyVariant,
  applyStructuralEdit,
  applyStructuralVariant,
  type ReflectiveFailedCase,
  type StructuralVariant,
  type StructuralEdit,
  type GenerateVariantsOptions,
} from "./prompt-variant-generator.js";
import { validateFlow } from "./flow-validator.js";
import { extractSubFlow } from "./sub-flow.js";
import {
  analyzeTrace,
  renderAnalysisContext,
  summarizeTrace,
  type TraceAnalysis,
} from "./trace-analyzer.js";
import {
  planFieldCandidates,
  planCompoundCandidates,
  includePatchFromEdits,
  type SingleFieldWinner,
} from "./field-search.js";
import { attributionSteering } from "../eval/attribution-steering.js";
import {
  buildObjectiveVector,
  paretoTable,
  selectByObjectives,
  type ObjectiveName,
  type ObjectiveVector,
  type ParetoCandidate,
  type ParetoTableRow,
} from "./optimizer-pareto.js";
import type { DebugTraceStore } from "../monitoring/debug-trace-store.js";
import type { LanguageModel } from "ai";

/**
 * A generated variant the optimizer can evaluate + promote, unifying prompt-
 * only variants ({@link PromptVariant}) and structural variants
 * ({@link StructuralVariant}). `edit` is present for structural variants and
 * drives promotion via {@link applyStructuralEdit}; `systemPrompt`/`temperature`
 * are present for prompt variants and drive the classic {@link applyVariant}
 * promotion path.
 */
interface GeneratedVariant {
  label: string;
  definition: FlowDefinition;
  systemPrompt?: string;
  temperature?: number;
  edit?: StructuralEdit;
  summary?: string;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OptimizerConfig {
  /** Flow ID to optimize. */
  flowId: string;
  /**
   * ID of the LLM node whose `systemPrompt` will be varied. When the flow has
   * exactly one LLM node it is used automatically; otherwise this is required.
   */
  targetNodeId?: string;
  /** Number of prompt variants to generate per optimization run. Default 3. */
  variantCount?: number;
  /**
   * Minimum number of production snapshots needed to build the eval dataset.
   * If fewer are available the run is skipped. Default 5.
   */
  minSamples?: number;
  /**
   * Max snapshots to include in the eval dataset per run. Keeps the eval fast.
   * Default 20.
   */
  maxSamples?: number;
  /**
   * Minimum improvement in avg judge score over the current baseline for a
   * variant to be proposed as a canary (when `autoPromote` is true). E.g. 0.05 = 5 pp
   * improvement required. Default 0.05.
   */
  minScoreImprovement?: number;
  /**
   * When true, the winning variant is handed to the candidate release
   * ({@link FlowOptimizer.setCandidateRelease}): it is stored as an
   * unpublished version, has to pass the release gate and then gets canary
   * traffic. The published version never changes without a human — that is
   * what {@link FlowOptimizer.promote} is for. Default false (the winner is
   * only reported).
   *
   * Governance guard: auto-promotion is refused (the run is marked "skipped")
   * when the judge model is the SAME model as the one being optimized. An
   * LLM cannot be trusted to impartially grade its own rewritten output —
   * self-preferencing bias is a documented failure mode of LLM-as-judge
   * evaluation. Configure a judge model distinct from every candidate
   * provider/model the flow under optimization uses.
   */
  autoPromote?: boolean;
  /**
   * Provider/model pair the judge itself runs on. Required when
   * `autoPromote` is true — used solely to verify the judge is not the same
   * model as the flow being optimized (self-grading guard). Optional
   * otherwise (skips the guard, e.g. for manual-review-only runs where a
   * human makes the final call).
   */
  judgeModelId?: { provider: string; model: string };
  /**
   * Goal passed to the prompt variant generator to steer what "better" means.
   * E.g. "Improve factual accuracy for German legal debt-collection text."
   */
  optimizationGoal?: string;
  /**
   * Use end-user answer ratings (thumbs up/down + explanations) when a feedback
   * store is wired: rejected answers become "must improve" eval cases, rated
   * cases are preferred over unrated ones, and the users' explanations are
   * appended to the generator goal. Default true.
   */
  useFeedback?: boolean;
  /** Build the dataset ONLY from rated snapshots (requires feedback). Default false. */
  feedbackOnly?: boolean;
  /** Suggest temperature changes alongside prompt rewrites. Default false. */
  suggestTemperature?: boolean;
  /** Eval concurrency. Default 2. */
  evalConcurrency?: number;
  /**
   * Restrict optimization + evaluation to a SUB-SECTION of the flow: the given
   * node ids are extracted into a runnable sub-flow (see {@link extractSubFlow})
   * and both the baseline and every variant are evaluated against that slice
   * instead of the whole flow. The `targetNodeId` (for prompt variants) must be
   * within the scope. Faster + lower-variance than a full-flow eval; the
   * winning edit is still promoted onto the FULL flow. Omit for whole-flow.
   */
  scopeNodeIds?: string[];
  /**
   * When true, generate STRUCTURAL variants (model swap / temperature /
   * maxTokens / tool-list / — with {@link allowEdgeEdits} — routing changes)
   * instead of prompt-only rewrites. Default false (prompt-only, unchanged).
   */
  allowStructural?: boolean;
  /** Allow structural variants to add/remove routing edges. Default false. */
  allowEdgeEdits?: boolean;
  /**
   * Whitelist of models a structural variant may swap TO. Without it, no model
   * swaps are proposed (a hallucinated model id would fail at runtime).
   */
  modelCandidates?: Array<{ provider: string; model: string }>;
  /**
   * Seed variant generation from the analysis of a captured debug trace. When
   * set (and a trace analyzer + debug-trace store are wired), the optimizer
   * analyses that execution first and feeds the root-cause + findings into the
   * (structural) generator so variants target the real observed problem.
   */
  analysisExecutionId?: string;
  /**
   * Explicit, ready-made structural edits to evaluate as variants — e.g. the
   * auto-applicable suggestions from a trace analysis, seeded straight from the
   * History UI ("create variant from this suggestion"). Each valid edit becomes
   * a labelled variant (`suggestion-N`) evaluated head-to-head with the
   * baseline (and any generated variants). Combine with `variantCount: 0` to
   * evaluate ONLY these edits without spending LLM calls on generation.
   */
  seedEdits?: StructuralEdit[];
  /** MCP tool ids known to the platform — validates structural tool edits. */
  knownToolIds?: ReadonlySet<string>;
  /**
   * Judge comparison mode (T2.3). `"single"` (default, unchanged): variants
   * are graded with absolute judge scores only. `"pairwise"`: additionally
   * compares every variant answer head-to-head against the baseline answer
   * for the same case with BOTH presentation orders (position-bias
   * cancellation, contradictory orders count as tie). Auto-promotion then
   * additionally requires a pairwise win rate strictly above 0.5. Needs a
   * pairwise judge to be wired (engine wires it with the judge model).
   */
  judgeMode?: "single" | "pairwise";
  /**
   * Bounded field search (T6.2): instead of LLM-generated variants, evaluate
   * a small deterministic grid over the WHITELISTED node fields
   * (`maxToolSteps`, `toolResultBudget.*`, `toolLoopGuard.churn*`,
   * `historyCompression.thresholdRatio`, retrieval `topK` — see
   * `graph/field-search.ts` for the exact bounds). Only fields the flow
   * actually sets are varied; every candidate is a single-field
   * {@link StructuralEdit} scored on the same bench (judge score, cost,
   * latency) as any other variant. The winning candidate (clears
   * `minScoreImprovement` over the baseline) is recorded on the run as
   * `fieldPatches` in `metadata.$include.patches` format, so it can be
   * applied to the flow file without losing comments or structure. Default
   * false — no field is ever changed unless this is set.
   */
  fieldSearch?: boolean;
  /** Candidate budget for {@link fieldSearch}. Default 8, max 24. */
  fieldSearchMaxCandidates?: number;
  /**
   * Compound candidates (WS-26, ADR-0012 amendment): combine the best
   * single-field winner per node into multi-node candidates, greedily and
   * inside the SAME `fieldSearchMaxCandidates` evaluation budget (singles
   * first, compounds with what is left). Requires `fieldSearch: true`;
   * default off. Every participating field comes from the field-search
   * whitelist, so no other field can enter a compound. The winner is
   * recorded on the run as `fieldPatches` like a single-field win — the
   * patch then spans several nodes.
   */
  compound?: { maxFields?: number };
  /**
   * Attribution steering (WS-26, T05): read the flow's dominant failure
   * class from the WS-25 attribution module (in-process over the debug
   * trace window — not over HTTP) and restrict {@link fieldSearch} to the
   * fields that class maps to in `CLASS_OPTIMIZABLE_FIELDS` (WS25-T10).
   * Without attribution — no traces, no failure candidates, or a class
   * that is not a knob problem — the run behaves exactly as without this
   * option. Requires `fieldSearch: true`; default off.
   */
  targetFromAttribution?: boolean;
  /**
   * Variant-generation strategy (T6.1). Omitted / `"default"` keeps the
   * classic behaviour byte-for-byte (prompt rewrites, or structural variants
   * when `allowStructural` is set). `"reflective"` (GEPA-style) first
   * evaluates the baseline, then asks the generator to diagnose WHY the
   * failed cases fail — grounded in their debug-trace digests when available
   * — and to propose prompt candidates targeting that diagnosis. Every
   * candidate is still evaluated on ALL bench cases and a per-case Pareto
   * front is recorded on the run (`reflectivePareto`). If the reflective
   * generation fails, the run falls back to the default generation so it
   * still produces candidates. Release works as for every other run.
   */
  strategy?: "default" | "reflective";
  /**
   * Selection objectives (WS-26, ADR-0012 amendment). Default
   * `["quality"]` keeps the classic scalar-max selection byte-for-byte.
   * Adding `"cost"` and/or `"latency"` switches on the multi-objective rule:
   * the run records a Pareto front over all candidates and picks the one with
   * the best sum of quality gain and relative savings against the baseline
   * (see `optimizer-pareto.ts`). It must reach `minScoreImprovement`, and its
   * quality must not fall below the baseline by more than `qualityTolerance`.
   */
  objectives?: ObjectiveName[];
  /**
   * How far a candidate's mean judge score may fall below the baseline and
   * still compete in multi-objective selection. Default 0 — any quality
   * regression disqualifies. Only read when `objectives` includes cost/latency.
   */
  qualityTolerance?: number;
}

export interface VariantEvalResult {
  label: string;
  systemPrompt: string;
  avgScore: number | undefined;
  passRate: number;
  avgLatencyMs: number;
  totalCost: number;
  error?: string;
  /** Per-case eval detail for full traceability (what this variant answered per production case). */
  cases: OptimizerCaseResult[];
  /** Optional temperature this variant applies (prompt or structural variant). */
  temperature?: number;
  /**
   * Objective vector of this variant's eval pass (WS-26). Recorded on every
   * run — computing it is free — but only consulted when `objectives`
   * includes cost/latency.
   */
  vector?: ObjectiveVector;
  /**
   * Structural change set for structural variants. When present, promotion
   * applies this edit to the full flow (instead of the prompt-only path), so a
   * model swap / tool change / routing change survives promotion.
   */
  edit?: StructuralEdit;
  /** Human summary of the change (structural variants). */
  summary?: string;
  /**
   * Head-to-head outcome vs the baseline (T2.3, only when the run used
   * `judgeMode: "pairwise"`): per-case wins/losses/ties of the VARIANT.
   */
  pairwise?: { wins: number; losses: number; ties: number };
  /** Variant wins / compared cases in the pairwise pass (T2.3). */
  pairwiseWinRate?: number;
  /**
   * Case ids (source execution ids) where this variant sits on the per-case
   * Pareto front — it ties the best score observed for that case across the
   * baseline and all candidates (T6.1, reflective runs only).
   */
  paretoCases?: string[];
}

/**
 * Per-case Pareto front (T6.1): case id → labels of the candidates (plus
 * `"baseline"`) that achieved the best judge score observed for that case.
 * Recorded on reflective runs so an operator can see that no single candidate
 * dominates everywhere — the GEPA insight behind per-case selection.
 */
export type ParetoFront = Record<string, string[]>;

/**
 * One evaluated case for a baseline or variant — the traceable unit the UI
 * renders so an operator can see exactly what each variant produced for each
 * real production input and how it was scored.
 */
export interface OptimizerCaseResult {
  /** Stable source execution id for compatibility with existing optimizer consumers. */
  caseId: string;
  /** The user's original prompt (last user message) that seeded this case. */
  userPrompt: string;
  /** The answer this baseline/variant produced for the case. */
  responseText: string;
  /** Judge score in [0,1] for this case (undefined when no judge ran). */
  score?: number;
  /** Whether all assertions (incl. the judge threshold) passed. */
  passed: boolean;
  /** Per-case error (executor/judge failure), when any. */
  error?: string;
}

export type OptimizationRunStatus =
  | "pending"
  | "mining"
  | "generating"
  | "evaluating"
  | "promoting"
  | "done"
  | "error"
  | "skipped";

export interface OptimizationRun {
  id: string;
  flowId: string;
  targetNodeId: string;
  startedAt: string;
  finishedAt?: string;
  status: OptimizationRunStatus;
  /** Number of production snapshots used to build the eval dataset. */
  sampleCount: number;
  /** End-user ratings that shaped the dataset (when a feedback store is wired). */
  feedback?: { rejectedCases: number; confirmedCases: number; comments: number };
  /** Avg judge score of the current (baseline) flow before any changes. */
  baselineScore?: number;
  /** Per-case baseline eval detail — the reference every variant is compared against. */
  baselineCases?: OptimizerCaseResult[];
  /** The baseline flow's current system prompt for the target node (for a before/after diff). */
  baselineSystemPrompt?: string;
  variants: VariantEvalResult[];
  /** Label of the variant a human published through {@link FlowOptimizer.promote}. */
  promotedVariant?: string;
  /** Published version number after promotion. */
  promotedVersion?: number;
  /**
   * Label of the variant the run recommends: the winner that cleared the
   * improvement bar. Set with and without `autoPromote`; publishing it is
   * always a human decision.
   */
  recommendedVariant?: string;
  /** Label of the variant an `autoPromote` run proposed for a canary. */
  candidateVariant?: string;
  /** Stored, unpublished version the candidate was staged as. */
  candidateVersion?: number;
  /** True when the candidate passed the release gate and gets canary traffic. */
  canaryRegistered?: boolean;
  /** Id of the signed release receipt the canary entry references. */
  releaseReceiptId?: string;
  /** Why the candidate did not become a canary. */
  canaryGateReason?: string;
  /** Node ids the run was scoped to (partial / sub-graph optimization), if any. */
  scopeNodeIds?: string[];
  /** Analysis of the seed trace (when `analysisExecutionId` was provided). */
  analysis?: TraceAnalysis;
  /**
   * Winning field-search candidate (T6.2): label of the evaluated variant
   * whose single-field change beat the baseline by `minScoreImprovement`.
   */
  fieldSearchWinner?: string;
  /**
   * Winning field-search changes in `metadata.$include.patches` format
   * (`{ <nodeId>: <partial node> }`, T6.2). Paste-ready for the flow file:
   * the loader deep-merges each entry into the node of that id, so comments
   * and structure of the original file survive. Absent when no candidate
   * cleared the improvement bar.
   */
  fieldPatches?: Record<string, Record<string, unknown>>;
  /**
   * Attribution steering actually applied to this run (WS-26, T05): the
   * dominant failure class and the field keys it restricted the search to.
   * Absent when steering was off or found nothing to steer by.
   */
  attributionSteering?: { class: string; fieldKeys: string[]; executions: number };
  /** LLM's root-cause diagnosis of the failed baseline cases (T6.1, reflective runs). */
  reflectiveDiagnosis?: string;
  /** Per-case Pareto front over baseline + candidates (T6.1, reflective runs). */
  reflectivePareto?: ParetoFront;
  /** Label of the candidate on the most per-case Pareto fronts (T6.1, reflective runs). */
  reflectiveParetoWinner?: string;
  /**
   * Multi-objective Pareto front over baseline + all candidates (WS-26,
   * only when `objectives` includes cost/latency). The baseline participates
   * under the label `"baseline"` so "change nothing" always competes.
   */
  objectiveFront?: ParetoCandidate[];
  /**
   * Best trade-off on {@link objectiveFront} (WS-26). `"baseline"` means
   * no candidate beat doing nothing — nothing is promoted on that account.
   */
  objectiveWinner?: string;
  /** Objective vector of the baseline eval pass (WS-26). */
  baselineVector?: ObjectiveVector;
  /**
   * Run-result Pareto table (WS-26, T09): baseline + every evaluated
   * candidate with its objective vector and a `dominated` flag — the full
   * front view, not just the non-dominated set. Recorded together with
   * {@link objectiveFront} when `objectives` includes cost/latency.
   */
  paretoTable?: ParetoTableRow[];
  error?: string;
}

/** A staged candidate that is to be released to canary traffic. */
export interface CandidateReleaseRequest {
  flowId: string;
  /** Version the candidate was staged as (see `FlowStore.stageVersion`). */
  candidateVersion: number;
  /** The candidate in source form, exactly as stored. */
  definition: FlowDefinition;
  /** The live revision the candidate was derived from. */
  parent: FlowDefinition;
  /** The change as `metadata.$include.patches`, when it came from a field search. */
  patch?: Record<string, Record<string, unknown>>;
  optimizerRun: OptimizationRun;
}

export type CandidateReleaseOutcome =
  | { ok: true; receiptId: string }
  | { ok: false; reason: string };

/**
 * Takes a candidate through the release gate and registers it as a canary.
 * `ok: false` means it gets no traffic.
 */
export type CandidateRelease = (
  request: CandidateReleaseRequest,
) => Promise<CandidateReleaseOutcome>;

export interface FlowOptimizer {
  /**
   * Wires the release path of `autoPromote` runs. It is built later than the
   * optimizer (it needs the canary manager and the evidence key). Without it
   * such runs only report their winner.
   */
  setCandidateRelease(release: CandidateRelease): void;
  /**
   * Runs one full optimization cycle synchronously (awaits completion).
   * Returns the final run record. Used by the synchronous API path and tests.
   */
  run(config: OptimizerConfig): Promise<OptimizationRun>;
  /**
   * Starts an optimization cycle in the BACKGROUND and returns the initial run
   * record immediately (status "mining"). The loop executes detached; poll
   * {@link getRun} for progress and the final result. Used by the async API
   * path so a long run does not block the HTTP request.
   */
  start(config: OptimizerConfig): OptimizationRun;
  /**
   * Promotes a specific variant from a completed run to the flow store.
   * Returns the updated run record.
   */
  promote(
    runId: string,
    variantLabel: string,
    by?: string,
  ): Promise<OptimizationRun>;
  /** Returns the run record for a given run id (or undefined). */
  getRun(runId: string): OptimizationRun | undefined;
  /** Returns all runs for a flow, newest first. */
  listRuns(flowId: string): OptimizationRun[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function generateRunId(): string {
  return `opt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Finds the single LLM node in a flow, or the explicitly named one.
 * Returns undefined when the target is ambiguous or not found.
 */
function resolveTargetNode(
  flow: FlowDefinition,
  nodeId?: string,
): string | undefined {
  if (nodeId !== undefined) {
    return flow.nodes.some((n) => n.id === nodeId) ? nodeId : undefined;
  }
  const llmNodes = flow.nodes.filter((n) => n.type === "llm");
  return llmNodes.length === 1 ? llmNodes[0]?.id : undefined;
}

/** Extracts the last user message's text from an eval case (for display). */
function lastUserPrompt(messages: EvalCase["messages"]): string {
  for (const m of messages.toReversed()) {
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .map((b) => {
          const bb = b as { type?: string; text?: string };
          return bb.type === "text" ? (bb.text ?? "") : `[${bb.type}]`;
        })
        .join(" ")
        .trim();
    }
  }
  return "";
}

/**
 * Projects a runEval report's per-case results into the traceable
 * {@link OptimizerCaseResult} shape, resolving each case's user prompt from the
 * dataset (runEval's CaseResult does not carry the input messages).
 */
function toCaseResults(
  reportCases: CaseResult[],
  promptByCaseId: Map<string, string>,
): OptimizerCaseResult[] {
  return reportCases.map((c) => ({
    caseId: c.id.startsWith("auto-") ? c.id.slice("auto-".length) : c.id,
    userPrompt: promptByCaseId.get(c.id) ?? "",
    responseText: c.responseText,
    ...(c.score !== undefined ? { score: c.score } : {}),
    passed: c.passed,
    ...(caseError(c) !== undefined ? { error: caseError(c) } : {}),
  }));
}

/** The executor error, else the first judge failure (it leaves the case unscored). */
function caseError(c: CaseResult): string | undefined {
  return c.error ?? c.assertions.find((a) => a.detail?.startsWith("judge error") === true)?.detail;
}

/**
 * Per-case Pareto front over the baseline and all evaluated candidates
 * (T6.1, GEPA-style). For every case the best judge score observed across
 * all participants forms the front; every participant tying that best is on
 * the front for the case (the baseline under the label `"baseline"`). Cases
 * where no participant produced a score are omitted. The winner is the
 * candidate (never the baseline) appearing on the most fronts, ties broken
 * by avg score — informational, since promotion keeps its own gates.
 *
 * Pure; exported for tests.
 */
export function computeParetoFront(
  baselineCases: readonly OptimizerCaseResult[],
  variantResults: readonly VariantEvalResult[],
): { front: ParetoFront; byVariant: Map<string, string[]>; winner?: string } {
  const front: ParetoFront = {};
  const byVariant = new Map<string, string[]>();
  const frontCount = new Map<string, number>();

  const usableVariants = variantResults.filter(
    (v) => v.error === undefined,
  );
  for (const bc of baselineCases) {
    const scored: Array<{ label: string; score: number }> = [];
    if (bc.error === undefined && bc.score !== undefined) {
      scored.push({ label: "baseline", score: bc.score });
    }
    for (const v of usableVariants) {
      const vc = v.cases.find((c) => c.caseId === bc.caseId);
      if (vc !== undefined && vc.error === undefined && vc.score !== undefined) {
        scored.push({ label: v.label, score: vc.score });
      }
    }
    if (scored.length === 0) continue;
    const best = Math.max(...scored.map((s) => s.score));
    const members = scored.filter((s) => s.score === best).map((s) => s.label);
    front[bc.caseId] = members;
    for (const m of members) {
      if (m === "baseline") continue;
      const list = byVariant.get(m) ?? [];
      list.push(bc.caseId);
      byVariant.set(m, list);
      frontCount.set(m, (frontCount.get(m) ?? 0) + 1);
    }
  }

  const avgByLabel = new Map<string, number>(
    usableVariants.map((v) => [v.label, v.avgScore ?? 0]),
  );
  const winner = [...frontCount.entries()]
    .sort(
      (a, b) =>
        b[1] - a[1] || (avgByLabel.get(b[0]) ?? 0) - (avgByLabel.get(a[0]) ?? 0),
    )[0]?.[0];

  return { front, byVariant, ...(winner !== undefined ? { winner } : {}) };
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

class FlowOptimizerImpl implements FlowOptimizer {
  /** In-memory run registry (bounded to 100 entries per optimizer instance). */
  private readonly runs = new Map<string, OptimizationRun>();
  private candidateRelease: CandidateRelease | undefined;
  private readonly runOrder: string[] = [];
  private readonly MAX_RUNS = 100;

  constructor(
    private readonly replayStore: ReplayStore,
    private readonly flowStore: FlowStore,
    private readonly executor: FlowExecutor,
    private readonly judge: Judge,
    private readonly generatorModel: LanguageModel,
    private readonly logger?: Logger,
    /** Optional: model used to analyse a seed trace (defaults to the generator). */
    private readonly analyzerModel?: LanguageModel,
    /** Optional: source of debug traces for `analysisExecutionId` seeding. */
    private readonly debugTraceStore?: DebugTraceStore,
    /** Optional: flows loaded from FLOWS_DIR (source form), see {@link FlowOptimizerDeps.fileFlows}. */
    private readonly fileFlows?: (flowId: string) => FlowDefinition | undefined,
    /** Optional: makes a synthetic definition runnable, see {@link FlowOptimizerDeps.registerFlow}. */
    private readonly registerFlow?: (def: FlowDefinition) => () => void,
    /** Optional: end-user answer ratings, see {@link FlowOptimizerDeps.feedbackStore}. */
    private readonly feedbackStore?: ExecutionFeedbackStore,
    /** Optional: pairwise judge enabling `judgeMode: "pairwise"` (T2.3). */
    private readonly pairwiseJudge?: PairwiseJudge,
  ) {}

  /**
   * Makes a synthetic definition (a variant, a scoped sub-flow) runnable by the
   * executor for the eval; returns its cleanup. Without `registerFlow` it falls
   * back to a draft in the flow store, which only resolves where the executor
   * reads drafts.
   */
  private async registerForEval(def: FlowDefinition): Promise<() => Promise<void>> {
    if (this.registerFlow !== undefined) {
      const dispose = this.registerFlow(def);
      return async () => dispose();
    }
    try {
      await this.flowStore.saveDraft(def.id, def, "optimizer");
    } catch {
      // best-effort
    }
    return async () => {
      try {
        await this.flowStore.delete(def.id);
      } catch {
        // best-effort cleanup
      }
    };
  }

  /**
   * The flow's current definition: what is live (published online, else the
   * file). A draft only counts when nothing is live, because the baseline is
   * measured on the live flow and unpublished edits must not travel along
   * with a variant.
   */
  private async loadFlow(flowId: string): Promise<FlowDefinition | undefined> {
    const record = await this.flowStore.get(flowId);
    return record?.published ?? this.fileFlows?.(flowId) ?? record?.draft ?? undefined;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  setCandidateRelease(release: CandidateRelease): void {
    this.candidateRelease = release;
  }

  /** Creates + registers a fresh run record for a config. */
  private createRun(config: OptimizerConfig): OptimizationRun {
    const run: OptimizationRun = {
      id: generateRunId(),
      flowId: config.flowId,
      targetNodeId: "", // resolved during execution
      startedAt: new Date().toISOString(),
      status: "mining",
      sampleCount: 0,
      variants: [],
    };
    this.registerRun(run);
    return run;
  }

  async run(config: OptimizerConfig): Promise<OptimizationRun> {
    const run = this.createRun(config);
    return this.execute(run, config);
  }

  start(config: OptimizerConfig): OptimizationRun {
    const run = this.createRun(config);
    // Fire-and-forget: the loop mutates `run` in place (tracked in the registry)
    // so a poll of getRun(run.id) observes progress and the final result. A
    // thrown error is captured into the run record by execute()'s own catch.
    void this.execute(run, config).catch((err) => {
      this.logger?.warn("Optimizer: detached run failed unexpectedly", {
        runId: run.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return { ...run };
  }

  private async execute(
    run: OptimizationRun,
    config: OptimizerConfig,
  ): Promise<OptimizationRun> {
    try {
      // --- 1. Load the current flow definition ----------------------------
      const flowDef = await this.loadFlow(config.flowId);
      if (flowDef == null) {
        return this.finishRun(
          run,
          "skipped",
          `Flow "${config.flowId}" not found (neither online nor in FLOWS_DIR)`,
        );
      }

      // --- 2. Resolve evaluation scope (whole flow or a sub-section) -------
      // When scopeNodeIds is set, extract a runnable sub-flow and evaluate the
      // baseline + every variant against that slice instead of the whole flow.
      // The winning edit is still promoted onto the FULL flow (section 7).
      let evalBaseFlow: FlowDefinition = flowDef;
      const scopeNodeIds = config.scopeNodeIds;
      const scoped = scopeNodeIds !== undefined && scopeNodeIds.length > 0;
      if (scoped) {
        try {
          evalBaseFlow = extractSubFlow(flowDef, scopeNodeIds, {
            ...(config.knownToolIds !== undefined
              ? { knownToolIds: config.knownToolIds }
              : {}),
          });
        } catch (err) {
          return this.finishRun(
            run,
            "skipped",
            `Sub-flow extraction failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        run.scopeNodeIds = scopeNodeIds;
      }

      // --- 3. Resolve target node -----------------------------------------
      // Prompt-only variants need a single target LLM node. Structural variants
      // are self-describing (their edits name the nodes), so a target is
      // optional there — used only for the before/after systemPrompt diff.
      const targetNodeId = resolveTargetNode(evalBaseFlow, config.targetNodeId);
      if (
        targetNodeId === undefined &&
        config.allowStructural !== true &&
        config.fieldSearch !== true
      ) {
        return this.finishRun(
          run,
          "skipped",
          config.targetNodeId !== undefined
            ? `Node "${config.targetNodeId}" not found in ${scoped ? "scope of " : ""}flow "${config.flowId}"`
            : `Flow "${config.flowId}"${scoped ? " (scoped)" : ""} has ${evalBaseFlow.nodes.filter((n) => n.type === "llm").length} LLM nodes — specify targetNodeId`,
        );
      }
      run.targetNodeId = targetNodeId ?? "";

      // --- 3b. Mine production snapshots ----------------------------------
      this.logger?.info("Optimizer: mining production snapshots", {
        flowId: config.flowId,
        targetNode: targetNodeId,
      });
      const minSamples = config.minSamples ?? 5;
      const maxSamples = config.maxSamples ?? 20;
      const listed = await this.replayStore.list(maxSamples * 3, { flowId: config.flowId });
      // T14.12: metadata-only executions carry no prompt/response text, so they
      // cannot become eval cases. Skipping them here keeps the "sample too few"
      // hint honest instead of mining empty cases.
      const flowSnapshots = listed.filter((s) => !isMetadataOnlySnapshot(s));

      if (flowSnapshots.length < minSamples) {
        // Studio "Canvas" runs execute an unsaved draft under a throwaway id
        // (`<flowId>@studio-<nonce>`) and are deliberately not mined here.
        return this.finishRun(
          run,
          "skipped",
          `Only ${flowSnapshots.length} snapshots available for flow "${config.flowId}" (need ≥ ${minSamples}). ` +
            `Studio test runs on the Canvas target don't count — run the flow on the Live target or via the API.`,
        );
      }

      // End-user ratings of the mined executions (best-effort: a failing
      // feedback lookup degrades to the unrated dataset, never fails the run).
      let feedback: Map<string, ExecutionFeedback[]> | undefined;
      if (this.feedbackStore !== undefined && config.useFeedback !== false) {
        try {
          feedback = await this.feedbackStore.forExecutions(flowSnapshots.map((s) => s.executionId));
        } catch (err) {
          this.logger?.warn("Optimizer: feedback lookup failed — continuing unrated", {
            flowId: config.flowId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Build eval dataset from production snapshots.
      const dataset = buildAutoEvalDataset(flowSnapshots, {
        maxCases: maxSamples,
        keyPhrases: 0,
        judgeCriteria:
          "Does the assistant's answer correctly and completely address the user's question? Is it factually grounded in the conversation context?",
        judgeThreshold: 0.7,
        dedupe: true,
        ...(feedback !== undefined ? { feedback } : {}),
        ...(feedback !== undefined && config.feedbackOnly === true ? { ratedOnly: true } : {}),
      });
      const goal = composeOptimizationGoal(config.optimizationGoal, dataset.cases, feedback);
      if (feedback !== undefined) {
        const rated = dataset.cases.map((c) => c.metadata?.userRating);
        run.feedback = {
          rejectedCases: rated.filter((r) => r === "down").length,
          confirmedCases: rated.filter((r) => r === "up").length,
          comments: dataset.cases.reduce(
            (n, c) => n + (Array.isArray(c.metadata?.userComments) ? (c.metadata.userComments as unknown[]).length : 0),
            0,
          ),
        };
      }

      if (dataset.cases.length < minSamples) {
        return this.finishRun(
          run,
          "skipped",
          `Only ${dataset.cases.length} usable eval cases available for flow "${config.flowId}" after filtering and de-duplication (need ≥ ${minSamples})`,
        );
      }

      run.sampleCount = dataset.cases.length;
      // Build a caseId → user-prompt map so per-case results are traceable
      // back to the real production input that seeded them.
      const promptByCaseId = new Map<string, string>();
      for (const c of dataset.cases) {
        promptByCaseId.set(c.id, lastUserPrompt(c.messages));
      }
      // Capture the baseline's current system prompt for a before/after diff.
      run.baselineSystemPrompt =
        targetNodeId !== undefined
          ? (evalBaseFlow.nodes.find((n) => n.id === targetNodeId)
              ?.systemPrompt ?? "")
          : "";
      this.logger?.info("Optimizer: eval dataset built", {
        cases: dataset.cases.length,
        flowId: config.flowId,
        scoped,
      });

      // --- Self-grading guard (Req: autopilot governance) -----------------
      // An LLM judge grading its own model's rewritten output is a textbook
      // self-preferencing bias risk. Refuse auto-promotion rather than allow
      // a flow to silently drift toward "whatever this specific model
      // prefers" instead of genuinely better quality. Manual promotion via
      // `promote()` remains available — a human reviewer provides the
      // missing independent check.
      if (
        config.autoPromote === true &&
        config.judgeModelId !== undefined &&
        targetNodeId !== undefined
      ) {
        const targetNode = evalBaseFlow.nodes.find(
          (n) => n.id === targetNodeId,
        );
        const candidateModel = targetNode?.llm;
        if (
          candidateModel !== undefined &&
          candidateModel.provider === config.judgeModelId.provider &&
          candidateModel.model === config.judgeModelId.model
        ) {
          return this.finishRun(
            run,
            "skipped",
            `Refusing auto-promotion: the judge model (${config.judgeModelId.provider}/${config.judgeModelId.model}) ` +
              `is the same model being optimized. Configure a distinct OPTIMIZER_JUDGE_MODEL, or use promote() ` +
              `for a manually-reviewed promotion.`,
          );
        }
      }

      // --- 3c. Optional: analyse a seed trace to steer generation ---------
      let analysisContext: string | undefined;
      if (
        config.analysisExecutionId !== undefined &&
        this.debugTraceStore !== undefined
      ) {
        const trace = this.debugTraceStore.getTrace(config.analysisExecutionId);
        if (trace === undefined) {
          this.logger?.warn(
            "Optimizer: analysisExecutionId not found — proceeding without trace analysis",
            { executionId: config.analysisExecutionId },
          );
        } else {
          try {
            const analysis = await analyzeTrace(
              trace,
              this.analyzerModel ?? this.generatorModel,
              {
                ...(config.scopeNodeIds !== undefined
                  ? { scopeNodeIds: config.scopeNodeIds }
                  : {}),
                ...(goal !== undefined
                  ? { goal }
                  : {}),
              },
            );
            run.analysis = analysis;
            analysisContext = renderAnalysisContext(analysis);
            this.logger?.info("Optimizer: seed trace analysed", {
              executionId: config.analysisExecutionId,
              suggestions: analysis.suggestions.length,
            });
          } catch (err) {
            this.logger?.warn("Optimizer: trace analysis failed — continuing", {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      // Register the sub-flow so its (and its variants') synthetic id resolves
      // in the executor. Cleaned up after evaluation.
      const disposeScoped = scoped ? await this.registerForEval(evalBaseFlow) : undefined;

      // Multi-objective selection (WS-26, ADR-0012 amendment): with the
      // default `["quality"]` nothing below runs and the run record stays
      // byte-identical to the classic behaviour.
      const objectives = config.objectives ?? ["quality"];
      const multiObjective =
        objectives.includes("cost") || objectives.includes("latency");

      // --- 4. Evaluate baseline -------------------------------------------
      run.status = "evaluating";
      this.logger?.info("Optimizer: evaluating baseline");
      // When scoped, drive the sub-flow explicitly; otherwise honour each
      // case's own flow id via the injected executor (unchanged behaviour).
      const baselineExecutor: FlowExecutor = scoped
        ? (_f, messages, metadata) =>
            this.executor(evalBaseFlow.id, messages, metadata)
        : this.executor;
      const baselineReport = await runEval(dataset, baselineExecutor, {
        judge: this.judge,
        concurrency: config.evalConcurrency ?? 2,
      });
      run.baselineScore = baselineReport.avgScore;
      run.baselineCases = toCaseResults(baselineReport.cases, promptByCaseId);
      if (multiObjective) {
        run.baselineVector = buildObjectiveVector(
          baselineReport.avgScore ?? 0,
          baselineReport.cases.map((r) => r.cost),
          baselineReport.cases.map((r) => r.latencyMs),
        );
      }
      // Without a single baseline score there is nothing to compare variants to
      // (typically the judge is failing) — say why instead of reporting "done".
      if (baselineReport.avgScore === undefined) {
        await disposeScoped?.();
        const reason = run.baselineCases.find((c) => c.error !== undefined)?.error ?? "no case was scored";
        return this.finishRun(run, "error", `Baseline could not be scored: ${reason}`);
      }
      this.logger?.info("Optimizer: baseline evaluated", {
        avgScore: baselineReport.avgScore,
        passRate: baselineReport.passRate,
      });

      // --- 4b. Reflective: collect failed baseline cases (T6.1) -----------
      // GEPA-style: the reflection reads what actually failed, grounded in
      // the case's debug trace when one is still available. `caseId` is the
      // source execution id, so the trace lookup is direct. Only ever runs
      // for `strategy: "reflective"` — the default path is untouched.
      const reflective = config.strategy === "reflective";
      let reflectiveFailedCases: ReflectiveFailedCase[] = [];
      if (reflective) {
        reflectiveFailedCases = (run.baselineCases ?? [])
          .filter((c) => !c.passed)
          .map((c) => {
            const trace = this.debugTraceStore?.getTrace(c.caseId);
            const digest =
              trace !== undefined ? summarizeTrace(trace) : undefined;
            return {
              userPrompt: c.userPrompt,
              responseText: c.responseText,
              ...(c.error !== undefined ? { error: c.error } : {}),
              ...(digest !== undefined && digest.trim().length > 0
                ? { traceDigest: digest }
                : {}),
            };
          });
        this.logger?.info("Optimizer: reflective pass prepared", {
          failedCases: reflectiveFailedCases.length,
          withTrace: reflectiveFailedCases.filter(
            (c) => c.traceDigest !== undefined,
          ).length,
        });
      }

      // --- 5. Generate variants (prompt-only or structural) ---------------
      run.status = "generating";
      const requestedCount = config.variantCount ?? 3;
      // Explicit, ready-made edits (e.g. auto-applicable analysis suggestions)
      // become variants directly — no LLM generation needed. Built first so a
      // `variantCount: 0` run evaluates ONLY the seeded suggestion(s).
      const seedVariants = this.buildSeedVariants(
        evalBaseFlow,
        config.seedEdits ?? [],
        targetNodeId,
        config.knownToolIds,
      );
      this.logger?.info("Optimizer: generating variants", {
        count: requestedCount,
        seeds: seedVariants.length,
        mode: config.allowStructural === true ? "structural" : "prompt",
      });
      // Field search (T6.2): deterministic grid over whitelisted node fields
      // instead of LLM generation. Candidates are single-field structural
      // edits scored on the same bench; the winner is also recorded as a
      // `metadata.$include.patches` patch on the run (section 6c).
      const fieldSearch = config.fieldSearch === true;
      // Compound candidates (WS-26, T04): singles are evaluated first; the
      // best improving winner per node then feeds a greedy multi-node ladder
      // evaluated with whatever is left of the SAME total budget.
      const compoundOn = fieldSearch && config.compound !== undefined;
      const totalFieldBudget = Math.max(
        1,
        Math.min(24, config.fieldSearchMaxCandidates ?? 8),
      );
      const singleFieldBudget = compoundOn
        ? Math.min(totalFieldBudget, Math.max(2, totalFieldBudget - 2))
        : totalFieldBudget;
      /** Field-search candidate label → node it tunes (for compound planning). */
      const fieldNodeByLabel = new Map<string, string>();
      // Attribution steering (WS-26, T05): the flow's dominant failure class
      // (WS-25 module, computed in-process over the debug trace window — not
      // over HTTP) narrows the grid to the fields that class addresses
      // (`CLASS_OPTIMIZABLE_FIELDS`, WS25-T10). Fail open: no store, no
      // attributed failures, or a class that is not a knob problem all keep
      // the unrestricted search — "without attribution, behave as before".
      let steeringFieldKeys: readonly string[] | undefined;
      if (fieldSearch && config.targetFromAttribution === true) {
        if (this.debugTraceStore === undefined) {
          this.logger?.warn(
            "Optimizer: targetFromAttribution requested but no debug trace store wired — field search stays unrestricted",
            { flowId: config.flowId },
          );
        } else {
          try {
            const steering = await attributionSteering(
              config.flowId,
              this.debugTraceStore,
              this.feedbackStore,
            );
            if (steering === undefined) {
              this.logger?.info(
                "Optimizer: attribution found no failure candidates — field search stays unrestricted",
                { flowId: config.flowId },
              );
            } else if (steering.fieldKeys.length === 0) {
              this.logger?.info(
                "Optimizer: dominant failure class is not a knob problem — field search stays unrestricted",
                { flowId: config.flowId, class: steering.class },
              );
            } else {
              steeringFieldKeys = steering.fieldKeys;
              run.attributionSteering = {
                class: steering.class,
                fieldKeys: [...steering.fieldKeys],
                executions: steering.executions,
              };
              this.logger?.info("Optimizer: field search steered by attribution", {
                flowId: config.flowId,
                class: steering.class,
                fieldKeys: [...steering.fieldKeys],
              });
            }
          } catch (err) {
            this.logger?.warn(
              "Optimizer: attribution steering failed — field search stays unrestricted",
              {
                flowId: config.flowId,
                error: err instanceof Error ? err.message : String(err),
              },
            );
          }
        }
      }
      let variants: GeneratedVariant[] = [];
      try {
        if (requestedCount <= 0) {
          // Seed-only run (or a no-op) — skip generation entirely.
          variants = [];
        } else if (fieldSearch) {
          const candidates = planFieldCandidates(evalBaseFlow, {
            maxCandidates: singleFieldBudget,
            ...(steeringFieldKeys !== undefined ? { fieldKeys: steeringFieldKeys } : {}),
          });
          if (candidates.length === 0) {
            return this.finishRun(
              run,
              "skipped",
              steeringFieldKeys !== undefined
                ? `Field search steered by attribution (class "${run.attributionSteering?.class ?? "?"}") ` +
                  `found nothing to tune: no node of this flow sets one of the mapped fields ` +
                  `(${[...steeringFieldKeys].join(", ")}). Unset fields run on the deployment ` +
                  `default and are not optimized.`
                : "Field search found nothing to tune: no node of this flow sets a whitelisted field " +
                  "(maxToolSteps, toolResultBudget.*, toolLoopGuard.churn*, " +
                  "historyCompression.thresholdRatio, retrieval topK). " +
                  "Fields that are unset run on the deployment default and are not optimized.",
            );
          }
          for (const candidate of candidates) {
            const definition = applyStructuralVariant(
              evalBaseFlow,
              candidate.edit,
              candidate.label,
            );
            const report = validateFlow(definition, config.knownToolIds);
            if (!report.valid) {
              this.logger?.warn("Optimizer: dropping field candidate that fails validation", {
                label: candidate.label,
              });
              continue;
            }
            fieldNodeByLabel.set(candidate.label, candidate.nodeId);
            variants.push(
              this.toGeneratedFromStructural(
                {
                  label: candidate.label,
                  definition,
                  edit: candidate.edit,
                  summary: candidate.summary,
                },
                targetNodeId,
              ),
            );
          }
          if (variants.length === 0) {
            return this.finishRun(
              run,
              "error",
              "Field search: every candidate failed flow validation",
            );
          }
          this.logger?.info("Optimizer: field-search candidates planned", {
            candidates: candidates.length,
            evaluated: variants.length,
          });
        } else if (
          reflective &&
          config.allowStructural !== true &&
          targetNodeId !== undefined
        ) {
          // Reflective (GEPA-style) prompt candidates: diagnose the failed
          // cases first, then propose prompts targeting the diagnosis. A
          // failed reflection degrades to the default generator instead of
          // failing the run — the operator still gets candidates to review.
          let reflectiveOk = false;
          try {
            const result = await generateReflectiveVariants(
              evalBaseFlow,
              targetNodeId,
              this.generatorModel,
              {
                count: requestedCount,
                ...(goal !== undefined ? { optimizationGoal: goal } : {}),
                ...(config.suggestTemperature !== undefined
                  ? { suggestTemperature: config.suggestTemperature }
                  : {}),
                failedCases: reflectiveFailedCases,
              },
            );
            run.reflectiveDiagnosis = result.diagnosis;
            this.logger?.info("Optimizer: reflective candidates generated", {
              candidates: result.variants.length,
            });
            variants = result.variants.map((v) => ({
              label: v.label,
              definition: v.definition,
              systemPrompt: v.systemPrompt,
              ...(v.temperature !== undefined
                ? { temperature: v.temperature }
                : {}),
            }));
            reflectiveOk = true;
          } catch (err) {
            this.logger?.warn(
              "Optimizer: reflective generation failed — falling back to default generation",
              { error: err instanceof Error ? err.message : String(err) },
            );
          }
          if (!reflectiveOk) {
            const prompt = await generatePromptVariants(
              evalBaseFlow,
              targetNodeId,
              this.generatorModel,
              {
                count: requestedCount,
                ...(goal !== undefined ? { optimizationGoal: goal } : {}),
                ...(config.suggestTemperature !== undefined
                  ? { suggestTemperature: config.suggestTemperature }
                  : {}),
              },
            );
            variants = prompt.map((v) => ({
              label: v.label,
              definition: v.definition,
              systemPrompt: v.systemPrompt,
              ...(v.temperature !== undefined
                ? { temperature: v.temperature }
                : {}),
            }));
          }
        } else if (config.allowStructural === true) {
          const structural = await generateStructuralVariants(
            evalBaseFlow,
            this.generatorModel,
            {
              count: requestedCount,
              ...(goal !== undefined
                ? { optimizationGoal: goal }
                : {}),
              ...(analysisContext !== undefined ? { analysisContext } : {}),
              ...(config.modelCandidates !== undefined
                ? { modelCandidates: config.modelCandidates }
                : {}),
              allowEdgeEdits: config.allowEdgeEdits === true,
              ...(config.knownToolIds !== undefined
                ? { knownToolIds: config.knownToolIds }
                : {}),
            },
          );
          variants = structural.map((v) =>
            this.toGeneratedFromStructural(v, targetNodeId),
          );
        } else {
          if (targetNodeId === undefined) {
            // Unreachable: the guard above (section 3) already required a
            // defined targetNodeId whenever `allowStructural !== true`, and
            // we're in that branch here (the `else` of `allowStructural`).
            throw new Error(
              "Agent optimizer: target node missing for prompt-only variant generation.",
            );
          }
          const variantOptions: GenerateVariantsOptions = {
            count: requestedCount,
            ...(goal !== undefined
              ? { optimizationGoal: goal }
              : {}),
            ...(config.suggestTemperature !== undefined
              ? { suggestTemperature: config.suggestTemperature }
              : {}),
          };
          const prompt = await generatePromptVariants(
            evalBaseFlow,
            targetNodeId,
            this.generatorModel,
            variantOptions,
          );
          variants = prompt.map((v) => ({
            label: v.label,
            definition: v.definition,
            systemPrompt: v.systemPrompt,
            ...(v.temperature !== undefined ? { temperature: v.temperature } : {}),
          }));
        }
      } catch (err) {
        return this.finishRun(
          run,
          "error",
          `Variant generation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Seeded suggestion variants are evaluated first (highest operator intent).
      if (seedVariants.length > 0) {
        variants = [...seedVariants, ...variants];
      }
      this.logger?.info("Optimizer: variants generated", {
        count: variants.length,
        seeded: seedVariants.length,
      });

      // --- 6. Evaluate each variant ---------------------------------------
      run.status = "evaluating";
      const variantResults: VariantEvalResult[] = [];
      // Expose the array on the run NOW so a poll observes variants appear
      // one-by-one as they finish (live progress), not all-at-once at the end.
      run.variants = variantResults;

      for (const variant of variants) {
        this.logger?.info("Optimizer: evaluating variant", {
          label: variant.label,
        });

        // Create a variant-specific executor that runs the modified definition.
        const variantExecutor: FlowExecutor = (_, messages, metadata) =>
          this.executor(variant.definition.id, messages, metadata);

        // Register the variant definition temporarily so the executor can find it.
        const disposeVariant = await this.registerForEval(variant.definition);

        let evalResult: VariantEvalResult;
        try {
          const report = await runEval(dataset, variantExecutor, {
            judge: this.judge,
            concurrency: config.evalConcurrency ?? 2,
          });
          evalResult = {
            label: variant.label,
            systemPrompt: variant.systemPrompt ?? "",
            avgScore: report.avgScore,
            passRate: report.passRate,
            avgLatencyMs: report.avgLatencyMs,
            totalCost: report.totalCost,
            cases: toCaseResults(report.cases, promptByCaseId),
            ...(multiObjective
              ? {
                  vector: buildObjectiveVector(
                    report.avgScore ?? 0,
                    report.cases.map((r) => r.cost),
                    report.cases.map((r) => r.latencyMs),
                  ),
                }
              : {}),
            ...(variant.temperature !== undefined
              ? { temperature: variant.temperature }
              : {}),
            ...(variant.edit !== undefined ? { edit: variant.edit } : {}),
            ...(variant.summary !== undefined
              ? { summary: variant.summary }
              : {}),
          };
        } catch (err) {
          evalResult = {
            label: variant.label,
            systemPrompt: variant.systemPrompt ?? "",
            avgScore: undefined,
            passRate: 0,
            avgLatencyMs: 0,
            totalCost: 0,
            error: err instanceof Error ? err.message : String(err),
            cases: [],
            ...(variant.edit !== undefined ? { edit: variant.edit } : {}),
            ...(variant.summary !== undefined
              ? { summary: variant.summary }
              : {}),
          };
        }
        variantResults.push(evalResult);

        this.logger?.info("Optimizer: variant evaluated", {
          label: variant.label,
          avgScore: evalResult.avgScore,
          passRate: evalResult.passRate,
        });

        await disposeVariant();
      }

      // --- 6a'. Compound candidates (WS-26, T04, ADR-0012 amendment) -------
      // Greedy: take the measured single-field winners (best improving one
      // per node), combine the strongest nodes into multi-node candidates,
      // and evaluate them on the SAME dataset with whatever is left of the
      // total field-search budget. Inputs are whitelist edits by
      // construction, so compounds stay inside the whitelist. The winner
      // flows through section 6c unchanged — its patch then spans nodes.
      if (compoundOn) {
        const remaining = totalFieldBudget - variantResults.length;
        if (remaining > 0) {
          const baselineScore = run.baselineScore ?? 0;
          const winners: SingleFieldWinner[] = variantResults.flatMap((v) => {
            const nodeId = fieldNodeByLabel.get(v.label);
            if (
              nodeId === undefined ||
              v.edit === undefined ||
              v.avgScore === undefined
            )
              return [];
            return [
              {
                nodeId,
                label: v.label,
                improvement: v.avgScore - baselineScore,
                edit: v.edit,
                summary: v.summary ?? v.label,
              },
            ];
          });
          const compounds = planCompoundCandidates(winners, {
            maxFields: config.compound?.maxFields,
            maxCandidates: remaining,
          });
          this.logger?.info("Optimizer: compound candidates planned", {
            winners: winners.length,
            compounds: compounds.length,
            remainingBudget: remaining,
          });
          for (const candidate of compounds) {
            const definition = applyStructuralVariant(
              evalBaseFlow,
              candidate.edit,
              candidate.label,
            );
            const report = validateFlow(definition, config.knownToolIds);
            if (!report.valid) {
              this.logger?.warn(
                "Optimizer: dropping compound candidate that fails validation",
                { label: candidate.label },
              );
              continue;
            }
            const gen = this.toGeneratedFromStructural(
              {
                label: candidate.label,
                definition,
                edit: candidate.edit,
                summary: candidate.summary,
              },
              targetNodeId,
            );
            const disposeCompound = await this.registerForEval(definition);
            let evalResult: VariantEvalResult;
            try {
              const evalReport = await runEval(dataset, (_f, messages, metadata) =>
                this.executor(definition.id, messages, metadata),
                { judge: this.judge, concurrency: config.evalConcurrency ?? 2 },
              );
              evalResult = {
                label: gen.label,
                systemPrompt: gen.systemPrompt ?? "",
                avgScore: evalReport.avgScore,
                passRate: evalReport.passRate,
                avgLatencyMs: evalReport.avgLatencyMs,
                totalCost: evalReport.totalCost,
                cases: toCaseResults(evalReport.cases, promptByCaseId),
                ...(multiObjective
                  ? {
                      vector: buildObjectiveVector(
                        evalReport.avgScore ?? 0,
                        evalReport.cases.map((r) => r.cost),
                        evalReport.cases.map((r) => r.latencyMs),
                      ),
                    }
                  : {}),
                edit: gen.edit,
                summary: gen.summary,
              };
            } catch (err) {
              evalResult = {
                label: gen.label,
                systemPrompt: gen.systemPrompt ?? "",
                avgScore: undefined,
                passRate: 0,
                avgLatencyMs: 0,
                totalCost: 0,
                error: err instanceof Error ? err.message : String(err),
                cases: [],
                edit: gen.edit,
                summary: gen.summary,
              };
            }
            variantResults.push(evalResult);
            this.logger?.info("Optimizer: compound candidate evaluated", {
              label: candidate.label,
              avgScore: evalResult.avgScore,
            });
            await disposeCompound();
          }
        } else {
          this.logger?.info(
            "Optimizer: compound candidates skipped — field-search budget exhausted by singles",
            { totalFieldBudget },
          );
        }
      }

      await disposeScoped?.();

      // Every variant failed to run (or to be judged): report that as an
      // error rather than a "done" run with nothing to compare.
      if (variantResults.length > 0 && variantResults.every((v) => v.avgScore === undefined)) {
        const reason =
          variantResults.flatMap((v) => v.cases).find((c) => c.error !== undefined)?.error ??
          variantResults.find((v) => v.error !== undefined)?.error ??
          "no case was scored";
        return this.finishRun(run, "error", `No variant could be evaluated: ${reason}`);
      }

      // --- 6a. Per-case Pareto front (T6.1, reflective runs) --------------
      // No single candidate dominates everywhere: for every case the best
      // score observed across baseline + candidates forms the front, and
      // every participant tying it is on the front for that case. Recorded
      // on the run for traceability; the front-count winner is informational
      // — promotion still follows the score/pairwise gates below unchanged.
      if (reflective) {
        const pareto = computeParetoFront(
          run.baselineCases ?? [],
          variantResults,
        );
        run.reflectivePareto = pareto.front;
        run.reflectiveParetoWinner = pareto.winner;
        for (const v of variantResults) {
          const cases = pareto.byVariant.get(v.label);
          if (cases !== undefined && cases.length > 0) v.paretoCases = cases;
        }
        this.logger?.info("Optimizer: per-case Pareto front computed", {
          cases: Object.keys(pareto.front).length,
          winner: pareto.winner,
        });
      }

      // --- 6b. Pairwise head-to-head pass vs the baseline (T2.3, opt-in) ---
      if (config.judgeMode === "pairwise") {
        if (this.pairwiseJudge === undefined) {
          return this.finishRun(
            run,
            "skipped",
            'judgeMode "pairwise" requires a pairwise judge — none is wired. '+
              "Configure OPTIMIZER_JUDGE_MODEL (or CANARY_JUDGE_MODEL) so the engine can build one.",
          );
        }
        run.status = "evaluating";
        const pairwiseCriteria =
          "Does the assistant's answer correctly and completely address the user's question? " +
          "Is it factually grounded in the conversation context?";
        const baselineByCaseId = new Map(
          (run.baselineCases ?? []).map((c) => [c.caseId, c] as const),
        );
        const messagesByCaseId = new Map<string, EvalCase["messages"]>();
        for (const c of dataset.cases) {
          const key = c.id.startsWith("auto-") ? c.id.slice("auto-".length) : c.id;
          messagesByCaseId.set(key, c.messages);
        }
        for (const variant of variantResults) {
          if (variant.error !== undefined) continue;
          let wins = 0;
          let losses = 0;
          let ties = 0;
          for (const vc of variant.cases) {
            const bc = baselineByCaseId.get(vc.caseId);
            if (bc === undefined || vc.error !== undefined || bc.error !== undefined) continue;
            try {
              const verdict = await this.pairwiseJudge({
                criteria: pairwiseCriteria,
                messages: messagesByCaseId.get(vc.caseId) ?? [],
                responseA: bc.responseText,
                responseB: vc.responseText,
              });
              if (verdict.winner === "b") wins++;
              else if (verdict.winner === "a") losses++;
              else ties++;
            } catch (err) {
              // A failed comparison is neither a win nor a loss — skip the case.
              this.logger?.warn("Optimizer: pairwise comparison failed for a case",
                {
                  label: variant.label,
                  caseId: vc.caseId,
                  error: err instanceof Error ? err.message : String(err),
                },
              );
            }
          }
          const compared = wins + losses + ties;
          if (compared > 0) {
            variant.pairwise = { wins, losses, ties };
            variant.pairwiseWinRate = wins / compared;
          }
        }
        this.logger?.info("Optimizer: pairwise pass complete", {
          judged: variantResults.filter((v) => v.pairwise !== undefined).length,
        });
      }

      // --- 6c. Field-search winner + $include.patches output (T6.2) -------
      // The best single-field change that clears the improvement bar over the
      // baseline is recorded as a paste-ready `metadata.$include.patches`
      // value: applying it to the flow file keeps comments and structure.
      // Promotion itself is unchanged — section 7 (autoPromote) or a manual
      // promote() still follow the same gates.
      if (fieldSearch) {
        const minImprovement = config.minScoreImprovement ?? 0.05;
        const baseline = run.baselineScore ?? 0;
        const winner = variantResults
          .filter(
            (v) =>
              v.error === undefined &&
              v.avgScore !== undefined &&
              v.edit !== undefined &&
              v.avgScore - baseline >= minImprovement,
          )
          .sort((a, b) => (b.avgScore ?? 0) - (a.avgScore ?? 0))[0];
        if (winner !== undefined && winner.edit !== undefined) {
          run.fieldSearchWinner = winner.label;
          run.fieldPatches = includePatchFromEdits([winner.edit]);
          this.logger?.info("Optimizer: field-search winner recorded", {
            label: winner.label,
            improvement: (winner.avgScore ?? 0) - baseline,
          });
        } else {
          this.logger?.info(
            "Optimizer: no field-search candidate cleared the improvement threshold",
            { threshold: minImprovement, baselineScore: baseline },
          );
        }
      }

      // --- 6d. Multi-objective Pareto front (WS-26, ADR-0012 amendment) ---
      // Only when the run opts into cost/latency objectives: record the
      // front over baseline + all evaluated candidates and pick the best
      // trade-off. With the default `objectives: ["quality"]` nothing here runs
      // and the classic selection in section 7 is untouched.
      if (multiObjective && run.baselineVector !== undefined) {
        const candidates: ParetoCandidate[] = variantResults.flatMap((v) =>
          v.error === undefined && v.avgScore !== undefined && v.vector !== undefined
            ? [{ label: v.label, vector: v.vector }]
            : [],
        );
        const selection = selectByObjectives(
          "baseline",
          run.baselineVector,
          candidates,
          {
            objectives,
            qualityTolerance: config.qualityTolerance ?? 0,
            minImprovement: config.minScoreImprovement ?? 0.05,
          },
        );
        run.objectiveFront = selection.front;
        run.objectiveWinner = selection.winner;
        // Full result table (T09): every evaluated candidate plus the
        // baseline with its vector and a dominated flag — the front is the
        // rows with dominated=false. Candidates the tolerance filter dropped
        // still appear, so the table explains why they lost.
        run.paretoTable = paretoTable(
          "baseline",
          run.baselineVector,
          candidates,
          objectives,
        );
        this.logger?.info("Optimizer: multi-objective Pareto selection", {
          front: selection.front.map((f) => f.label),
          winner: selection.winner,
          rejectedByTolerance: selection.rejectedByTolerance.map((r) => r.label),
        });
      }

      // --- 7. Recommend the winner; release it to a canary if configured ---
      {
        const minImprovement = config.minScoreImprovement ?? 0.05;
        const baseline = run.baselineScore ?? 0;
        const pairwiseMode = config.judgeMode === "pairwise";

        // Multi-objective runs (WS-26) take the winner of the recorded front:
        // the quality tolerance and the improvement bar were applied there,
        // and `"baseline"` winning means "change nothing". In pairwise mode
        // the candidate must also not lose more comparisons than it wins;
        // ties are fine, a cheaper candidate is expected to answer alike.
        // Classic runs keep the scalar selection below.
        const winner = multiObjective
          ? run.objectiveWinner !== undefined &&
            run.objectiveWinner !== "baseline"
            ? variantResults.find(
                (v) =>
                  v.label === run.objectiveWinner &&
                  v.error === undefined &&
                  (!pairwiseMode ||
                    (v.pairwise !== undefined && v.pairwise.wins >= v.pairwise.losses)),
              )
            : undefined
          : variantResults
          .filter(
            (v) =>
              v.error === undefined &&
              v.avgScore !== undefined &&
              v.avgScore - baseline >= minImprovement &&
              (!pairwiseMode || (v.pairwiseWinRate !== undefined && v.pairwiseWinRate > 0.5)),
          )
          .sort((a, b) =>
            pairwiseMode
              ? (b.pairwiseWinRate ?? 0) - (a.pairwiseWinRate ?? 0) ||
                (b.avgScore ?? 0) - (a.avgScore ?? 0)
              : (b.avgScore ?? 0) - (a.avgScore ?? 0),
          )[0];

        if (winner !== undefined) {
          run.recommendedVariant = winner.label;
          if (config.autoPromote === true) {
            run.status = "promoting";
            await this.releaseCandidate(run, flowDef, winner, fieldSearch);
          }
          alertOptimizerRecommendation(run, winner);
        } else {
          this.logger?.info(
            "Optimizer: no variant cleared the improvement threshold",
            {
              threshold: minImprovement,
              baselineScore: baseline,
              bestVariantScore:
                variantResults.length > 0
                  ? Math.max(...variantResults.map((v) => v.avgScore ?? 0))
                  : undefined,
            },
          );
        }
      }

      return this.finishRun(run, "done");
    } catch (err) {
      return this.finishRun(
        run,
        "error",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async promote(
    runId: string,
    variantLabel: string,
    by?: string,
  ): Promise<OptimizationRun> {
    const run = this.runs.get(runId);
    if (run === undefined)
      throw new Error(`Optimization run "${runId}" not found`);
    if (run.status !== "done") {
      throw new Error(`Run "${runId}" is not complete (status: ${run.status})`);
    }

    const variantResult = run.variants.find((v) => v.label === variantLabel);
    if (variantResult === undefined) {
      throw new Error(`Variant "${variantLabel}" not found in run "${runId}"`);
    }

    const flowDef = await this.loadFlow(run.flowId);
    if (flowDef == null) throw new Error(`Flow "${run.flowId}" not found`);

    // Reconstruct the variant definition — a structural edit when the variant
    // carries one, else the classic system-prompt (+temperature) rewrite.
    const variantDef = this.buildPromotedDefinition(
      flowDef,
      run.targetNodeId,
      variantResult,
    );
    // Publish under the original flow id.
    const publishDef: FlowDefinition = { ...variantDef, id: run.flowId };

    await this.flowStore.saveDraft(run.flowId, publishDef, by ?? "optimizer");
    const published = await this.flowStore.publish(
      run.flowId,
      by ?? "optimizer",
    );

    run.promotedVariant = variantLabel;
    run.promotedVersion = published.version;
    this.logger?.info("Optimizer: variant manually promoted", {
      runId,
      label: variantLabel,
      version: published.version,
    });
    return { ...run };
  }

  getRun(runId: string): OptimizationRun | undefined {
    const run = this.runs.get(runId);
    return run ? { ...run } : undefined;
  }

  listRuns(flowId: string): OptimizationRun[] {
    return [...this.runOrder]
      .reverse()
      .map((id) => this.runs.get(id))
      .filter(
        (r): r is OptimizationRun => r !== undefined && r.flowId === flowId,
      )
      .map((r) => ({ ...r }));
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  /**
   * Stages the winner as an unpublished version and asks the candidate release
   * to put it on canary traffic. Every way this can fail leaves the live flow
   * untouched and records the reason on the run.
   */
  private async releaseCandidate(
    run: OptimizationRun,
    liveFlow: FlowDefinition,
    winner: VariantEvalResult,
    fieldSearch: boolean,
  ): Promise<void> {
    run.candidateVariant = winner.label;
    let outcome: CandidateReleaseOutcome;
    if (this.candidateRelease === undefined) {
      outcome = { ok: false, reason: "no candidate release is wired in this runtime" };
    } else {
      try {
        const definition: FlowDefinition = {
          ...this.buildPromotedDefinition(liveFlow, run.targetNodeId, winner),
          id: run.flowId,
        };
        const staged = await this.flowStore.stageVersion(
          run.flowId,
          definition,
          "optimizer:candidate",
        );
        run.candidateVersion = staged.version;
        outcome = await this.candidateRelease({
          flowId: run.flowId,
          candidateVersion: staged.version,
          definition,
          parent: liveFlow,
          ...(fieldSearch && winner.edit !== undefined
            ? { patch: includePatchFromEdits([winner.edit]) }
            : {}),
          optimizerRun: run,
        });
      } catch (err) {
        outcome = {
          ok: false,
          reason: `candidate release failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    if (outcome.ok) {
      run.canaryRegistered = true;
      run.releaseReceiptId = outcome.receiptId;
      this.logger?.info("Optimizer: candidate released to canary", {
        flowId: run.flowId,
        label: winner.label,
        version: run.candidateVersion,
        receiptId: outcome.receiptId,
      });
    } else {
      run.canaryGateReason = outcome.reason;
      this.logger?.warn("Optimizer: candidate not released to canary", {
        flowId: run.flowId,
        label: winner.label,
        version: run.candidateVersion,
        reason: outcome.reason,
      });
    }
  }

  /**
   * Reconstructs the flow definition for a winning/selected variant onto
   * `baseFlow`. Structural variants (carrying an `edit`) are applied via
   * {@link applyStructuralEdit}; prompt-only variants via {@link applyVariant}.
   * Note: the winning edit — even one produced against a scoped sub-flow — is
   * applied to the FULL base flow, because a structural edit references real
   * node/edge ids that exist in the full flow too.
   */
  private buildPromotedDefinition(
    baseFlow: FlowDefinition,
    targetNodeId: string,
    variant: VariantEvalResult,
  ): FlowDefinition {
    if (variant.edit !== undefined) {
      return applyStructuralEdit(baseFlow, variant.edit);
    }
    return applyVariant(
      baseFlow,
      targetNodeId,
      variant.systemPrompt,
      variant.label,
      variant.temperature,
    );
  }

  /**
   * Maps a {@link StructuralVariant} to the optimizer's internal
   * {@link GeneratedVariant}, deriving the resulting system prompt for the
   * target node (for the before/after diff) when there is one.
   */
  /**
   * Converts explicit {@link StructuralEdit}s (e.g. the auto-applicable
   * suggestions from a trace analysis, seeded from the History UI) into
   * evaluable variants. Each edit is applied to the base flow, validated
   * (structurally-invalid ones — bad provider, unknown edge target, broken
   * reachability — are dropped), and labelled `suggestion-N`. Reuses the same
   * apply + validate path as the generator, so a seeded variant is
   * indistinguishable from a generated one downstream (eval + promotion).
   */
  private buildSeedVariants(
    baseFlow: FlowDefinition,
    edits: readonly StructuralEdit[],
    targetNodeId: string | undefined,
    knownToolIds: ReadonlySet<string> | undefined,
  ): GeneratedVariant[] {
    const out: GeneratedVariant[] = [];
    let i = 1;
    for (const edit of edits) {
      const hasChange =
        (edit.nodes !== undefined && edit.nodes.length > 0) ||
        (edit.edges !== undefined && edit.edges.length > 0);
      if (!hasChange) continue;
      const label = `suggestion-${i++}`;
      const definition = applyStructuralVariant(baseFlow, edit, label);
      const report = validateFlow(definition, knownToolIds);
      if (!report.valid) {
        this.logger?.warn("Optimizer: dropping structurally-invalid seed edit", {
          label,
        });
        continue;
      }
      out.push(
        this.toGeneratedFromStructural(
          { label, definition, edit, summary: edit.summary ?? label },
          targetNodeId,
        ),
      );
    }
    return out;
  }

  private toGeneratedFromStructural(
    v: StructuralVariant,
    targetNodeId: string | undefined,
  ): GeneratedVariant {
    const systemPrompt =
      targetNodeId !== undefined
        ? v.definition.nodes.find((n) => n.id === targetNodeId)?.systemPrompt
        : undefined;
    return {
      label: v.label,
      definition: v.definition,
      edit: v.edit,
      summary: v.summary,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    };
  }

  private registerRun(run: OptimizationRun): void {
    this.runs.set(run.id, run);
    this.runOrder.push(run.id);
    if (this.runOrder.length > this.MAX_RUNS) {
      const oldest = this.runOrder.shift();
      if (oldest !== undefined) this.runs.delete(oldest);
    }
  }

  private finishRun(
    run: OptimizationRun,
    status: OptimizationRunStatus,
    error?: string,
  ): OptimizationRun {
    run.status = status;
    run.finishedAt = new Date().toISOString();
    if (error !== undefined) run.error = error;
    if (error !== undefined && status === "skipped") {
      this.logger?.info("Optimizer: run skipped", {
        reason: error,
        flowId: run.flowId,
      });
    }
    return { ...run };
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface FlowOptimizerDeps {
  replayStore: ReplayStore;
  flowStore: FlowStore;
  executor: FlowExecutor;
  judge: Judge;
  generatorModel: LanguageModel;
  logger?: Logger;
  /**
   * Optional model used to analyse a seed trace when `analysisExecutionId` is
   * given. Falls back to the generator model when omitted.
   */
  analyzerModel?: LanguageModel;
  /** Optional debug-trace source enabling `analysisExecutionId` seeding. */
  debugTraceStore?: DebugTraceStore;
  /**
   * Flows that exist only as files in FLOWS_DIR (source form). Without it
   * such flows can't be optimized. Promoting a variant of one publishes an
   * online version, which then takes precedence over the file — the same as
   * publishing it from the Studio.
   */
  fileFlows?: (flowId: string) => FlowDefinition | undefined;
  /**
   * Makes a synthetic definition (`<flowId>@variant/<label>`, a scoped
   * sub-flow) resolvable by `executor` for the duration of an eval; returns
   * the cleanup. Without it the optimizer saves them as flow-store drafts,
   * which the runtime's executor does not resolve.
   */
  registerFlow?: (def: FlowDefinition) => () => void;
  /**
   * End-user answer ratings (`POST /v1/feedback`). Rejected answers become
   * "must improve" eval cases and their explanations steer variant generation.
   */
  feedbackStore?: ExecutionFeedbackStore;
  /**
   * Pairwise judge used when a run sets `judgeMode: "pairwise"` (T2.3).
   * Without it such a run is skipped with an explicit reason — the requested
   * comparison mode is never silently downgraded.
   */
  pairwiseJudge?: PairwiseJudge;
}

/**
 * Appends what users complained about to the generator goal, so variants target
 * observed problems instead of generic "be better". Pure; exported for tests.
 */
export function composeOptimizationGoal(
  base: string | undefined,
  cases: readonly { metadata?: Record<string, unknown> }[],
  feedback: ReadonlyMap<string, readonly ExecutionFeedback[]> | undefined,
): string | undefined {
  if (feedback === undefined) return base;
  const rejected = cases.filter((c) => c.metadata?.userRating === "down");
  if (rejected.length === 0) return base;
  const reasonCount = new Map<string, number>();
  const comments: string[] = [];
  for (const c of rejected) {
    for (const r of (c.metadata?.userReasons as string[] | undefined) ?? []) reasonCount.set(r, (reasonCount.get(r) ?? 0) + 1);
    for (const t of (c.metadata?.userComments as string[] | undefined) ?? []) comments.push(t);
  }
  const lines = [
    base ?? "Improve answer quality.",
    "",
    `End users rejected ${rejected.length} of the sampled production answers.`,
  ];
  if (reasonCount.size > 0) {
    lines.push(
      `Most reported problems: ${[...reasonCount].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r} (${n})`).join(", ")}.`,
    );
  }
  for (const t of comments.slice(0, 10)) lines.push(`- User: "${t.replace(/\s+/g, " ").slice(0, 300)}"`);
  lines.push("Fix these problems without regressing answers users confirmed as helpful.");
  return lines.join("\n");
}

// Re-exported for callers that aggregate ratings outside the optimizer.
export { verdictOf };

/**
 * Creates a {@link FlowOptimizer}. All dependencies are injected so the
 * implementation is fully testable without network calls.
 */
export function createFlowOptimizer(deps: FlowOptimizerDeps): FlowOptimizer {
  return new FlowOptimizerImpl(
    deps.replayStore,
    deps.flowStore,
    deps.executor,
    deps.judge,
    deps.generatorModel,
    deps.logger,
    deps.analyzerModel,
    deps.debugTraceStore,
    deps.fileFlows,
    deps.registerFlow,
    deps.feedbackStore,
    deps.pairwiseJudge,
  );
}
