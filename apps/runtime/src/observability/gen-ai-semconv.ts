// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * OpenTelemetry GenAI semantic conventions (`src/observability/gen-ai-semconv.ts`)
 *
 * The platform already emits custom flow/node spans via {@link Tracer}. This
 * module annotates the LLM spans with the OpenTelemetry **GenAI semantic
 * conventions** (the `gen_ai.*` attribute namespace), so traces are understood
 * out-of-the-box by GenAI-aware backends — Langfuse, Arize Phoenix, Datadog LLM
 * Observability, Grafana Tempo's GenAI views — instead of requiring per-vendor
 * custom mapping.
 *
 * Reference: OpenTelemetry "Semantic conventions for generative AI" v0.1.0
 * (2026-11-21, pinned by ADR 0076): the `gen_ai.request.*`,
 * `gen_ai.response.*`, `gen_ai.usage.*`, `gen_ai.agent.*`, `gen_ai.tool.*`
 * and `gen_ai.transfer.*` attributes and the `{operation} {model}` span-name
 * convention. The retired `gen_ai.system` is no longer written (only
 * `gen_ai.provider.name`); the cache-token attribute uses the spec spelling
 * `gen_ai.usage.cache_read.input_tokens`.
 *
 * Pure helpers over the existing {@link Span} contract — no new dependency and
 * no hot-path cost beyond setting a few attributes (and nothing at all when the
 * tracer is the no-op).
 *
 * No `any` at module boundaries.
 */

import { resolveProviderProtocol } from "../config/providers.js";
import type { Span, SpanContext, Tracer } from "./tracing.js";

/** Stable attribute keys from the OTel GenAI semantic conventions. */
export const GEN_AI_ATTRS = {
  /** `gen_ai.provider.name`: the provider system value. The retired
   *  `gen_ai.system` spelling is no longer written (semconv v1.45.0 removed
   *  it from the GenAI registry; ADR 0076). */
  providerName: "gen_ai.provider.name",
  operationName: "gen_ai.operation.name",
  /** `gen_ai.agent.name`: stable, low-cardinality agent identifier
   *  (`<flowId>` on the flow span, `<flowId>/<nodeId>` on agent nodes).
   *  `gen_ai.agent.id` is not set — ATF agents have no provider-assigned id
   *  and the attribute does not belong on internal spans (ADR 0076). */
  agentName: "gen_ai.agent.name",
  /** `gen_ai.tool.name`: the MCP tool ref (`server/tool`) a tool span names. */
  toolName: "gen_ai.tool.name",
  /** `gen_ai.tool.call.id`: provider tool-call id, correlates spans to the
   *  call ids inside the model response. */
  toolCallId: "gen_ai.tool.call.id",
  /** `gen_ai.tool.type`: `function` | `extension` | `datastore`. */
  toolType: "gen_ai.tool.type",
  /** `gen_ai.conversation.id`: the real session id only (ADR 0076); the
   *  execution id is NOT a substitute and never goes here. */
  conversationId: "gen_ai.conversation.id",
  /** `gen_ai.transfer.mode`: set on refined `execute_tool` spans that
   *  transfer work to another agent (`return_to_caller` for the harness
   *  delegate tool, which waits for the delegated result). */
  transferMode: "gen_ai.transfer.mode",
  /** `gen_ai.transfer.target.name`: the agent the transfer goes to. */
  transferTargetName: "gen_ai.transfer.target.name",
  /** `error.type` (general OTel, not `gen_ai.*`): error class name or stable
   *  code — never the error message, which can carry user data (ADR 0076). */
  errorType: "error.type",
  requestModel: "gen_ai.request.model",
  requestTemperature: "gen_ai.request.temperature",
  requestMaxTokens: "gen_ai.request.max_tokens",
  responseModel: "gen_ai.response.model",
  responseFinishReasons: "gen_ai.response.finish_reasons",
  usageInputTokens: "gen_ai.usage.input_tokens",
  usageOutputTokens: "gen_ai.usage.output_tokens",
  // Not part of the spec but widely consumed by cost-aware backends.
  usageCost: "gen_ai.usage.cost",
  /**
   * Prompt-cache read tokens — the portion of `input_tokens` the provider
   * served from a warm cache instead of re-prefilling. Not in the OTel spec
   * yet; this is the key Langfuse / OpenLLMetry / Datadog LLM Observability
   * consume, so cache effectiveness is visible in the same trace view as cost.
   *
   * Without this attribute there is no way to verify that a prompt-stability
   * change actually landed: an unstable system prefix produces identical
   * `input_tokens` whether it hit the cache or not.
   */
  usageCachedInputTokens: "gen_ai.usage.cache_read.input_tokens",
} as const;

/**
 * Maps an internal provider reference to the conventional `gen_ai.system` value.
 *
 * A named endpoint is first resolved to its wire protocol, so a deployment that
 * calls its vLLM box `gpuvllm` still reports the standard `openai` system value
 * and stays comparable in dashboards. An unresolvable name is passed through
 * unchanged rather than guessed at.
 */
export function genAiSystem(provider: string): string {
  switch (resolveProviderProtocol(provider) ?? provider) {
    case "openai":
      return "openai";
    case "google":
      return "gcp.gemini";
    case "azure":
      return "azure.ai.openai";
    case "bedrock":
      return "aws.bedrock";
    case "anthropic":
      return "anthropic";
    case "ollama":
      return "ollama";
    default:
      return provider;
  }
}

export type GenAiOperation = "chat" | "text_completion" | "embeddings";

export interface GenAiRequest {
  provider: string;
  model: string;
  operation?: GenAiOperation;
  temperature?: number;
  maxTokens?: number;
  /**
   * Unix ms when the provider call actually started. A `chat` child span is
   * usually built after the call has returned (the response carries the
   * usage), so without this the span would show a near-zero duration. Call
   * sites that report request and response in one call (after the call) pass
   * the time they captured before starting it.
   */
  startedAt?: number;
}

export interface GenAiResponse {
  /** Model id actually used (may differ from requested, e.g. after fallback). */
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Subset of `inputTokens` the provider served from its prompt cache. A value
   * near `inputTokens` means the request's prefix was reused; a persistent 0 on
   * a cache-capable model means the prefix is changing between turns.
   */
  cachedInputTokens?: number;
  finishReasons?: string[];
  cost?: number;
}

/**
 * Conventional span name: `"{operation} {model}"` (e.g. `chat gpt-4o-mini`).
 * GenAI backends key their UIs off this shape.
 */
export function genAiSpanName(
  operation: GenAiOperation,
  model: string,
): string {
  return `${operation} ${model}`;
}

/**
 * The request-side `gen_ai.*` attributes for a call, as a record. Shared by
 * {@link setGenAiRequestAttributes} (writing onto an existing span) and
 * {@link startLlmSpan} (handing them to the tracer at creation), so both paths
 * produce exactly the same attribute set.
 */
export function genAiRequestAttributes(
  req: GenAiRequest,
): Record<string, string | number> {
  const operation = req.operation ?? "chat";
  const system = genAiSystem(req.provider);
  return {
    // gen_ai.system was removed from the GenAI registry in semconv v1.45.0;
    // writing it alongside provider.name only doubles the attribute (ADR 0076).
    [GEN_AI_ATTRS.providerName]: system,
    [GEN_AI_ATTRS.operationName]: operation,
    [GEN_AI_ATTRS.requestModel]: req.model,
    ...(req.temperature !== undefined
      ? { [GEN_AI_ATTRS.requestTemperature]: req.temperature }
      : {}),
    ...(req.maxTokens !== undefined
      ? { [GEN_AI_ATTRS.requestMaxTokens]: req.maxTokens }
      : {}),
  };
}

/** Sets the request-side `gen_ai.*` attributes on a span. */
export function setGenAiRequestAttributes(span: Span, req: GenAiRequest): void {
  span.setAttributes(genAiRequestAttributes(req));
}

/** Sets the response-side `gen_ai.*` attributes on a span. */
export function setGenAiResponseAttributes(
  span: Span,
  res: GenAiResponse,
): void {
  if (res.model !== undefined)
    span.setAttribute(GEN_AI_ATTRS.responseModel, res.model);
  if (res.inputTokens !== undefined) {
    span.setAttribute(GEN_AI_ATTRS.usageInputTokens, res.inputTokens);
  }
  if (res.outputTokens !== undefined) {
    span.setAttribute(GEN_AI_ATTRS.usageOutputTokens, res.outputTokens);
  }
  // Emitted even when 0: "cache-capable model, zero cache reads" is the signal
  // that a prompt-stability regression has landed, and an absent attribute is
  // indistinguishable from "provider reports no cache data at all".
  if (res.cachedInputTokens !== undefined) {
    span.setAttribute(
      GEN_AI_ATTRS.usageCachedInputTokens,
      res.cachedInputTokens,
    );
  }
  if (res.finishReasons !== undefined && res.finishReasons.length > 0) {
    // OTel arrays are serialised; join for the single-value attribute model here.
    span.setAttribute(
      GEN_AI_ATTRS.responseFinishReasons,
      res.finishReasons.join(","),
    );
  }
  if (res.cost !== undefined) {
    span.setAttribute(GEN_AI_ATTRS.usageCost, res.cost);
  }
}

/**
 * Starts a GenAI-convention LLM span (client kind, conventional name + request
 * attributes). Returns the no-op span when tracing is disabled, so callers can
 * use it unconditionally.
 *
 * When `req.startedAt` is set the span is backdated to it: the call is usually
 * reported once its response (and therefore its usage) is known, which would
 * otherwise produce a `chat` span with a duration of ~0 ms.
 */
export function startLlmSpan(
  tracer: Tracer,
  req: GenAiRequest,
  parent?: SpanContext,
): Span {
  const operation = req.operation ?? "chat";
  const span = tracer.startSpan(genAiSpanName(operation, req.model), {
    kind: "client",
    attributes: genAiRequestAttributes(req),
    ...(parent !== undefined ? { parent } : {}),
    ...(req.startedAt !== undefined ? { startTime: req.startedAt } : {}),
  });
  return span;
}

/**
 * The `gen_ai.tool.type` values of the GenAI conventions. ATF MCP tools are
 * `extension`s (external servers); `function` names in-process tools and
 * `datastore` names retrieval-style data access.
 */
export type GenAiToolType = "function" | "extension" | "datastore";

/** Inputs for {@link startToolSpan}. */
export interface ToolSpanOptions {
  /** The MCP tool ref (`server/tool`) — becomes `gen_ai.tool.name`. */
  toolRef: string;
  /** Provider tool-call id, when the call came from a model response. */
  callId?: string;
  /** Tool category; defaults to `extension` (MCP servers). */
  toolType?: GenAiToolType;
  /** Parent span context (the agent or node span the call runs under). */
  parent?: SpanContext;
}

/**
 * Starts an `execute_tool` span per the GenAI conventions (ADR 0076):
 * span name `execute_tool {gen_ai.tool.name}`, INTERNAL kind, with the
 * operation, tool name, optional call id and tool type attributes. Returns
 * the no-op span when tracing is disabled. Content (arguments, results) is
 * never written — see ADR 0076 "No content, ever".
 */
export function startToolSpan(tracer: Tracer, opts: ToolSpanOptions): Span {
  const span = tracer.startSpan(`execute_tool ${opts.toolRef}`, {
    kind: "internal",
    ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
    attributes: {
      [GEN_AI_ATTRS.operationName]: "execute_tool",
      [GEN_AI_ATTRS.toolName]: opts.toolRef,
      ...(opts.callId !== undefined
        ? { [GEN_AI_ATTRS.toolCallId]: opts.callId }
        : {}),
      [GEN_AI_ATTRS.toolType]: opts.toolType ?? "extension",
    },
  });
  return span;
}

/** Inputs for {@link startTransferSpan}. */
export interface TransferSpanOptions {
  /** The agent the transfer goes to — becomes
   *  `gen_ai.transfer.target.name` (the delegation target node id). */
  target: string;
  /** Provider tool-call id, when the transfer came from a model response. */
  callId?: string;
  /** Parent span context (the agent span the delegation was issued from). */
  parent?: SpanContext;
}

/**
 * Starts the refined `execute_tool delegate` span per ADR 0076: the spec
 * forbids a second span for an agent transfer that happens through a tool
 * call, so a harness delegation is an `execute_tool` span with the
 * `gen_ai.transfer.*` refinement instead of a nested `invoke_agent`. The
 * delegated instance's own spans (its `chat` and `execute_tool` children)
 * attach to this span. `transfer.mode` is `return_to_caller` because the
 * harness waits for the delegated result. Returns the no-op span when
 * tracing is disabled. Content is never written (ADR 0076 "No content, ever").
 */
export function startTransferSpan(
  tracer: Tracer,
  opts: TransferSpanOptions,
): Span {
  const span = tracer.startSpan("execute_tool delegate", {
    kind: "internal",
    ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
    attributes: {
      [GEN_AI_ATTRS.operationName]: "execute_tool",
      [GEN_AI_ATTRS.toolName]: "delegate",
      ...(opts.callId !== undefined
        ? { [GEN_AI_ATTRS.toolCallId]: opts.callId }
        : {}),
      [GEN_AI_ATTRS.toolType]: "function",
      [GEN_AI_ATTRS.transferMode]: "return_to_caller",
      [GEN_AI_ATTRS.transferTargetName]: opts.target,
    },
  });
  return span;
}

/** Inputs for {@link startAgentSpan}. */
export interface AgentSpanOptions {
  /** Stable agent name: `<flowId>` or `<flowId>/<nodeId>` (ADR 0076). */
  name: string;
  /** Real session id (`x-session-id`); omit when no session exists — the
   *  execution id is not a substitute. */
  conversationId?: string;
  /** Parent span context (e.g. the flow or a refined transfer span). */
  parent?: SpanContext;
}

/**
 * Starts an `invoke_agent` span per the GenAI conventions (ADR 0076):
 * span name `invoke_agent {gen_ai.agent.name}`, INTERNAL kind, with
 * `gen_ai.operation.name=invoke_agent` and the agent name. `gen_ai.agent.id`
 * is not set — ATF agents have no provider-assigned identifier. Returns the
 * no-op span when tracing is disabled.
 */
export function startAgentSpan(tracer: Tracer, opts: AgentSpanOptions): Span {
  const span = tracer.startSpan(`invoke_agent ${opts.name}`, {
    kind: "internal",
    ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
    attributes: {
      [GEN_AI_ATTRS.operationName]: "invoke_agent",
      [GEN_AI_ATTRS.agentName]: opts.name,
      ...(opts.conversationId !== undefined
        ? { [GEN_AI_ATTRS.conversationId]: opts.conversationId }
        : {}),
    },
  });
  return span;
}

/**
 * Ends a span as an error and records `error.type` per the GenAI
 * conventions: the error's class name (or a caller-supplied stable code),
 * never the message — messages can carry user data (ADR 0076). The fallback
 * is `_OTHER`, matching the spec's low-cardinality requirement.
 */
export function endWithError(span: Span, err: unknown, code?: string): void {
  const errorType =
    code ??
    (err instanceof Error && err.constructor.name.length > 0
      ? err.constructor.name
      : "_OTHER");
  span.setAttribute(GEN_AI_ATTRS.errorType, errorType);
  span.setStatus("error");
  span.end();
}
