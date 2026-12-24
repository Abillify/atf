// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Execution taint for indirect prompt injection.
 *
 * A run is tainted for one of two reasons, and reviewers are told which: a scan
 * found something (`finding`), or the model merely read content that does not
 * count as trusted (`external`, `TAINT_MODE=on-untrusted-source`).
 *
 * Neutralising a payload (see `injection-findings.ts`) is a heuristic. Once a
 * scan has flagged retrieved or tool-produced text, the rest of the run can no
 * longer be trusted to carry out only what the user asked. This module records
 * that fact per execution and lets the tool boundary act on it: after a
 * finding, a tool that is not declared read-only needs human approval before it
 * runs. Read-only tools are unaffected, so research keeps working.
 *
 * Read-only means the MCP tool declares `readOnlyHint: true` and does not also
 * declare `destructiveHint: true`. A tool without annotations is treated as a
 * write tool (fail safe, the same rule shadow and replay runs apply).
 */

import {
  approvalOwnerKey,
  approvalRequesterIds,
  type ApprovalRegistry,
  type PendingApproval,
} from "./approval-gate.js";
import type { ExecRuntime } from "./exec-runtime.js";
import type { RequestContext } from "../types/monitoring.js";
import type { NodeDiagnosticInput } from "../types/debug-trace.js";

/** Why a source taints the run; see the module comment. */
export type TaintReason = "finding" | "external";

/** Per-execution record of "untrusted content reached the model". */
export interface ExecutionTaint {
  readonly tainted: boolean;
  /** Distinct source refs (`retrieval/kb`, `server/tool`) that caused the taint. */
  readonly sources: readonly string[];
  /** The sources with a finding, a subset of {@link sources}. */
  readonly findings: readonly string[];
  mark(sourceRef: string, reason?: TaintReason): void;
}

export function createExecutionTaint(): ExecutionTaint {
  const sources = new Set<string>();
  const findings = new Set<string>();
  // Bounded: a long run must not grow this without limit.
  const add = (set: Set<string>, ref: string): void => {
    if (set.size < 20) set.add(ref);
    else if (!set.has(ref)) set.add("(more)");
  };
  return {
    get tainted() {
      return sources.size > 0;
    },
    get sources() {
      return [...sources];
    },
    get findings() {
      return [...findings];
    },
    mark(sourceRef, reason = "finding") {
      add(sources, sourceRef);
      if (reason === "finding") add(findings, sourceRef);
    },
  };
}

/** The subset of MCP tool annotations the taint rule looks at. */
export interface TaintToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export function isReadOnlyTool(
  annotations: TaintToolAnnotations | undefined,
): boolean {
  return (
    annotations?.readOnlyHint === true && annotations.destructiveHint !== true
  );
}

/** Wiring a tool boundary needs to enforce the taint rule. */
export interface TaintGuard {
  taint: ExecutionTaint;
  /** Approval mechanism; when absent a tainted write call is denied outright. */
  gate?: ApprovalRegistry;
  notify?: (pending: PendingApproval) => void;
  /** Metric / trace sink for the outcome. */
  onOutcome?: (info: {
    toolRef: string;
    nodeId: string;
    outcome: "approved" | "denied" | "no_gate";
    sources: readonly string[];
    findings: readonly string[];
  }) => void;
}

/**
 * Builds the guard for one node from the execution runtime, or undefined when
 * taint enforcement is off. Outcomes land on the node's trace
 * (`tainted_write_tool_approval`) and in `aiperator_taint_approvals_total`; the
 * approval request itself is the audit record, like any other approval.
 */
export function taintGuardForNode(
  runtime: Pick<
    ExecRuntime,
    | "taint"
    | "approvalGate"
    | "onApprovalRequired"
    | "onNodeDiagnostic"
    | "metrics"
  >,
  nodeId: string,
): TaintGuard | undefined {
  if (runtime.taint === undefined) return undefined;
  return {
    taint: runtime.taint,
    ...(runtime.approvalGate !== undefined
      ? { gate: runtime.approvalGate }
      : {}),
    ...(runtime.onApprovalRequired !== undefined
      ? { notify: runtime.onApprovalRequired }
      : {}),
    onOutcome: (info) => {
      runtime.onNodeDiagnostic?.(nodeId, taintDiagnostic(info));
      runtime.metrics?.recordCounter("aiperator_taint_approvals_total", {
        outcome: info.outcome,
      });
    },
  };
}

/** Taint source of a finding of the behaviour monitor (ADR 0085). */
export const behaviourSource = (toolRef: string): string => `behaviour/${toolRef}`;
const isBehaviourSource = (ref: string): boolean => ref.startsWith("behaviour/");

/** What the reviewer is told about the taint. */
function taintNotice(
  taint: Pick<ExecutionTaint, "sources" | "findings">,
  toolRef: string,
): { title: string; message: string } {
  const confirm = `Confirm that "${toolRef}" is really what the user asked for.`;
  const { findings } = taint;
  if (findings.length === 0) {
    return {
      title: "Confirm action after reading external content",
      message:
        `This run has read content that does not count as trusted (${taint.sources.join(", ")}). ` +
        `This is a precaution: no attack was detected. ${confirm}`,
    };
  }
  return findings.every(isBehaviourSource)
    ? {
        title: "Confirm action after unusual behaviour",
        message: `This run behaves unusually for this flow (${findings.join(", ")}). ${confirm}`,
      }
    : {
        title: "Confirm action after suspected prompt injection",
        message: `Content from ${findings.join(", ")} looked like a prompt injection. ${confirm}`,
      };
}

/** The notice {@link enforceTaintApproval} would show for this call, if any. */
export function taintApprovalNotice(
  guard: TaintGuard | undefined,
  toolRef: string,
  annotations: TaintToolAnnotations | undefined,
): { title: string; message: string } | undefined {
  if (guard?.taint.tainted !== true || isReadOnlyTool(annotations))
    return undefined;
  return taintNotice(guard.taint, toolRef);
}

export type TaintDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Applies the taint rule to one tool call. Returns `allowed: true` when the
 * execution is clean or the tool is read-only. Otherwise it asks a human via
 * the approval gate and fails closed on denial, timeout or a missing gate.
 */
export async function enforceTaintApproval(
  guard: TaintGuard,
  call: {
    toolRef: string;
    nodeId: string;
    args: Record<string, unknown>;
    annotations: TaintToolAnnotations | undefined;
    ctx: Pick<
      RequestContext,
      "executionId" | "clientId" | "userName" | "userEmail" | "userId"
    > &
      Partial<Pick<RequestContext, "ssoToken">>;
  },
): Promise<TaintDecision> {
  if (!guard.taint.tainted || isReadOnlyTool(call.annotations)) {
    return { allowed: true };
  }
  const { sources, findings } = guard.taint;
  if (guard.gate === undefined) {
    guard.onOutcome?.({
      toolRef: call.toolRef,
      nodeId: call.nodeId,
      outcome: "no_gate",
      sources,
      findings,
    });
    return {
      allowed: false,
      reason:
        findings.length > 0
          ? "Not executed: this run is under suspicion (a possible prompt injection or unusual behaviour) and no approval gate is configured to confirm a write action."
          : "Not executed: this run has read content that does not count as trusted, and no approval gate is configured to confirm a write action.",
    };
  }
  const requestedBy =
    call.ctx.userName ?? call.ctx.userEmail ?? call.ctx.userId;
  const ownerKey = approvalOwnerKey(call.ctx);
  const decision = await guard.gate.request(
    {
      executionId: call.ctx.executionId,
      nodeId: call.nodeId,
      tool: call.toolRef,
      args: call.args,
      ...taintNotice(guard.taint, call.toolRef),
      ...(call.ctx.clientId !== undefined
        ? { tenantId: call.ctx.clientId }
        : {}),
      ...(requestedBy !== undefined && requestedBy.trim() !== ""
        ? { requestedBy }
        : {}),
      // Without the owner key the caller-scoped inbox (`/v1/approvals/mine`)
      // never shows this approval, and an embedded chat that polls it can only
      // watch it time out.
      ...(ownerKey !== undefined ? { ownerKey } : {}),
      ...approvalRequesterIds(call.ctx),
    },
    guard.notify,
  );
  guard.onOutcome?.({
    toolRef: call.toolRef,
    nodeId: call.nodeId,
    outcome: decision.approved ? "approved" : "denied",
    sources,
    findings,
  });
  if (decision.approved) return { allowed: true };
  return {
    allowed: false,
    reason: decision.reason ?? "denied by reviewer",
  };
}

/** Trace diagnostic emitted when the taint rule engaged on a call. */
export function taintDiagnostic(info: {
  toolRef: string;
  outcome: "approved" | "denied" | "no_gate";
  sources: readonly string[];
  findings: readonly string[];
}): NodeDiagnosticInput {
  return {
    level: "warn",
    code: "tainted_write_tool_approval",
    message:
      `Write tool ${info.toolRef} needed approval after ` +
      (info.findings.length > 0
        ? "a suspected prompt injection or unusual behaviour "
        : "the run read content that does not count as trusted ") +
      `(sources: ${info.sources.join(", ") || "unknown"}); ` +
      `outcome: ${info.outcome}.`,
    details: { tool: info.toolRef, outcome: info.outcome },
  };
}
