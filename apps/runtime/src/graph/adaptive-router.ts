// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Adaptive model routing with a Thompson-sampling bandit (`adaptive` pool
 * strategy).
 *
 * A request is typed locally (rules, no model call). For every cell
 * (pool, request type, member) the router keeps a Beta posterior over the
 * member's success rate. Choosing a member samples each posterior, subtracts a
 * price penalty and takes the best score; the other members follow as
 * failovers in score order. After the call, reward signals (user feedback,
 * groundedness, judge score, tool errors, loop-guard blocks) arrive keyed by
 * execution id and update the posterior of the member that was chosen.
 *
 * Exploration is bounded: when sampling picks a member other than the one with
 * the best expected score, that "exploring" pick is only taken while the
 * explore share of the cell stays within `maxExploreShare`.
 *
 * State is process-local and bounded (cells, pending selections). Losing it
 * resets the learning to the uninformed prior, which is harmless. The random
 * source is injectable so tests run deterministically.
 *
 * Never stores request text: cells are keyed by pool identity, request type
 * and member only.
 */

import type { ModelMessage } from "ai";
import { resolveModelPrice, type ModelPrice } from "../observability/cost.js";
import type { LlmConfig, LlmPoolAdaptiveConfig } from "../types/flow.js";
import { lastUserMessageFeatures } from "./complexity-classifier.js";

export const REQUEST_TYPES = [
  "code",
  "analysis",
  "research",
  "extraction",
  "writing",
  "general",
] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const DEFAULT_MAX_EXPLORE_SHARE = 0.1;

/** Uniform random source in [0, 1). */
export type RandomSource = () => number;

// ---------------------------------------------------------------------------
// Request typing
// ---------------------------------------------------------------------------

/** Only this many leading characters are scanned. */
const MAX_SCAN_CHARS = 8_000;

const TYPE_PATTERNS: ReadonlyArray<{ type: RequestType; pattern: RegExp }> = [
  {
    type: "code",
    pattern:
      /```|\b(?:function|class|stack\s?trace|exception|compile[rd]?|refactor|debug|bug|sql|regex|typescript|javascript|python|java|rust|golang|funktion|fehlermeldung|programmier\w*|quellcode)\b|[{};]\s*$/im,
  },
  {
    type: "extraction",
    pattern:
      /\b(?:extract\w*|parse|list all|find all|pull out|json|csv|table|tabelle|extrahier\w*|liste\w* (?:alle|auf)|auslesen)\b/i,
  },
  {
    type: "analysis",
    pattern:
      /\b(?:analy[sz]\w*|compare|evaluate|assess|trade-?offs?|pros and cons|why|bewert\w*|vergleich\w*|vor- und nachteile|begründ\w*|warum)\b/i,
  },
  {
    type: "research",
    pattern:
      /\b(?:research|look up|search for|sources?|latest|find out|recherchier\w*|suche\w*|quellen|aktuell\w*|nachschlagen)\b/i,
  },
  {
    type: "writing",
    pattern:
      /\b(?:write|draft|compose|rewrite|summari[sz]e|translate|email|e-mail|letter|schreib\w*|formulier\w*|zusammenfass\w*|fass\w* .{0,40}zusammen|übersetz\w*|brief)\b/i,
  },
];

/**
 * Types the request by rule. First matching rule in priority order wins
 * (code, extraction, analysis, research, writing); nothing matching is
 * `general`.
 */
export function classifyRequestType(text: string): RequestType {
  const scanned = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
  for (const { type, pattern } of TYPE_PATTERNS) {
    if (pattern.test(scanned)) return type;
  }
  return "general";
}

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

/** Standard normal via Box–Muller. */
function normal(rng: RandomSource): number {
  let u = rng();
  while (u <= Number.EPSILON) u = rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Gamma(shape, 1) by Marsaglia–Tsang; shapes below 1 are boosted. */
function sampleGamma(shape: number, rng: RandomSource): number {
  if (shape < 1) {
    let u = rng();
    while (u <= Number.EPSILON) u = rng();
    return sampleGamma(shape + 1, rng) * Math.pow(u, 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      x = normal(rng);
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(Math.max(u, Number.MIN_VALUE)) < 0.5 * x * x + d * (1 - v + Math.log(v))) {
      return d * v;
    }
  }
}

/** One draw from Beta(alpha, beta). */
export function sampleBeta(alpha: number, beta: number, rng: RandomSource): number {
  const x = sampleGamma(alpha, rng);
  const y = sampleGamma(beta, rng);
  const sum = x + y;
  return sum > 0 ? x / sum : 0.5;
}

// ---------------------------------------------------------------------------
// Posterior state
// ---------------------------------------------------------------------------

export interface Posterior {
  alpha: number;
  beta: number;
}

interface Cell extends Posterior {
  /** Selections made in this (pool, type) for exploration accounting. */
  readonly key: string;
}

interface TypeCounter {
  selections: number;
  explorations: number;
}

/** A decision the router made, kept until reward signals arrive. */
interface PendingSelection {
  cellKey: string;
  /** Reward each signal source contributed so far (to replace on re-rating). */
  contributions: Map<string, number>;
  at: number;
}

/** A change to one cell not yet written to the shared store. */
export interface CellDelta {
  poolKey: string;
  requestType: RequestType;
  member: string;
  dAlpha: number;
  dBeta: number;
}

/** A cell as persisted. */
export interface CellRow {
  poolKey: string;
  requestType: RequestType;
  member: string;
  alpha: number;
  beta: number;
}

export interface AdaptiveRouterLimits {
  maxCells: number;
  maxPending: number;
  pendingTtlMs: number;
}

const DEFAULT_LIMITS: AdaptiveRouterLimits = {
  maxCells: 5_000,
  maxPending: 10_000,
  pendingTtlMs: 24 * 60 * 60 * 1000,
};

/** Reward signals a caller can report, with their meaning. */
export type RewardSignal =
  | { source: "feedback"; rating: "up" | "down" }
  | { source: "groundedness"; score: number }
  | { source: "judge"; score: number }
  | { source: "tool_error" }
  | { source: "loop_guard" };

/** Reward in [0, 1] of a signal; `undefined` for a malformed score. */
export function rewardOf(signal: RewardSignal): number | undefined {
  switch (signal.source) {
    case "feedback":
      return signal.rating === "up" ? 1 : 0;
    case "groundedness":
    case "judge":
      return Number.isFinite(signal.score)
        ? Math.min(1, Math.max(0, signal.score))
        : undefined;
    case "tool_error":
    case "loop_guard":
      return 0;
  }
}

export interface AdaptiveMemberDecision {
  /** `provider/model` of the member. */
  member: string;
  alpha: number;
  beta: number;
  /** Posterior mean, alpha / (alpha + beta). */
  mean: number;
  /** The Thompson draw. */
  sampled: number;
  /** Price relative to the dearest member (0–1). */
  relativeCost: number;
  score: number;
}

export interface AdaptiveDecision {
  requestType: RequestType;
  /** Members in the order to try, primary first. */
  order: LlmConfig[];
  /** True when the primary is a sampling pick other than the best-mean member. */
  exploring: boolean;
  /** True when an exploring pick was replaced by the best-mean member to honour the cap. */
  exploreCapped: boolean;
  members: AdaptiveMemberDecision[];
}

export interface AdaptiveSelectInput {
  /** Pool identity, stable across calls (flow + node + member signature). */
  poolKey: string;
  requestType: RequestType;
  candidates: readonly LlmConfig[];
  settings?: LlmPoolAdaptiveConfig | undefined;
  /** Price of a member for the cost penalty; larger = dearer. */
  priceOf?: (member: LlmConfig) => number;
  rng: RandomSource;
  /** Execution to attach later reward signals to. */
  executionId?: string;
}

const memberId = (c: LlmConfig): string => `${c.provider}/${c.model}`;

export class AdaptiveRouter {
  private readonly cells = new Map<string, Cell>();
  private readonly counters = new Map<string, TypeCounter>();
  private readonly pending = new Map<string, PendingSelection[]>();
  /** Changes since the last flush, by cell key (see `takeDeltas`). */
  private readonly deltas = new Map<string, { dAlpha: number; dBeta: number }>();
  /** Called on every `select`; lets a persistence layer start lazily. */
  onUse: (() => void) | undefined;
  private readonly limits: AdaptiveRouterLimits;
  private readonly now: () => number;

  constructor(limits?: Partial<AdaptiveRouterLimits>, now: () => number = Date.now) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.now = now;
  }

  private cellKey(poolKey: string, type: RequestType, member: string): string {
    return `${poolKey}\u0000${type}\u0000${member}`;
  }

  private cell(key: string): Cell {
    const existing = this.cells.get(key);
    if (existing !== undefined) {
      // Refresh recency (Map keeps insertion order).
      this.cells.delete(key);
      this.cells.set(key, existing);
      return existing;
    }
    const created: Cell = { alpha: 1, beta: 1, key };
    this.cells.set(key, created);
    while (this.cells.size > this.limits.maxCells) {
      const oldest = this.cells.keys().next().value;
      if (oldest === undefined) break;
      this.cells.delete(oldest);
    }
    return created;
  }

  /** The posterior of one cell (the uninformed prior when unseen). */
  posterior(poolKey: string, type: RequestType, member: string): Posterior {
    const found = this.cells.get(this.cellKey(poolKey, type, member));
    return found !== undefined
      ? { alpha: found.alpha, beta: found.beta }
      : { alpha: 1, beta: 1 };
  }

  /** Chooses the order for one call and remembers it for later rewards. */
  select(input: AdaptiveSelectInput): AdaptiveDecision {
    const { candidates, requestType, poolKey, rng } = input;
    this.onUse?.();
    const maxExplore = clamp01(
      input.settings?.maxExploreShare ?? DEFAULT_MAX_EXPLORE_SHARE,
    );
    const costWeight = Math.max(0, input.settings?.costWeight ?? 0);
    const prices = candidates.map((c) => Math.max(0, input.priceOf?.(c) ?? 0));
    const maxPrice = Math.max(0, ...prices);

    const rows = candidates.map((candidate, index) => {
      const id = memberId(candidate);
      const key = this.cellKey(poolKey, requestType, id);
      const post = this.cell(key);
      const sampled = sampleBeta(post.alpha, post.beta, rng);
      const relativeCost = maxPrice > 0 ? (prices[index] ?? 0) / maxPrice : 0;
      const mean = post.alpha / (post.alpha + post.beta);
      return {
        candidate,
        index,
        key,
        id,
        post,
        sampled,
        mean,
        relativeCost,
        score: sampled - costWeight * relativeCost,
        meanScore: mean - costWeight * relativeCost,
      };
    });

    const byScore = [...rows].sort((a, b) => b.score - a.score || a.index - b.index);
    const best = [...rows].sort((a, b) => b.meanScore - a.meanScore || a.index - b.index)[0];
    const sampledPick = byScore[0];

    const counterKey = `${poolKey}\u0000${requestType}`;
    const counter = this.counters.get(counterKey) ?? { selections: 0, explorations: 0 };

    let primary = sampledPick;
    let exploring = false;
    let exploreCapped = false;
    if (sampledPick !== undefined && best !== undefined && sampledPick !== best) {
      const share = (counter.explorations + 1) / (counter.selections + 1);
      if (share <= maxExplore) {
        exploring = true;
      } else {
        primary = best;
        exploreCapped = true;
      }
    }
    counter.selections += 1;
    if (exploring) counter.explorations += 1;
    this.counters.delete(counterKey);
    this.counters.set(counterKey, counter);
    while (this.counters.size > this.limits.maxCells) {
      const oldest = this.counters.keys().next().value;
      if (oldest === undefined) break;
      this.counters.delete(oldest);
    }

    const order = [
      ...(primary !== undefined ? [primary] : []),
      ...byScore.filter((row) => row !== primary),
    ];

    if (input.executionId !== undefined && primary !== undefined) {
      this.remember(input.executionId, primary.key);
    }

    return {
      requestType,
      order: order.map((row) => row.candidate),
      exploring,
      exploreCapped,
      members: rows.map((row) => ({
        member: row.id,
        alpha: round(row.post.alpha),
        beta: round(row.post.beta),
        mean: round(row.mean),
        sampled: round(row.sampled),
        relativeCost: round(row.relativeCost),
        score: round(row.score),
      })),
    };
  }

  private remember(executionId: string, cellKey: string): void {
    const at = this.now();
    this.evictPending(at);
    const list = this.pending.get(executionId) ?? [];
    list.push({ cellKey, contributions: new Map(), at });
    this.pending.delete(executionId);
    this.pending.set(executionId, list);
    while (this.pending.size > this.limits.maxPending) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  private evictPending(at: number): void {
    for (const [id, list] of this.pending) {
      const newest = list[list.length - 1];
      if (newest !== undefined && at - newest.at > this.limits.pendingTtlMs) {
        this.pending.delete(id);
      } else {
        break; // insertion-ordered: later entries are younger
      }
    }
  }

  /**
   * Applies a reward signal to every selection the execution made. A source
   * reporting again (a changed thumb) replaces its earlier reward. Returns the
   * number of selections updated; 0 for an unknown or expired execution.
   */
  recordReward(executionId: string, signal: RewardSignal): number {
    const reward = rewardOf(signal);
    if (reward === undefined) return 0;
    this.evictPending(this.now());
    const list = this.pending.get(executionId);
    if (list === undefined) return 0;
    for (const selection of list) {
      const cell = this.cells.get(selection.cellKey);
      if (cell === undefined) continue; // evicted — nothing to update
      const previous = selection.contributions.get(signal.source);
      let dAlpha = reward;
      let dBeta = 1 - reward;
      if (previous !== undefined) {
        dAlpha -= previous;
        dBeta -= 1 - previous;
      }
      cell.alpha = Math.max(1, cell.alpha + dAlpha);
      cell.beta = Math.max(1, cell.beta + dBeta);
      this.addDelta(selection.cellKey, dAlpha, dBeta);
      selection.contributions.set(signal.source, reward);
    }
    return list.length;
  }

  private addDelta(key: string, dAlpha: number, dBeta: number): void {
    const existing = this.deltas.get(key);
    if (existing !== undefined) {
      existing.dAlpha += dAlpha;
      existing.dBeta += dBeta;
    } else {
      this.deltas.set(key, { dAlpha, dBeta });
    }
  }

  /** Removes and returns the changes not yet written to the shared store. */
  takeDeltas(): CellDelta[] {
    const out: CellDelta[] = [];
    for (const [key, delta] of this.deltas) {
      const [poolKey, requestType, member] = key.split("\u0000");
      if (poolKey === undefined || requestType === undefined || member === undefined) continue;
      out.push({ poolKey, requestType: requestType as RequestType, member, ...delta });
    }
    this.deltas.clear();
    return out;
  }

  /** Puts back changes a failed write did not persist. */
  restoreDeltas(list: readonly CellDelta[]): void {
    for (const d of list) {
      this.addDelta(this.cellKey(d.poolKey, d.requestType, d.member), d.dAlpha, d.dBeta);
    }
  }

  /**
   * Replaces local cells with the shared state, keeping this process's
   * unflushed changes on top. Rows for cells the process does not hold are
   * added (bounded by `maxCells`).
   */
  mergeRemote(rows: readonly CellRow[]): void {
    for (const row of rows) {
      const key = this.cellKey(row.poolKey, row.requestType, row.member);
      const pendingDelta = this.deltas.get(key);
      const cell = this.cell(key);
      cell.alpha = Math.max(1, row.alpha + (pendingDelta?.dAlpha ?? 0));
      cell.beta = Math.max(1, row.beta + (pendingDelta?.dBeta ?? 0));
    }
  }

  /** Test and operator seam: drops all learned state. */
  reset(): void {
    this.cells.clear();
    this.counters.clear();
    this.pending.clear();
    this.deltas.clear();
  }

  /** Number of cells currently held (bounded by `maxCells`). */
  size(): number {
    return this.cells.size;
  }
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : DEFAULT_MAX_EXPLORE_SHARE;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** The process-wide router the pool strategy and the reward hooks share. */
export const adaptiveRouter = new AdaptiveRouter();

/**
 * Debug-trace details of one adaptive decision: type, exploration flags and
 * the posterior of every member. Never the request text.
 */
export function adaptiveDiagnosticDetails(
  decision: AdaptiveDecision,
  selected: LlmConfig,
): Record<string, unknown> {
  return {
    request_type: decision.requestType,
    selected: memberId(selected),
    exploring: decision.exploring,
    explore_capped: decision.exploreCapped,
    members: decision.members,
  };
}

/**
 * Pool-selection inputs of an adaptive call, shared by the `llm` and
 * `classifier` handlers: the request type from the last user message, the
 * execution to attach rewards to, a price lookup, and a collector for the
 * decisions the pool levels make (read it after `buildPoolCandidateChain`).
 */
export function adaptiveSelectionInputs(args: {
  messages: readonly ModelMessage[];
  executionId: string | undefined;
  pricing: Record<string, ModelPrice> | undefined;
}): {
  options: {
    requestType: RequestType;
    executionId?: string;
    priceOf: (member: LlmConfig) => number;
    onDecision: (decision: AdaptiveDecision) => void;
  };
  decisions: AdaptiveDecision[];
} {
  const decisions: AdaptiveDecision[] = [];
  const { text } = lastUserMessageFeatures(args.messages);
  return {
    decisions,
    options: {
      requestType: classifyRequestType(text),
      ...(args.executionId !== undefined ? { executionId: args.executionId } : {}),
      priceOf: (member) => {
        const price = resolveModelPrice(member.provider, member.model, args.pricing);
        return price.prompt + price.completion;
      },
      onDecision: (decision) => {
        decisions.push(decision);
      },
    },
  };
}
