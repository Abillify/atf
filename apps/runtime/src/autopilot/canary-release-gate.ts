// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Canary release gate (`src/autopilot/canary-release-gate.ts`)
 *
 * The governance step ADR 0012 (amendment) inserts between "the optimizer
 * promoted a candidate" and "the autopilot registers it as a canary": the
 * candidate must clear the release gate of `eval/flow-release.ts` against
 * the flow's bench file. Only on a pass is a signed release receipt
 * created — the same `FlowReleaseReceipt` the CLI issues, extended with the
 * candidate's objective vector, the digest of the parent revision and the
 * patch — and the canary registration references its receipt id.
 *
 * Fail closed: a missing evidence signing key, a missing (or invalid, or
 * unreviewed) bench file, or a failing threshold means NO canary; the
 * reason is returned so the caller records it on the autopilot run.
 *
 * The bench cases run through the injected executor — in production the
 * in-process replay executor, which executes the flow exactly as the
 * optimizer just published it. The CLI's revision-binding check has no
 * in-process equivalent: the executor runs the very registry the promotion
 * wrote to, so the binding is structural rather than observed.
 *
 * Passing receipts are persisted under `<flowsDir>/receipts/` so the
 * receipt id a canary (and, later, a rollback audit event) references
 * resolves to a verifiable document.
 *
 * No `any` at module boundaries.
 */

import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import {
  BENCH_DIR_NAME,
  BENCH_FILE_SUFFIX,
  loadBenchFile,
  unreadyCases,
  type BenchFile,
} from "../eval/bench-contract.js";
import {
  aggregateStats,
  buildReleaseReceipt,
  computeBenchDigest,
  evaluateThresholds,
  resolveReleaseThresholds,
  runBenchCases,
  signReleaseReceipt,
  type FlowReleaseReceipt,
  type ReleaseObjectiveVector,
  type ReleaseReceiptThresholds,
} from "../eval/flow-release.js";
import type { FlowExecutor } from "../eval/eval-runner.js";
import type { OptimizationRun } from "../graph/flow-optimizer.js";
import { computeFlowDigest } from "../graph/flow-revision.js";
import type { FlowStore } from "../graph/flow-store.js";
import type { Ed25519EvidenceKey } from "../observability/evidence-key.js";
import type { MlDsaEvidenceKey } from "../observability/evidence-key-pq.js";
import type { Logger } from "../observability/logger.js";
import type { FlowDefinition } from "../types/flow.js";
import { resolveConfigFile } from "../util/parse-flow-file.js";

/** What the gate is asked about: one promoted candidate of a finished run. */
export interface CanaryGateContext {
  flowId: string;
  /** Published version number the optimizer promoted the candidate to. */
  candidateVersion: number;
  /** The finished optimizer run the candidate came from (patch, objective front). */
  optimizerRun: OptimizationRun;
}

/** Gate verdict: a receipt id on a pass, the refusal reason otherwise. */
export type CanaryGateOutcome =
  | { ok: true; receiptId: string }
  | { ok: false; reason: string };

/** Injectable release gate — see {@link createCanaryReleaseGate}. */
export type CanaryReleaseGate = (ctx: CanaryGateContext) => Promise<CanaryGateOutcome>;

export interface CanaryReleaseGateDeps {
  /** Flows directory: bench files live in `bench/`, receipts in `receipts/`. */
  flowsDir: string;
  flowStore: FlowStore;
  /** Executor the bench cases run against; absent → every gate run fails closed. */
  executor?: FlowExecutor;
  /** Ed25519 evidence key for signing; absent → every gate run fails closed. */
  evidenceKey?: Ed25519EvidenceKey;
  /**
   * Post-quantum companion key (ADR 0080): when set alongside an evidence
   * key, every receipt the gate issues carries the hybrid `signatures[]`
   * envelope. Absent → receipts stay Ed25519-only, byte-identical.
   */
  evidencePqKey?: MlDsaEvidenceKey;
  logger?: Logger;
}

/** File name a passing candidate's receipt is persisted under. */
export function releaseReceiptFileName(
  flowId: string,
  candidateVersion: number,
): string {
  return `${flowId.replace(/[^a-zA-Z0-9._-]/g, "_")}@${candidateVersion}.release-receipt.json`;
}

/** `metadata.version` as a non-empty string, mirroring the CLI's rule. */
function metadataVersion(flow: FlowDefinition): string | undefined {
  const raw = flow.metadata?.version;
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return undefined;
}

/**
 * The winning candidate's objective vector: the entry of the run's Pareto
 * front labelled with the promoted variant. Absent when the run recorded no
 * front (single-objective runs) or the winner is not on it.
 */
function winnerObjectiveVector(
  run: OptimizationRun,
): ReleaseObjectiveVector | undefined {
  const front = run.objectiveFront;
  const label = run.promotedVariant ?? run.fieldSearchWinner;
  if (front === undefined || label === undefined) return undefined;
  return front.find((c) => c.label === label)?.vector;
}

/**
 * `sha256:<hex>` digest of the revision the candidate was published on top
 * of (`candidateVersion - 1`). Best-effort: a store that cannot list
 * versions, or a first version without a parent, simply records no digest.
 */
async function parentRevisionDigest(
  flowStore: FlowStore,
  flowId: string,
  candidateVersion: number,
  logger?: Logger,
): Promise<string | undefined> {
  try {
    const versions = await flowStore.listVersions(flowId);
    const parent = versions.find((v) => v.version === candidateVersion - 1);
    return parent !== undefined ? computeFlowDigest(parent.definition) : undefined;
  } catch (err) {
    logger?.warn("[Autopilot] Could not read parent revision for the release receipt", {
      flowId,
      candidateVersion,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** Atomically persists a passing receipt under `<flowsDir>/receipts/`. */
async function writeReceiptFile(
  flowsDir: string,
  fileName: string,
  receipt: FlowReleaseReceipt,
): Promise<string> {
  const dir = path.join(flowsDir, "receipts");
  const filePath = path.join(dir, fileName);
  const tmpPath = `${filePath}.tmp-autopilot`;
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf-8");
  await fs.promises.rename(tmpPath, filePath);
  return filePath;
}

/**
 * Builds the {@link CanaryReleaseGate} the autopilot runs before every
 * canary registration. The returned function never throws for expected
 * refusals (missing key, missing/invalid bench file, failing thresholds) —
 * it resolves `{ ok: false, reason }`. Unexpected errors (an executor
 * failure, an unwritable receipts directory) propagate; the engine treats
 * them as a gate failure and refuses the canary (fail closed).
 */
export function createCanaryReleaseGate(
  deps: CanaryReleaseGateDeps,
): CanaryReleaseGate {
  const { flowsDir, flowStore, executor, evidenceKey, evidencePqKey, logger } =
    deps;

  const fail = (flowId: string, reason: string): CanaryGateOutcome => {
    const full = `${reason} — canary registration refused (fail closed)`;
    logger?.warn("[Autopilot] Release gate refused the candidate", {
      flowId,
      reason: full,
    });
    return { ok: false, reason: full };
  };

  return async ({ flowId, candidateVersion, optimizerRun }) => {
    // Fail closed on the two preconditions the governance chain names
    // explicitly, before touching the flow store or running any case.
    if (evidenceKey === undefined) {
      return fail(flowId, "no evidence signing key configured (EVIDENCE_SIGNING_KEY)");
    }
    if (executor === undefined) {
      return fail(flowId, "no bench executor available for the release gate");
    }

    let published: FlowDefinition | null | undefined;
    try {
      published = (await flowStore.get(flowId))?.published;
    } catch (err) {
      return fail(
        flowId,
        `flow store lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (published === null || published === undefined) {
      return fail(flowId, `flow "${flowId}" has no published definition`);
    }
    // Same rule as the CLI: an unversioned flow cannot be certified.
    const flowVersion = metadataVersion(published);
    if (flowVersion === undefined) {
      return fail(flowId, "cannot sign a release receipt: the flow has no metadata.version");
    }

    const benchPath = resolveConfigFile(
      path.join(flowsDir, BENCH_DIR_NAME),
      `${flowId}${BENCH_FILE_SUFFIX}`,
    );
    if (benchPath === null) {
      return fail(
        flowId,
        `no bench file for flow "${flowId}" (expected ${BENCH_DIR_NAME}/${flowId}${BENCH_FILE_SUFFIX}.yaml)`,
      );
    }
    let bench: BenchFile;
    try {
      bench = loadBenchFile(benchPath);
    } catch (err) {
      return fail(
        flowId,
        `bench file invalid: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const unready = unreadyCases(bench);
    if (unready.length > 0) {
      return fail(flowId, `bench file has unready cases: ${unready.join("; ")}`);
    }

    // Run the gate itself: bench cases → statistics → thresholds (bench
    // wins, the flow's slo fills the latency/token gaps it leaves open).
    const { report, stats: caseStats } = await runBenchCases(bench, executor, 2);
    const stats = aggregateStats(report, caseStats);
    const resolved = resolveReleaseThresholds(bench.thresholds, published.slo);
    const failures = evaluateThresholds(stats, resolved.thresholds);
    if (failures.length > 0) {
      return fail(flowId, `release gate failed: ${failures.join("; ")}`);
    }

    const objectiveVector = winnerObjectiveVector(optimizerRun);
    const parentDigest = await parentRevisionDigest(
      flowStore,
      flowId,
      candidateVersion,
      logger,
    );
    const receiptId = randomUUID();
    const receipt = signReleaseReceipt(
      buildReleaseReceipt({
        flowId,
        flowVersion,
        flowDigest: computeFlowDigest(published),
        benchDigest: computeBenchDigest(bench),
        results: stats,
        thresholds: {
          ...resolved.thresholds,
          ...(Object.keys(resolved.sources).length > 0
            ? { sources: resolved.sources }
            : {}),
        } satisfies ReleaseReceiptThresholds,
        createdAt: new Date().toISOString(),
        receiptId,
        ...(objectiveVector !== undefined ? { objectiveVector } : {}),
        ...(parentDigest !== undefined ? { parentDigest } : {}),
        ...(optimizerRun.fieldPatches !== undefined
          ? { patch: optimizerRun.fieldPatches }
          : {}),
      }),
      evidenceKey,
      evidencePqKey,
    );

    const receiptPath = await writeReceiptFile(
      flowsDir,
      releaseReceiptFileName(flowId, candidateVersion),
      receipt,
    );
    logger?.info("[Autopilot] Release gate passed — signed receipt issued", {
      flowId,
      candidateVersion,
      receiptId,
      receiptPath,
    });
    return { ok: true, receiptId };
  };
}
