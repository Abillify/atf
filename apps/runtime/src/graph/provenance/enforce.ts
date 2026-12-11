// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Argument-policy enforcement (ADR-0047, T4.3).
 *
 * A tool-authz rule may gate an individual argument by the ORIGIN of its
 * value: `requireOrigin: "trusted"` refuses (or asks a human about) a call
 * whose argument — or any string or entity nested inside it — traces back to
 * untrusted content (a retrieved document, a tool result). The registry
 * answers where a value came from; this module turns a violation into a
 * decision, reusing the existing approval gate exactly the way the taint
 * rule does (`execution-taint.ts`): approval on a violation, fail closed
 * when no gate exists.
 *
 * The whole path is inert unless BOTH a policy uses `argumentRules` and the
 * execution carries the registry that implies — a run without them never
 * reaches this code.
 */

import {
  approvalOwnerKey,
  approvalRequesterIds,
  type ApprovalRegistry,
  type PendingApproval,
} from "../approval-gate.js";
import { createHash } from "node:crypto";
import type {
  ArgumentEvaluation,
  ArgumentViolation,
  ToolAuthzEngine,
} from "../tool-authz.js";
import type { ReceiptInformationFlowArg } from "../../receipts/types.js";
import type { ProvenanceRegistry } from "./registry.js";
import type { RequestContext } from "../../types/monitoring.js";
import type { NodeDiagnosticInput } from "../../types/debug-trace.js";

/** Wiring a tool boundary needs to enforce argument policies. */
export interface ArgumentPolicyGuard {
  engine: ToolAuthzEngine;
  registry: ProvenanceRegistry;
  /** Approval mechanism; when absent an `approval` violation denies outright. */
  gate?: ApprovalRegistry;
  notify?: (pending: PendingApproval) => void;
  /** Metric / trace sink for the outcome. */
  onOutcome?: (info: {
    toolRef: string;
    nodeId: string;
    outcome: "allowed" | "approved" | "denied" | "no_gate";
    violations: readonly ArgumentViolation[];
  }) => void;
  /**
   * Sink for the per-call argument attestation (T4.6): every rule-addressed
   * argument the call carried with its origin, hashed sources and the call's
   * outcome. Called for EVERY evaluated call — a clean call included — so
   * the receipt can attest what the policy looked at, not just what it
   * rejected. Never throws.
   */
  onAttestation?: (info: {
    toolCallId: string;
    toolRef: string;
    nodeId: string;
    outcome: "allowed" | "approved" | "denied" | "no_gate";
    evaluations: readonly ArgumentEvaluation[];
  }) => void;
}

export type ArgumentPolicyDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Build the guard for one tool boundary, or undefined when argument policies
 * cannot apply: no engine, an engine without `argumentRules`, or an execution
 * without a registry. Cheap enough to call per tool call.
 */
export function argumentPolicyGuardForRuntime(
  runtime: Pick<
    import("../exec-runtime.js").ExecRuntime,
    | "toolAuthzEngine"
    | "provenance"
    | "approvalGate"
    | "onApprovalRequired"
    | "onNodeDiagnostic"
    | "onToolArgumentPolicy"
    | "metrics"
  >,
  nodeId: string,
): ArgumentPolicyGuard | undefined {
  const engine = runtime.toolAuthzEngine;
  if (engine === undefined || !engine.hasArgumentRules) return undefined;
  const registry = runtime.provenance;
  if (registry === undefined) return undefined;
  return {
    engine,
    registry,
    ...(runtime.approvalGate !== undefined ? { gate: runtime.approvalGate } : {}),
    ...(runtime.onApprovalRequired !== undefined
      ? { notify: runtime.onApprovalRequired }
      : {}),
    onOutcome: (info) => {
      runtime.onNodeDiagnostic?.(nodeId, argumentPolicyDiagnostic(info));
      runtime.metrics?.recordCounter("aiperator_argument_policy_total", {
        outcome: info.outcome,
      });
    },
    onAttestation: (info) => {
      if (runtime.onToolArgumentPolicy === undefined) return;
      runtime.onToolArgumentPolicy(
        info.toolCallId,
        info.evaluations.map((e) => argumentFlowArg(e, info.outcome)),
      );
    },
  };
}

/**
 * Project one evaluation onto the receipt's `information_flow` argument
 * record (T4.6). Source refs are hashed (SHA-256, hex) so the attestation
 * carries no clear-text references. The per-argument `decision` is `allowed`
 * when the origin satisfied the rule — recording that an origin policy
 * looked at the value and accepted it — and otherwise the outcome the
 * violation produced through the gate (`approved` / `denied`) or `no_gate`
 * when no gate was configured.
 */
function argumentFlowArg(
  evaluation: ArgumentEvaluation,
  outcome: "allowed" | "approved" | "denied" | "no_gate",
): ReceiptInformationFlowArg {
  const decision: ReceiptInformationFlowArg["decision"] =
    evaluation.violated === false
      ? "allowed"
      : outcome === "approved" || outcome === "denied"
        ? outcome
        : "no_gate";
  return {
    arg: evaluation.arg,
    origin: evaluation.origin,
    sources_hashes: evaluation.sources.map((source) =>
      createHash("sha256").update(source, "utf8").digest("hex"),
    ),
    decision,
    rule: evaluation.ruleId,
  };
}

/**
 * True when the loaded policy refuses the call whatever a reviewer says: a
 * deny decision, or an argument rule whose violation means `deny`. A tool
 * boundary asks this before it requests an approval, so that nobody is asked
 * to approve a call that cannot run. It does not replace the checks
 * themselves, which follow the approval and see a policy changed meanwhile.
 */
export function policyForbidsCall(
  runtime: Pick<
    import("../exec-runtime.js").ExecRuntime,
    "authorizationEnabled" | "toolAuthzEngine" | "provenance" | "ctx"
  >,
  toolRef: string,
  args: Record<string, unknown>,
): boolean {
  const engine = runtime.toolAuthzEngine;
  if (runtime.authorizationEnabled === false || engine?.active !== true)
    return false;
  if (!engine.evaluate(toolRef, args, runtime.ctx).allowed) return true;
  return (
    engine.hasArgumentRules &&
    runtime.provenance !== undefined &&
    engine
      .evaluateArguments(toolRef, args, runtime.ctx, runtime.provenance)
      .some((v) => v.onViolation === "deny")
  );
}

function describeViolations(
  violations: readonly ArgumentViolation[],
): string {
  const parts = violations.map((v) => {
    const origin =
      v.origin === "untrusted"
        ? `untrusted content${v.sources.length > 0 ? ` (${v.sources.join(", ")})` : ""}`
        : "content of unknown origin";
    return `argument "${v.arg}" carries ${origin}`;
  });
  return parts.join("; ");
}

/** What the reviewer is told about argument-policy violations. */
function argumentNotice(
  violations: readonly ArgumentViolation[],
  toolRef: string,
): { title: string; message: string } {
  return {
    title: "Confirm action: argument value came from untrusted content",
    message:
      `An argument policy of rule ${violations[0]?.ruleId ?? "unknown"} requires a ` +
      `trusted value and found ${describeViolations(violations)}. ` +
      `Confirm that "${toolRef}" with these arguments is really what the user asked for.`,
  };
}

/** The notice {@link enforceArgumentPolicies} would show for this call, if any. */
export function argumentApprovalNotice(
  guard: ArgumentPolicyGuard | undefined,
  toolRef: string,
  args: Record<string, unknown>,
  ctx: Pick<RequestContext, "executionId">,
): { title: string; message: string } | undefined {
  if (guard === undefined) return undefined;
  const violations = guard.engine.evaluateArguments(
    toolRef,
    args,
    ctx as RequestContext,
    guard.registry,
  );
  return violations.length === 0
    ? undefined
    : argumentNotice(violations, toolRef);
}

/**
 * Apply the argument policies of the loaded rule set to one tool call.
 * Returns `allowed: true` when no rule gates an argument the call carries.
 * A `deny` violation refuses immediately; an `approval` violation asks a
 * human through the existing gate and fails closed on denial, timeout or a
 * missing gate. When both kinds occur, denial wins — the stricter outcome.
 */
export async function enforceArgumentPolicies(
  guard: ArgumentPolicyGuard,
  call: {
    toolRef: string;
    nodeId: string;
    args: Record<string, unknown>;
    /** Identifies the debug-trace tool call this enforcement belongs to (T4.6). */
    toolCallId?: string;
    ctx: Pick<
      RequestContext,
      "executionId" | "clientId" | "userName" | "userEmail" | "userId"
    > &
      Partial<Pick<RequestContext, "ssoToken">>;
  },
): Promise<ArgumentPolicyDecision> {
  const violations = guard.engine.evaluateArguments(
    call.toolRef,
    call.args,
    call.ctx as RequestContext,
    guard.registry,
  );
  // The attestation (T4.6) covers EVERY rule-addressed argument the call
  // carried — including the ones that passed — so it needs the detailed
  // pass. Only computed when a sink is wired; the enforcement result itself
  // stays on the violations-only path above.
  const attest = (
    outcome: "allowed" | "approved" | "denied" | "no_gate",
  ): void => {
    if (guard.onAttestation === undefined || call.toolCallId === undefined)
      return;
    const detailed = guard.engine.evaluateArgumentsDetailed(
      call.toolRef,
      call.args,
      call.ctx as RequestContext,
      guard.registry,
    );
    if (detailed.length === 0) return;
    guard.onAttestation({
      toolCallId: call.toolCallId,
      toolRef: call.toolRef,
      nodeId: call.nodeId,
      outcome,
      evaluations: detailed,
    });
  };
  if (violations.length === 0) {
    attest("allowed");
    return { allowed: true };
  }
  const denied = violations.find((v) => v.onViolation === "deny");
  if (denied !== undefined) {
    guard.onOutcome?.({
      toolRef: call.toolRef,
      nodeId: call.nodeId,
      outcome: "denied",
      violations,
    });
    attest("denied");
    return {
      allowed: false,
      reason: `blocked by argument policy (rule ${denied.ruleId}): ${describeViolations(violations)}`,
    };
  }
  // Every remaining violation wants a human decision.
  if (guard.gate === undefined) {
    guard.onOutcome?.({
      toolRef: call.toolRef,
      nodeId: call.nodeId,
      outcome: "no_gate",
      violations,
    });
    attest("no_gate");
    return {
      allowed: false,
      reason:
        `Not executed: an argument policy needs approval for ${describeViolations(violations)} ` +
        `and no approval gate is configured.`,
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
      ...argumentNotice(violations, call.toolRef),
      ...(call.ctx.clientId !== undefined
        ? { tenantId: call.ctx.clientId }
        : {}),
      ...(requestedBy !== undefined && requestedBy.trim() !== ""
        ? { requestedBy }
        : {}),
      ...(ownerKey !== undefined ? { ownerKey } : {}),
      ...approvalRequesterIds(call.ctx),
    },
    guard.notify,
  );
  guard.onOutcome?.({
    toolRef: call.toolRef,
    nodeId: call.nodeId,
    outcome: decision.approved ? "approved" : "denied",
    violations,
  });
  attest(decision.approved ? "approved" : "denied");
  if (decision.approved) return { allowed: true };
  return {
    allowed: false,
    reason: decision.reason ?? "denied by reviewer",
  };
}

/** Trace diagnostic emitted when an argument policy engaged on a call. */
export function argumentPolicyDiagnostic(info: {
  toolRef: string;
  outcome: "allowed" | "approved" | "denied" | "no_gate";
  violations: readonly ArgumentViolation[];
}): NodeDiagnosticInput {
  return {
    level: "warn",
    code: "argument_policy_decision",
    message:
      `Argument policy on ${info.toolRef} ` +
      `(${info.violations.map((v) => v.arg).join(", ")}); ` +
      `outcome: ${info.outcome}.`,
    details: {
      tool: info.toolRef,
      outcome: info.outcome,
      args: info.violations.map((v) => ({
        arg: v.arg,
        origin: v.origin,
        rule: v.ruleId,
      })),
    },
  };
}
