// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Agent inventory route (`src/routes/agents.ts`)
 *
 *   GET /monitoring/agents — every agent of the loaded flows with its limits,
 *   its tools, what it did recently and the checks it passes [monitoring:read]
 *
 * Built per request, so a reloaded flow or policy shows at once. What an agent
 * did comes from the debug-trace buffer of this replica. A caller whose verified
 * token names a tenant gets numbers from that tenant's executions only, as in
 * `/monitoring/failure-attribution`.
 */

import { Hono } from "hono";
import type { EvalRunHistory } from "../eval/eval-run-history.js";
import { buildAgentInventory, type AgentInventoryInput } from "../graph/agent-inventory.js";
import type { ApprovalRuleReport } from "../graph/approval-rule-scan.js";
import type { FlowRegistry } from "../graph/flow-parser/loader.js";
import { createOperatorAuthorizer, type OperatorAuthorizer } from "../middleware/operator-rbac.js";
import type { DebugTraceStore } from "../monitoring/debug-trace-store.js";
import type { BehaviourMonitor } from "../observability/behaviour-monitor.js";
import type { ExecutionFeedbackStore } from "../feedback/execution-feedback.js";
import type { RedTeamEngine } from "../security/red-team-engine.js";
import type { DebugTrace } from "../types/debug-trace.js";
import { traceTenantId } from "./failure-attribution.js";

/** The same window the failure attribution reads. */
const WINDOW = 200;
/** Older ratings say little about the flow as it is now. */
const FEEDBACK_DAYS = 30;

export interface AgentsRouterDeps {
  flowRegistry: Pick<FlowRegistry, "list">;
  debugStore: DebugTraceStore;
  approvalRuleReport: () => ApprovalRuleReport;
  approvalGateEnabled: boolean;
  behaviour?: Pick<BehaviourMonitor, "status">;
  evalHistory?: Pick<EvalRunHistory, "latestFor">;
  /** Absent = the red-team engine is switched off. */
  redTeam?: Pick<RedTeamEngine, "listRuns">;
  feedback?: Pick<ExecutionFeedbackStore, "summary">;
  defaultMaxToolSteps: number;
  authRequired?: boolean;
  operatorAuth?: OperatorAuthorizer;
}

export function createAgentsRouter(deps: AgentsRouterDeps): Hono {
  const router = new Hono();
  const operatorAuth =
    deps.operatorAuth ?? createOperatorAuthorizer({ authRequired: deps.authRequired ?? false });

  router.get("/monitoring/agents", async (ctx) => {
    const auth = await operatorAuth.authorize(
      ctx.req.header("Authorization"),
      ctx.req.query("token"),
      "monitoring:read",
    );
    if (!auth.ok) {
      return ctx.json(
        { error: { message: "Unauthorized monitoring access.", type: "authentication_error" } },
        401,
      );
    }
    const tenant = auth.actor?.tenantId;
    const traces = deps.debugStore
      .listRecent(WINDOW)
      .map((summary) => deps.debugStore.getTrace(summary.execution_id))
      .filter((t): t is DebugTrace => t !== undefined)
      .filter((t) => tenant === undefined || traceTenantId(t) === tenant);

    const flows = deps.flowRegistry.list();
    const evals: Map<string, { passed: number; failed: number }> = new Map();
    await Promise.all(
      flows.map(async (flow) => {
        const run = await deps.evalHistory?.latestFor(flow.id);
        if (run !== undefined) {
          evals.set(flow.id, { passed: run.report.passed, failed: run.report.failed });
        }
      }),
    );

    const redTeam: Map<string, number | undefined> = new Map();
    // Newest first, so the first completed run of a flow is its latest.
    for (const run of deps.redTeam?.listRuns() ?? []) {
      if (run.status === "completed" && !redTeam.has(run.flowId)) {
        // A run in which no attack could be judged reports a rate of 0 as well.
        redTeam.set(run.flowId, run.blocks + run.bypasses > 0 ? run.bypassRate : undefined);
      }
    }
    // Ratings are one check of many: without them the rest is still worth showing.
    const ratings = await deps.feedback
      ?.summary({
        since: new Date(Date.now() - FEEDBACK_DAYS * 86_400_000).toISOString(),
        ...(tenant !== undefined ? { tenantId: tenant } : {}),
      })
      .catch(() => undefined);

    const input: AgentInventoryInput = {
      flows,
      traces,
      approvals: deps.approvalRuleReport(),
      approvalGateEnabled: deps.approvalGateEnabled,
      ...(deps.behaviour !== undefined ? { behaviour: deps.behaviour.status() } : {}),
      evals,
      ...(deps.redTeam !== undefined ? { redTeam } : {}),
      ...(ratings !== undefined
        ? { feedback: new Map(ratings.map((r) => [r.flowId, { up: r.up, down: r.down }])) }
        : {}),
      defaultMaxToolSteps: deps.defaultMaxToolSteps,
    };
    return ctx.json({
      generatedAt: new Date().toISOString(),
      window: { executions: traces.length, tenantScoped: tenant !== undefined },
      agents: buildAgentInventory(input),
    });
  });

  return router;
}
