// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * In-process executor for replays, optimizer evaluations, shadow runs and the
 * bench cases of the release gate (`src/bootstrap/replay-executor.ts`).
 *
 * Every run passes execution admission like a request does and runs with side
 * effects suppressed. It reports token usage and cost: the optimizer's cost
 * objective and the token thresholds of a bench file are measured on them.
 *
 * No `any` at module boundaries.
 */

import {
  requireExecutionAdmission,
  type ExecutionAdmissionService,
} from "../graph/execution-admission.js";
import { verifyExecutionContext } from "../graph/verified-execution-context.js";
import type { GraphEngineService } from "../graph/graph-engine.js";
import type { ReplayExecutor } from "../graph/replay.js";
import type { RequestContext } from "../types/monitoring.js";
import type { TokenUsage } from "../types/openai.js";

export interface ReplayExecutorDeps {
  graphEngine: Pick<GraphEngineService, "executeFlow">;
  /** Read per run: admission is built after the engine. */
  admission: () => Pick<ExecutionAdmissionService, "admit"> | undefined;
}

export function createReplayExecutor({
  graphEngine,
  admission,
}: ReplayExecutorDeps): ReplayExecutor {
  return async (flowId, msgs, md) => {
    const meta = { ...(md ?? {}) };
    const token =
      typeof meta.__token === "string" ? (meta.__token as string) : "";
    delete meta.__token;
    const hasVerifiedContext = Object.hasOwn(meta, "__verifiedContext");
    const verified = hasVerifiedContext
      ? verifyExecutionContext(meta.__verifiedContext, process.env.AGENT_TRANSACTION_SECRET)
      : undefined;
    delete meta.__verifiedContext;
    if (hasVerifiedContext && verified === undefined) {
      throw new Error("Replay execution context attestation is invalid or unavailable.");
    }
    const replayCtx: RequestContext = {
      ssoToken: token,
      executionId: crypto.randomUUID(),
      // Replay and shadow runs re-execute for comparison only (see
      // RequestContext.suppressSideEffects).
      suppressSideEffects: true,
      ...(verified?.claims !== undefined ? { claims: verified.claims } : {}),
      ...(verified?.clientId !== undefined ? { clientId: verified.clientId } : {}),
      ...(verified?.userId !== undefined ? { userId: verified.userId } : {}),
      ...(verified?.userEmail !== undefined ? { userEmail: verified.userEmail } : {}),
      ...(verified?.role !== undefined ? { role: verified.role } : {}),
      ...(verified?.groups !== undefined ? { groups: verified.groups } : {}),
      requestParams: meta,
    };
    const replayAdmission = admission();
    if (replayAdmission === undefined) {
      throw new Error("Replay execution admission has not been configured.");
    }
    await requireExecutionAdmission(replayAdmission, flowId, replayCtx);
    let text = "";
    let usage: TokenUsage | undefined;
    await graphEngine.executeFlow(
      flowId,
      msgs,
      replayCtx,
      async (chunk) => {
        const content = chunk.choices[0]?.delta?.content;
        if (typeof content === "string") text += content;
      },
      async (u) => {
        usage = u;
      },
      undefined,
    );
    // The optimizer's cost objective and the token thresholds of the release
    // gate are measured on these values.
    return {
      text,
      ...(usage !== undefined ? { usage } : {}),
      ...(usage?.cost_usd !== undefined ? { cost: usage.cost_usd } : {}),
    };
  };
}
