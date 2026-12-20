// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Autonomous release of an optimizer candidate
 * (`src/autopilot/candidate-release.ts`)
 *
 * The only way from "the optimizer found a better variant" to live traffic
 * without a human (ADR 0012, amendment): release gate → signed receipt →
 * canary entry. The optimizer calls it for every `autoPromote` run, whether
 * the run was started by the autopilot, the scheduler or the HTTP API, so no
 * caller can skip the gate. The stable version is never touched; making the
 * candidate the published version stays a human decision.
 *
 * No `any` at module boundaries.
 */

import type { CanaryManager } from "../graph/canary.js";
import type { CandidateRelease } from "../graph/flow-optimizer.js";
import type { AuditLog } from "../observability/audit-log.js";
import type { Logger } from "../observability/logger.js";
import type { CanaryRegistrar } from "./canary-registrar.js";
import type { CanaryReleaseGate } from "./canary-release-gate.js";

/** Share of the traffic an automatically released candidate gets. */
export const CANDIDATE_TRAFFIC_PERCENT = 10;

export interface CandidateReleaseDeps {
  gate: CanaryReleaseGate;
  registrar: CanaryRegistrar;
  canaryManager: Pick<CanaryManager, "status">;
  /** Makes the new candidate version runnable (see `canary-candidates.ts`). */
  refreshCandidates?: () => Promise<void>;
  auditLog?: AuditLog;
  logger?: Logger;
}

export function createCandidateRelease(deps: CandidateReleaseDeps): CandidateRelease {
  const { gate, registrar, canaryManager, refreshCandidates, auditLog, logger } = deps;

  return async (request) => {
    const { flowId, candidateVersion, optimizerRun } = request;
    // An entry without a receipt was written by an operator; it is theirs.
    const manual = canaryManager
      .status()
      .find((d) => d.flow === flowId && d.receiptId === undefined);
    if (manual !== undefined) {
      const reason =
        `canary.yaml already routes traffic of "${flowId}" to "${manual.candidate}" ` +
        "— a manual deployment is never replaced automatically";
      logger?.warn("[Autopilot] Candidate not released", { flowId, candidateVersion, reason });
      return { ok: false, reason };
    }

    const outcome = await gate(request);
    if (!outcome.ok) return outcome;

    await registrar({
      flowId,
      candidateVersion,
      trafficPercent: CANDIDATE_TRAFFIC_PERCENT,
      receiptId: outcome.receiptId,
    });
    await refreshCandidates?.();

    auditLog?.record({
      actor: "optimizer",
      role: "system",
      action: "canary.registered",
      target: flowId,
      details: {
        candidateVersion,
        trafficPercent: CANDIDATE_TRAFFIC_PERCENT,
        receiptId: outcome.receiptId,
        optimizerRunId: optimizerRun.id,
      },
    });
    return outcome;
  };
}
