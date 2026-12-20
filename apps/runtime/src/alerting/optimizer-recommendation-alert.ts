// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Alerting rule: the optimizer recommends a variant (ADR 0012, amendment).
 *
 * The optimizer never publishes; a human does. Somebody therefore has to learn
 * that a recommendation is waiting, also for scheduled runs nobody watches.
 * One event per run, whatever happened to the canary. It carries ids and
 * scores, never a prompt or an answer.
 *
 * The parameters are structural subsets of the optimizer types, so the
 * alerting module keeps its dependency direction (see control-status-alert.ts).
 */

import { alertingActive, emitAlert } from "./alert-dispatcher.js";

export interface RecommendationRunLike {
  id: string;
  flowId: string;
  baselineScore?: number;
  candidateVersion?: number;
  canaryRegistered?: boolean;
  canaryGateReason?: string;
}

export interface RecommendedVariantLike {
  label: string;
  avgScore?: number;
}

function canaryState(run: RecommendationRunLike): string {
  if (run.canaryRegistered === true) return "running";
  return run.canaryGateReason !== undefined ? "refused" : "not requested";
}

/** Emits one `optimizer_recommendation` event for a run. Never throws. */
export function alertOptimizerRecommendation(
  run: RecommendationRunLike,
  variant: RecommendedVariantLike,
): void {
  if (!alertingActive()) return;
  emitAlert({
    type: "optimizer_recommendation",
    severity: "info",
    // Per run: a later recommendation for the flow is news, not a repeat.
    key: `${run.flowId} (${run.id})`,
    summary:
      `The optimizer recommends variant "${variant.label}" for flow "${run.flowId}". ` +
      "It goes live only when you promote it in Control under Optimizer.",
    fields: {
      flow: run.flowId,
      run: run.id,
      variant: variant.label,
      score: variant.avgScore,
      baselineScore: run.baselineScore,
      canary: canaryState(run),
      canaryVersion: run.candidateVersion,
      canaryRefusedBecause: run.canaryGateReason,
    },
  });
}
