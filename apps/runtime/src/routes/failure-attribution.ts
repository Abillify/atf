// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Failure Attribution Route (`src/routes/failure-attribution.ts`)
 *
 * Read-only operator view over the debug-trace window (ADR 0079, WS25-T06):
 * which executions in the buffer look like failures, attributed to which
 * class, and what the per-flow/per-node counts are. Nothing is stored —
 * attribution is computed on demand over the executions currently resident
 * in the debug trace ring buffer, joined with feedback rows by execution id.
 * When a trace ages out of the buffer, its attribution ages out with it.
 *
 *   GET /monitoring/failure-attribution?flowId=&since=&limit=
 *
 * Guard: `monitoring:read`, exactly like the debug traces it reads.
 *
 * Tenant separation: the caller's tenant is the one their VERIFIED JWT
 * asserts (`actor.tenantId`, see middleware/operator-rbac.ts). A tenant-
 * scoped caller only ever sees executions whose trace recorded the same
 * tenant (`context.jwt_claims` → `context.client_id`, else `default`). A
 * cross-tenant operator — a shared static token or an open plane — carries
 * no tenant claim and keeps the whole window, matching how the debug traces
 * themselves are gated. The response never contains another tenant's
 * executions, ids included.
 *
 * Selection (ADR 0079 Context): an execution is a candidate when its trace
 * ended with `status: "error"`, any node's groundedness gate failed
 * (`groundedness.passed === false` — the gate verdict is the threshold,
 * WS25-T02), or the execution carries negative (thumbs-down) feedback.
 * Candidates are attributed with the deterministic rule table; the class
 * may still be `unknown` — that is the honest baseline.
 *
 * Refinement (`?refine=true`, ADR 0079 Decision 4, WS25-T07): for executions
 * the deterministic rules left `unknown`, the existing trace analyzer may add
 * an advisory `refined_hint`. The class stays `unknown` — refinement never
 * changes a counted number, so aggregation is identical with and without it.
 * Opt-in per request, one analyzer call per unknown execution; a failed call
 * leaves that execution unrefined and is reported in `window.refine_errors`.
 *
 * No `any` at module boundaries.
 */

import { Hono } from "hono";
import type { DebugTraceStore } from "../monitoring/debug-trace-store.js";
import { traceBelongsToFlow } from "../monitoring/run-sample.js";
import {
  createOperatorAuthorizer,
  type OperatorAuthorizer,
} from "../middleware/operator-rbac.js";
import { resolveTenantClaim } from "../middleware/auth.js";
import type { ExecutionFeedbackStore } from "../feedback/execution-feedback.js";
import type { TraceAnalysis, TraceAnalyzer } from "../graph/trace-analyzer.js";
import type { DebugTrace } from "../types/debug-trace.js";
import {
  aggregateAttributions,
  attributeExecution,
  type AttributionRecord,
  type ExecutionAttribution,
} from "../eval/failure-attribution.js";

export interface FailureAttributionRouterDeps {
  debugStore: DebugTraceStore;
  /** Absent ≡ no feedback join: selection uses trace signals only. */
  feedbackStore?: ExecutionFeedbackStore;
  /** Needed for `?refine=true`; absent ≡ refinement unavailable (503). */
  traceAnalyzer?: TraceAnalyzer;
  authRequired?: boolean;
  operatorAuth?: OperatorAuthorizer;
}

/** The tenant a trace was recorded under — same precedence as the caller's. */
export function traceTenantId(trace: DebugTrace): string {
  return (
    resolveTenantClaim(trace.context.jwt_claims ?? null) ??
    trace.context.client_id ??
    "default"
  );
}

/**
 * Advisory LLM hint for an `unknown` execution (ADR 0079 Decision 4). The
 * analyzer's findings are the evidence; the class is never taken from here.
 */
interface RefinedHint {
  summary: string;
  root_cause?: string;
  findings: {
    category: string;
    severity: string;
    node_id?: string;
    observation: string;
    evidence?: string;
  }[];
}

/** One candidate execution with its attribution and joined feedback. */
interface AttributionView {
  execution_id: string;
  flow_id: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  attribution: ExecutionAttribution;
  feedback?: { rating: string; reasons: string[] };
  /** Present only with `refine=true` on an `unknown` execution. */
  refined_hint?: RefinedHint;
}

/** Narrows a TraceAnalysis to the advisory hint shape. */
function toRefinedHint(analysis: TraceAnalysis): RefinedHint {
  return {
    summary: analysis.summary,
    ...(analysis.rootCause !== undefined ? { root_cause: analysis.rootCause } : {}),
    findings: analysis.findings.map((f) => ({
      category: f.category,
      severity: f.severity,
      ...(f.nodeId !== undefined ? { node_id: f.nodeId } : {}),
      observation: f.observation,
      ...(f.evidence !== undefined ? { evidence: f.evidence } : {}),
    })),
  };
}

/** Merged feedback view: rating is always known when rows exist. */
type MergedFeedback = { rating: "up" | "down"; reasons: string[] };

/**
 * Merge the feedback rows one execution carries (one per rating user) into
 * the single view attribution reads: `down` wins over `up`, reasons union.
 */
function mergeFeedback(
  rows: { rating: string; reasons: readonly string[] }[],
): MergedFeedback | undefined {
  if (rows.length === 0) return undefined;
  const reasons = [...new Set(rows.flatMap((r) => r.reasons))];
  const rating: "up" | "down" = rows.some((r) => r.rating === "down") ? "down" : "up";
  return { rating, reasons };
}

export function createFailureAttributionRouter(
  deps: FailureAttributionRouterDeps,
): Hono {
  const router = new Hono();
  const { debugStore, feedbackStore, traceAnalyzer } = deps;
  const authRequired = deps.authRequired ?? false;
  const operatorAuth =
    deps.operatorAuth ?? createOperatorAuthorizer({ authRequired });

  router.get("/monitoring/failure-attribution", async (ctx) => {
    const result = await operatorAuth.authorize(
      ctx.req.header("Authorization"),
      ctx.req.query("token"),
      "monitoring:read",
    );
    if (!result.ok) {
      return ctx.json(
        {
          error: {
            message: "Unauthorized monitoring access.",
            type: "authentication_error",
          },
        },
        401,
      );
    }

    // Refinement is opt-in per request and needs an analyzer (LLM).
    const refine = ctx.req.query("refine") === "true";
    if (refine && traceAnalyzer === undefined) {
      return ctx.json(
        {
          error: {
            message:
              "refine=true requires a trace analyzer (a configured analysis model)",
            type: "not_configured",
          },
        },
        503,
      );
    }

    const rawLimit = Number.parseInt(ctx.req.query("limit") ?? "50", 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 200)
      : 50;

    const flowId = ctx.req.query("flowId");
    const since = ctx.req.query("since");
    const sinceMs =
      since === undefined || since === "" ? undefined : Date.parse(since);
    if (since !== undefined && since !== "" && Number.isNaN(sinceMs)) {
      return ctx.json(
        {
          error: {
            message: "since must be an ISO-8601 timestamp",
            type: "invalid_request_error",
          },
        },
        400,
      );
    }

    // Tenant scope from the verified credential (see module docs). An actor
    // without a tenant claim is a cross-tenant operator and sees the window.
    const callerTenant = result.actor?.tenantId;

    // The available window: the same bounded buffer the debug route serves.
    const window = debugStore
      .listRecent(200)
      .map((summary) => debugStore.getTrace(summary.execution_id))
      .filter((t): t is DebugTrace => t !== undefined)
      .filter((t) => callerTenant === undefined || traceTenantId(t) === callerTenant)
      .filter((t) => flowId === undefined || flowId === "" || traceBelongsToFlow(t.flow_id, flowId))
      .filter((t) => sinceMs === undefined || Date.parse(t.started_at) >= sinceMs);

    // Negative feedback join over the window (operator plane, across tenants
    // — the tenant filter above already restricts which executions are here).
    const feedbackByExecution =
      feedbackStore !== undefined && window.length > 0
        ? await feedbackStore.forExecutions(window.map((t) => t.execution_id))
        : new Map<string, { rating: string; reasons: readonly string[] }[]>();

    const candidates = window.filter((t) => {
      if (t.status === "error") return true;
      if (t.nodes.some((n) => n.groundedness?.passed === false)) return true;
      const rows = feedbackByExecution.get(t.execution_id);
      return rows?.some((r) => r.rating === "down") ?? false;
    });

    const executions: AttributionView[] = [];
    const records: AttributionRecord[] = [];
    for (const trace of candidates.slice(0, limit)) {
      const rows = feedbackByExecution.get(trace.execution_id) ?? [];
      const feedback = mergeFeedback(rows);
      const attribution = attributeExecution(trace, feedback);
      const flowIdOfRecord = trace.flow_id ?? "unknown";
      executions.push({
        execution_id: trace.execution_id,
        flow_id: flowIdOfRecord,
        status: trace.status,
        started_at: trace.started_at,
        finished_at: trace.finished_at,
        attribution,
        ...(feedback !== undefined
          ? { feedback: { rating: feedback.rating, reasons: [...feedback.reasons] } }
          : {}),
      });
      records.push({
        executionId: trace.execution_id,
        flowId: flowIdOfRecord,
        attribution,
      });
    }

    // LLM refinement of `unknown` only — the class is never changed here, so
    // the aggregate above is byte-identical with and without refine.
    let refined = 0;
    let refineErrors = 0;
    if (refine && traceAnalyzer !== undefined) {
      for (const view of executions) {
        if (view.attribution.class !== "unknown") continue;
        try {
          const analysis = await traceAnalyzer.analyze(view.execution_id);
          if (analysis !== undefined) {
            view.refined_hint = toRefinedHint(analysis);
            refined += 1;
          }
        } catch {
          // A failing model call must not lose the deterministic attribution.
          refineErrors += 1;
        }
      }
    }

    return ctx.json({
      window: {
        traces_scanned: window.length,
        candidates: candidates.length,
        returned: executions.length,
        tenant_scoped: callerTenant !== undefined,
        ...(refine ? { refined, refine_errors: refineErrors } : {}),
      },
      executions,
      summary: aggregateAttributions(records),
    });
  });

  return router;
}
