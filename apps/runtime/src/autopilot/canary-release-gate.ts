// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Canary release gate (`src/autopilot/canary-release-gate.ts`)
 *
 * The governance step ADR 0012 (amendment) puts before every autonomous
 * release: a candidate the optimizer proposes must clear the release gate of
 * `eval/flow-release.ts` against the flow's bench file BEFORE it gets any
 * traffic. Only on a pass is a signed release receipt created — the same
 * `FlowReleaseReceipt` the CLI issues, extended with the candidate's
 * objective vector, the digest of the parent revision and the patch — and
 * the canary registration references its receipt id.
 *
 * Fail closed: a missing evidence signing key, a missing (or invalid, or
 * unreviewed) bench file, or a failing threshold means NO canary; the
 * reason is returned so the caller records it on the autopilot run.
 *
 * The candidate is not published, so the bench cases run against a temporary
 * registration of exactly the definition the receipt certifies, under its own
 * version id. A live version of the flow cannot be tested by mistake.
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
  RECEIPTS_DIR_NAME,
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
import type {
  CandidateReleaseOutcome,
  CandidateReleaseRequest,
  OptimizationRun,
} from "../graph/flow-optimizer.js";
import { materializeStoredFlow } from "../graph/flow-registry-composite.js";
import { computeFlowDigest } from "../graph/flow-revision.js";
import { versionedFlowId } from "../graph/versioned-flow-id.js";
import type { Ed25519EvidenceKey } from "../observability/evidence-key.js";
import type { MlDsaEvidenceKey } from "../observability/evidence-key-pq.js";
import type { Logger } from "../observability/logger.js";
import type { FlowDefinition } from "../types/flow.js";
import { resolveConfigFile } from "../util/parse-flow-file.js";

/** Injectable release gate — see {@link createCanaryReleaseGate}. */
export type CanaryReleaseGate = (
  ctx: CandidateReleaseRequest,
) => Promise<CandidateReleaseOutcome>;

export interface CanaryReleaseGateDeps {
  /** Flows directory: bench files live in `bench/`, receipts in `receipts/`. */
  flowsDir: string;
  /**
   * Directory the passing receipts are persisted under (`<dir>/receipts/`).
   * Defaults to `flowsDir`. Set it to a writable path when the flows
   * directory is mounted read-only — the gate still refuses (fail closed)
   * when the receipts directory cannot be written.
   */
  receiptsDir?: string;
  /** Makes a definition runnable under its id until the returned disposer runs. */
  registerFlow?: (def: FlowDefinition) => () => void;
  /** Executor the bench cases run with; absent → every gate run fails closed. */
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
 * front labelled with the candidate. Absent when the run recorded no
 * front (single-objective runs) or the winner is not on it.
 */
function winnerObjectiveVector(
  run: OptimizationRun,
): ReleaseObjectiveVector | undefined {
  const front = run.objectiveFront;
  const label = run.candidateVariant;
  if (front === undefined || label === undefined) return undefined;
  return front.find((c) => c.label === label)?.vector;
}

/** Atomically persists a passing receipt under `<baseDir>/receipts/`. */
async function writeReceiptFile(
  baseDir: string,
  fileName: string,
  receipt: FlowReleaseReceipt,
): Promise<string> {
  const dir = path.join(baseDir, RECEIPTS_DIR_NAME);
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
  const {
    flowsDir,
    receiptsDir = flowsDir,
    registerFlow,
    executor,
    evidenceKey,
    evidencePqKey,
    logger,
  } = deps;

  const fail = (flowId: string, reason: string): CandidateReleaseOutcome => {
    const full = `${reason} — canary registration refused (fail closed)`;
    logger?.warn("[Autopilot] Release gate refused the candidate", {
      flowId,
      reason: full,
    });
    return { ok: false, reason: full };
  };

  return async ({
    flowId,
    candidateVersion,
    definition,
    parent,
    patch,
    optimizerRun,
  }) => {
    // Fail closed on the two preconditions the governance chain names
    // explicitly, before running any case.
    if (evidenceKey === undefined) {
      return fail(
        flowId,
        "no evidence signing key configured (EVIDENCE_SIGNING_KEY)",
      );
    }
    if (executor === undefined) {
      return fail(flowId, "no bench executor available for the release gate");
    }

    if (registerFlow === undefined) {
      return fail(flowId, "this runtime cannot run an unpublished candidate");
    }

    // Same rule as the CLI: an unversioned flow cannot be certified.
    const flowVersion = metadataVersion(definition);
    if (flowVersion === undefined) {
      return fail(
        flowId,
        "cannot sign a release receipt: the flow has no metadata.version",
      );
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
      return fail(
        flowId,
        `bench file has unready cases: ${unready.join("; ")}`,
      );
    }

    // Run the gate itself: bench cases → statistics → thresholds (bench
    // wins, the flow's slo fills the latency/token gaps it leaves open).
    const candidateId = versionedFlowId(flowId, candidateVersion);
    const dispose = registerFlow({
      ...materializeStoredFlow(definition, flowsDir, logger),
      id: candidateId,
    });
    let benchRun: Awaited<ReturnType<typeof runBenchCases>>;
    try {
      benchRun = await runBenchCases(
        bench,
        (_flow, messages, metadata, request) =>
          executor(candidateId, messages, metadata, request),
        2,
      );
    } finally {
      dispose();
    }
    const { report, stats: caseStats } = benchRun;
    const stats = aggregateStats(report, caseStats);
    const resolved = resolveReleaseThresholds(bench.thresholds, definition.slo);
    const failures = evaluateThresholds(stats, resolved.thresholds);
    if (failures.length > 0) {
      return fail(flowId, `release gate failed: ${failures.join("; ")}`);
    }

    const objectiveVector = winnerObjectiveVector(optimizerRun);
    const receiptId = randomUUID();
    const receipt = signReleaseReceipt(
      buildReleaseReceipt({
        flowId,
        flowVersion,
        flowDigest: computeFlowDigest(definition),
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
        parentDigest: computeFlowDigest(parent),
        ...(patch !== undefined ? { patch } : {}),
      }),
      evidenceKey,
      evidencePqKey,
    );

    const receiptPath = await writeReceiptFile(
      receiptsDir,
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
