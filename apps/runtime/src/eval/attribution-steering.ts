// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Attribution-driven field steering (`src/eval/attribution-steering.ts`,
 * ADR-0012 amendment, WS-26 T05).
 *
 * Reads the dominant failure class of a flow's recent executions — the same
 * deterministic pipeline the attribution route serves (WS25-T06): the debug
 * trace window, the failure-candidate selection, `attributeExecution` and
 * the WS25-T05 aggregation — but in-process, without an HTTP hop. The class
 * is mapped through `CLASS_OPTIMIZABLE_FIELDS` (WS25-T10) onto the field
 * search whitelist, so an optimization run can narrow its grid to the knobs
 * that actually address the failures the flow is showing.
 *
 * Fail-open by design: no traces, no failure candidates, or a dominant class
 * that is not a knob problem all mean "no steering" — the caller keeps its
 * unrestricted behavior. Steering can only narrow what the whitelist already
 * allows; it never invents a field.
 *
 * Operator plane, like the optimizer itself: the window is cross-tenant,
 * matching how replay mining and the feedback join work. No `any` at module
 * boundaries.
 */

import type { DebugTraceStore } from "../monitoring/debug-trace-store.js";
import { traceBelongsToFlow } from "../monitoring/run-sample.js";
import type { ExecutionFeedbackStore } from "../feedback/execution-feedback.js";
import type { DebugTrace } from "../types/debug-trace.js";
import {
  aggregateAttributions,
  attributeExecution,
  CLASS_OPTIMIZABLE_FIELDS,
  type AttributionFeedback,
  type AttributionRecord,
  type FailureClass,
} from "./failure-attribution.js";

/** The steering result: dominant class plus the fields it maps to. */
export interface AttributionSteering {
  /** Most frequent failure class over the flow's attributed executions. */
  class: FailureClass;
  /**
   * Whitelisted field keys the class addresses (`CLASS_OPTIMIZABLE_FIELDS`);
   * empty when the class is not a knob problem (flow/prompt/policy work).
   */
  fieldKeys: readonly string[];
  /** Attributed executions the class was counted over. */
  executions: number;
}

export interface AttributionSteeringOptions {
  /** Traces read from the debug window. Default 200 (route parity). */
  windowTraces?: number;
  /** Cap on attributed candidates. Default 50 (route default limit). */
  maxAttributed?: number;
}

/**
 * Merge the feedback rows one execution carries (one per rating user) into
 * the single view attribution reads: `down` wins over `up`, reasons union.
 * Shared with the attribution route so steering and the operator view never
 * diverge on which executions count as failures. When rows exist the rating
 * is always known.
 */
export function mergeAttributionFeedback(
  rows: readonly { rating: string; reasons: readonly string[] }[],
): AttributionFeedback & { rating: "up" | "down" } | undefined {
  if (rows.length === 0) return undefined;
  const reasons = [...new Set(rows.flatMap((r) => r.reasons))];
  const rating: "up" | "down" = rows.some((r) => r.rating === "down") ? "down" : "up";
  return { rating, reasons };
}

/**
 * The dominant failure class of a flow's recent executions and the
 * field-search keys it maps to. `undefined` when nothing is attributed —
 * the caller then keeps its unrestricted behavior (fail open).
 */
export async function attributionSteering(
  flowId: string,
  debugStore: DebugTraceStore,
  feedbackStore?: ExecutionFeedbackStore,
  options: AttributionSteeringOptions = {},
): Promise<AttributionSteering | undefined> {
  const windowTraces = Math.max(1, Math.min(200, options.windowTraces ?? 200));
  const maxAttributed = Math.max(1, Math.min(200, options.maxAttributed ?? 50));

  const window = debugStore
    .listRecent(windowTraces)
    .map((summary) => debugStore.getTrace(summary.execution_id))
    .filter((t): t is DebugTrace => t !== undefined)
    .filter((t) => traceBelongsToFlow(t.flow_id, flowId));
  if (window.length === 0) return undefined;

  // Negative feedback join over the window (operator plane, across tenants).
  const feedbackByExecution =
    feedbackStore !== undefined
      ? await feedbackStore.forExecutions(window.map((t) => t.execution_id))
      : new Map<string, { rating: string; reasons: readonly string[] }[]>();

  // Same failure-candidate selection as the attribution route (ADR 0079):
  // errored executions, failed groundedness gates, or a thumbs-down.
  const candidates = window.filter((t) => {
    if (t.status === "error") return true;
    if (t.nodes.some((n) => n.groundedness?.passed === false)) return true;
    const rows = feedbackByExecution.get(t.execution_id);
    return rows?.some((r) => r.rating === "down") ?? false;
  });

  const records: AttributionRecord[] = [];
  for (const trace of candidates.slice(0, maxAttributed)) {
    const feedback = mergeAttributionFeedback(
      feedbackByExecution.get(trace.execution_id) ?? [],
    );
    records.push({
      executionId: trace.execution_id,
      // Studio canvas runs carry `<flowId>@studio-<nonce>`; they belong to
      // the flow being optimized, so the aggregate stays a single flow.
      flowId,
      attribution: attributeExecution(trace, feedback),
    });
  }
  if (records.length === 0) return undefined;

  const [summary] = aggregateAttributions(records);
  const top = summary?.classes[0];
  if (summary === undefined || top === undefined) return undefined;
  return {
    class: top.class,
    fieldKeys: CLASS_OPTIMIZABLE_FIELDS[top.class] ?? [],
    executions: summary.executions,
  };
}
