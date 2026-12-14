// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Taint enforcement for agent-harness delegations (ADR-0047 §6, T4.4).
 *
 * The documented threat-model gap: the taint rule protected tool calls routed
 * through the node handlers, but not the consequential steps the harness takes
 * on its own — its planner and coverage loop see untrusted content and delegate
 * to worker nodes without any taint consideration. Delegated nodes DO run their
 * own tool calls through the existing guards (same run-scoped runtime), so the
 * remaining exposure is the delegation decision itself: a tainted run whose
 * planner points a worker at a node that can write.
 *
 * This module closes that gap behind an explicit switch
 * (`TAINT_AGENT_HARNESS`; `on` in the production operational profile since 0.38,
 * ADR 0063, `off` elsewhere, `on` in the `regulated` profile):
 * before every delegation the harness asks the SAME `enforceTaintApproval`
 * rule that guards the tool boundary. The delegation counts as read-only —
 * and therefore stays unaffected, like a `readOnlyHint` tool — when the target
 * node declares no tools at all or every declared tool carries
 * `readOnlyHint: true` without `destructiveHint`. A target whose annotations
 * cannot be read is treated as a write (fail safe, same rule as the tool
 * boundary). With the switch off, or while the execution is clean, this adds
 * no MCP schema lookups and no behaviour change.
 *
 * @module agent-harness/loop-taint
 */

import type { FlowNode } from "../../types/flow.js";
import {
  enforceTaintApproval,
  isReadOnlyTool,
  taintGuardForNode,
  type TaintDecision,
} from "../execution-taint.js";
import type { ExecRuntime } from "../graph-engine.js";

/** One checked delegation step of the harness. */
export interface HarnessTaintGate {
  /**
   * Applies the taint rule to one planned delegation. Returns
   * `allowed: true` while the execution is clean or the target is verifiably
   * read-only; otherwise asks the approval gate and fails closed on denial,
   * timeout or a missing gate — exactly like a write tool call.
   */
  check(target: string, taskKey: string): Promise<TaintDecision>;
}

/**
 * Builds the harness delegation gate, or `undefined` when enforcement is off
 * (the default) or the execution carries no taint record. Outcomes land on the
 * harness node's trace (`tainted_write_tool_approval`, tool ref
 * `harness/<target>`) and in `aiperator_taint_approvals_total` — the same
 * observability surface as the tool-boundary rule.
 */
export function harnessTaintGateForRuntime(
  runtime: ExecRuntime,
  node: FlowNode,
  nodeMap: Map<string, FlowNode>,
): HarnessTaintGate | undefined {
  if (runtime.appConfig.taintAgentHarness !== "on") return undefined;
  const guard = taintGuardForNode(runtime, node.id);
  if (guard === undefined) return undefined;
  // Annotations are stable per target for the run; one lookup per delegated
  // node, not per delegation round.
  const readOnlyCache = new Map<string, Promise<boolean>>();
  const targetIsReadOnly = (target: string): Promise<boolean> => {
    const cached = readOnlyCache.get(target);
    if (cached !== undefined) return cached;
    const pending = (async (): Promise<boolean> => {
      const targetNode = nodeMap.get(target);
      // Unknown target: fail safe as a write (the delegation fails anyway in
      // `delegate()`; the gate must not be the lenient one).
      if (targetNode === undefined) return false;
      const tools = targetNode.tools ?? [];
      // A node without declared tools cannot reach an external side effect.
      if (tools.length === 0) return true;
      if (runtime.mcpWrapper === undefined) return false;
      for (const toolRef of tools) {
        const parts = toolRef.split("/");
        const serverName = parts.length >= 2 ? (parts[0] ?? toolRef) : toolRef;
        const bareName =
          parts.length >= 2 ? parts.slice(1).join("/") : toolRef;
        const schema = await runtime.mcpWrapper
          .getFilteredToolSchema(serverName, bareName, {
            authToken: runtime.ctx.ssoToken,
            requestParams: runtime.ctx.requestParams,
          })
          .catch(() => undefined);
        if (!isReadOnlyTool(schema?.annotations)) return false;
      }
      return true;
    })();
    readOnlyCache.set(target, pending);
    return pending;
  };
  return {
    async check(target, taskKey) {
      // Clean run: no schema lookups, no approval, no behaviour change.
      if (!guard.taint.tainted) return { allowed: true };
      const readOnly = await targetIsReadOnly(target);
      return enforceTaintApproval(guard, {
        toolRef: `harness/${target}`,
        nodeId: node.id,
        args: { task: taskKey, target },
        annotations: readOnly ? { readOnlyHint: true } : undefined,
        ctx: runtime.ctx,
      });
    },
  };
}
