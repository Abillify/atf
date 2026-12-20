// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Pure release-gate logic for `cli.ts flows release` plus the
 * signed release receipt.
 *
 * Everything here is side-effect free: SemVer comparison, percentile
 * statistics, threshold evaluation, baseline comparison and receipt
 * building/signing over bytes. The CLI in `scripts/cli.ts` supplies I/O
 * (flow files, git, HTTP executor, key files) and turns the structured
 * outcome into exit codes and output.
 */

import { type KeyObject, createHash } from "node:crypto";
import { z } from "zod";
import type { BenchFile, BenchThresholds } from "./bench-contract.js";
import type { FlowServiceObjectives } from "../types/flow.js";
import type { BenchExecutionExtras } from "./run.js";
import {
  type EvalCase,
  type EvalReport,
  type FlowExecutor,
  runEval,
} from "./eval-runner.js";
import { canonicalizeForBundleHash } from "../observability/evidence-bundle.js";
import {
  type Ed25519EvidenceKey,
  signEvidenceBytes,
  verifyEvidenceBytes,
} from "../observability/evidence-key.js";
import {
  signHybrid,
  verifyHybrid,
  type EvidenceSignature,
  type MlDsaEvidenceKey,
} from "../observability/evidence-key-pq.js";

/** SemVer shape accepted by the release gate (same as the CLI's SEMVER_RE). */
export const RELEASE_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Compares two SemVer versions. Returns a negative number when `a < b`,
 * `0` when equal and a positive number when `a > b`.
 *
 * The numeric `major.minor.patch` core decides first. A release without a
 * prerelease tag is greater than one with a prerelease tag (per SemVer);
 * two prerelease tags compare dot-separated, numeric identifiers below
 * alphanumeric ones.
 *
 * Throws on inputs that do not match {@link RELEASE_SEMVER_RE}.
 */
export function compareSemVer(a: string, b: string): number {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  for (let i = 0; i < 3; i++) {
    const d = pa.core[i] - pb.core[i];
    if (d !== 0) return Math.sign(d);
  }
  if (pa.prerelease === undefined && pb.prerelease === undefined) return 0;
  if (pa.prerelease === undefined) return 1;
  if (pb.prerelease === undefined) return -1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

function parseSemVer(raw: string): {
  core: [number, number, number];
  prerelease: string[] | undefined;
} {
  if (!RELEASE_SEMVER_RE.test(raw)) {
    throw new Error(`invalid SemVer version: "${raw}"`);
  }
  const dash = raw.indexOf("-");
  const coreRaw = dash === -1 ? raw : raw.slice(0, dash);
  const preRaw = dash === -1 ? undefined : raw.slice(dash + 1);
  const parts = coreRaw.split(".").map((n) => Number.parseInt(n, 10));
  const core: [number, number, number] = [parts[0], parts[1], parts[2]];
  const prerelease =
    preRaw === undefined || preRaw === "" ? undefined : preRaw.split(".");
  return { core, prerelease };
}

function comparePrerelease(a: string[], b: string[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i];
    const bi = b[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const an = /^\d+$/.test(ai);
    const bn = /^\d+$/.test(bi);
    if (an && bn) {
      const d = Number.parseInt(ai, 10) - Number.parseInt(bi, 10);
      if (d !== 0) return Math.sign(d);
    } else if (an) {
      return -1;
    } else if (bn) {
      return 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Percentile of the given values by nearest-rank: the smallest value whose
 * rank is at least `p` percent of the sample. Throws on an empty input — a
 * release run always produces at least one case.
 */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) {
    throw new Error(`percentile(${p}) requires at least one value`);
  }
  const sorted = [...values].sort((x, y) => x - y);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

/**
 * Median (50th percentile) of the given values. For an even count the
 * convention is the average of the two middle values. Throws on an empty
 * input — a release run always produces at least one case.
 */
export function percentile50(values: number[]): number {
  if (values.length === 0) {
    throw new Error("percentile50 requires at least one value");
  }
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor((sorted.length - 1) / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid] + sorted[mid + 1]) / 2;
}

/** Aggregated bench statistics a release decision is made from. */
export interface ReleaseStats {
  cases: number;
  passed: number;
  passRate: number;
  latencyMsP50: number;
  tokensP50: number;
  /**
   * Share (0–1) of the cases whose flow ran at least one cascade node that
   * escalated; `null` when no case executed a cascade node at all. Optional
   * so that statistics stored in older release receipts stay valid.
   */
  cascadeEscalationRate?: number | null;
  /** Cases that ended in a budget stop (`finishReason === "budget_exceeded"`). */
  budgetExceededCount?: number;
  /** p50 wall time (ms) over all cases. */
  wallMsP50?: number;
  /** p95 wall time (ms) over all cases. */
  wallMsP95?: number;
}

/**
 * Checks the aggregated statistics against the bench thresholds. Returns a
 * human-readable failure per violated threshold (empty list = gate passed).
 */
export function evaluateThresholds(
  stats: ReleaseStats,
  thresholds: BenchThresholds,
): string[] {
  const failures: string[] = [];
  if (stats.passRate < thresholds.passRate) {
    failures.push(
      `passRate ${formatRate(stats.passRate)} below required ${formatRate(thresholds.passRate)}`,
    );
  }
  if (
    thresholds.maxLatencyMsP50 !== undefined &&
    stats.latencyMsP50 > thresholds.maxLatencyMsP50
  ) {
    failures.push(
      `p50 latency ${Math.round(stats.latencyMsP50)}ms above max ${thresholds.maxLatencyMsP50}ms`,
    );
  }
  if (
    thresholds.maxTokensP50 !== undefined &&
    stats.tokensP50 > thresholds.maxTokensP50
  ) {
    failures.push(
      `p50 tokens ${Math.round(stats.tokensP50)} above max ${thresholds.maxTokensP50}`,
    );
  }
  if (
    thresholds.maxCascadeEscalationRate !== undefined &&
    stats.cascadeEscalationRate !== undefined &&
    stats.cascadeEscalationRate !== null &&
    stats.cascadeEscalationRate > thresholds.maxCascadeEscalationRate
  ) {
    failures.push(
      `cascade escalation rate ${formatRate(stats.cascadeEscalationRate)} above max ${formatRate(thresholds.maxCascadeEscalationRate)}`,
    );
  }
  if (
    thresholds.maxBudgetExceeded !== undefined &&
    (stats.budgetExceededCount ?? 0) > thresholds.maxBudgetExceeded
  ) {
    failures.push(
      `budget exceeded ${stats.budgetExceededCount ?? 0} above max ${thresholds.maxBudgetExceeded}`,
    );
  }
  if (
    thresholds.maxWallMsP95 !== undefined &&
    stats.wallMsP95 !== undefined &&
    stats.wallMsP95 > thresholds.maxWallMsP95
  ) {
    failures.push(
      `p95 wall time ${Math.round(stats.wallMsP95)}ms above max ${thresholds.maxWallMsP95}ms`,
    );
  }
  return failures;
}

/**
 * Where an applied release threshold came from: the bench file or the
 * flow's `slo` block. The bench file always wins; `slo` only fills a gap.
 */
export type ReleaseThresholdSource = "bench" | "slo";

/** Threshold keys a flow's `slo` can supply as a default. */
export type SloBackedThreshold = "maxLatencyMsP50" | "maxTokensP50";

/** Outcome of {@link resolveReleaseThresholds}. */
export interface ResolvedReleaseThresholds {
  /** The thresholds the release gate actually checks. */
  thresholds: BenchThresholds;
  /**
   * Per SLO-backable key which source supplied the applied value; a key is
   * absent when neither the bench file nor the flow's `slo` set it.
   */
  sources: Partial<Record<SloBackedThreshold, ReleaseThresholdSource>>;
}

/**
 * Resolves the thresholds a release gate applies: the bench file's values
 * win, and a flow's `slo` supplies a default for each latency/token
 * threshold the bench file leaves out (`p50LatencyMs` → `maxLatencyMsP50`,
 * `maxTokensP50` → `maxTokensP50`). The remaining thresholds have no `slo`
 * counterpart and stay exactly as the bench file has them. The source map
 * records, per applied value, whether `bench` or `slo` supplied it, so the
 * release receipt can show where each threshold came from.
 */
export function resolveReleaseThresholds(
  thresholds: BenchThresholds,
  slo?: FlowServiceObjectives,
): ResolvedReleaseThresholds {
  const sources: Partial<Record<SloBackedThreshold, ReleaseThresholdSource>> = {};
  const maxLatencyMsP50 = thresholds.maxLatencyMsP50 ?? slo?.p50LatencyMs;
  if (thresholds.maxLatencyMsP50 !== undefined) sources.maxLatencyMsP50 = "bench";
  else if (slo?.p50LatencyMs !== undefined) sources.maxLatencyMsP50 = "slo";
  const maxTokensP50 = thresholds.maxTokensP50 ?? slo?.maxTokensP50;
  if (thresholds.maxTokensP50 !== undefined) sources.maxTokensP50 = "bench";
  else if (slo?.maxTokensP50 !== undefined) sources.maxTokensP50 = "slo";
  return {
    thresholds: {
      ...thresholds,
      ...(maxLatencyMsP50 !== undefined ? { maxLatencyMsP50 } : {}),
      ...(maxTokensP50 !== undefined ? { maxTokensP50 } : {}),
    },
    sources,
  };
}

/** Shape of a previously stored release receipt used as a baseline. */
export interface ReleaseBaseline {
  flowId?: string;
  flowVersion?: string;
  results?: {
    cases?: number;
    passed?: number;
    passRate?: number;
    latencyMsP50?: number;
    tokensP50?: number;
  };
}

export interface BaselineComparison {
  ok: boolean;
  /** Human-readable per-metric deltas (baseline → current). */
  deltas: string[];
  failures: string[];
}

/**
 * Compares the current run against a baseline receipt. The pass rate must
 * not drop; latency and token medians are reported as deltas only (the
 * thresholds in the bench file govern them).
 */
export function compareBaseline(
  baseline: ReleaseBaseline,
  current: ReleaseStats,
): BaselineComparison {
  const deltas: string[] = [];
  const failures: string[] = [];
  const base = baseline.results ?? {};

  if (typeof base.passRate === "number") {
    deltas.push(
      `passRate ${formatRate(base.passRate)} → ${formatRate(current.passRate)}`,
    );
    if (current.passRate < base.passRate) {
      failures.push(
        `passRate regressed from baseline ${formatRate(base.passRate)} to ${formatRate(current.passRate)}`,
      );
    }
  }
  if (typeof base.latencyMsP50 === "number") {
    const d = current.latencyMsP50 - base.latencyMsP50;
    deltas.push(
      `p50 latency ${Math.round(base.latencyMsP50)}ms → ${Math.round(current.latencyMsP50)}ms (${d >= 0 ? "+" : ""}${Math.round(d)}ms)`,
    );
  }
  if (typeof base.tokensP50 === "number") {
    const d = current.tokensP50 - base.tokensP50;
    deltas.push(
      `p50 tokens ${Math.round(base.tokensP50)} → ${Math.round(current.tokensP50)} (${d >= 0 ? "+" : ""}${Math.round(d)})`,
    );
  }
  return { ok: failures.length === 0, deltas, failures };
}

function formatRate(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

/**
 * Version gate for a changed flow. When the flow digest
 * changed between base and head, `metadata.version` must be a valid SemVer
 * strictly greater than the base version. Returns an error message on
 * violation, `undefined` when the gate passes.
 */
export function versionGateProblem(input: {
  digestChanged: boolean;
  baseVersion?: string;
  headVersion?: string;
}): string | undefined {
  if (!input.digestChanged) return undefined;
  const head = input.headVersion;
  const base = input.baseVersion;
  if (head === undefined || head === "") {
    return `flow changed but metadata.version was not raised (${base ?? "?"} → <missing>)`;
  }
  if (!RELEASE_SEMVER_RE.test(head)) {
    return `flow metadata.version "${head}" is not a valid SemVer version`;
  }
  if (base === undefined || base === "") return undefined;
  if (!RELEASE_SEMVER_RE.test(base)) {
    return `base flow metadata.version "${base}" is not a valid SemVer version`;
  }
  if (compareSemVer(head, base) <= 0) {
    return `flow changed but metadata.version was not raised (${base} → ${head})`;
  }
  return undefined;
}

/** Statistics captured per executed bench case (tokens are not on CaseResult). */
export interface ReleaseCaseStat {
  id: string;
  passed: boolean;
  latencyMs: number;
  tokens: number | undefined;
  /** A cascade node in the case's trace escalated; absent when the trace had none. */
  cascadeEscalated?: boolean;
  /** Cascade nodes the case's trace recorded; 0 means the flow ran none. */
  cascadeNodes?: number;
  /** The case ended with `finishReason === "budget_exceeded"`. */
  budgetExceeded?: boolean;
  /** Wall time of the case's request in ms; falls back to the case latency. */
  wallMs?: number;
}

/** Shape of the token usage subset the release gate reads. */
export interface UsageLike {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

/**
 * Total tokens of a completion usage payload, mirroring the eval runner's
 * private helper: prefer `total_tokens`, else sum prompt+completion.
 */
export function totalTokensOf(usage: UsageLike | undefined): number | undefined {
  if (!usage) return undefined;
  if (typeof usage.total_tokens === "number") return usage.total_tokens;
  const parts = [usage.prompt_tokens, usage.completion_tokens].filter(
    (n): n is number => typeof n === "number",
  );
  return parts.length > 0 ? parts.reduce((a, b) => a + b, 0) : undefined;
}

/**
 * Runs every bench case through the executor (concurrency 2 by default)
 * and collects per-case latency and token statistics.
 *
 * Token usage is captured by wrapping the executor: `CaseResult` carries
 * latency and cost but no token counts. `runEval` passes each case's
 * `messages` array by identity, so the wrapper can record usage keyed by
 * that reference — safe under concurrency.
 */
export async function runBenchCases(
  bench: BenchFile,
  executor: FlowExecutor,
  concurrency = 2,
): Promise<{ report: EvalReport; stats: ReleaseCaseStat[]; revisions: ObservedRevision[] }> {
  const evalCases: EvalCase[] = bench.cases.map((c) => ({
    id: c.id,
    flow: bench.flow,
    messages: c.messages,
    assert: c.assert,
    metadata: c.metadata,
    ...(c.tools !== undefined ? { tools: c.tools } : {}),
    ...(c.toolChoice !== undefined ? { toolChoice: c.toolChoice } : {}),
  }));

  const tokensByMessages = new Map<unknown, number | undefined>();
  const revisionByMessages = new Map<unknown, ObservedRevision>();
  const extrasByMessages = new Map<unknown, BenchExecutionExtras>();
  const wrapped: FlowExecutor = async (flowId, messages, metadata, request) => {
    const result = await executor(flowId, messages, metadata, request);
    tokensByMessages.set(messages, totalTokensOf(result.usage));
    revisionByMessages.set(messages, {
      ...(result.flowVersion !== undefined ? { flowVersion: result.flowVersion } : {}),
      ...(result.flowDigest !== undefined ? { flowDigest: result.flowDigest } : {}),
    });
    extrasByMessages.set(messages, result as BenchExecutionExtras);
    return result;
  };

  const report = await runEval({ name: bench.flow, cases: evalCases }, wrapped, {
    concurrency,
  });

  const stats: ReleaseCaseStat[] = report.cases.map((caseResult) => {
    const evalCase = evalCases.find((c) => c.id === caseResult.id);
    const extras = evalCase !== undefined ? extrasByMessages.get(evalCase.messages) : undefined;
    return {
      id: caseResult.id,
      passed: caseResult.passed,
      latencyMs: caseResult.latencyMs,
      tokens: evalCase !== undefined ? tokensByMessages.get(evalCase.messages) : undefined,
      ...(extras?.cascadeEscalated !== undefined
        ? { cascadeEscalated: extras.cascadeEscalated }
        : {}),
      ...(extras?.cascadeNodes !== undefined ? { cascadeNodes: extras.cascadeNodes } : {}),
      ...(extras?.budgetExceeded !== undefined
        ? { budgetExceeded: extras.budgetExceeded }
        : {}),
      ...(extras?.wallMs !== undefined ? { wallMs: extras.wallMs } : {}),
    };
  });
  const revisions: ObservedRevision[] = report.cases.map((caseResult) => {
    const evalCase = evalCases.find((c) => c.id === caseResult.id);
    return {
      caseId: caseResult.id,
      ...(evalCase !== undefined ? revisionByMessages.get(evalCase.messages) : {}),
    };
  });
  return { report, stats, revisions };
}

/**
 * Aggregates per-case observations into the release statistics. Cases
 * without token usage are excluded from the token median; if no case
 * reported usage the token median is 0. The cascade escalation rate is
 * measured only over cases whose flow executed at least one cascade node,
 * and is `null` when no case did. Wall time falls back to the case latency
 * when the executor reported none.
 */
export function aggregateStats(
  report: EvalReport,
  caseStats: ReleaseCaseStat[],
): ReleaseStats {
  const tokens = caseStats
    .map((c) => c.tokens)
    .filter((t): t is number => typeof t === "number");
  const cascadeCases = caseStats.filter((c) => (c.cascadeNodes ?? 0) > 0);
  const escalated = cascadeCases.filter((c) => c.cascadeEscalated === true).length;
  const wallValues = caseStats.map((c) => c.wallMs ?? c.latencyMs);
  return {
    cases: report.total,
    passed: report.passed,
    passRate: report.passRate,
    latencyMsP50: percentile50(caseStats.map((c) => c.latencyMs)),
    tokensP50: tokens.length > 0 ? percentile50(tokens) : 0,
    cascadeEscalationRate:
      cascadeCases.length > 0 ? escalated / cascadeCases.length : null,
    budgetExceededCount: caseStats.filter((c) => c.budgetExceeded === true).length,
    wallMsP50: wallValues.length > 0 ? percentile50(wallValues) : 0,
    wallMsP95: wallValues.length > 0 ? percentile(wallValues, 95) : 0,
  };
}

/** The flow revision one bench case actually ran, from its debug trace. */
export interface ObservedRevision {
  caseId?: string;
  flowVersion?: string;
  flowDigest?: string;
}

/**
 * Problems binding a release receipt to the flow that was tested: every case
 * must report a debug trace whose `flow_digest` (and `flow_version`) equal the
 * local head. A missing trace or digest is a problem too — without it the
 * receipt would certify a revision nobody checked ran on the server.
 */
export function revisionBindingProblems(
  observed: readonly ObservedRevision[],
  head: { flowDigest: string; flowVersion?: string },
): string[] {
  const problems: string[] = [];
  observed.forEach((entry, index) => {
    const label = entry.caseId ?? `case ${index + 1}`;
    if (entry.flowDigest === undefined) {
      problems.push(`${label}: no flow_digest in the debug trace (is the trace readable with this token?)`);
      return;
    }
    if (entry.flowDigest !== head.flowDigest) {
      problems.push(`${label}: the server ran flow digest ${entry.flowDigest}, not the local ${head.flowDigest}`);
    }
    if (head.flowVersion !== undefined && entry.flowVersion !== head.flowVersion) {
      problems.push(
        `${label}: the server ran flow version ${entry.flowVersion ?? "(none)"}, not the local ${head.flowVersion}`,
      );
    }
  });
  if (observed.length === 0) problems.push("no bench case reported the flow revision it ran");
  return problems;
}

// ---------------------------------------------------------------------------
// Signed release receipt
// ---------------------------------------------------------------------------

/** Format discriminator of a flow release receipt. */
export const RELEASE_RECEIPT_TYPE = "atf.flow-release-receipt";

/** Current release receipt format version. Bump on breaking shape changes. */
export const RELEASE_RECEIPT_VERSION = 1 as const;

/** EdDSA (Ed25519) is the only signing algorithm for release receipts. */
export const RELEASE_RECEIPT_ALG = "EdDSA";

/**
 * A signed flow release receipt: the outcome of a passing
 * release gate, bound to the flow digest and the bench file digest and
 * signed with an Ed25519 evidence key. Holders verify it offline with
 * `atf-verify --release-receipt` against the issuer's JWKS. There is
 * deliberately no transparency-log entry (Anhang B).
 */
export interface FlowReleaseReceipt {
  type: typeof RELEASE_RECEIPT_TYPE;
  version: typeof RELEASE_RECEIPT_VERSION;
  flowId: string;
  flowVersion: string;
  flowDigest: string;
  baseRef?: string;
  baseFlowVersion?: string;
  benchDigest: string;
  results: ReleaseStats;
  thresholds: ReleaseReceiptThresholds;
  createdAt: string;
  /**
   * Stable identifier other artefacts (a canary registration, a rollback
   * audit event) can point at instead of copying the receipt. Optional:
   * receipts written before ADR 0012 (amendment) have none.
   */
  receiptId?: string;
  /**
   * The objective vector the candidate won with (quality/cost/latency),
   * recorded by the autopilot gate that registers a canary (ADR 0012,
   * amendment). CLI-issued receipts have none.
   */
  objectiveVector?: ReleaseObjectiveVector;
  /**
   * `sha256:<hex>` digest of the parent revision the candidate was patched
   * onto, so the exact delta a receipt certifies is reconstructible.
   */
  parentDigest?: string;
  /**
   * The field-level patch of the winning candidate, keyed by node id
   * (the optimizer's `$include.patches` shape). Same JSON as the
   * optimization run records.
   */
  patch?: Record<string, Record<string, unknown>>;
  signature: {
    alg: typeof RELEASE_RECEIPT_ALG;
    kid: string;
    value: string;
  };
  /**
   * Hybrid post-quantum envelope (ADR 0080): EdDSA + ML-DSA-65 over the SAME
   * canonical bytes as {@link signature} (the receipt without both signature
   * fields). Present only when `EVIDENCE_PQ_SIGNING_KEY` is configured;
   * absent otherwise, so pre-PQ receipts stay byte-identical.
   */
  signatures?: EvidenceSignature[];
}

/** The optimisation objective vector a canary receipt records. */
export interface ReleaseObjectiveVector {
  quality: number;
  cost: number;
  latencyP95: number;
}

/**
 * The thresholds a release receipt records: the bench thresholds plus an
 * optional `sources` map naming, per SLO-backable threshold, whether the
 * applied value came from the `bench` file or the flow's `slo`. Receipts
 * written before the `slo` fallback existed simply have no `sources`.
 */
export interface ReleaseReceiptThresholds extends BenchThresholds {
  sources?: Partial<Record<SloBackedThreshold, ReleaseThresholdSource>>;
}

/**
 * Schema mirroring {@link FlowReleaseReceipt}. The thresholds sub-object is
 * spelled out here because `BenchThresholdsSchema` is not exported from
 * `bench-contract.ts`; the constraints are identical.
 */
export const FlowReleaseReceiptSchema = z
  .object({
    type: z.literal(RELEASE_RECEIPT_TYPE),
    version: z.literal(RELEASE_RECEIPT_VERSION),
    flowId: z.string().min(1).max(200),
    flowVersion: z.string().min(1),
    flowDigest: z.string().min(1),
    baseRef: z.string().min(1).optional(),
    baseFlowVersion: z.string().min(1).optional(),
    benchDigest: z.string().min(1),
    results: z
      .object({
        cases: z.number().int().nonnegative(),
        passed: z.number().int().nonnegative(),
        passRate: z.number().min(0).max(1),
        latencyMsP50: z.number().finite().nonnegative(),
        tokensP50: z.number().finite().nonnegative(),
        // Optional: receipts written before these statistics existed stay valid.
        cascadeEscalationRate: z.number().min(0).max(1).nullable().optional(),
        budgetExceededCount: z.number().int().nonnegative().optional(),
        wallMsP50: z.number().finite().nonnegative().optional(),
        wallMsP95: z.number().finite().nonnegative().optional(),
      })
      .strict(),
    thresholds: z
      .object({
        passRate: z.number().min(0).max(1),
        maxLatencyMsP50: z.number().int().positive().finite().optional(),
        maxTokensP50: z.number().int().positive().finite().optional(),
        maxCascadeEscalationRate: z.number().min(0).max(1).optional(),
        maxBudgetExceeded: z.number().int().nonnegative().optional(),
        maxWallMsP95: z.number().int().positive().finite().optional(),
        // Optional: receipts written before the slo fallback stay valid.
        sources: z
          .object({
            maxLatencyMsP50: z.enum(["bench", "slo"]).optional(),
            maxTokensP50: z.enum(["bench", "slo"]).optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    createdAt: z.string().min(1),
    // Optional: receipts written before ADR 0012 (amendment) stay valid.
    receiptId: z.string().min(1).max(200).optional(),
    objectiveVector: z
      .object({
        quality: z.number().finite(),
        cost: z.number().finite(),
        latencyP95: z.number().finite(),
      })
      .strict()
      .optional(),
    parentDigest: z.string().min(1).optional(),
    patch: z.record(z.string().min(1), z.record(z.string(), z.unknown())).optional(),
    signature: z
      .object({
        alg: z.literal(RELEASE_RECEIPT_ALG),
        kid: z.string().min(1),
        value: z.string().min(1),
      })
      .strict(),
    // Hybrid envelope (ADR 0080): the alg stays a free string so a future
    // third algorithm parses (verification ignores unknown entries).
    signatures: z
      .array(
        z
          .object({
            alg: z.string().min(1),
            kid: z.string().min(1),
            sig: z.string().min(1),
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict();

/**
 * Digest of a bench file: `sha256:<hex>` over its canonical JSON, the same
 * format as {@link computeFlowDigest} for flows. Pinning the bench file in
 * the receipt makes the exact gate definition (cases + thresholds)
 * verifiable later, not just the numbers it produced.
 */
export function computeBenchDigest(bench: BenchFile): string {
  return `sha256:${createHash("sha256")
    .update(canonicalizeForBundleHash(bench))
    .digest("hex")}`;
}

/** Input for {@link buildReleaseReceipt}: everything except the signature. */
export interface ReleaseReceiptInput {
  flowId: string;
  flowVersion: string;
  flowDigest: string;
  baseRef?: string;
  baseFlowVersion?: string;
  benchDigest: string;
  results: ReleaseStats;
  thresholds: ReleaseReceiptThresholds;
  createdAt: string;
  receiptId?: string;
  objectiveVector?: ReleaseObjectiveVector;
  parentDigest?: string;
  patch?: Record<string, Record<string, unknown>>;
}

/**
 * Builds the unsigned receipt document. Optional fields absent
 * at build time are omitted entirely rather than set to `undefined`, so the
 * canonical signing bytes stay stable.
 */
export function buildReleaseReceipt(
  input: ReleaseReceiptInput,
): Omit<FlowReleaseReceipt, "signature" | "signatures"> {
  return {
    type: RELEASE_RECEIPT_TYPE,
    version: RELEASE_RECEIPT_VERSION,
    flowId: input.flowId,
    flowVersion: input.flowVersion,
    flowDigest: input.flowDigest,
    ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
    ...(input.baseFlowVersion !== undefined
      ? { baseFlowVersion: input.baseFlowVersion }
      : {}),
    benchDigest: input.benchDigest,
    results: input.results,
    thresholds: input.thresholds,
    createdAt: input.createdAt,
    ...(input.receiptId !== undefined ? { receiptId: input.receiptId } : {}),
    ...(input.objectiveVector !== undefined
      ? { objectiveVector: input.objectiveVector }
      : {}),
    ...(input.parentDigest !== undefined ? { parentDigest: input.parentDigest } : {}),
    ...(input.patch !== undefined ? { patch: input.patch } : {}),
  };
}

/**
 * Canonical bytes covered by the signature: the receipt without its
 * `signature` and `signatures` fields, canonicalized exactly like evidence
 * bundles (`canonicalJson`). Verifiers must reproduce these bytes
 * identically. Excluding `signatures` keeps the hybrid envelope from signing
 * over itself; receipts without the field (every pre-PQ receipt) produce the
 * exact same bytes as before ADR 0080.
 */
export function releaseReceiptSigningBytes(
  receipt:
    | Omit<FlowReleaseReceipt, "signature" | "signatures">
    | FlowReleaseReceipt,
): string {
  const {
    signature: _signature,
    signatures: _signatures,
    ...unsigned
  } = receipt as FlowReleaseReceipt;
  return canonicalizeForBundleHash(unsigned);
}

/**
 * Signs a release receipt with an Ed25519 evidence key. The signature
 * covers the canonical bytes of the receipt without its signature fields;
 * the result satisfies {@link FlowReleaseReceiptSchema}.
 *
 * With a post-quantum key the receipt additionally carries the additive
 * `signatures[]` envelope of ADR 0080 — EdDSA and ML-DSA-65 over the SAME
 * bytes as the legacy `signature`. Without it the receipt stays
 * byte-identical to the pre-PQ form.
 */
export function signReleaseReceipt(
  unsigned: Omit<FlowReleaseReceipt, "signature" | "signatures">,
  key: Ed25519EvidenceKey,
  pqKey?: MlDsaEvidenceKey,
): FlowReleaseReceipt {
  const bytes = releaseReceiptSigningBytes(unsigned);
  return {
    ...unsigned,
    signature: { alg: RELEASE_RECEIPT_ALG, kid: key.kid, value: signEvidenceBytes(key, bytes) },
    ...(pqKey !== undefined
      ? { signatures: signHybrid(bytes, { ed25519: key, pq: pqKey }) }
      : {}),
  };
}

/**
 * Verifies the Ed25519 signature of a release receipt against a public key
 * (raw 32 bytes or a KeyObject). Never throws; malformed signatures simply
 * verify as `false`.
 *
 * When the receipt carries the hybrid `signatures[]` envelope (ADR 0080) it
 * is verified too, fail-closed: a present-but-invalid ML-DSA-65 entry, or a
 * present entry with no PQ key to check it against, fails the receipt even
 * though the legacy Ed25519 signature is valid. Pass `pqPublicKey` to verify
 * against a post-quantum key and `requirePq` to demand one.
 */
export function verifyReleaseReceiptSignature(
  receipt: FlowReleaseReceipt,
  publicKey: Uint8Array | KeyObject,
  options: {
    readonly pqPublicKey?: Uint8Array;
    readonly pqKid?: string;
    readonly requirePq?: boolean;
  } = {},
): boolean {
  const bytes = releaseReceiptSigningBytes(receipt);
  if (!verifyEvidenceBytes(publicKey, bytes, receipt.signature.value)) {
    return false;
  }
  // The envelope's EdDSA entry must carry the same kid as the legacy field —
  // both are written by the same signer over the same bytes.
  return verifyHybrid(bytes, receipt.signatures, {
    ed25519: { publicKey, kid: receipt.signature.kid },
    ...(options.pqPublicKey !== undefined
      ? {
          pq: {
            publicKey: options.pqPublicKey,
            ...(options.pqKid !== undefined ? { kid: options.pqKid } : {}),
          },
        }
      : {}),
    ...(options.requirePq !== undefined
      ? { requirePq: options.requirePq }
      : {}),
  }).valid;
}
