// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Graph Engine — Service implementation and factory.
 *
 * Contains the GraphEngineServiceImpl class (runtime injection, message
 * mapping, tool building, execution orchestration) and the createGraphEngine
 * factory function.
 *
 * The per-execution closure callbacks that _executeFlowInternal used to build
 * inline are factored into sibling modules (Req 13.6, behaviour unchanged):
 * tool-usage.ts (tool-reported usage + provider-attempt summary), run-state.ts
 * (the shared mutable per-run state object + debug-trace opening),
 * run-tool-callbacks.ts (tool-call streaming, telemetry and the approval
 * widget) and run-node-lifecycle.ts (node start/end events, edge-flow capture
 * and groundedness). Shared Maps are passed by reference through the state
 * object; mutable scalars live on it as fields so writes stay visible across
 * modules. SSE streaming and citation numbering remain in sse-emitter.ts /
 * citation-registry.ts.
 */

import crypto from "node:crypto";
import type { BaseMessage } from "@langchain/core/messages";
import type { FlowDefinition } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import type {
  StreamError,
  ChatCompletionChunk,
  ChatMessage,
  TokenUsage,
} from "../../types/openai.js";
import type { AppConfig, McpServerConfig } from "../../config/index.js";
import type { FlowRegistry } from "../flow-parser.js";
import { applyFlowVariables } from "../flow-parser.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import { createLlmProvider } from "../llm-factory.js";
import { runInLlmSessionScope } from "../session-header.js";
import { runInLlmPriorityScope } from "../execution-priority.js";
import { chatMessageToBaseMessage } from "../message-mapping.js";
import type { ModelQualityRegistry } from "../model-quality.js";
import type { ResponseCache } from "../response-cache.js";
import type { SemanticCache } from "../semantic-cache.js";
import type { Embedder } from "../semantic-cache.js";
import type { VectorStore } from "../vector-store.js";
import type { Reranker } from "../reranker.js";
import { ToolIndex } from "../tool-index.js";
import { createToolLoopState } from "../tool-loop-detection.js";
import type { ToolGroupSummarizer } from "../tool-group-summary.js";
import type { MemoryStore } from "../memory-store.js";
import type { MediaStore } from "../media-store.js";
import { decodeBase64Bytes, mediaExtension } from "../media-store.js";
import { HashedImageRefRegistry } from "../image-reference.js";
import { HashRefHandleRegistry } from "../ref-handles.js";
import { createContextOffloadStore } from "../context-offload.js";
import type { OutputGuardrail } from "../output-guardrails.js";
import type { ToolEgressGuardrail } from "../output-guardrails.js";
import type { FlowGuardrailOverride } from "../flow-guardrail-resolver.js";
import { behaviourSource, createExecutionTaint } from "../execution-taint.js";
import {
  behaviourDiagnostic,
  type BehaviourMonitor,
} from "../../observability/behaviour-monitor.js";
import { createProvenanceRegistry } from "../provenance/registry.js";
import { actionProofEnabled } from "../../transaction/action-proof.js";
import { registerRequestInputs, userTexts } from "../provenance/collect.js";
import {
  ExecutionBudget,
  executionBudgetErrorOf,
} from "../execution-budget.js";
import {
  effectiveRuleOf,
  sideEffectFreeApprovalGate,
  type ApprovalRegistry,
} from "../approval-gate.js";
import { approvalProgressBus } from "../approval-progress-bus.js";
import type { GroundednessGate } from "../groundedness.js";
import type { DistributedConcurrencyLimiter } from "../distributed-semaphore.js";
import type { GlobalSlot } from "../distributed-semaphore.js";
import {
  Semaphore,
  QueueFullError,
  AcquireTimeoutError,
} from "../semaphore.js";
import {
  createNodeErrorHandler,
  normaliseSemaphoreError,
} from "./error-strategy.js";
import type { ThreadLock } from "../thread-lock.js";
import { InProcessThreadLock } from "../thread-lock.js";
import type { MonitoringServiceInterface } from "../../monitoring/monitoring-service.js";
import type { DebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type {
  DebugToolSelection,
  DebugClassifierOutput,
  DebugStreamError,
  DebugHistoryReconciliation,
} from "../../types/debug-trace.js";
import {
  findRegenerateBaseCheckpoint,
  planDuplicateTurnRegenerate,
  reconcileThreadedHistory,
} from "./history-contract.js";
import type { Metrics } from "../../observability/metrics.js";
import { createMetrics } from "../../observability/metrics.js";
import type { SpendRecorder } from "../../observability/cost.js";
import type { Tracer } from "../../observability/tracing.js";
import { NOOP_TRACER } from "../../observability/tracing.js";
import { createFlowSpanManager } from "./spans.js";
import type { FlowSpanManager } from "./spans.js";
import {
  setGenAiRequestAttributes,
  setGenAiResponseAttributes,
} from "../../observability/gen-ai-semconv.js";
import { createDelegationSpanRegistry } from "./delegation-spans.js";
import { createLlmCallSpanTracker } from "./llm-call-spans.js";
import { createToolSpanRunner } from "./tool-spans.js";
import { makeErrorChunk, makeTokenChunk, batchBySerializedBytes } from "../exec-runtime.js";
import { TopicGuardEvaluator, TOPIC_GUARD_DEFAULT_REFUSAL } from "../topic-guard.js";
import type {
  ExecRuntime,
  UsageAccumulator,
  LlmProviderFactory,
} from "../exec-runtime.js";
import {
  createObservedProviderCircuitBreaker,
  createProviderCircuitBreaker,
} from "../provider-circuit-breaker.js";
import type { ProviderCircuitBreaker } from "../provider-circuit-breaker.js";
import type { GraphEngineService } from "./state.js";
import type { AgentState, CompiledAgentGraph } from "./state.js";
import {
  compileFlow,
  computeFlowChecksum,
  touchCacheEntry,
  validateToolReferences,
  evictIfFull,
  deleteFlowEntries,
  MAX_GRAPH_CACHE_ENTRIES,
  type CacheEntry,
} from "./compile.js";
import { SseEmitter } from "./sse-emitter.js";
import { CitationRegistry } from "./citation-registry.js";
import { buildCitationIndexRows } from "../../compliance/citation-index.js";
import { createRunState, startDebugTrace } from "./run-state.js";
import { nodeIdOfStateKey } from "./node-instance.js";
import {
  computeFlowDigest,
  promptPackageVersionsOf,
  subflowVersionsOf,
  templateProvenanceOf,
} from "../flow-revision.js";
import { createToolCallbacks } from "./run-tool-callbacks.js";
import { createNodeLifecycle } from "./run-node-lifecycle.js";
import type { ExecutionEventMeta } from "../../monitoring/execution-store.js";
import {
  resolveAssistantScope,
  type TurnTrigger,
} from "../../assistants/types.js";

/**
 * How many checkpoints of a thread the duplicate-turn regenerate search scans.
 * `getStateHistory` is newest-first and the target input checkpoint sits about
 * (nodes of one turn + 2) entries from the top, so this is ample headroom; a
 * miss falls back to the pre-regenerate behaviour.
 */
const REGENERATE_HISTORY_SCAN_LIMIT = 256;

// ---------------------------------------------------------------------------
// Provider-attempt summary + tool-reported usage — extracted to tool-usage.ts
// (Req 13.6). Re-exported here so existing importers keep working.
// ---------------------------------------------------------------------------
export {
  extractToolUsage,
  providerAttemptsSummary,
  type ToolReportedUsage,
} from "./tool-usage.js";

// ---------------------------------------------------------------------------
// GraphEngineService implementation
// ---------------------------------------------------------------------------

/**
 * Optional collaborators for {@link createGraphEngine} / GraphEngineServiceImpl.
 * Everything here is optional; a feature that depends on one of these
 * (RAG retrieval, guardrails, approvals, ...) is simply unavailable when its
 * field is omitted. Grouping them in one object — rather than ~20 positional
 * parameters — means a call site names what it's wiring instead of relying on
 * argument order, where a misplaced `undefined` used to silently disable a
 * feature with no type error.
 */
export interface GraphEngineOptions {
  /**
   * Server logger. When set, every warn/error node diagnostic is also written
   * as one structured log line (with execution/flow/node ids), so failures stay
   * debuggable after the bounded in-memory debug trace has been evicted.
   */
  logger?: import("../../observability/logger.js").Logger;
  flowRegistry?: FlowRegistry;
  mcpWrapper?: McpWrapperService;
  llmProviderFactory?: LlmProviderFactory;
  metrics?: Metrics;
  costTracker?: SpendRecorder;
  checkpointer?: import("@langchain/langgraph").BaseCheckpointSaver;
  threadLock?: ThreadLock;
  tracer?: Tracer;
  responseCache?: ResponseCache;
  semanticCache?: SemanticCache;
  globalLimiter?: DistributedConcurrencyLimiter;
  outputGuardrail?: OutputGuardrail;
  /** Script-drift policy of a flow, for runs without a guardrail override. */
  scriptDriftFor?: (flowId: string) => import("../script-drift.js").ScriptDriftConfig | undefined;
  approvalGate?: ApprovalRegistry;
  groundednessGate?: GroundednessGate;
  embedder?: Embedder;
  vectorStore?: VectorStore;
  memoryStore?: MemoryStore;
  /** Optional per-user assistant subsystem, for the assistant node types. */
  assistants?: import("../../assistants/assistant-runtime.js").AssistantRuntime;
  /** Optional process-wide learning-pass scheduler. */
  assistantReviewScheduler?: import("../../assistants/experience-review.js").ExperienceReviewScheduler;
  modelQuality?: ModelQualityRegistry;
  toolEgressGuardrail?: ToolEgressGuardrail;
  mediaStore?: MediaStore;
  toolGroupSummarizer?: ToolGroupSummarizer;
  reranker?: Reranker;
  toolOutputValidator?: import("../../mcp/tool-output-validator.js").ToolOutputValidator;
  /** T14.9: external guardrail providers — see ExecRuntime.externalGuardrails. */
  externalGuardrails?: import("../external-guardrails.js").ExternalGuardrailClient;
  /**
   * Embedder for the flow-level topic guard (T14.10, flow field
   * `topicGuard`). Independent of the RAG embedder: a flow can declare a
   * topic guard even without a vector store. Defaults to undefined — a
   * flow declaring `topicGuard` without an embedder logs a warning, counts
   * `aiperator_topic_guard_total{outcome="no_embedder"}` and runs unguarded
   * (fail-open).
   */
  topicGuardEmbedder?: Embedder;
  /**
   * Opt-in answer citation index (`CITATION_INDEX_ENABLED` + `DATABASE_URL`).
   * When set, every successful execution with a final answer records which of
   * its registered chunks the answer cited — asynchronously, after the
   * response, never blocking or failing it. See `compliance/citation-index.ts`.
   */
  citationIndex?: import("../../compliance/citation-index.js").CitationIndexStore;
  /**
   * Optional flow service-objective evaluator (flow `slo` block). When set,
   * every finished execution — success, handled timeout, budget stop or error
   * — is offered to it; the evaluator reports objective breaches via
   * `aiperator_flow_slo_breach_total` and the flow-health route. Recording
   * never blocks or fails the execution. See `observability/flow-slo.ts`.
   */
  flowSlo?: import("../../observability/flow-slo.js").FlowSloEvaluator;
  /** Watches tool use for unusual behaviour (`BEHAVIOUR_MONITOR`, ADR 0085). */
  behaviour?: BehaviourMonitor;
  /** Gives every run a place in an agent chain (`AGENT_CHAIN_ENABLED`, ADR 0085). */
  agentChains?: import("../../transaction/agent-chain.js").AgentChainService;
  /**
   * Engine-wide breaker that OBSERVES provider reachability across executions,
   * so the operator monitoring plane can report it. It deliberately does not
   * decide anything for a run: each execution gets its own flow-local breaker
   * (see `createObservedProviderCircuitBreaker`), so a dead endpoint in one flow
   * cannot skip the provider in another.
   */
  providerCircuitBreaker?: ProviderCircuitBreaker;
  /**
   * Operator-level provider budget predicate (T14.6): false for a provider
   * whose configured token/cost/TPM budget is currently exhausted. Model pools
   * then SKIP that candidate while other members stay available — a budget is a
   * filter, never a hard failure by itself. Absent (the default) means every
   * provider is within budget, so behaviour is unchanged.
   */
  isProviderWithinBudget?: (provider: string) => boolean;
  /**
   * Information-flow verdict on a flow under the live deployment facts, for
   * the action proof of transaction tokens (ADR 0082).
   */
  informationFlowOf?: InformationFlowOf;
}

type InformationFlowOf = (
  flow: FlowDefinition,
) => import("@atf/transaction-contract").InformationFlowAssertion | undefined;

/** The answer for one argument, computed on the first call. */
function once<A, R>(compute: (arg: A) => R, arg: A): () => R {
  let answer: { value: R } | undefined;
  return () => {
    answer ??= { value: compute(arg) };
    return answer.value;
  };
}

class GraphEngineServiceImpl implements GraphEngineService {
  /** Plain compiled graphs (no checkpointer) — used for stateless requests. */
  private readonly cache = new Map<string, CacheEntry>();
  /** Checkpointed compiled graphs — used for conversation (threaded) requests. */
  private readonly cacheCkpt = new Map<string, CacheEntry>();
  private readonly semaphore: Semaphore;
  private readonly metrics: Metrics;
  private readonly providerCircuitBreaker: ProviderCircuitBreaker;
  private readonly isProviderWithinBudget: (provider: string) => boolean;
  private readonly informationFlowOf: InformationFlowOf | undefined;
  private readonly costTracker: SpendRecorder | undefined;
  private readonly checkpointer:
    | import("@langchain/langgraph").BaseCheckpointSaver
    | undefined;
  /** Serialises concurrent executions of the same conversation thread. */
  private readonly threadLock: ThreadLock;
  private readonly tracer: Tracer;
  /** Optional exact-match response cache for deterministic LLM nodes. */
  private readonly responseCache: ResponseCache | undefined;
  /** Optional semantic (near-duplicate) cache for deterministic LLM nodes. */
  private readonly semanticCache: SemanticCache | undefined;
  /** Optional cluster-wide concurrency limiter (Redis). */
  private readonly globalLimiter: DistributedConcurrencyLimiter | undefined;
  /** Optional output guardrail (PII redaction + blocklist) applied to streamed text. */
  private readonly outputGuardrail: OutputGuardrail | undefined;
  private readonly scriptDriftFor:
    | ((flowId: string) => import("../script-drift.js").ScriptDriftConfig | undefined)
    | undefined;
  /** Optional human-in-the-loop approval gate for consequential tool calls. */
  private readonly approvalGate: ApprovalRegistry | undefined;
  /** Optional groundedness/citation gate (anti-hallucination). */
  private readonly groundednessGate: GroundednessGate | undefined;
  /** Optional embedder for RAG retrieval nodes. */
  private readonly embedder: Embedder | undefined;
  /** Optional vector store backing RAG retrieval nodes. */
  private readonly vectorStore: VectorStore | undefined;
  /** Optional reranker (Bedrock Rerank API) for rag-context fusion. */
  private readonly reranker: Reranker | undefined;
  /**
   * Optional per-tool embedding index for Dynamic Tool Retrieval. Built from
   * the embedder + MCP wrapper when both are available, so a node can opt into
   * semantic tool selection without any extra wiring.
   */
  private readonly toolIndex: ToolIndex | undefined;
  /** Optional long-term memory store for `memory` nodes. */
  private readonly memoryStore: MemoryStore | undefined;
  /** Optional per-user assistant subsystem for the assistant node types. */
  private readonly assistants:
    | import("../../assistants/assistant-runtime.js").AssistantRuntime
    | undefined;
  /** Optional process-wide learning-pass scheduler. */
  private readonly assistantReviewScheduler:
    | import("../../assistants/experience-review.js").ExperienceReviewScheduler
    | undefined;
  /** Optional observed per-model quality registry for quality-aware routing. */
  private readonly modelQuality: ModelQualityRegistry | undefined;
  /** Optional egress DLP guardrail applied to outbound tool-call arguments. */
  private readonly toolEgressGuardrail: ToolEgressGuardrail | undefined;
  /** Optional injection validator for inbound MCP tool results. */
  private readonly toolOutputValidator:
    | import("../../mcp/tool-output-validator.js").ToolOutputValidator
    | undefined;
  /** T14.9: external guardrail providers (GUARDRAIL_PROVIDERS). */
  private readonly externalGuardrails:
    | import("../external-guardrails.js").ExternalGuardrailClient
    | undefined;
  /** T14.10: embedder for the flow-level topic guard — see GraphEngineOptions. */
  private readonly topicGuardEmbedder: Embedder | undefined;
  /** Created lazily on the first flow that declares a `topicGuard` (T14.10). */
  private topicGuardEvaluator: TopicGuardEvaluator | undefined;

  /** Optional transient store for generated media served over `/media/:id`. */
  private readonly mediaStore: MediaStore | undefined;
  /** Optional answer citation index — see GraphEngineOptions.citationIndex. */
  private readonly citationIndex:
    | import("../../compliance/citation-index.js").CitationIndexStore
    | undefined;
  private readonly behaviour: BehaviourMonitor | undefined;
  private readonly agentChains: GraphEngineOptions["agentChains"];
  /** Optional flow SLO evaluator — see GraphEngineOptions.flowSlo. */
  private readonly flowSlo:
    | import("../../observability/flow-slo.js").FlowSloEvaluator
    | undefined;
  /** Optional LLM summariser of MCP server instructions for select_tools. */
  private readonly toolGroupSummarizer: ToolGroupSummarizer | undefined;
  /** Optional debug trace store — captures full, untruncated execution detail. */
  private debugStore: DebugTraceStore | undefined;
  private toolAuthzEngine:
    | import("../tool-authz.js").ToolAuthzEngine
    | undefined;
  /** Optional declarative compliance policy (ADR-0009) — see setCompliancePolicy. */
  private compliancePolicy:
    | import("../../compliance/policy-schema.js").CompliancePolicy
    | undefined;

  private readonly flowRegistry: FlowRegistry | undefined;
  private readonly mcpWrapper: McpWrapperService | undefined;
  private readonly llmProviderFactory: LlmProviderFactory;
  /** Server log sink for warn/error node diagnostics (see recordNodeDiagnostic). */
  private readonly logger: import("../../observability/logger.js").Logger | undefined;

  constructor(
    private readonly appConfig: AppConfig,
    options: GraphEngineOptions = {},
  ) {
    const {
      flowRegistry,
      mcpWrapper,
      llmProviderFactory = createLlmProvider,
      metrics,
      costTracker,
      checkpointer,
      threadLock,
      tracer,
      responseCache,
      semanticCache,
      globalLimiter,
      outputGuardrail,
      scriptDriftFor,
      approvalGate,
      groundednessGate,
      embedder,
      vectorStore,
      memoryStore,
      assistants,
      assistantReviewScheduler,
      modelQuality,
      toolEgressGuardrail,
      mediaStore,
      toolGroupSummarizer,
      reranker,
      toolOutputValidator,
      externalGuardrails,
      topicGuardEmbedder,
      providerCircuitBreaker,
      informationFlowOf,
      isProviderWithinBudget,
      citationIndex,
      flowSlo,
      behaviour,
      agentChains,
      logger,
    } = options;
    this.logger = logger;
    this.flowRegistry = flowRegistry;
    this.mcpWrapper = mcpWrapper;
    this.llmProviderFactory = llmProviderFactory;
    this.checkpointer = checkpointer;
    this.threadLock = threadLock ?? new InProcessThreadLock();
    this.tracer = tracer ?? NOOP_TRACER;
    this.responseCache = responseCache;
    this.semanticCache = semanticCache;
    this.globalLimiter = globalLimiter;
    this.outputGuardrail = outputGuardrail;
    this.scriptDriftFor = scriptDriftFor;
    this.approvalGate = approvalGate;
    this.groundednessGate = groundednessGate;
    this.embedder = embedder;
    this.vectorStore = vectorStore;
    // Dynamic Tool Retrieval index — only available when both an embedder and
    // an MCP wrapper are present (the tool schemas come from the wrapper, the
    // vectors from the embedder). Nodes opt in via config.toolSelection.
    this.toolIndex =
      embedder !== undefined && mcpWrapper !== undefined
        ? new ToolIndex(embedder, mcpWrapper)
        : undefined;
    this.memoryStore = memoryStore;
    this.assistants = assistants;
    this.assistantReviewScheduler = assistantReviewScheduler;
    this.modelQuality = modelQuality;
    this.toolEgressGuardrail = toolEgressGuardrail;
    this.mediaStore = mediaStore;
    this.toolGroupSummarizer = toolGroupSummarizer;
    this.reranker = reranker;
    this.toolOutputValidator = toolOutputValidator;
    this.externalGuardrails = externalGuardrails;
    this.topicGuardEmbedder = topicGuardEmbedder;
    this.citationIndex = citationIndex;
    this.flowSlo = flowSlo;
    this.behaviour = behaviour;
    this.agentChains = agentChains;
    this.semaphore = new Semaphore(
      appConfig.maxConcurrentExecutions,
      appConfig.maxQueueDepth ?? 0,
    );
    this.metrics = metrics ?? createMetrics(false);
    this.providerCircuitBreaker = providerCircuitBreaker ?? createProviderCircuitBreaker();
    this.informationFlowOf = informationFlowOf;
    this.isProviderWithinBudget = isProviderWithinBudget ?? (() => true);
    this.costTracker = costTracker;
  }

  setDebugStore(store: DebugTraceStore): void {
    this.debugStore = store;
  }

  setToolAuthzEngine(engine: import("../tool-authz.js").ToolAuthzEngine): void {
    this.toolAuthzEngine = engine;
  }

  /**
   * Sets (or clears, via `undefined`) the declarative compliance policy
   * (ADR-0009) consulted for `approvalRules` on each tool call. Constructed
   * after the engine (see `src/index.ts`), so it is set post-construction —
   * same pattern as `setToolAuthzEngine` — and re-set on every hot-reload of
   * `compliance-policy.yaml` via the flow-parser's `onComplianceChange` hook.
   */
  setCompliancePolicy(
    policy: import("../../compliance/policy-schema.js").CompliancePolicy | undefined,
  ): void {
    this.compliancePolicy = policy;
  }

  hasCapacity(): boolean {
    const limit = this.appConfig.maxQueueDepth ?? 0;
    if (limit <= 0) return true; // unbounded queue
    // A slot is free, or the wait-queue still has room.
    return this.semaphore.available > 0 || this.semaphore.waiting < limit;
  }

  getQueueState(): {
    active: number;
    waiting: number;
    available: number;
    queueLimit: number;
  } {
    return {
      active: this.semaphore.active,
      waiting: this.semaphore.waiting,
      available: this.semaphore.available,
      queueLimit: this.semaphore.queueLimit,
    };
  }

  /**
   * Persists a generated media payload (base64) and returns a short public URL
   * (`<mediaBaseUrl>/media/<id>.<ext>`) to embed in the chat stream, or
   * undefined when media serving is not configured (no store / no
   * `mediaBaseUrl`) so the caller falls back to an inline data-URI.
   */
  private publishMediaUrl(
    base64: string,
    mediaType: string,
  ): string | undefined {
    if (this.mediaStore === undefined) return undefined;
    const base = this.appConfig.mediaBaseUrl;
    if (base === undefined || base === "") return undefined;
    const bytes = decodeBase64Bytes(base64);
    if (bytes === undefined) return undefined;
    const id = this.mediaStore.put(bytes, mediaType);
    if (id === undefined) return undefined;
    return `${base.replace(/\/$/, "")}/v1/media/${id}.${mediaExtension(mediaType)}`;
  }

  buildGraph(
    flow: FlowDefinition,
    knownToolIds?: Set<string>,
  ): CompiledAgentGraph {
    if (knownToolIds !== undefined) {
      validateToolReferences(flow, knownToolIds);
    }
    const checksum = computeFlowChecksum(flow);
    const key = `${flow.id}\u0000${checksum}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      touchCacheEntry(this.cache, key);
      return cached.graph;
    }
    const graph = compileFlow(flow);
    evictIfFull(this.cache, MAX_GRAPH_CACHE_ENTRIES);
    this.cache.set(key, { graph, checksum, flowId: flow.id });
    return graph;
  }

  /**
   * Returns a compiled graph wired with the checkpointer (for conversation
   * threads). Cached separately from the plain graph so stateless requests
   * never pay for checkpointing.
   */
  private buildCheckpointedGraph(flow: FlowDefinition): CompiledAgentGraph {
    const checksum = computeFlowChecksum(flow);
    const key = `${flow.id}\u0000${checksum}`;
    const cached = this.cacheCkpt.get(key);
    if (cached !== undefined) {
      touchCacheEntry(this.cacheCkpt, key);
      return cached.graph;
    }
    const graph = compileFlow(flow, this.checkpointer);
    evictIfFull(this.cacheCkpt, MAX_GRAPH_CACHE_ENTRIES);
    this.cacheCkpt.set(key, { graph, checksum, flowId: flow.id });
    return graph;
  }

  /**
   * Books a client-cancelled assistant turn (N-31): the terminal
   * `assistant-learn` node never runs on an abort, so without this the turn
   * had no `assistant_turns` row and the session stayed "error"/"running".
   * Best-effort — bookkeeping must never fail the request path.
   */
  private async recordClientAbort(ctx: RequestContext): Promise<void> {
    const assistants = this.assistants;
    if (assistants === undefined) return;
    try {
      const rawAssistantId = ctx.requestParams?.assistant_id;
      const resolution = resolveAssistantScope({
        userId: ctx.userId ?? ctx.userEmail,
        assistantId: typeof rawAssistantId === "string" ? rawAssistantId : undefined,
        tenantId: ctx.clientId,
      });
      if (!resolution.ok) return;
      const trigger =
        typeof ctx.requestParams?.trigger === "string"
          ? (ctx.requestParams.trigger as TurnTrigger)
          : "user";
      await assistants.recordAbortedTurn({
        scope: resolution.scope,
        executionId: ctx.executionId,
        trigger,
        conversationId: ctx.chatId ?? ctx.sessionId ?? ctx.executionId,
        stopReason: "client_abort",
      });
    } catch {
      /* best-effort */
    }
  }

  invalidateCache(flowId: string): void {
    deleteFlowEntries(this.cache, flowId);
    deleteFlowEntries(this.cacheCkpt, flowId);
  }

  async executeFlow(
    flowId: string,
    messages: ChatMessage[],
    ctx: RequestContext,
    onChunk: (chunk: ChatCompletionChunk) => Promise<void>,
    onDone: (usage: TokenUsage) => Promise<void>,
    monitoring?: MonitoringServiceInterface,
    guardrailOverride?: FlowGuardrailOverride,
    onFinalResponse?: (response: string) => void | Promise<void>,
  ): Promise<void> {
    if (this.flowRegistry === undefined) {
      throw new Error(
        "executeFlow: no FlowRegistry provided to GraphEngineService.",
      );
    }
    const queuedFlow = this.flowRegistry.get(flowId);
    const flowPriority = Math.max(
      queuedFlow?.priority ?? 50,
      ...(queuedFlow?.nodes
        .filter((node) => node.type === "llm" || node.type === "classifier")
        .map((node) => node.priority ?? 0) ?? [0]),
    );
    // --- Execution deadline (starts NOW, before any waiting) ---
    //
    // The timer used to start after the concurrency slot AND the thread lock had
    // been acquired, so queue time and lock time fell entirely outside
    // EXECUTION_TIMEOUT_MS: a request could sit for minutes and then still be
    // granted its full budget, while holding resources the whole time. Anchoring
    // the deadline here makes the timeout mean what it says — a bound on the
    // total time the server spends on this request — and lets the same signal
    // cancel the waits themselves.
    const timeoutMs = this.appConfig.executionTimeoutMs ?? 120_000;
    const deadline = new AbortController();
    const deadlineTimer = setTimeout(() => deadline.abort(), timeoutMs);
    // Client went away (Stop button / closed SSE stream): cancel the run via
    // the same deadline so queue waits, provider streams and tool calls stop.
    const clientSignal = ctx.abortSignal;
    const onClientAbort = (): void => {
      deadline.abort(new ClientAbortError());
    };
    if (clientSignal !== undefined) {
      if (clientSignal.aborted) onClientAbort();
      else clientSignal.addEventListener("abort", onClientAbort, { once: true });
    }
    const detachClientAbort = (): void => {
      clientSignal?.removeEventListener("abort", onClientAbort);
    };

    // --- Concurrency limit + backpressure ---
    try {
      await this.semaphore.acquire({
        timeoutMs,
        signal: deadline.signal,
        priority: flowPriority,
      });
    } catch (err) {
      clearTimeout(deadlineTimer);
      detachClientAbort();
      if (err instanceof QueueFullError || err instanceof AcquireTimeoutError) {
        this.metrics.recordRejected("queue_full");
        this.metrics.setQueueDepth(this.semaphore.waiting);
      }
      // Normalise saturation to a transport-meaningful error (Req. 5.3):
      // QueueOverflowError carries `code: "QUEUE_FULL"` and `httpStatus: 503`,
      // so a caller can map it without knowing about the semaphore. Previously
      // both escaped as opaque internal errors and surfaced as a 500.
      throw normaliseSemaphoreError(err);
    }
    this.metrics.setActiveExecutions(this.semaphore.active);
    this.metrics.setQueueDepth(this.semaphore.waiting);

    // --- Cluster-wide concurrency bound (Redis). Acquired after the local
    // slot so per-replica memory stays bounded; released in finally. Rejects
    // with QueueFullError when the whole cluster is saturated. ---
    let globalSlot: GlobalSlot | undefined;
    if (this.globalLimiter !== undefined) {
      try {
        globalSlot = await this.globalLimiter.acquire();
      } catch (err) {
        clearTimeout(deadlineTimer);
        detachClientAbort();
        this.semaphore.release();
        this.metrics.setActiveExecutions(this.semaphore.active);
        this.metrics.setQueueDepth(this.semaphore.waiting);
        if (err instanceof QueueFullError)
          this.metrics.recordRejected("queue_full");
        throw err;
      }
    }

    try {
      // Publish the conversation id for opted-in providers
      // (`forwardSessionHeaders`): every model request this execution — and
      // only this execution — can then attach it as a gateway session header.
      // Simulations and background jobs never enter this method, so they
      // never send a session header.
      // The same execution priority the semaphore used is published for the
      // provider overload queue (`overloadQueue`, opt-in per provider): there
      // it orders requests waiting in front of a congested endpoint. Providers
      // without the queue never read it.
      await runInLlmSessionScope(
        conversationStickyKey(ctx).conversation,
        () =>
          runInLlmPriorityScope(flowPriority, () =>
            this._executeFlowInternal(
              flowId,
              messages,
              ctx,
              onChunk,
              onDone,
              monitoring,
              guardrailOverride,
              onFinalResponse,
              { timeoutMs, deadline },
            ),
          ),
      );
    } finally {
      clearTimeout(deadlineTimer);
      detachClientAbort();
      await globalSlot?.release();
      this.semaphore.release();
      this.metrics.setActiveExecutions(this.semaphore.active);
      this.metrics.setQueueDepth(this.semaphore.waiting);
    }
  }

  private async _executeFlowInternal(
    flowId: string,
    messages: ChatMessage[],
    ctx: RequestContext,
    onChunk: (chunk: ChatCompletionChunk) => Promise<void>,
    onDone: (usage: TokenUsage) => Promise<void>,
    monitoring?: MonitoringServiceInterface,
    guardrailOverride?: FlowGuardrailOverride,
    onFinalResponse?: (response: string) => void | Promise<void>,
    /**
     * Execution deadline owned by `executeFlow`, which starts it BEFORE the
     * concurrency/lock waits. Optional so the internal path stays callable on
     * its own (tests, direct use); it then creates its own deadline.
     */
    deadlineOpts?: { timeoutMs: number; deadline: AbortController },
  ): Promise<void> {
    const flowDef = this.flowRegistry?.get(flowId);
    if (flowDef === undefined) {
      throw new Error(`executeFlow: flow "${flowId}" not found in registry.`);
    }
    ctx.flowId = flowId;

    // --- Execution deadline ---
    //
    // Established here (before the runtime is built) so `runtime.signal` can
    // carry it into every node handler. The deadline normally comes from
    // `executeFlow`, which starts it BEFORE the concurrency/lock waits; only
    // when this method is entered directly do we start one ourselves.
    const timeoutMs =
      deadlineOpts?.timeoutMs ?? this.appConfig.executionTimeoutMs ?? 120_000;
    const controller = deadlineOpts?.deadline ?? new AbortController();
    const timer =
      deadlineOpts === undefined
        ? setTimeout(() => controller.abort(), timeoutMs)
        : undefined;

    // Resolve flow variables once per execution: the registry stores the flow
    // with `{{vars.<name>}}` placeholders intact, and here we bake in the
    // effective values (declared defaults overlaid with any per-request
    // overrides from ctx.variableOverrides) before the graph is compiled.
    const resolvedFlow = applyFlowVariables(flowDef, ctx.variableOverrides);
    const flowVersion =
      typeof resolvedFlow.metadata?.version === "string"
        ? resolvedFlow.metadata.version
        : null;
    // Revision identity beyond the declared version (see flow-revision.ts).
    const flowDigest = computeFlowDigest(flowDef);
    const subflowVersions = subflowVersionsOf(flowDef);
    const templateProvenance = templateProvenanceOf(flowDef);
    const promptPackageVersions = promptPackageVersionsOf(flowDef);
    // Progress is explicitly opt-in per node. This keeps ordinary chat flows
    // unchanged while Deep-Research flows can expose safe, server-authored
    // lifecycle updates instead of provider/model chain-of-thought.
    const flowProgressEnabled = resolvedFlow.nodes.some(
      (node) =>
        typeof (node.config as { progress?: unknown } | undefined)?.progress ===
        "object",
    );
    const flowProgressStartedAt = Date.now();
    // Wall-clock start of the whole execution — the duration the flow SLO
    // evaluator measures (see observability/flow-slo.ts).
    const executionStartedAt = Date.now();
    const formatProgressDuration = (elapsedMs: number): string => {
      const totalSeconds = Math.max(0, Math.round(elapsedMs / 1000));
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      return minutes > 0
        ? `${minutes} Min. ${seconds} Sek.`
        : `${seconds} Sek.`;
    };

    // Per-flow token prices override the global pricing config (which in turn
    // overrides the built-in table). Used to estimate the USD cost of every LLM
    // call so it can be surfaced on the live graph and in the history view.
    const pricingOverrides =
      resolvedFlow.pricing !== undefined
        ? { ...this.appConfig.llmPricing, ...resolvedFlow.pricing }
        : this.appConfig.llmPricing;

    const executionId = ctx.executionId;
    const model = flowId;

    // Flow-level topic guard (T14.10): embedding similarity of the last user
    // message against the flow's allow/deny examples. Runs before any span,
    // trace, thread lock or model call — a refusal costs nothing but the
    // guard embedding itself. Fail-open on any error: the guard must never
    // break a flow that would otherwise run.
    if (resolvedFlow.topicGuard !== undefined) {
      const guard = resolvedFlow.topicGuard;
      const guardOnViolation = guard.onViolation ?? "refuse";
      if (this.topicGuardEmbedder === undefined) {
        this.logger?.warn(
          "Flow declares topicGuard but no embedding model is configured — running unguarded",
          { flowId },
        );
        this.metrics.recordCounter("aiperator_topic_guard_total", {
          flow: flowId,
          outcome: "no_embedder",
        });
      } else {
        this.topicGuardEvaluator ??= new TopicGuardEvaluator(
          this.topicGuardEmbedder,
        );
        const guardText = [...messages]
          .reverse()
          .find((m) => m.role === "user")?.content;
        const verdict = await this.topicGuardEvaluator.evaluate(
          guard,
          typeof guardText === "string" ? guardText : "",
        );
        if (verdict.violated) {
          if (guardOnViolation === "flag") {
            this.logger?.warn(
              "Topic guard violation flagged (execution continues)",
              {
                flowId,
                executionId,
                reason: verdict.reason,
                bestDeny: verdict.bestDeny,
                bestAllow: verdict.bestAllow,
              },
            );
            this.metrics.recordCounter("aiperator_topic_guard_total", {
              flow: flowId,
              outcome: "flagged",
            });
          } else {
            this.logger?.info("Topic guard refused execution", {
              flowId,
              executionId,
              reason: verdict.reason,
              bestDeny: verdict.bestDeny,
              bestAllow: verdict.bestAllow,
            });
            this.metrics.recordCounter("aiperator_topic_guard_total", {
              flow: flowId,
              outcome: "refused",
            });
            // Nothing is open yet except a locally owned deadline timer
            // (direct callers only — executeFlow clears its own).
            if (timer !== undefined) clearTimeout(timer);
            await onChunk(
              makeTokenChunk(
                crypto.randomUUID(),
                model,
                guard.refuseMessage ?? TOPIC_GUARD_DEFAULT_REFUSAL,
              ),
            );
            await onDone({
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0,
            });
            return;
          }
        } else if (verdict.reason === "error") {
          this.logger?.warn("Topic guard failed — continuing unguarded", {
            flowId,
            executionId,
            error: verdict.error,
          });
          this.metrics.recordCounter("aiperator_topic_guard_total", {
            flow: flowId,
            outcome: "error",
          });
        }
      }
    }

    // --- Distributed tracing: one flow span (child of the inbound caller
    // trace when present), with a child span per executed node. ---
    // WS-22-T07: the real session id (request `conversation_id` or the
    // `x-session-id` header, same source as the gateway session scope above)
    // goes on the flow span as `gen_ai.conversation.id`. Without a session the
    // attribute stays absent — the execution id is not a substitute (ADR 0076).
    const spanManager: FlowSpanManager = createFlowSpanManager(this.tracer, {
      flowId,
      executionId,
      tenantId: ctx.clientId,
      parentContext: ctx.traceContext,
      conversationId: conversationStickyKey(ctx).conversation,
    });

    // WS-22-T04: pair the request/response reports of `setGenAiAttributes` into
    // one `chat <model>` CLIENT child per provider call (ADR 0076). The node
    // sums written by `setGenAiAttributes` stay untouched for the dashboards;
    // this adds the per-call detail alongside them.
    // WS-22-T06: one delegation (transfer) span registry per execution
    // (ADR 0076). The harness `runDelegation` opens a refined
    // `execute_tool delegate` span per delegation instance; the `chat` and
    // `execute_tool` producers below look it up by state key so a delegated
    // instance's spans hang under its transfer span instead of the plain node
    // span. Created first so both producers and the runtime share one.
    const delegationSpans = createDelegationSpanRegistry({
      tracer: this.tracer,
      spanManager,
    });

    const llmCallSpans = createLlmCallSpanTracker({
      tracer: this.tracer,
      spanManager,
      pricing: pricingOverrides,
      delegationSpan: delegationSpans,
    });

    // WS-22-T05: one shared `execute_tool` span runner per execution (ADR 0076).
    // The span-less MCP dispatch paths (agent-loop execute, collection_stats
    // probe, code-mode bridge, tool-context retrieval) wrap their callTool call
    // with it; the `tool` node is not wrapped (its node span already names the
    // tool). Created once here so every handler shares one instance.
    const toolSpans = createToolSpanRunner({
      tracer: this.tracer,
      spanManager,
      delegationSpan: delegationSpans,
    });

    // Per-execution handler for `node.config.errorStrategy` (Req. 5.2). Bound to
    // THIS run's span manager, so it must be created here and handed to the
    // compiled nodes via the runtime rather than baked in at compile time
    // (compiled graphs are cached across requests).
    const nodeErrorHandler = createNodeErrorHandler(spanManager);

    // --- Token streaming callback (Req 6.1) ---
    // When output guardrails are enabled, each node's deltas pass through a
    // streaming scrubber (PII redaction / blocklist) that buffers a trailing
    // window so a sensitive value split across deltas is still caught. The
    // remainder is flushed at node end (see emitNodeEnd).
    // Per-flow guardrail override (from guardrails.json) takes precedence over
    // the engine's global instance: `null` disables the guardrail for this run,
    // an instance replaces it, and an absent key inherits the global default.
    const guardrail =
      guardrailOverride !== undefined && "output" in guardrailOverride
        ? (guardrailOverride.output ?? undefined)
        : this.outputGuardrail;
    // Assistants, MCP and schedules pass no override, but their answers reach
    // people too, so the flow's own policy applies. Versions share one rule.
    const scriptDrift =
      guardrailOverride?.scriptDrift ??
      this.scriptDriftFor?.(flowId.split("@")[0] ?? flowId);
    // Same precedence for the egress DLP guardrail (outbound tool-call args).
    const effectiveEgressGuardrail =
      guardrailOverride !== undefined && "egress" in guardrailOverride
        ? (guardrailOverride.egress ?? undefined)
        : this.toolEgressGuardrail;
    // SSE token/reasoning streaming + citation numbering — extracted into
    // standalone collaborators (see their own file headers) since, unlike the
    // tool-tracking / node-monitoring / debug-trace state further below, their
    // state isn't shared with anything else in this method.
    // Ref-handle indirection (config.refHandles): created for the whole run
    // when ANY node opts in, so a handle registered by one node's tool result
    // resolves in another node's tool call and the SSE layer can unmap every
    // channel. Flows without the flag pay nothing (undefined everywhere).
    const refHandles = resolvedFlow.nodes.some(
      (node) =>
        (node.config as { refHandles?: unknown } | undefined)?.refHandles ===
        true,
    )
      ? new HashRefHandleRegistry()
      : undefined;
    // Context offload (T14.8, config.contextOffload): one store for the whole
    // run when ANY node opts in, so a placeholder written by one node's prompt
    // assembly resolves through another node's retrieve_content call. Flows
    // without the field pay nothing (undefined everywhere, no tool, no pass).
    const contextOffloadStore = resolvedFlow.nodes.some(
      (node) =>
        (node.config as { contextOffload?: { enabled?: unknown } } | undefined)
          ?.contextOffload?.enabled === true,
    )
      ? createContextOffloadStore()
      : undefined;
    const sse = new SseEmitter(onChunk, model, guardrail, refHandles);
    const { onToken, onReasoning, emitReasoningStep } = sse;    if (flowProgressEnabled) {
      await emitReasoningStep("🧭 Recherche gestartet\n");
    }
    const citations = new CitationRegistry(onChunk, model);
    const { registerCitations, onCitations, citationAt } = citations;

    const monitoringMeta: ExecutionEventMeta = {
      flowId,
      ...(ctx.contentLogging !== undefined
        ? { contentLogging: ctx.contentLogging }
        : {}),
      ...(ctx.clientId !== undefined ? { tenantId: ctx.clientId } : {}),
      ...(typeof ctx.requestParams?.conversation_id === "string"
        ? { conversationId: ctx.requestParams.conversation_id }
        : {}),
      ...(ctx.chatId !== undefined ? { chatId: ctx.chatId } : {}),
      ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
      ...(typeof ctx.claims?.iss === "string" && ctx.claims.iss !== ""
        ? { issuer: ctx.claims.iss }
        : {}),
    };
    // User attribution — derived once per execution and stamped on every node
    // event so the Live Graph and History view can show the requester even when
    // only the "running" event has arrived (agent-harness delegated nodes would
    // otherwise appear as "Anonymous" because no completed event had been
    // received yet).
    // -----------------------------------------------------------------------
    const USER_PROMPT_PREVIEW_LIMIT = 200;
    const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
    const userPromptPreview =
      lastUserMsg !== undefined && typeof lastUserMsg.content === "string"
        ? lastUserMsg.content.slice(0, USER_PROMPT_PREVIEW_LIMIT)
        : undefined;

    // -----------------------------------------------------------------------

    // Run-scoped image references, created once so the edge-flow capture and
    // the node handlers share ONE registry: the `img-N` refs the edge records
    // are exactly the refs the model sees in the prompt.
    const runImageRefs =
      this.mediaStore !== undefined
        ? new HashedImageRefRegistry({ store: this.mediaStore })
        : undefined;


    const st = createRunState({
      resolvedFlow,
      logger: this.logger,
      executionId,
      flowId,
      flowVersion,
    });
    const {
      nodePrompts,
      nodeResponses,
      nodeRoutingDecisions,
      nodeFullPrompts,
      nodeFullResponses,
      nodeFullReasoning,
      nodeModels,
      nodeInputTokens,
      nodeOutputTokens,
      nodeToolSelections,
      nodeClassifications,
      nodeErrorInfo,
      activeNodeIds,
    } = st;

    const toolCb = createToolCallbacks({
      monitoring,
      monitoringMeta,
      executionId,
      flowId,
      model,
      ctx,
      st,
      userPromptPreview,
      emitReasoningStep,
      onChunk,
      refHandles,
      llmPricing: this.appConfig.llmPricing,
      costTracker: this.costTracker,
      getDebugStore: () => this.debugStore,
      getRuntime: () => runtime,
    });
    const {
      toolNodes,
      emitToolNodeEnd,
      mergeToolTraceMetadata,
      recordToolArgumentPolicy,
      recordToolApprovalRule,
      onToolCall,
      onToolEffectiveArgs,
      onClientToolCall,
      onToolResult,
      onToolError,
      onApprovalRequired,
    } = toolCb;

    /** Upper bound on captured prompt/response length to keep events bounded. */
    const IO_CAPTURE_LIMIT = 16_000;
    const truncateIo = (s: string): string =>
      s.length > IO_CAPTURE_LIMIT
        ? s.slice(0, IO_CAPTURE_LIMIT) +
          `\n… [truncated ${s.length - IO_CAPTURE_LIMIT} chars]`
        : s;
    const debugErrors: DebugStreamError[] = [];
    // ---------------------------------------------------------------------
    /**
     * Outcome of the threaded-history contract for this turn. Only known once
     * the thread lock is held and the checkpoint has been read, so it is patched
     * onto the trace context afterwards rather than passed to `startTrace`.
     */
    let historyReconciliation: DebugHistoryReconciliation | undefined;
    startDebugTrace({
      getDebugStore: () => this.debugStore,
      executionId,
      flowId,
      flowVersion,
      flowDigest,
      subflowVersions,
      templateProvenance,
      promptPackageVersions,
      ctx,
      messages,
    });
    const lifecycle = createNodeLifecycle({
      monitoring,
      monitoringMeta,
      executionId,
      flowId,
      model,
      ctx,
      st,
      userPromptPreview,
      resolvedFlow,
      sse,
      citations,
      guardrail,
      metrics: this.metrics,
      spanManager,
      pricingOverrides,
      flowProgressEnabled,
      formatProgressDuration,
      emitReasoningStep,
      onChunk,
      runImageRefs,
      getDebugStore: () => this.debugStore,
    });
    const {
      captureEdgeFlow,
      recordEdge,
      edgeFlowBaselines,
      onNodeStart,
      emitNodeEnd,
      emitFlowEnd,
      onGroundedness,
    } = lifecycle;
    /** Last node that completed without error — source of the `__end__` edge. */
    let lastCompletedNodeId: string | undefined;
    /**
     * Running merge of every node's state update (same reducer semantics as
     * LangGraph). The entry state of a node lacks that node's OWN writes, so
     * the final edge into `__end__` — which has no following node to observe
     * them — is classified from this merged view instead. Initialised right
     * before the stream loop (once the thread-reconciled messages are final).
     */
    let mergedEdgeState: AgentState;

    // --- Content processing + multimodal conversion (Req 8.x) ---
    const contentErrors: StreamError[] = [];
    const baseMessages = messages.map((m) =>
      chatMessageToBaseMessage(m, (err) => contentErrors.push(err)),
    );
    for (const err of contentErrors) {
      await onChunk(makeErrorChunk(model, err));
    }

    const usage: UsageAccumulator = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      // `cachedPromptTokens` is deliberately left undefined rather than 0: the
      // node handlers only set it once a provider actually reports prompt-cache
      // usage, which keeps "no cache data available" distinguishable from a
      // confirmed zero cache reads. Only the latter indicates a broken
      // cacheable prefix, and reporting a hard 0 for local models (which have
      // no cache concept) would be a false alarm.
    };

    // The per-run injection taint record. Created once per execution and shared
    // by identity: node handlers read it through `ExecRuntime.taint` (marked by
    // `injection-findings.ts`), and the request path reads the SAME object after
    // the run through `ctx.executionTaint` — the existing request-context return
    // channel, so post-execution consumers (memory auto-capture in finalize)
    // can act on the taint without any new global state.
    const executionTaint =
      (this.appConfig.taintWriteToolsRequireApproval ??
        this.appConfig.appEnv === "production") ||
      this.appConfig.taintMode === "on-untrusted-source" ||
      this.behaviour?.mode === "approve"
        ? createExecutionTaint()
        : undefined;
    if (executionTaint !== undefined) ctx.executionTaint = executionTaint;

    // Shadow and replay runs repeat a run without its side effects; they are
    // not the flow's own behaviour, so they are neither learned nor judged.
    const behaviour =
      ctx.suppressSideEffects === true
        ? undefined
        : this.behaviour?.begin(flowId, flowDigest, (finding, nodeId) => {
            const mode = this.behaviour?.mode ?? "observe";
            st.recordNodeDiagnostic(nodeId, behaviourDiagnostic(finding, mode));
            if (mode === "approve")
              executionTaint?.mark(behaviourSource(finding.toolRef));
          });

    // The chain budget contains the budget of this execution, so what a flow
    // may pass on is never more than it may still spend itself.
    const agentChain = (ctx.agentChain ?? this.agentChains?.start())?.within(
      resolvedFlow.budgets ?? {},
    );
    if (agentChain !== undefined) ctx.agentChain = agentChain;

    // ADR-0047: per-execution value registry for origin-aware argument
    // policies. Built when the loaded tool-authz policy uses `argumentRules`,
    // when tokens carry an action proof (ADR 0082), or when the flow uses the
    // quarantine fields (§8: a flow with
    // `quarantine` / `contextPolicy: "trusted-only"` needs the registry so a
    // quarantined node's values stay traceable). A run under any other
    // configuration tracks no values and behaves bit-identically to before.
    // The request's own text (system prompt + user turns) is the trust root.
    const flowUsesProvenance = resolvedFlow.nodes.some(
      (node) =>
        (node.config as { quarantine?: unknown } | undefined)?.quarantine !==
          undefined ||
        (node.config as { contextPolicy?: unknown } | undefined)
          ?.contextPolicy === "trusted-only",
    );
    const provenanceRegistry =
      this.toolAuthzEngine?.hasArgumentRules === true ||
      flowUsesProvenance ||
      actionProofEnabled()
        ? createProvenanceRegistry()
        : undefined;
    if (provenanceRegistry !== undefined) {
      registerRequestInputs(provenanceRegistry, messages);
    }

    const runtime: ExecRuntime = {
      appConfig: this.appConfig,
      pricingOverrides,
      ...(this.mcpWrapper !== undefined ? { mcpWrapper: this.mcpWrapper } : {}),
      ctx,
      flowId,
      // The flow-level execution deadline. Handlers MUST compose this into any
      // long-running I/O they start (provider streams, MCP calls) — passing it
      // only to `graph.stream()` bounded the LangGraph loop at node boundaries
      // while leaving the actual provider call running past the timeout.
      signal: controller.signal,
      nodeErrorHandler,
      onToken,
      onReasoning,
      onToolCall,
      onToolEffectiveArgs,
      onToolTraceMetadata: mergeToolTraceMetadata,
      onToolArgumentPolicy: recordToolArgumentPolicy,
      onToolApprovalRule: recordToolApprovalRule,
      onClientToolCall,
      onToolResult,
      onToolError,
      onCitations,
      registerCitations,
      lookupCitation: citationAt,
      citationCount: () => citations.size,
      onNodeStart,
      onNodeEnd: emitNodeEnd,
      onNodeIo: (nodeId, io) => {
        if (io.prompt !== undefined) {
          nodePrompts.set(nodeId, truncateIo(io.prompt));
          nodeFullPrompts.set(nodeId, io.prompt);
        }
        if (io.response !== undefined) {
          nodeResponses.set(nodeId, truncateIo(io.response));
          nodeFullResponses.set(nodeId, io.response);
        }
        if (io.reasoning !== undefined) {
          nodeFullReasoning.set(nodeId, io.reasoning);
        }
      },
      onNodeRouting: (nodeId, decision) => {
        nodeRoutingDecisions.set(nodeId, decision);
      },
      // Last structured harness progress per node: the debug trace records
      // it as `progress` when the node finishes. SSE and async jobs get the
      // events through the execution's progress sink (progress-event.ts).
      onProgress: (nodeId, progress) => {
        st.nodeProgress.set(nodeId, progress);
      },
      onResearchCoverage: (nodeId, coverage) => {
        st.nodeResearch.set(nodeId, coverage);
      },
      // Edge data-flow capture: fires at every graph-node entry (compile.ts
      // wrapper). Only wired with a debug store — the Studio canvas reads the
      // resulting `edge_flows` after the run.
      ...(this.debugStore !== undefined
        ? { onNodeEntry: captureEdgeFlow }
        : {}),
      ...(this.debugStore !== undefined
        ? {
            onDebugToolSelection: (
              nodeId: string,
              selection: DebugToolSelection,
            ) => {
              nodeToolSelections.set(nodeId, selection);
            },
            onDebugClassification: (
              nodeId: string,
              output: DebugClassifierOutput,
            ) => {
              nodeClassifications.set(nodeId, output);
            },
            onNodeDiagnostic: st.recordNodeDiagnostic,
          }
        : {}),
      toolSpan: toolSpans,
      delegationSpan: delegationSpans,
      setGenAiAttributes: (nodeId, req, res) => {
        // WS-22-T04: pair this report into a per-call `chat <model>` child span
        // (ADR 0076). The node-level sums written below stay untouched so the
        // existing dashboards keep working; this adds the per-call detail.
        llmCallSpans.note(nodeId, req, res);
        if (
          req !== undefined &&
          req.provider !== undefined &&
          req.model !== undefined
        ) {
          nodeModels.set(nodeId, `${req.provider}/${req.model}`);
        }
        if (res !== undefined) {
          if (res.inputTokens !== undefined)
            nodeInputTokens.set(
              nodeId,
              (nodeInputTokens.get(nodeId) ?? 0) + res.inputTokens,
            );
          if (res.outputTokens !== undefined)
            nodeOutputTokens.set(
              nodeId,
              (nodeOutputTokens.get(nodeId) ?? 0) + res.outputTokens,
            );
        }
        // A delegation instance writes under `nodeId#instance`; the span is
        // per flow node.
        const span = spanManager.getNodeSpan(nodeIdOfStateKey(nodeId));
        if (span === undefined) return;
        if (req !== undefined) setGenAiRequestAttributes(span, req);
        if (res !== undefined) setGenAiResponseAttributes(span, res);
      },
      usage,
      // Per-execution budgets (flow-level `budgets` block): only present when
      // the flow declares them, so flows without budgets are unaffected.
      ...(agentChain !== undefined
        ? { executionBudget: agentChain.budget }
        : resolvedFlow.budgets !== undefined
          ? { executionBudget: new ExecutionBudget(resolvedFlow.budgets) }
          : {}),
      // Identity keys for model-pool stickiness: a unique id per execution,
      // plus the conversation id when the request carries one.
      executionId: ctx.executionId,
      poolSticky: {
        execution: crypto.randomUUID(),
        ...conversationStickyKey(ctx),
      },
      llmProviderFactory: this.llmProviderFactory,
      // Flow-local decisions (a dead endpoint in this run must not skip the
      // provider in unrelated runs), while the reachability signal is also fed
      // to the engine-wide breaker that the operator monitoring plane reads.
      providerCircuitBreaker: createObservedProviderCircuitBreaker(
        this.providerCircuitBreaker,
      ),
      // Operator provider-budget predicate (T14.6): model pools skip providers
      // whose budget is exhausted while other members stay available.
      isProviderWithinBudget: this.isProviderWithinBudget,
      ...(this.mediaStore !== undefined &&
      this.appConfig.mediaBaseUrl !== undefined
        ? {
            publishMedia: (base64: string, mediaType: string) =>
              this.publishMediaUrl(base64, mediaType),
          }
        : {}),
      // Run-scoped image references. Unlike publishMedia this needs no
      // `mediaBaseUrl`: the bytes are only ever read back in-process by the
      // `inspect_image` tool, never served to a browser.
      ...(runImageRefs !== undefined ? { imageRefs: runImageRefs } : {}),
      // The byte store behind those references, so history URLs can be
      // rehydrated into refs (see `rehydrateMediaRefs`).
      ...(this.mediaStore !== undefined ? { mediaStore: this.mediaStore } : {}),
      ...(refHandles !== undefined ? { refHandles } : {}),
      ...(contextOffloadStore !== undefined ? { contextOffloadStore } : {}),
      // Memory of config.stickyArgs for this execution.
      stickyArgs: new Map<string, unknown>(),
      metrics: this.metrics,
      authorizationEnabled: this.appConfig.authzEnabled ?? true,
      ...(this.costTracker !== undefined
        ? { costTracker: this.costTracker }
        : {}),
      ...(this.responseCache !== undefined
        ? { responseCache: this.responseCache }
        : {}),
      ...(this.semanticCache !== undefined
        ? { semanticCache: this.semanticCache }
        : {}),
      ...(this.approvalGate !== undefined
        ? {
            approvalGate:
              ctx.suppressSideEffects === true
                ? sideEffectFreeApprovalGate(this.approvalGate)
                : this.approvalGate,
            onApprovalRequired,
          }
        : {}),
      ...(this.groundednessGate !== undefined
        ? { groundednessGate: this.groundednessGate, onGroundedness }
        : {}),
      ...(guardrail !== undefined ? { outputGuardrail: guardrail } : {}),
      ...(this.embedder !== undefined ? { embedder: this.embedder } : {}),
      ...(this.vectorStore !== undefined
        ? { vectorStore: this.vectorStore }
        : {}),
      ...(this.reranker !== undefined ? { reranker: this.reranker } : {}),
      ...(this.toolIndex !== undefined ? { toolIndex: this.toolIndex } : {}),
      ...(this.toolGroupSummarizer !== undefined
        ? { toolGroupSummarizer: this.toolGroupSummarizer }
        : {}),
      ...(this.memoryStore !== undefined
        ? { memoryStore: this.memoryStore }
        : {}),
      // Per-user assistant subsystem. Absent on deployments that do not run
      // assistants, in which case the assistant node types pass their turn through.
      ...(this.assistants !== undefined ? { assistants: this.assistants } : {}),
      ...(this.assistantReviewScheduler !== undefined
        ? { assistantReviewScheduler: this.assistantReviewScheduler }
        : {}),
      // One loop-detection state per execution. Created here rather than held in a
      // module-level map keyed by session: a process-wide map would need reaping, and
      // a leak there would let one conversation's history influence another's loop
      // verdicts.
      toolLoopState: createToolLoopState(),
      ...(this.modelQuality !== undefined
        ? { modelQuality: this.modelQuality }
        : {}),
      ...(scriptDrift !== undefined ? { scriptDrift } : {}),
      ...(effectiveEgressGuardrail !== undefined
        ? { toolEgressGuardrail: effectiveEgressGuardrail }
        : {}),
      ...(this.toolAuthzEngine?.active
        ? { toolAuthzEngine: this.toolAuthzEngine }
        : {}),
      ...(this.compliancePolicy !== undefined
        ? { compliancePolicy: this.compliancePolicy }
        : {}),
      ...(this.toolOutputValidator?.enabled
        ? { toolOutputValidator: this.toolOutputValidator }
        : {}),
      ...(this.externalGuardrails !== undefined
        ? { externalGuardrails: this.externalGuardrails }
        : {}),
      // Injection hardening, safe by default in production: spotlighting of
      // retrieved context and approval for write tools after an injection
      // finding. Elsewhere both stay off, so existing flows are unchanged.
      retrievalContextMode:
        this.appConfig.retrievalContextMode ??
        (this.appConfig.appEnv === "production" ? "spotlight" : "legacy"),
      ...(executionTaint !== undefined ? { taint: executionTaint } : {}),
      ...(behaviour !== undefined ? { behaviour } : {}),
      ...(this.appConfig.taintMode === "on-untrusted-source"
        ? { taintMode: "on-untrusted-source" as const }
        : {}),
      // Per-server content trust for `TAINT_MODE=on-untrusted-source`: only a
      // server explicitly marked `contentTrust: "trusted"` counts as trusted;
      // an unknown server is untrusted.
      contentTrustOf: buildContentTrustLookup(this.appConfig.mcpServers),
      userTexts: userTexts(messages),
      ...(provenanceRegistry !== undefined
        ? { provenance: provenanceRegistry }
        : {}),
      ...(this.informationFlowOf !== undefined
        ? { informationFlow: once(this.informationFlowOf, resolvedFlow) }
        : {}),
    };

    // --- Compile once (cached by checksum) + pass runtime via configurable ---
    const conversationId =
      this.checkpointer !== undefined &&
      typeof ctx.requestParams?.conversation_id === "string" &&
      (ctx.requestParams.conversation_id as string).length > 0
        ? (ctx.requestParams.conversation_id as string)
        : undefined;
    const threaded = conversationId !== undefined;
    // Checkpoint thread key.
    //
    // This MUST include the flow id. `conversation_id` is chosen by the client
    // (Open WebUI passes its chat id), and the same chat routinely drives more
    // than one flow: a coach flow, the CR generator it hands off to, and a
    // classifier can all be invoked with the same id. With a bare
    // `conversation_id` as `thread_id` and an empty `checkpoint_ns`, every one of
    // those flows read and wrote the SAME persisted transcript, so the CR
    // generator loaded the coach's dialogue (which its prompt does not expect)
    // and its own JSON answer came back as a prior assistant turn on the coach's
    // next turn — corrupting the coach's first-contact/continuation decision and
    // making it repeat questions. The thread-lock key already had the flow id;
    // the checkpoint key now matches it, so a thread is scoped to exactly one
    // flow. (Pre-existing checkpoints written under the bare conversation id are
    // not read by the new key: affected threads start fresh once, which is the
    // intended outcome for already-mixed state.)
    const threadKey = threaded ? `${flowId}:${conversationId}` : undefined;
    const graph = threaded
      ? this.buildCheckpointedGraph(resolvedFlow)
      : this.buildGraph(resolvedFlow);

    // Lock acquisition is bounded by the SAME deadline, so a stalled holder on
    // this conversation can no longer block later turns indefinitely (each
    // blocked turn was holding a concurrency slot while it waited).
    const threadHandle =
      threadKey !== undefined
        ? await this.threadLock.acquire(threadKey, {
            maxWaitMs: timeoutMs,
            signal: controller.signal,
          })
        : undefined;
    let finalResponse: string | undefined;
    let finalNodeId: string | undefined;
    // Set only on the branches that end the execution with a thrown error; the
    // graceful budget stop stays `false`. Node errors and aborts additionally
    // set `st.flowErrored`, which the SLO recording ORs in.
    let sloErrored = false;
    // The client cancelled (stop button / disconnect): booked as "aborted",
    // not as an error (N-31).
    let flowClientAborted = false;

    // SSE approval_progress fan-out: a partial quorum under a
    // per-tool rule ("1 of 2") moves while this execution waits, and the
    // vote arrives through a different request than this stream. The gate's
    // process-wide progress listener routes through the bus to the emitter
    // owning the executionId. Released in the finally below, like every
    // other per-execution resource.
    const unregisterApprovalProgress = approvalProgressBus.register(
      executionId,
      (pending, summary) => {
        // The effective rule rides along so durable channels
        // (Rocket.Chat) can tell a one-click link apart from a sign-in-only
        // notification — a capability link only satisfies `self`.
        // Same derivation as the `approval_required` chunk.
        const rule = effectiveRuleOf(
          pending.rule,
          this.approvalGate?.serviceDefaultRule ?? { approvers: "self" },
        );
        void onChunk({
          id: crypto.randomUUID(),
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: null }],
          approval_progress: {
            id: pending.id,
            execution_id: pending.executionId,
            node_id: pending.nodeId,
            tool: pending.tool,
            needed: summary.needed,
            received: summary.received,
            updated_at: new Date().toISOString(),
            required: { approvers: rule.approvers, scopes: rule.scopes },
          },
        }).catch(() => {
          /* client disconnected — progress is best-effort, see the bus */
        });
      },
    );

    try {
      // --- Threaded-history contract (see graph-engine/history-contract.ts) ---
      //
      // The persisted checkpoint is authoritative; only the request's genuinely
      // new tail is appended. Without this, a client that resends the whole
      // transcript each turn (the OpenAI Chat-Completions default) duplicated
      // every earlier turn through the append-only messages reducer. Read AFTER
      // the thread lock so it cannot race a concurrent turn on the same thread.
      //
      // A duplicate turn that repeats the thread's latest user message (double
      // submit, "regenerate") is REPLAYED from that turn's input checkpoint
      // instead of running on top of the old answer. Without the fork the
      // responder saw `[system, user, assistant(old answer), …]` plus the fresh
      // retrieval context and ended its answer early, and the append-only
      // reducer stacked a second answer onto the same turn. Forking keeps the
      // reducer untouched and the persisted thread consistent: the new
      // checkpoints descend from the base checkpoint and become the latest
      // state, the old branch stays in history (nothing is deleted). Tools of
      // the regenerated turn run again, exactly as they did for every duplicate
      // turn before this change. When the base checkpoint cannot be found the
      // turn falls back to the previous behaviour.
      let stateMessages = baseMessages;
      let forkCheckpointId: string | undefined;
      if (threaded) {
        let persisted: BaseMessage[] = [];
        try {
          const snapshot = await graph.getState({
            configurable: { thread_id: threadKey, checkpoint_ns: "" },
          });
          const values = snapshot?.values as
            | { messages?: BaseMessage[] }
            | undefined;
          if (Array.isArray(values?.messages)) persisted = values.messages;
        } catch {
          // A checkpoint that cannot be read is treated as "no thread yet":
          // appending the full request transcript still produces a correct turn,
          // whereas failing the request would lose the user's message.
          persisted = [];
        }
        const reconciled = reconcileThreadedHistory(persisted, baseMessages);
        stateMessages = reconciled.messages;
        let regenerate: DebugHistoryReconciliation["regenerate"];
        if (reconciled.duplicateTurn) {
          const plan = planDuplicateTurnRegenerate(
            persisted,
            baseMessages,
            reconciled,
          );
          if (plan.kind === "regenerate") {
            let baseCheckpointId: string | undefined;
            let unreadable = false;
            try {
              for await (const snap of graph.getStateHistory(
                { configurable: { thread_id: threadKey, checkpoint_ns: "" } },
                { limit: REGENERATE_HISTORY_SCAN_LIMIT },
              )) {
                const checkpointId = snap.config.configurable?.checkpoint_id;
                if (typeof checkpointId !== "string") continue;
                const values = snap.values as
                  | { messages?: BaseMessage[] }
                  | undefined;
                baseCheckpointId = findRegenerateBaseCheckpoint(
                  persisted,
                  plan.userIndex,
                  [
                    {
                      checkpointId,
                      source: snap.metadata?.source,
                      messages: Array.isArray(values?.messages)
                        ? values.messages
                        : [],
                    },
                  ],
                );
                if (baseCheckpointId !== undefined) break;
              }
            } catch {
              unreadable = true;
              baseCheckpointId = undefined;
            }
            const lastIncoming = baseMessages[baseMessages.length - 1];
            if (baseCheckpointId !== undefined && lastIncoming !== undefined) {
              forkCheckpointId = baseCheckpointId;
              stateMessages = [lastIncoming];
              regenerate = {
                outcome: "duplicate_turn_regenerated",
                base_checkpoint_id: baseCheckpointId,
                replaced_messages: persisted.length - plan.userIndex - 1,
              };
              this.logger?.info("Duplicate turn regenerated from turn start", {
                execution_id: executionId,
                flow_id: flowId,
                thread_key: threadKey,
                base_checkpoint_id: baseCheckpointId,
                replaced_messages: persisted.length - plan.userIndex - 1,
              });
            } else {
              const reason = unreadable
                ? "history_unreadable"
                : "base_checkpoint_not_found";
              regenerate = { outcome: "duplicate_turn_kept", reason };
              this.logger?.warn(
                "Duplicate turn could not be regenerated; continuing on the persisted thread",
                {
                  execution_id: executionId,
                  flow_id: flowId,
                  thread_key: threadKey,
                  reason,
                },
              );
            }
          } else if (plan.reason !== "not_duplicate") {
            regenerate = { outcome: "duplicate_turn_kept", reason: plan.reason };
          }
        }
        if (reconciled.dropped > 0) {
          this.metrics.recordCounter(
            "aiperator_thread_history_reconciled_total",
            {
              flow: flowId,
              outcome:
                forkCheckpointId !== undefined
                  ? "duplicate_turn_regenerated"
                  : reconciled.duplicateTurn
                    ? "duplicate_turn"
                    : "trimmed",
            },
            reconciled.dropped,
          );
        }
        historyReconciliation = {
          persisted: persisted.length,
          incoming: reconciled.incoming,
          dropped: reconciled.dropped,
          appended: stateMessages.length,
          duplicate_turn: reconciled.duplicateTurn,
          ...(regenerate !== undefined ? { regenerate } : {}),
        };
      }

      // Record the thread identity and the reconciliation on the trace. This is
      // what makes "the same answer three times" diagnosable after the fact:
      // `thread_key` shows whether two runs shared persisted history, and
      // `duplicate_turn` shows whether the request added anything at all.
      this.debugStore?.annotateContext(executionId, {
        ...(conversationId !== undefined
          ? { conversation_id: conversationId }
          : {}),
        ...(threadKey !== undefined ? { thread_key: threadKey } : {}),
        ...(historyReconciliation !== undefined
          ? { history_reconciliation: historyReconciliation }
          : {}),
      });

      const initialState: Partial<AgentState> = {
        messages: stateMessages,
        context: ctx,
        citations: [],
        toolResults: [],
        errors: [],
      };
      // Seed the edge-flow merged view with the initial state (see the
      // declaration above for why the final `__end__` edge needs it).
      mergedEdgeState = {
        ...(initialState as AgentState),
        messages: stateMessages,
      };

      const streamIterator = await graph.stream(initialState, {
        streamMode: "updates",
        configurable: {
          runtime,
          ...(threaded ? { thread_id: threadKey, checkpoint_ns: "" } : {}),
          ...(forkCheckpointId !== undefined
            ? { checkpoint_id: forkCheckpointId }
            : {}),
        },
        signal: controller.signal,
      });

      const sourceMap = new Map<
        string,
        {
          source: { name: string; url?: string };
          document: string[];
          metadata: { source: string; name?: string }[];
          distances: number[];
        }
      >();

      for await (const updateChunk of streamIterator) {
        const updates = updateChunk as Record<string, Partial<AgentState>>;
        for (const [nodeId, nodeUpdate] of Object.entries(updates)) {
          if (nodeId === "__start__" || nodeId === "__end__") continue;
          for (const message of nodeUpdate.messages ?? []) {
            if (
              message._getType() === "ai" &&
              typeof message.content === "string" &&
              message.content.trim().length > 0
            ) {
              finalResponse = message.content;
              finalNodeId = nodeId;
            }
          }
          const nodeErrors = nodeUpdate.errors ?? [];
          const nodeErrorMsg =
            nodeErrors.length > 0
              ? nodeErrors.map((e) => e.message).join("; ")
              : undefined;
          for (const error of nodeErrors) {
            await onChunk(makeErrorChunk(model, error));
            debugErrors.push({
              message: error.message,
              type: error.type,
              ...(error.details !== undefined
                ? { details: error.details as Record<string, unknown> }
                : {}),
            });
          }
          // Preserve the structured error (type + details) of the FIRST error
          // that failed this node so the debug trace can triage it without
          // re-parsing the joined message string.
          const first = nodeErrors[0];
          if (first !== undefined && !nodeErrorInfo.has(nodeId)) {
            nodeErrorInfo.set(nodeId, {
              ...(first.type !== undefined ? { type: first.type } : {}),
              ...(first.details !== undefined
                ? { details: first.details as Record<string, unknown> }
                : {}),
            });
          }
          await emitNodeEnd(nodeId, nodeErrorMsg);

          // Edge-flow merged view: fold this node's update in with the same
          // reducer semantics as LangGraph (messages/toolResults/citations
          // concat, classification last-write) so the final `__end__` edge can
          // be classified from the complete post-run state.
          mergedEdgeState = {
            ...mergedEdgeState,
            messages: mergedEdgeState.messages.concat(
              nodeUpdate.messages ?? [],
            ),
            toolResults: mergedEdgeState.toolResults.concat(
              nodeUpdate.toolResults ?? [],
            ),
            citations: mergedEdgeState.citations.concat(
              nodeUpdate.citations ?? [],
            ),
            ...(nodeUpdate.classification !== undefined
              ? { classification: nodeUpdate.classification }
              : {}),
          };
          if (nodeErrorMsg === undefined) lastCompletedNodeId = nodeId;

          const nodeCitations = nodeUpdate.citations ?? [];
          for (const cit of nodeCitations) {
            const key = cit.url || cit.title;
            const existing = sourceMap.get(key);
            if (existing) {
              existing.document.push(cit.snippet);
              existing.metadata.push({
                source: cit.url || cit.title,
                name: cit.title,
              });
              existing.distances.push(cit.similarity_score);
            } else {
              sourceMap.set(key, {
                source: {
                  name: cit.title,
                  ...(cit.url ? { url: cit.url } : {}),
                },
                document: [cit.snippet],
                metadata: [{ source: cit.url || cit.title, name: cit.title }],
                distances: [cit.similarity_score],
              });
            }
          }
        }
      }

      // Final edge into `__end__`: the answer the user sees crossed it. The
      // merged view carries the last node's own writes (its entry state did
      // not), so classify from it with the last node's entry baseline.
      if (
        this.debugStore !== undefined &&
        lastCompletedNodeId !== undefined &&
        finalResponse !== undefined
      ) {
        recordEdge(
          lastCompletedNodeId,
          "__end__",
          mergedEdgeState,
          edgeFlowBaselines.get(lastCompletedNodeId),
        );
      }

      // Emit the merged sources chunk(s) once, before onDone/[DONE].
      //
      // Split into byte-bounded batches so no single SSE line exceeds the
      // aiohttp 131072-byte (128 KiB) per-line cap of Open WebUI's client. A
      // grounding-heavy flow (for example, one that grounds on the
      // full get_summaries overview) aggregates hundreds of documents here,
      // each with snippets — serialised into one chunk that far exceeds the cap
      // and aborts the client read with "Got more than 131072 bytes when
      // reading". Open WebUI merges `sources` across chunks, so splitting is
      // transparent.
      if (sourceMap.size > 0) {
        const allSources = Array.from(sourceMap.values());
        const makeMergedSourcesChunk = (
          sources: typeof allSources,
        ): ChatCompletionChunk =>
          ({
            id: crypto.randomUUID(),
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [],
            sources,
          }) as unknown as ChatCompletionChunk;
        const mergedEnvelopeBytes = Buffer.byteLength(
          JSON.stringify(makeMergedSourcesChunk([])),
        );
        try {
          for (const batch of batchBySerializedBytes(
            allSources,
            120_000,
            mergedEnvelopeBytes,
          )) {
            await onChunk(makeMergedSourcesChunk(batch));
          }
        } catch {
          /* client disconnected */
        }
      }
    } catch (err) {
      const budgetError = executionBudgetErrorOf(err);
      if (budgetError !== undefined) {
        // Execution budget reached: finish gracefully with the text produced
        // so far (no error chunk, no rethrow). The check happens before each
        // LLM/tool call, so no in-flight call is interrupted.
        st.recordNodeDiagnostic(finalNodeId ?? "flow", {
          level: "warn",
          code: "budget_exceeded",
          message: budgetError.message,
          details: { kind: budgetError.kind, limit: budgetError.limit, used: budgetError.used },
        });
        try {
          await onChunk({
            id: crypto.randomUUID(),
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta: {}, finish_reason: "budget_exceeded" }],
          } as unknown as ChatCompletionChunk);
        } catch {
          /* client disconnected */
        }
      } else if (controller.signal.aborted) {
        st.flowErrored = true;
        const clientAborted = controller.signal.reason instanceof ClientAbortError;
        if (clientAborted) flowClientAborted = true;
        const timeoutMessage = clientAborted
          ? `Flow "${flowId}" execution was cancelled because the client disconnected.`
          : `Flow "${flowId}" execution exceeded the ${timeoutMs}ms timeout and was aborted.`;
        // graph.stream() can abort before it yields a terminal update for the
        // active node. Explicitly close all still-started nodes so monitoring,
        // Postgres and the debug trace receive an error event with finished_at.
        for (const activeNodeId of [...activeNodeIds]) {
          nodeErrorInfo.set(activeNodeId, {
            type: "execution_error",
            details: { flow_id: flowId, timeout_ms: timeoutMs, ...(clientAborted ? { reason: "client_abort" } : {}) },
          });
          await emitNodeEnd(activeNodeId, timeoutMessage);
        }
        const timeoutError: StreamError = {
          message: timeoutMessage,
          type: "execution_error",
          details: { flow_id: flowId, timeout_ms: timeoutMs, ...(clientAborted ? { reason: "client_abort" } : {}) },
        };
        try {
          await onChunk(makeErrorChunk(model, timeoutError));
        } catch {
          /* client disconnected */
        }
        debugErrors.push({
          message: timeoutError.message,
          type: timeoutError.type,
          details: timeoutError.details ?? { flow_id: flowId, timeout_ms: timeoutMs },
        });
      } else {
        spanManager.recordFlowException(err);
        spanManager.endFlow("error");
        if (this.debugStore !== undefined) {
          this.debugStore.finishTrace(
            executionId,
            "error",
            {
              prompt_tokens: usage.promptTokens,
              completion_tokens: usage.completionTokens,
              total_tokens: usage.totalTokens,
            },
            [
              ...debugErrors,
              {
                message: err instanceof Error ? err.message : String(err),
                type: "execution_error",
                details: { flow_id: flowId },
              },
            ],
          );
        }
        // Terminal rollup marker: without this the execution would stay
        // "running" in the history store forever — the exception skips the
        // success path below, and the chat route's `__response__` boundary
        // only covers requests that go through it (not triggers/MCP).
        emitFlowEnd("error");
        sloErrored = true;
        throw err;
      }
    } finally {
      // WS-22-T04: close any provider call that never reported usage so the
      // tracker holds nothing open past the execution. A span is only emitted
      // while its node span is still alive; this is the safety net that keeps
      // the tracker's map from outliving the run.
      llmCallSpans.sweepAll();
      // Only clear a timer we own; `executeFlow` clears the one it created.
      if (timer !== undefined) clearTimeout(timer);
      unregisterApprovalProgress();
      await threadHandle?.release();
      for (const toolCallId of [...toolNodes.keys()]) {
        emitToolNodeEnd(toolCallId, 0);
      }
      behaviour?.finish();
      // Flow service objectives: offer the finished execution (success, handled
      // timeout, budget stop or error) to the evaluator. Synchronous and
      // in-memory; a failure here must never change the execution's outcome,
      // so it is fully guarded. Flows without `slo` are a no-op.
      if (this.flowSlo !== undefined) {
        try {
          this.flowSlo.recordExecution(flowId, flowDef.slo, {
            latencyMs: Date.now() - executionStartedAt,
            totalTokens: usage.totalTokens,
            errored: sloErrored || st.flowErrored,
          });
        } catch {
          /* observation only — never affects the execution */
        }
      }
    }

    // Close the flow span (success or handled timeout).
    spanManager.endFlow(st.flowErrored ? "error" : "ok");

    try {
      if (flowProgressEnabled) {
        const outcome = st.flowErrored
          ? "mit Fehlern beendet"
          : "abgeschlossen";
        await emitReasoningStep(
          `⚙️ Recherche ${outcome} · Gesamtlaufzeit ${formatProgressDuration(
            Date.now() - flowProgressStartedAt,
          )}\n`,
        );
      }

      if (
        !st.flowErrored &&
        finalResponse !== undefined &&
        onFinalResponse !== undefined
      ) {
        await onFinalResponse(finalResponse);
      }

      await onDone({
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
        total_tokens: usage.totalTokens,
        ...(usage.costUsd !== undefined && usage.costUsd > 0
          ? { cost_usd: Math.round(usage.costUsd * 1e6) / 1e6 }
          : {}),
        // Only present when a provider in this run reported prompt-cache usage,
        // so an OpenAI-compatible client can read the cache hit rate the same way
        // it would from OpenAI itself.
        ...(usage.cachedPromptTokens !== undefined
          ? {
              prompt_tokens_details: {
                cached_tokens: usage.cachedPromptTokens,
              },
            }
          : {}),
      });
      if (this.debugStore !== undefined) {
        this.debugStore.finishTrace(
          executionId,
          st.flowErrored ? "error" : "completed",
          {
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.totalTokens,
          },
          debugErrors,
          finalResponse !== undefined
            ? {
                response: finalResponse,
                ...(finalNodeId !== undefined ? { nodeId: finalNodeId } : {}),
              }
            : undefined,
        );
      }
      emitFlowEnd(
        flowClientAborted ? "aborted" : st.flowErrored ? "error" : "completed",
      );
      if (flowClientAborted) await this.recordClientAbort(ctx);
    } catch (err) {
      // The flow itself finished but delivering the result failed (e.g. the
      // client disconnected in `onDone`). Without a terminal marker the
      // execution would stay "running" in the rollup forever.
      emitFlowEnd("error");
      throw err;
    }

    // Opt-in answer citation index (CITATION_INDEX_ENABLED): record which of
    // the registered chunks the final answer cited. Fire-and-forget AFTER the
    // answer was delivered — the write must never delay the response, and a
    // failure is only a warning. Sources without a chunk_id are skipped
    // inside buildCitationIndexRows.
    if (
      this.citationIndex !== undefined &&
      !st.flowErrored &&
      finalResponse !== undefined
    ) {
      const rows = buildCitationIndexRows(
        {
          tenantId: ctx.clientId ?? "default",
          ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
          executionId,
          flowId,
          flowVersion,
        },
        citations.entries(),
        finalResponse,
      );
      if (rows.length > 0) {
        void this.citationIndex.recordExecution(rows).catch((err: unknown) => {
          this.logger?.warn("citation index write failed", {
            executionId,
            flowId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }
}

/**
 * Conversation sticky key for model pools: the conversation id from
 * the request context when present, else the session id. Returns an empty
 * object when neither is available, so the pool falls back to the execution
 * key.
 */
function conversationStickyKey(
  ctx: RequestContext,
): { conversation: string } | Record<string, never> {
  const conversationId = ctx.requestParams?.conversation_id;
  if (typeof conversationId === "string" && conversationId !== "") {
    return { conversation: conversationId };
  }
  if (typeof ctx.sessionId === "string" && ctx.sessionId !== "") {
    return { conversation: ctx.sessionId };
  }
  return {};
}

/**
 * Content-trust lookup for `TAINT_MODE=on-untrusted-source`: a server is
 * trusted only when its config explicitly says `contentTrust: "trusted"`;
 * anything else (including unknown server names) is untrusted.
 */
export function buildContentTrustLookup(
  mcpServers: McpServerConfig[],
): (server: string) => "trusted" | "untrusted" {
  const trusted = new Set(
    mcpServers.filter((s) => s.contentTrust === "trusted").map((s) => s.name),
  );
  return (server: string) => (trusted.has(server) ? "trusted" : "untrusted");
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createGraphEngine(
  appConfig: AppConfig,
  options: GraphEngineOptions = {},
): GraphEngineService {
  return new GraphEngineServiceImpl(appConfig, options);
}
/** Abort reason used when the calling client disconnected (see RequestContext.abortSignal). */
export class ClientAbortError extends Error {
  constructor() {
    super("client_aborted");
    this.name = "ClientAbortError";
  }
}

