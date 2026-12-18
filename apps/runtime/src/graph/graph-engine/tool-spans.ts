// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Shared `execute_tool` span wrapper for every MCP tool dispatch (WS-22 /
 * ADR 0076).
 *
 * Before WS-22 the four tool-invocation paths (the agent-loop `execute`, the
 * `collection_stats` capability probe, the code-mode bridge and the
 * tool-context retrieval helper) called `mcpWrapper.callTool` with no span of
 * their own, so an external GenAI-aware backend could see the node but not the
 * individual tool calls it made. ADR 0076 gives every tool call an
 * `execute_tool {gen_ai.tool.name}` INTERNAL child of the node span, with the
 * outcome recorded in the ATF-namespaced `atf.tool.outcome`.
 *
 * This is ONE wrapper shared by all call sites — the plan is explicit that the
 * four paths must not each carry a copy. A runner is created once per flow
 * execution (bound to the execution's tracer and span manager) and handed to
 * the handlers through `ExecRuntime.toolSpan`; each call site wraps its
 * `callTool` dispatch with {@link ToolSpanRunner.run}.
 *
 * The `tool` NODE is not wrapped here: its node span is already named
 * `execute_tool <server/tool>` by `span-names.ts`, so a second span would
 * double-count. Only the four span-less dispatch paths use this runner.
 *
 * Outcome (ADR 0076 §2): `ok` | `error` | `policy-denied` |
 * `approval-pending`. A policy denial or a pending approval is NOT an error
 * and does not set `error.type`; only a genuine failure does. Content —
 * arguments and results — is never written (ADR 0076 "No content, ever").
 */

import {
  GEN_AI_ATTRS,
  endWithError,
  type GenAiToolType,
  startToolSpan,
} from "../../observability/gen-ai-semconv.js";
import type { Tracer } from "../../observability/tracing.js";
import type { DelegationSpanRegistry } from "./delegation-spans.js";
import { nodeIdOfStateKey } from "./node-instance.js";
import type { FlowSpanManager } from "./spans.js";

/** The `atf.tool.outcome` attribute key (ATF-namespaced, ADR 0076 §2). */
export const TOOL_OUTCOME_ATTR = "atf.tool.outcome";

/** The four tool outcomes ADR 0076 defines. */
export type ToolOutcome = "ok" | "error" | "policy-denied" | "approval-pending";

/**
 * Error codes that mean the call was refused by a governance decision rather
 * than failing. These map to `policy-denied` (not `error`): the tool never
 * acted, so there is no fault to report — only a refusal. A human approval
 * denial belongs here too: it is the approval policy resolving to "no".
 */
const POLICY_DENIAL_CODES = new Set<string>([
  "policy_denied",
  "egress_blocked",
  "external_guardrail_blocked",
  "approval_denied",
]);

/** Codes that mean the call is waiting on a human, not finished. */
const APPROVAL_PENDING_CODES = new Set<string>(["approval_pending"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Classify the outcome of one tool dispatch from its result. A thrown error is
 * handled by the caller (always `error`); this inspects a returned value:
 *
 * - `{ isError: true, error: <code> }` where the code is a governance refusal
 *   → `policy-denied`;
 * - an MCP-2026 `input_required` result or an explicit `approval_pending`
 *   → `approval-pending`;
 * - any other `isError` result → `error`;
 * - anything else → `ok`.
 */
export function classifyToolOutcome(result: unknown): ToolOutcome {
  if (!isRecord(result)) return "ok";
  // An MCP-2026 continuation is a success-shaped result (not `isError`) that
  // pauses on a human, so it is checked before the error gate.
  if (result.resultType === "input_required") return "approval-pending";
  if (result.isError !== true) return "ok";
  const code = typeof result.error === "string" ? result.error : undefined;
  if (code !== undefined && APPROVAL_PENDING_CODES.has(code)) {
    return "approval-pending";
  }
  if (code !== undefined && POLICY_DENIAL_CODES.has(code)) {
    return "policy-denied";
  }
  return "error";
}

/** The stable error code for an `isError` result, for `error.type`. */
function errorCodeOf(result: unknown): string {
  return isRecord(result) && typeof result.error === "string"
    ? result.error
    : "_OTHER";
}

/** Per-call inputs to {@link ToolSpanRunner.run}. */
export interface ToolSpanRunOptions {
  /** The MCP tool ref (`server/tool`) — becomes `gen_ai.tool.name`. */
  toolRef: string;
  /** The owning flow node (or `nodeId#instance` state key). Resolved to the
   *  node span for the parent via `nodeIdOfStateKey`. */
  nodeId: string;
  /** Provider tool-call id, when the call came from a model response. */
  callId?: string;
  /** Tool category; defaults to `extension` (MCP servers). */
  toolType?: GenAiToolType;
}

/** A per-execution `execute_tool` span runner. */
export interface ToolSpanRunner {
  /**
   * Run one tool dispatch inside an `execute_tool` span. The span's parent is
   * the node span for `opts.nodeId`. The dispatch's return value is classified
   * into `atf.tool.outcome`; a thrown error is recorded as `error` (with
   * `error.type` from the error class) and re-thrown unchanged. When tracing
   * is disabled the dispatch runs with no span and no allocation.
   */
  run<T>(opts: ToolSpanRunOptions, fn: () => Promise<T>): Promise<T>;
}

/** Dependencies for {@link createToolSpanRunner}. */
export interface ToolSpanRunnerDeps {
  tracer: Tracer;
  spanManager: FlowSpanManager;
  /**
   * WS-22-T06: when the tool call runs inside a harness delegation instance,
   * its parent is the delegation's transfer span, not the plain node span.
   * Absent → the node span stays the parent (unchanged behaviour).
   */
  delegationSpan?: DelegationSpanRegistry;
}

/**
 * Creates a per-execution runner. When tracing is disabled the runner is a
 * pass-through: it never builds a span or an attribute object (ADR 0076 §4,
 * zero cost with tracing off).
 */
export function createToolSpanRunner(
  deps: ToolSpanRunnerDeps,
): ToolSpanRunner {
  const { tracer, spanManager, delegationSpan } = deps;
  return {
    async run<T>(opts: ToolSpanRunOptions, fn: () => Promise<T>): Promise<T> {
      if (!tracer.enabled) return fn();
      // WS-22-T08: past the per-execution child-span bound the dispatch runs
      // span-less (the flow span counts the drop); the call itself is never
      // affected by the budget.
      if (!spanManager.tryAcquireChildSpan()) return fn();
      // WS-22-T06: inside a delegation instance the transfer span is the
      // parent; otherwise (or when the instance already closed) the node span.
      const parent =
        delegationSpan?.parentFor(opts.nodeId) ??
        spanManager
          .getNodeSpan(nodeIdOfStateKey(opts.nodeId))
          ?.spanContext();
      const span = startToolSpan(tracer, {
        toolRef: opts.toolRef,
        ...(opts.callId !== undefined ? { callId: opts.callId } : {}),
        ...(opts.toolType !== undefined ? { toolType: opts.toolType } : {}),
        ...(parent !== undefined ? { parent } : {}),
      });
      try {
        const result = await fn();
        const outcome = classifyToolOutcome(result);
        span.setAttribute(TOOL_OUTCOME_ATTR, outcome);
        if (outcome === "error") {
          // A failed result is not a thrown error, so endWithError (which
          // derives the class from a thrown value) does not apply — record the
          // stable code instead. Policy denials and pending approvals never
          // reach here and stay status-ok without error.type.
          span.setAttribute(GEN_AI_ATTRS.errorType, errorCodeOf(result));
          span.setStatus("error");
        } else {
          span.setStatus("ok");
        }
        span.end();
        return result;
      } catch (err) {
        span.setAttribute(TOOL_OUTCOME_ATTR, "error");
        endWithError(span, err);
        throw err;
      }
    },
  };
}
