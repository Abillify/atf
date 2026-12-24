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
import type { DebugTrace } from "../types/debug-trace.js";
import { traceTenantId } from "./failure-attribution.js";

/** The same window the failure attribution reads. */
const WINDOW = 200;

export interface AgentsRouterDeps {
  flowRegistry: Pick<FlowRegistry, "list">;
  debugStore: DebugTraceStore;
  approvalRuleReport: () => ApprovalRuleReport;
  approvalGateEnabled: boolean;
  behaviour?: Pick<BehaviourMonitor, "status">;
  evalHistory?: Pick<EvalRunHistory, "latestFor">;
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

    const input: AgentInventoryInput = {
      flows,
      traces,
      approvals: deps.approvalRuleReport(),
      approvalGateEnabled: deps.approvalGateEnabled,
      ...(deps.behaviour !== undefined ? { behaviour: deps.behaviour.status() } : {}),
      evals,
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
