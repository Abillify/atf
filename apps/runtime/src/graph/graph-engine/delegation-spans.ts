// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Delegation (transfer) spans for agent-harness delegations (WS-22 / ADR 0076).
 *
 * Before WS-22 a delegation from the harness to a target node produced no span
 * of its own: the target's LLM and tool activity was attributed to the plain
 * node span, so concurrent delegations to the same node were indistinguishable
 * and the tree showed no transfer. ADR 0076 (after reading the GenAI spec)
 * resolves this with the agent-as-a-tool refinement: the delegation instance
 * gets a refined `execute_tool delegate` span carrying
 * `gen_ai.transfer.mode=return_to_caller` and `gen_ai.transfer.target.name` —
 * explicitly NOT a nested `invoke_agent` span, which the spec forbids for a
 * transfer that happens through a tool call.
 *
 * The registry lives once per flow execution (created in `handler-factories`)
 * and is reachable through `ExecRuntime.delegationSpan`. The harness
 * `runDelegation` opens a transfer span for each delegation instance
 * (`target#taskKey`, the key from `node-instance.ts`) and closes it with the
 * delegation outcome. The `chat` and `execute_tool` producers look the span up
 * by state key ({@link DelegationSpanRegistry.parentFor}) so the delegated
 * instance's spans hang under it; a nested harness passes its own state key as
 * the parent, which resolves to the enclosing transfer span while it is open.
 *
 * Outcome reuses the ADR 0076 tool outcomes (`ok` | `error` |
 * `policy-denied`): a taint-gate denial is a governance refusal, not a fault,
 * so it does not set `error.type`. A genuine failure records the stable code
 * `delegation_failed` — never the error message (ADR 0076 "No content, ever").
 * With tracing disabled, `open` allocates nothing and `close` is a map miss.
 */

import {
  GEN_AI_ATTRS,
  startTransferSpan,
} from "../../observability/gen-ai-semconv.js";
import type { Span, SpanContext, Tracer } from "../../observability/tracing.js";
import { nodeIdOfStateKey, nodeStateKey } from "./node-instance.js";
import type { FlowSpanManager } from "./spans.js";
import type { ToolOutcome } from "./tool-spans.js";
import { TOOL_OUTCOME_ATTR } from "./tool-spans.js";

/** Stable `error.type` for a failed delegation — never the error message. */
export const DELEGATION_ERROR_TYPE = "delegation_failed";

/**
 * Per-execution registry of active delegation transfer spans, keyed by the
 * delegation state key (`target#instance` from `node-instance.ts`).
 */
export interface DelegationSpanRegistry {
  /**
   * Open the transfer span for one delegation instance of `target`. The
   * parent is the effective span of `parentStateKey` (the delegating node):
   * an enclosing transfer span when that node is itself a delegation
   * instance, otherwise its node span. No-op when tracing is disabled.
   */
  open(opts: {
    parentStateKey: string;
    target: string;
    instance: string;
  }): void;
  /**
   * Close the transfer span for `instanceKey` (= `nodeStateKey(target,
   * taskKey)`) with the delegation outcome. `policy-denied` is status-ok
   * without `error.type` (ADR 0076 §2); `error` records the stable
   * {@link DELEGATION_ERROR_TYPE}. Unknown keys (tracing off, already
   * closed) are a no-op.
   */
  close(instanceKey: string, outcome: ToolOutcome): void;
  /**
   * Parent context for spans produced by the node behind `stateKey`: the
   * active transfer span when the state key is a live delegation instance,
   * otherwise the node span. Undefined when neither exists.
   */
  parentFor(stateKey: string): SpanContext | undefined;
}

/** Dependencies for {@link createDelegationSpanRegistry}. */
export interface DelegationSpanRegistryDeps {
  tracer: Tracer;
  spanManager: FlowSpanManager;
}

/**
 * Creates the per-execution registry. One instance per flow execution, shared
 * by the harness delegation runner and the `chat`/`execute_tool` parent
 * lookups (see `loop-delegation.ts`, `tool-spans.ts`, `llm-call-spans.ts`).
 */
export function createDelegationSpanRegistry(
  deps: DelegationSpanRegistryDeps,
): DelegationSpanRegistry {
  const { tracer, spanManager } = deps;
  const active = new Map<string, Span>();

  const parentFor = (stateKey: string): SpanContext | undefined => {
    const transfer = active.get(stateKey);
    if (transfer !== undefined) return transfer.spanContext();
    return spanManager
      .getNodeSpan(nodeIdOfStateKey(stateKey))
      ?.spanContext();
  };

  const registry: DelegationSpanRegistry = {
    open(opts) {
      // Zero cost with tracing off: no span, no attribute object, no map entry.
      if (!tracer.enabled) return;
      // WS-22-T08: past the per-execution child-span bound no transfer span
      // opens; close() on the unknown key stays a no-op and parentFor falls
      // back to the node span, so the instance's own spans still parent.
      if (!spanManager.tryAcquireChildSpan()) return;
      const parent = parentFor(opts.parentStateKey);
      const span = startTransferSpan(tracer, {
        target: opts.target,
        ...(parent !== undefined ? { parent } : {}),
      });
      // A repeated open for the same key (same target and task key twice)
      // replaces the entry; the replaced span is closed by the flow-end sweep
      // of the span manager rather than silently leaked.
      active.set(nodeStateKey(opts.target, opts.instance), span);
    },
    close(instanceKey, outcome) {
      const span = active.get(instanceKey);
      if (span === undefined) return;
      active.delete(instanceKey);
      span.setAttribute(TOOL_OUTCOME_ATTR, outcome);
      if (outcome === "error") {
        span.setAttribute(GEN_AI_ATTRS.errorType, DELEGATION_ERROR_TYPE);
        span.setStatus("error");
      } else {
        // `ok` and `policy-denied` are both status-ok; a governance refusal is
        // not a fault (ADR 0076 §2).
        span.setStatus("ok");
      }
      span.end();
    },
    parentFor,
  };
  return registry;
}
