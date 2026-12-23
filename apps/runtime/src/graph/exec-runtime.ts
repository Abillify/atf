// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Execution runtime contract + stateless handler helpers
 * (`src/graph/exec-runtime.ts`)
 *
 * Extracted from `graph-engine.ts` to break up that god-file and give the node
 * handler factories (`src/graph/handlers/*`) and the agent harness a single,
 * dependency-light module to import from. This module owns:
 *
 *   - the per-request {@link ExecRuntime} contract injected via the LangGraph
 *     `RunnableConfig.configurable` and {@link getRuntime} to read it back, and
 *   - the pure, engine-agnostic helpers the handlers share (SSE chunk
 *     factories, system-message sanitisation, context placeholder resolution,
 *     citation de-duplication, JSON extraction, classifier fallback, and small
 *     state readers).
 *
 * It deliberately holds NO engine state and NO graph-compilation logic — only
 * the contract and pure functions. It imports `AgentState` from `graph-engine`
 * as a TYPE only (erased at compile time), so there is no runtime import cycle:
 * `graph-engine` and `handlers/*` value-import from here; nothing here
 * value-imports back.
 *
 * No `any` at module boundaries.
 */

import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import type { LanguageModel, } from "ai";
import type { LlmConfig } from "../types/flow.js";
import type { RequestContext, RoutingDecision } from "../types/monitoring.js";
import type {
  Citation,
} from "../types/openai.js";
import type { AppConfig } from "../config/index.js";
import type { McpWrapperService } from "../mcp/mcp-wrapper.js";
import type { ResponseCache } from "./response-cache.js";
import type { SemanticCache, Embedder } from "./semantic-cache.js";
import type { VectorStore } from "./vector-store.js";
import type { Reranker } from "./reranker.js";
import type { ToolIndex } from "./tool-index.js";
import type { ToolGroupSummarizer } from "./tool-group-summary.js";
import type { MemoryStore } from "./memory-store.js";
import type { ToolEgressGuardrail } from "./output-guardrails.js";
import type { ApprovalRegistry, PendingApproval } from "./approval-gate.js";
import type { GroundednessGate, GroundednessReport } from "./groundedness.js";
import type { ModelQualityRegistry } from "./model-quality.js";
import type { Metrics } from "../observability/metrics.js";
import type { SpendRecorder } from "../observability/cost.js";
import type {
  GenAiRequest,
  GenAiResponse,
} from "../observability/gen-ai-semconv.js";

// ---------------------------------------------------------------------------
// Small shared utilities
// ---------------------------------------------------------------------------

/** Sleep helper for retry backoff. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * "Full jitter" backoff delay: `random(0, base)`, where `base` is the caller's
 * own (typically exponential) backoff schedule. Without jitter, every request
 * that hits the same retryable condition at roughly the same time (a provider
 * 429/5xx burst, a Redis blip) retries in the SAME window — the retries
 * themselves recreate the load spike they were backing off from. Full jitter
 * (AWS's "Exponential Backoff And Jitter" — the strongest of the jitter
 * strategies they benchmark) spreads retries uniformly across `[0, base]`
 * instead of clustering them.
 *
 * `base` is NOT itself randomised — the caller still computes its exponential
 * (or fixed) schedule; this only decorrelates concurrent callers on the same
 * schedule. Returns 0 unchanged (nothing to jitter).
 */
export function fullJitter(base: number): number {
  if (base <= 0) return 0;
  return Math.random() * base;
}

/** Two LLM configs are considered the same target when provider+model match. */
export function sameModel(a: LlmConfig, b: LlmConfig): boolean {
  return a.provider === b.provider && a.model === b.model;
}

// ---------------------------------------------------------------------------
// Per-request runtime injected via RunnableConfig.configurable
// ---------------------------------------------------------------------------

/** Accumulated token usage across all LLM nodes in one execution. */
export interface UsageAccumulator {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /**
   * Running total USD cost across all nodes, each priced at its OWN
   * provider/model rate. Optional so existing literals stay valid; the engine
   * initialises it to 0 and node handlers add their per-node cost to it.
   */
  costUsd?: number;
  /**
   * Subset of {@link promptTokens} the provider served from its prompt cache
   * (`providerMetadata`/`usage.cachedInputTokens` in the AI SDK). Optional so
   * existing literals stay valid; the engine initialises it to 0.
   *
   * This is the only observable that tells us whether the prompt PREFIX is
   * actually stable across turns. Prompt-cache hit rate cannot be inferred from
   * `promptTokens` — an unstable system prefix bills the same token count, it
   * just re-prefills them. Surfaced as `prompt_tokens_details.cached_tokens`
   * (OpenAI-compatible) and as a `gen_ai.usage.cache_read.input_tokens` span
   * attribute.
   */
  cachedPromptTokens?: number;
}

/**
 * Combines abort signals into one that fires when the FIRST of them fires.
 *
 * Exists so a handler with its own controller (a repetition guard, a per-tool
 * timeout) can honour {@link ExecRuntime.signal} instead of choosing between
 * them — replacing one with the other silently drops a cancellation path, which
 * is how the flow deadline stopped reaching provider calls.
 *
 * Returns `undefined` when nothing is to be watched (so callers can assign the
 * result straight to an optional `abortSignal` field), and the signal itself
 * when there is exactly one — avoiding a wrapper object on the hot path.
 *
 * Uses `AbortSignal.any` where available (Bun, Node ≥ 20) and otherwise falls
 * back to a manual fan-in, with listeners detached once it fires so a long-lived
 * upstream signal cannot retain the downstream ones.
 */
export function combineAbortSignals(
  ...signals: (AbortSignal | undefined)[]
): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];

  const anyFn = (
    AbortSignal as unknown as {
      any?: (s: AbortSignal[]) => AbortSignal;
    }
  ).any;
  if (typeof anyFn === "function") return anyFn(present);

  const controller = new AbortController();
  const pairs: { signal: AbortSignal; listener: () => void }[] = [];
  const detach = (): void => {
    for (const { signal, listener } of pairs) {
      signal.removeEventListener("abort", listener);
    }
  };
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    const listener = (): void => {
      controller.abort(signal.reason);
      detach();
    };
    pairs.push({ signal, listener });
    signal.addEventListener("abort", listener, { once: true });
  }
  return controller.signal;
}

/** Factory that produces a LanguageModel from an LlmConfig — injectable for tests. */
export interface ProviderResolution {
  /** An explicit key chosen by the caller (e.g. the rotation pool). */
  apiKey?: string;
  /**
   * Per-request BYOK keys keyed by provider.
   */
  providerKeyOverrides?: Partial<Record<string, string>>;
}
export type LlmProviderFactory = (
  config: LlmConfig,
  appConfig: AppConfig,
  resolution?: ProviderResolution,
) => LanguageModel;

/**
 * Runtime callbacks + dependencies for a single executeFlow invocation.
 * Passed to node handlers via `config.configurable.runtime` so the compiled
 * graph can be cached and reused across requests without leaking callbacks.
 */
export interface ExecRuntime {
  appConfig: AppConfig;
  mcpWrapper?: McpWrapperService;
  ctx: RequestContext;
  /**
   * Per-execution node error handler implementing `node.config.errorStrategy`
   * (`continue` | `fail-fast` | `fallback`).
   *
   * Lives on the runtime rather than being baked into the compiled node because
   * it is bound to THIS execution's span manager, while compiled graphs are
   * cached and reused across requests. The strategy itself is resolved at
   * compile time (it comes from `node.config`, which is part of the graph
   * checksum).
   *
   * Optional: without it the wrapper falls back to propagating, which is the
   * default strategy anyway.
   */
  nodeErrorHandler?: import("./graph-engine/error-strategy.js").NodeErrorHandler;
  /**
   * The flow's execution-deadline signal (`EXECUTION_TIMEOUT_MS`), fired by the
   * engine and shared by every node in the run.
   *
   * Handlers that start long-running I/O MUST compose this into it — an LLM
   * stream's `abortSignal`, an MCP call's request options. Passing it only to
   * `graph.stream()` bounds the LangGraph loop at node boundaries but leaves the
   * in-flight provider call running: the engine then releases the concurrency
   * slot and emits `[DONE]` while the handler keeps streaming, producing chunks
   * after `[DONE]` and tokens billed into an already-reported usage total.
   *
   * A handler with its own abort controller (e.g. a repetition guard) must
   * COMBINE rather than replace: `AbortSignal.any([runtime.signal, own.signal])`.
   *
   * Optional so a handler can be exercised without an engine in tests.
   */
  signal?: AbortSignal;
  /**
   * Effective per-model token prices for THIS flow: the flow's own `pricing`
   * declarations merged over `appConfig.llmPricing` (flow wins on conflict).
   * Node handlers MUST estimate cost with this table (not
   * `appConfig.llmPricing` alone) — otherwise a flow that declares a custom
   * price for a model unknown to the global/built-in table (e.g. a newly
   * released Bedrock model id) silently prices every call at $0, which skips
   * `costTracker.record()` entirely (that call is gated on `cost > 0`) and
   * makes the model's spend/usage appear to never change on the dashboard.
   */
  pricingOverrides?: Record<
    string,
    import("../observability/cost.js").ModelPrice
  >;
  onToken: (nodeId: string, token: string) => Promise<void>;
  /** Emit a reasoning/thinking token — shown as collapsible block in Open WebUI. */
  onReasoning: (nodeId: string, token: string) => Promise<void>;
  onToolCall: (
    toolCallId: string,
    toolName: string,
    argsJson: string,
    /** Explicit owner for concurrent child runtimes; falls back to active node. */
    ownerNodeId?: string,
    /** Delegation instance of the owner (see graph-engine/node-instance.ts). */
    instance?: string,
  ) => Promise<void>;
  /**
   * Reports the final server-bound arguments after forced flow args, egress
   * handling and contextual enrichment. Internal consumers use this for
   * provenance checks; user-facing tool-call telemetry remains on onToolCall.
   */
  onToolEffectiveArgs?: (
    toolCallId: string,
    toolName: string,
    argsJson: string,
  ) => void | Promise<void>;
  /** Adds structured provenance metadata to one debug-trace tool call. */
  onToolTraceMetadata?: (
    toolCallId: string,
    metadata: NonNullable<
      import("../types/debug-trace.js").DebugToolCall["coverage_search"]
    >,
  ) => void;
  /**
   * Records the argument-policy attestation for one tool call (T4.6): every
   * rule-addressed argument the call carried, its resolved origin, hashed
   * sources and the call's outcome. Called by the argument-policy guard at
   * every enforcement point — clean calls included — and stored on the
   * owning debug-trace tool call for the receipt builder. No-op without a
   * debug store.
   */
  onToolArgumentPolicy?: (
    toolCallId: string,
    args: import("../receipts/types.js").ReceiptInformationFlowArg[],
  ) => void;
  /**
   * Records the effective approver rule (ADR 0060 point 7) that
   * gated one tool call — the rule, its scopes and the declarations it was
   * derived from — on the owning debug-trace tool call. Called by every
   * request site right after it resolves the rule, before the gate is
   * consulted, so a step shows WHO had to decide, not only THAT someone did.
   * No-op without a debug store.
   */
  onToolApprovalRule?: (
    toolCallId: string,
    rule: NonNullable<
      import("../types/debug-trace.js").DebugToolCall["approval_rule"]
    >,
  ) => void;
  /**
   * Optionally wraps one model-initiated tool execution after its effective
   * arguments are known but before journaling or external dispatch. Coverage
   * assignments use this to single-flight semantically identical read-only
   * searches without changing the global tool journal's call-id semantics.
   */
  executeToolCall?: (
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    execute: () => Promise<unknown>,
  ) => Promise<unknown>;
  /**
   * Emits a CALLER-supplied tool call straight back to the client as an OpenAI
   * `tool_calls` delta (function-calling passthrough). Distinct from
   * {@link onToolCall}, which surfaces an INTERNAL MCP tool call as a reasoning
   * step and never as `delta.tool_calls` (doing so would trigger Open WebUI's
   * tool-execution loop). Only set when the request carried `tools`.
   */
  onClientToolCall?: (
    toolCallId: string,
    toolName: string,
    argsJson: string,
  ) => Promise<void>;
  onToolResult: (
    toolCallId: string,
    content: unknown,
    execTimeSec: number,
    options?: { streamDetails?: boolean },
  ) => Promise<void>;
  /**
   * Closes a tool call that failed before producing a result (the tool threw,
   * was denied by the approval gate, etc.) so its synthetic node renders as an
   * error instead of being stuck "running". The streaming LLM path reports tool
   * failures through {@link onToolResult} (MCP error results) and does not need
   * this; the dedicated `tool` node handler, which catches throws itself, does.
   * Optional — a no-op when monitoring/tool-node tracking is not wired.
   */
  onToolError?: (
    toolCallId: string,
    errorMessage: string,
    execTimeSec: number,
    /**
     * Structural failure class (see `toolFailureClass`): error name, HTTP
     * status, upper-case peer error code. Operator-only — the free-text
     * message stays anonymized, but without this field an input rejection
     * (e.g. an invalid tool argument) is indistinguishable from a transport
     * failure in the monitoring history.
     */
    failure?: {
      error_name?: string;
      http_status?: number;
      error_code?: string;
    },
  ) => void | Promise<void>;
  onNodeStart: (
    nodeId: string,
    context?: import("../types/debug-trace.js").DebugNodeAttemptContext,
    /** Delegation instance (see graph-engine/node-instance.ts). */
    instance?: string,
  ) => void;
  /**
   * Emits a node's completion (or error) event. Normally the executeFlow stream
   * loop calls this for every top-level graph node. Parallel `parallelNodes`
   * children run inline inside the parallel handler (they are not standalone
   * graph nodes), so the parallel handler must call this for each child itself
   * — otherwise children emit a "running" event via onNodeStart but never a
   * terminal event, leaving them stuck "running" in the dashboard.
   */
  onNodeEnd?: (
    nodeId: string,
    errorMessage?: string,
    /** Delegation instance (see graph-engine/node-instance.ts). */
    instance?: string,
  ) => void | Promise<void>;
  /**
   * Captures the resolved prompt, produced response text, and/or the model's
   * full reasoning (chain-of-thought) for a node so the monitoring dashboard
   * and debug-trace export can show what an LLM/classifier node actually saw,
   * returned, and reasoned. Prompt/response are truncated by the monitoring
   * consumer; `reasoning` is retained in full for the debug trace. Optional —
   * a no-op when monitoring detail capture is not wired.
   */
  onNodeIo?: (
    nodeId: string,
    io: { prompt?: string; response?: string; reasoning?: string },
  ) => void;
  /**
   * Captures the routing decision a `router` node made — the outgoing edge it
   * selected and the conditions it evaluated — so the monitoring dashboard can
   * show which branch the run took (and the alternatives it did not). Optional;
   * a no-op when monitoring detail capture is not wired.
   */
  onNodeRouting?: (nodeId: string, decision: RoutingDecision) => void;
  /**
   * Called at the very start of every graph-node execution with the full state
   * the node received. The engine uses it for edge data-flow capture: the state
   * at a node's entry is exactly the state that crossed the edge leading into
   * it, and `state.currentNodeId` names the node on the other end of that edge.
   * Baselines the "what did this node produce?" counters and records the
   * incoming edge's channel items on the debug trace (`edge_flows`), which the
   * Studio canvas renders as colored parallel lines. Optional — only wired when
   * a {@link DebugTraceStore} is configured; edge visualization is live-run only.
   */
  onNodeEntry?: (
    nodeId: string,
    state: import("./graph-engine/state.js").AgentState,
  ) => void;
  /**
   * Captures the semantic tool-selection decision made by an LLM node so it
   * can be included in the full debug trace export. Called from
   * `createLlmNodeHandler` after the tool index has ranked the candidate pool.
   * Optional — only wired when a {@link DebugTraceStore} is configured.
   */
  onDebugToolSelection?: (
    nodeId: string,
    selection: import("../types/debug-trace.js").DebugToolSelection,
  ) => void;
  /**
   * Captures the structured classification decision made by a classifier
   * (dispatcher) node — output format, schema, raw output, parsed object, and
   * routed class label — so it can be included in the full debug trace export.
   * Called from `createClassifierNodeHandler`. Optional — only wired when a
   * {@link DebugTraceStore} is configured.
   */
  onDebugClassification?: (
    nodeId: string,
    output: import("../types/debug-trace.js").DebugClassifierOutput,
  ) => void;
  /**
   * Records a noteworthy in-node event (retry, provider fallback, repetition
   * abort, reasoning-only salvage, empty response, …) on the node's debug-trace
   * diagnostics timeline. The engine stamps the `at` timestamp on receipt.
   * Optional and best-effort — safe to call unconditionally with `?.`; a no-op
   * when no {@link DebugTraceStore} is configured. This is what turns an opaque
   * `error_message` into a traceable sequence of how a node degraded or failed.
   */
  onNodeDiagnostic?: (
    nodeId: string,
    diagnostic: import("../types/debug-trace.js").NodeDiagnosticInput,
  ) => void;
  /**
   * Structured progress event of the agent harness, called alongside the
   * free-text status lines on the reasoning channel. Consumers (streaming
   * chat, async job records) persist or transport the latest value per node;
   * the harness itself stays agnostic about what happens with it. Optional —
   * a no-op when unset.
   */
  onProgress?: (
    nodeId: string,
    progress: import("./agent-harness/progress-event.js").HarnessProgress,
  ) => void;
  /** What a coverage-queue research did with every document, once it ends. */
  onResearchCoverage?: (
    nodeId: string,
    coverage: import("./agent-harness/research-coverage.js").ResearchCoverage,
  ) => void;
  /**
   * Annotates a node's open trace span with OpenTelemetry GenAI semantic
   * convention attributes (`gen_ai.*`) so traces are understood by GenAI-aware
   * backends (Langfuse, Arize, Datadog LLM Observability). No-op when tracing
   * is disabled or the node has no open span.
   */
  setGenAiAttributes?: (
    nodeId: string,
    req?: GenAiRequest,
    res?: GenAiResponse,
  ) => void;
  /**
   * Per-execution `execute_tool` span runner (WS-22 / ADR 0076). The four
   * span-less MCP dispatch paths (the agent-loop `execute`, the
   * `collection_stats` capability probe, the code-mode bridge and the
   * tool-context retrieval helper) wrap their `callTool` call with this so each
   * tool call becomes an `execute_tool` child of its node span with an
   * `atf.tool.outcome`. Absent (or a no-op tracer) → the dispatch runs
   * unchanged. The `tool` NODE is not wrapped — its node span already carries
   * the `execute_tool` name.
   */
  toolSpan?: import("./graph-engine/tool-spans.js").ToolSpanRunner;
  /**
   * Per-execution registry of active harness-delegation transfer spans
   * (WS-22-T06 / ADR 0076). The harness `runDelegation` opens one refined
   * `execute_tool delegate` span per delegation instance; the `chat` and
   * `execute_tool` producers parent their spans to it while the instance is
   * live. Absent (or a no-op tracer) → spans stay under the node span.
   */
  delegationSpan?: import("./graph-engine/delegation-spans.js").DelegationSpanRegistry;
  usage: UsageAccumulator;
  /**
   * Per-execution token / tool-call / wall-clock budget, present only
   * when the flow declares `budgets`. Checked before each LLM and tool call;
   * exceeding a dimension throws `ExecutionBudgetExceededError`, which ends
   * the execution gracefully with `finishReason: "budget_exceeded"`.
   */
  executionBudget?: import("./execution-budget.js").ExecutionBudget;
  /**
   * Identity keys for model-pool stickiness. `execution` is a unique
   * id minted per flow execution; `conversation` is the conversation/session
   * id from the request context when one is present. Model pools with
   * `sticky: "execution" | "conversation"` use these to keep their calls on
   * the same endpoint (prefix-cache affinity).
   */
  poolSticky?: { execution: string; conversation?: string };
  /**
   * Id of the execution (the chat completion id without its prefix). Adaptive
   * pools attach reward signals such as user feedback to it.
   */
  executionId?: string;
  /** LLM provider factory — defaults to the real createLlmProvider. */
  llmProviderFactory: LlmProviderFactory;
  /** Flow-local provider availability state shared by all nodes in this run. */
  providerCircuitBreaker?: import("./provider-circuit-breaker.js").ProviderCircuitBreaker;
  /**
   * Operator provider-budget predicate (T14.6): false while a provider's
   * configured token/cost/TPM budget is exhausted. Model pools skip such
   * candidates as long as other members are available. Always defined in
   * engine runs (defaults to "within budget"); optional so hand-built test
   * runtimes stay valid.
   */
  isProviderWithinBudget?: (provider: string) => boolean;
  /**
   * Persists a generated media payload and returns a short public URL to it,
   * or undefined when media serving is not configured (no store / no
   * mediaBaseUrl) — in which case callers fall back to an inline data-URI.
   * Used so large images are referenced by URL instead of inlined, which Open
   * WebUI cannot render (open-webui#16976).
   */
  publishMedia?: (base64: string, mediaType: string) => string | undefined;
  /**
   * Run-scoped image reference registry (see `image-reference.ts`). Created once
   * per execution when a media store is configured, so an inline image parked
   * by one node stays resolvable by every later node and agent-loop step of the
   * same run. Undefined when no media store is available — inline images are
   * then left untouched and the vision capability guard applies as before.
   */
  imageRefs?: import("./image-reference.js").ImageRefRegistry;
  /**
   * The shared media byte store behind {@link publishMedia} and
   * {@link imageRefs}. Exposed so a node can rehydrate a `/v1/media/<id>` URL
   * that came back in conversation history: the URL is the only trace a
   * previously generated image leaves in the next turn, and without the store
   * the bytes behind it are unreachable, so an image-edit request has nothing
   * to edit. Undefined when no media store is configured.
   */
  mediaStore?: import("./media-store.js").MediaStore;
  /**
   * Run-scoped reference-handle registry (see `ref-handles.ts`). Created once
   * per execution when a node declares `config.refHandles: true`, so a handle
   * registered by one node's tool result resolves in every later tool call,
   * and the SSE layer can map handles back to real references for the user.
   * Undefined when no node opts in — tool references then flow through
   * unchanged.
   */
  refHandles?: import("./ref-handles.js").RefHandleRegistry;
  /**
   * Run-scoped context-offload store (T14.8, see `context-offload.ts`). Created
   * once per execution when ANY node declares `config.contextOffload.enabled`,
   * so an item parked by one node's prompt assembly resolves through another
   * node's `retrieve_content` call within the same run. Undefined when no node
   * opts in — prompts are then never offloaded and the tool never appears.
   */
  contextOffloadStore?: import("./context-offload.js").ContextOffloadStore;
  /**
   * Run-scoped memory of `config.stickyArgs`: the first value the model sets
   * for a listed argument, enforced on later calls of tools that declare it
   * (see `applyStickyArgs`). One map for the whole execution, so it carries
   * across nodes.
   */
  stickyArgs?: Map<string, unknown>;
  /** Metrics sink — defaults to a no-op when metrics are disabled. */
  metrics: Metrics;
  /**
   * Id of the flow currently executing. Attached so spend recorded by nodes can
   * be attributed to the flow (per-flow cost breakdown on the dashboard).
   */
  flowId?: string;
  /** Optional per-tenant spend recorder for budget accounting (durable when DB-backed). */
  costTracker?: SpendRecorder;
  /** Optional exact-match response cache for deterministic LLM nodes. */
  responseCache?: ResponseCache;
  /** Optional semantic (near-duplicate) cache for deterministic LLM nodes. */
  semanticCache?: SemanticCache;
  /** Global business-authorization switch. Does not disable integrity/guardrail checks. */
  authorizationEnabled?: boolean;
  /** Optional human-in-the-loop approval gate for consequential tool calls. */
  approvalGate?: ApprovalRegistry;
  /** Optional egress DLP guardrail applied to outbound tool-call arguments. */
  toolEgressGuardrail?: ToolEgressGuardrail;
  /** Replaces CJK fragments in answers of another language (per-flow policy). */
  scriptDrift?: import("./script-drift.js").ScriptDriftConfig;
  /**
   * Surfaces a pending approval to the client (SSE `approval_required` chunk).
   * Synchronous so it can be used as the gate's notify listener; the engine
   * enqueues the chunk without blocking the request path.
   */
  onApprovalRequired?: (pending: PendingApproval) => void;
  /** Optional groundedness/citation gate (anti-hallucination). */
  groundednessGate?: GroundednessGate;
  /** Output transformations applied by the SSE emitter; cached text must not bypass them. */
  outputGuardrail?: import("./output-guardrails.js").OutputGuardrail;
  /** Emits a groundedness report for a node (SSE `groundedness` chunk). */
  onGroundedness?: (
    nodeId: string,
    report: GroundednessReport,
    /** Delegation instance (see graph-engine/node-instance.ts). */
    instance?: string,
  ) => Promise<void>;
  /**
   * Streams the retrieved sources (RAG / vectorsearch) on a no-op chunk so an
   * Open WebUI filter can render the ones the answer references (`[n]`) as
   * native citations. `sources` must be ordered so position i is citation
   * `[i+1]`. No-op when citation streaming is not wired.
   */
  onCitations?: (sources: Citation[]) => Promise<void>;
  /**
   * Registers retrieved documents in the per-execution citation registry and
   * returns their GLOBAL, contiguous 1-based citation numbers `[n]` (one per
   * entry, in order). A document `key` seen before returns its existing number
   * (dedup across nodes/tool calls in the same stream); a new key is appended
   * and streamed to the client exactly once. Unlike {@link onCitations} (which
   * keys by url→title for already-ordered emitters), this takes an explicit
   * stable document key so a grounding node and a later self-search of the same
   * document collapse to ONE `[n]`. No-op when citation streaming is not wired.
   */
  registerCitations?: (
    entries: { key: string; citation: Citation }[],
  ) => Promise<number[]>;
  /**
   * Looks up the source registered under the global citation number `[n]` in
   * this execution (see {@link registerCitations}); `undefined` when no source
   * carries that number or citation streaming is not wired.
   */
  lookupCitation?: (index: number) => Citation | undefined;
  /**
   * Number of distinct sources registered in this execution so far, i.e. the
   * upper bound of the valid citation range `1..n` (see
   * {@link registerCitations}). Used by the opt-in post-answer check that
   * rejects answers citing `[n]` outside that range.
   */
  citationCount?: () => number;
  /** Optional embedder for RAG retrieval nodes (embeds the query). */
  embedder?: Embedder;
  /** Optional vector store backing RAG retrieval nodes. */
  vectorStore?: VectorStore;
  /**
   * Optional reranker (Bedrock Rerank API) used by a `parallel` rag-context
   * node with `config.ragProfiles.rerank` to fuse the chunks retrieved from all
   * sources into one globally-reranked, deduplicated top-N context. Absent when
   * reranking is disabled or no Bedrock region is resolvable.
   */
  reranker?: Reranker;
  /**
   * Optional per-tool embedding index for Dynamic Tool Retrieval. When present,
   * an LLM node configured with `config.toolSelection.mode: "semantic"` ranks
   * its tool pool against the user's query and only advertises the most
   * relevant tools (+ always-included ones + the `select_tools` meta-tool),
   * keeping the rest bound but inactive. Absent when no embedder is configured.
   */
  toolIndex?: ToolIndex;
  /**
   * Optional LLM-backed summariser of each MCP server's instructions, used to
   * advertise NOT-yet-selected tool groups in the `select_tools` meta-tool
   * description. Summaries are generated on connect/reconnect and cached.
   */
  toolGroupSummarizer?: ToolGroupSummarizer;
  /** Optional long-term memory store for `memory` nodes. */
  memoryStore?: MemoryStore;
  /**
   * Optional registry of observed per-model quality scores, consulted by the
   * "quality-aware" routing strategy so traffic drifts toward the cheapest
   * model that still holds the quality bar.
   */
  modelQuality?: ModelQualityRegistry;
  /**
   * Optional declarative tool authorization engine. When present, every tool
   * call is evaluated against its rules BEFORE dispatching to the MCP wrapper.
   * Denial causes a tool_error that surfaces in the stream; the execution
   * continues with the next tool call or step. Absent → all tool calls allowed.
   */
  toolAuthzEngine?: import("./tool-authz.js").ToolAuthzEngine;
  /**
   * Optional tool output injection validator. When present, every tool result
   * returned by an MCP server is scanned for prompt-injection patterns before
   * being injected back into the LLM context. Absent → no output validation.
   */
  toolOutputValidator?: import("../mcp/tool-output-validator.js").ToolOutputValidator;
  /**
   * T14.9: external guardrail providers (`GUARDRAIL_PROVIDERS`). When
   * present, tool outputs and retrieved chunks additionally pass the
   * `tool_output` direction of the external protocol; tool-call arguments
   * pass `tool_input` (see `graph/external-guardrails.ts`). Absent → off.
   */
  externalGuardrails?: import("./external-guardrails.js").ExternalGuardrailClient;
  /** Watches the tool calls of this run for unusual behaviour (ADR 0085). */
  behaviour?: import("../observability/behaviour-monitor.js").BehaviourRun;
  /**
   * Per-execution injection taint. Present when `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL`
   * is on: a validator finding marks it, and a tool that is not read-only then
   * needs approval (see `execution-taint.ts`). Absent → no taint enforcement.
   */
  taint?: import("./execution-taint.js").ExecutionTaint;
  /**
   * `on-untrusted-source`: content labelled untrusted taints the run when it
   * arrives, not only after an injection finding (see `injection-findings.ts`).
   * Absent = the default `on-finding` behaviour.
   */
  taintMode?: "on-untrusted-source";
  /**
   * Content trust of an MCP server (its name, the part of a `sourceRef` before
   * the first `/`): `contentTrust: "trusted"` in the server config, `untrusted`
   * otherwise — an unknown server counts as untrusted. Consulted by
   * `markTaintFromUntrustedSource` under `TAINT_MODE=on-untrusted-source`.
   * Absent → every server counts as untrusted.
   */
  contentTrustOf?: (server: string) => "trusted" | "untrusted";
  /**
   * Per-execution value registry (ADR-0047): provenance labels per string
   * value, consulted by tool-authz `argumentRules` before a call. Built only
   * when a loaded policy uses argument rules (or a flow uses the quarantine
   * fields); absent → no value tracking, no behaviour change.
   */
  provenance?: import("./provenance/registry.js").ProvenanceRegistry;
  /**
   * Information-flow verdict on the running flow (ADR 0077), stated in the
   * action proof of a transaction token (ADR 0082). Computed once per run, on
   * first use; absent → the proof carries no information-flow part.
   */
  informationFlow?: () =>
    | import("@atf/transaction-contract").InformationFlowAssertion
    | undefined;
  /**
   * What the user wrote in this request, turn by turn: without assistant turns,
   * attachments or anything the run added. The only conversation text a `plan`
   * node shows its model (ADR 0058).
   */
  userTexts?: readonly string[];
  /** A `plan` node has run: every later `llm` node works without tools. */
  planRan?: boolean;
  /**
   * How retrieved chunks are handed to the model: `spotlight` wraps them in a
   * delimited untrusted-data block, `legacy` keeps the plain `[n] text` list.
   * Absent → `legacy`.
   */
  retrievalContextMode?: "spotlight" | "legacy";
  /**
   * Optional declarative compliance policy (`compliance-policy.yaml`, ADR-0009).
   * Consulted by `buildAiTools` (`agent-tools.ts`) so a tool matching an
   * `approvalRules` pattern requires human approval even when it is not
   * statically listed in `node.config.requiresApproval` — same effect as the
   * static gate, evaluated per tool call. Only takes effect when `approvalGate`
   * is ALSO present: the policy decides WHICH calls need approval, the gate
   * provides the pause/notify/resolve mechanism, and the policy has no
   * fallback of its own when the gate is absent.
   */
  compliancePolicy?: import("../compliance/policy-schema.js").CompliancePolicy;
  /**
   * Optional per-user assistant subsystem. When present, an `assistant-context`
   * node resolves the requesting user's assistant and injects its soul, learned
   * procedures, peer inbox and credentials into the turn; `assistant-learn`
   * schedules the post-turn learning pass.
   *
   * Absent on deployments that do not run assistants, in which case those node
   * types pass their turn through unchanged rather than failing — a flow may be
   * shared across deployments, and one without the subsystem should still answer.
   */
  assistants?: import("../assistants/assistant-runtime.js").AssistantRuntime;
  /**
   * Per-session tool-loop detection state for this execution.
   *
   * Lives on the runtime rather than in a module-level map because it is scoped to
   * one execution: a process-wide map keyed by session would have to be reaped, and
   * a leak there would make one conversation's history influence another's loop
   * verdicts. Absent when loop detection is not wired.
   */
  toolLoopState?: import("./tool-loop-detection.js").ToolLoopState;
  /**
   * Scheduler that arms the post-turn learning pass.
   *
   * Injected rather than reached through {@link assistants} because it is
   * process-wide (its single-flight latch spans every assistant) while the runtime is
   * per-request. Absent when learning is disabled, in which case `assistant-learn`
   * still records turn facts and settles canaries.
   */
  assistantReviewScheduler?: import("../assistants/experience-review.js").ExperienceReviewScheduler;
}

interface RuntimeConfigurable {
  runtime?: ExecRuntime;
}

export function getRuntime(
  config: LangGraphRunnableConfig | undefined,
): ExecRuntime | undefined {
  const configurable = config?.configurable as RuntimeConfigurable | undefined;
  return configurable?.runtime;
}

// Pure helpers split out by responsibility (T12.3); re-exported so every
// existing `from "./exec-runtime.js"` import keeps working.
export * from "./exec-messages.js";
export * from "./exec-chunks.js";
export * from "./exec-context.js";
export * from "./exec-rag.js";
export * from "./exec-json.js";
