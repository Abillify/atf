// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-provider-call `chat <model>` child spans (WS-22 / ADR 0076).
 *
 * Before WS-22 every LLM call reported its tokens/cost onto the *node* span
 * through {@link ExecRuntime.setGenAiAttributes}. That keeps the node-level
 * dashboards working, but a node that runs a tool loop (or a candidate/fallback
 * loop) makes several provider calls and their usage collapses into one sum —
 * there is no way to see an individual call's latency, cost or cache behaviour.
 *
 * ADR 0076 resolves this by keeping the node span a structural container and
 * giving every provider call its own `chat <model>` CLIENT child. The call
 * sites already report a request (when the call is configured) and a response
 * (when usage is known) through the same `setGenAiAttributes` seam; this
 * tracker pairs them back into one span each:
 *
 * - a request opens (or replaces) the pending call for that node instance;
 * - a response closes it, emitting a backdated `chat <model>` span whose parent
 *   is the node span (delegation refinement is WS-22-T06);
 * - {@link LlmCallSpanTracker.sweepAll} closes anything still open at flow end
 *   so a call that never reported usage is not silently dropped.
 *
 * The span is backdated to the moment the request was noted, which for the
 * common split reporting (request before the call, response after it) is the
 * call's real start. Call sites that report request and response together after
 * the call can pass `GenAiRequest.startedAt` to recover the true duration.
 *
 * Content is never written (ADR 0076 "No content, ever"); only the GenAI
 * request/response attributes and the estimated cost ride on the span.
 */

import { estimateCost, type ModelPrice } from "../../observability/cost.js";
import {
  GEN_AI_ATTRS,
  type GenAiRequest,
  type GenAiResponse,
  setGenAiResponseAttributes,
  startLlmSpan,
} from "../../observability/gen-ai-semconv.js";
import type { Tracer } from "../../observability/tracing.js";
import type { DelegationSpanRegistry } from "./delegation-spans.js";
import { nodeIdOfStateKey } from "./node-instance.js";
import type { FlowSpanManager } from "./spans.js";

/** A provider call awaiting its response, with the time it was opened. */
interface PendingCall {
  req: GenAiRequest;
  /** Unix ms the request was noted — the backdating anchor for the span. */
  startedAt: number;
}

/**
 * Pairs the request/response reports of `setGenAiAttributes` into per-call
 * `chat <model>` child spans. One tracker lives per flow execution.
 */
export interface LlmCallSpanTracker {
  /**
   * Record one `setGenAiAttributes` report. A request opens the pending call;
   * a response closes it and emits the span. A response with no pending call
   * and no model to name it after is dropped (it cannot become a valid
   * `chat <model>` span).
   */
  note(nodeId: string, req?: GenAiRequest, res?: GenAiResponse): void;
  /**
   * Close every still-open call at flow end, emitting a span without usage so
   * an interrupted call is visible rather than lost. Idempotent.
   */
  sweepAll(): void;
}

/** Dependencies for {@link createLlmCallSpanTracker}. */
export interface LlmCallSpanTrackerDeps {
  tracer: Tracer;
  spanManager: FlowSpanManager;
  /** Per-flow price overrides forwarded to {@link estimateCost}. */
  pricing?: Record<string, ModelPrice>;
  /** Clock injection point for deterministic tests. */
  now?: () => number;
  /**
   * WS-22-T06: when the provider call runs inside a harness delegation
   * instance, its parent is the delegation's transfer span, not the plain
   * node span. Absent → the node span stays the parent (unchanged).
   */
  delegationSpan?: DelegationSpanRegistry;
}

/**
 * Creates a per-execution tracker. When tracing is disabled the tracer returns
 * no-op spans, so the tracker stays cheap and never throws.
 */
export function createLlmCallSpanTracker(
  deps: LlmCallSpanTrackerDeps,
): LlmCallSpanTracker {
  const { tracer, spanManager, pricing, delegationSpan } = deps;
  const now = deps.now ?? Date.now;
  const pending = new Map<string, PendingCall>();

  /**
   * Emit one `chat <model>` span for a completed call. The parent is the node
   * span for the flow node behind the state key; when that span is gone (the
   * node already ended, or the report came from a tool that passes a tool-call
   * id rather than a node id) there is nothing to attach to and the call is
   * skipped — matching the pre-existing node-span early-return behaviour.
   */
  const emit = (
    stateKey: string,
    req: GenAiRequest | undefined,
    res: GenAiResponse,
    startedAt: number,
  ): void => {
    // A chat span is named after its model; without a request (or a response
    // that carries the model) there is no name to give it.
    const model = req?.model ?? res.model;
    if (model === undefined) return;
    // WS-22-T06: inside a delegation instance the transfer span is the parent;
    // otherwise (or when the instance already closed) the node span. Still no
    // parent at all → skip, matching the pre-existing node-span behaviour.
    const parent =
      delegationSpan?.parentFor(stateKey) ??
      spanManager.getNodeSpan(nodeIdOfStateKey(stateKey))?.spanContext();
    if (parent === undefined) return;
    // WS-22-T08: past the per-execution child-span bound the call's span is
    // dropped (the flow span counts it); checked after the parent lookup so a
    // call that would not have produced a span anyway does not inflate the
    // drop counter.
    if (!spanManager.tryAcquireChildSpan()) return;

    const request: GenAiRequest = req ?? {
      provider: "",
      model,
      startedAt,
    };
    const span = startLlmSpan(tracer, { ...request, startedAt }, parent);
    setGenAiResponseAttributes(span, res);
    // Cost is estimated from the call's own usage so a tool-loop node shows a
    // per-call figure, not just the node total. Cache-read tokens feed the
    // cache-aware pricing path when the model has a cache rate.
    const cost = estimateCost(
      request.provider,
      model,
      {
        prompt_tokens: res.inputTokens ?? 0,
        completion_tokens: res.outputTokens ?? 0,
        ...(res.cachedInputTokens !== undefined
          ? {
              prompt_tokens_details: {
                cached_tokens: res.cachedInputTokens,
              },
            }
          : {}),
      },
      pricing,
    );
    if (cost > 0) {
      span.setAttribute(GEN_AI_ATTRS.usageCost, cost);
    }
    span.end();
  };

  return {
    note(nodeId, req, res) {
      if (req !== undefined) {
        // A fresh request replaces any pending one: a fallback candidate or a
        // retried attempt supersedes the earlier request for the same node.
        pending.set(nodeId, { req, startedAt: req.startedAt ?? now() });
      }
      if (res !== undefined) {
        const open = pending.get(nodeId);
        emit(nodeId, open?.req, res, open?.startedAt ?? now());
        pending.delete(nodeId);
      }
    },
    sweepAll() {
      if (pending.size === 0) return;
      for (const [stateKey, call] of pending) {
        // No response ever arrived: emit a request-only span so the attempted
        // call is still represented, then drop it.
        emit(stateKey, call.req, {}, call.startedAt);
      }
      pending.clear();
    },
  };
}
