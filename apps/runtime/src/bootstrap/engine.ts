// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Engine builder (`src/bootstrap/engine.ts`)
 *
 * Wires together every subsystem into the GraphEngine, plus the adjacent
 * runtime helpers that talk to it:
 *   - Provider key pool + BYOK-aware LlmProviderFactory
 *   - Conversation checkpointer + distributed thread lock
 *   - Global concurrency limiter (Redis)
 *   - Model quality registry
 *   - Media store
 *   - GraphEngine (LangGraph + all the above)
 *   - Debug trace store
 *   - Replay service + executor
 *   - Flow optimizer
 *   - Canary judge LLM
 *
 * Everything that touches `graphEngine.executeFlow` or needs the compiled
 * graph lives here. The HTTP layer (Hono app + routes) stays in index.ts.
 */

import {
  behaviourMonitorFromEnv,
  type BehaviourMonitor,
} from "../observability/behaviour-monitor.js";
import {
  agentChainServiceFromEnv,
  getTransactionOrchestrator,
  transactionTokenConfigFromEnv,
  type AgentChainService,
} from "../transaction/index.js";
import { createReplayExecutor } from "./replay-executor.js";
import type { AppConfig } from "../config/index.js";
import type { FlowDefinition } from "../types/flow.js";
import { supportsEphemeralFlows } from "../graph/flow-registry-studio.js";
import type { Logger } from "../observability/logger.js";
import type { Database } from "../db/database.js";
import type { McpWrapperService as McpWrapper } from "../mcp/mcp-wrapper.js";
import type { Metrics } from "../observability/metrics.js";
import type { SpendRecorder } from "../observability/cost.js";
import type { VectorStore } from "../graph/vector-store.js";
import type { MemoryStore } from "../graph/memory-store.js";
import type { SemanticCache } from "../graph/semantic-cache.js";
import type { ResponseCache } from "../graph/response-cache.js";
import type { Reranker } from "../graph/reranker.js";
import type { Embedder } from "../graph/semantic-cache.js";
import type { ToolGroupSummarizer } from "../graph/tool-group-summary.js";
import type { ApprovalRegistry as ApprovalGate } from "../graph/approval-gate.js";
import type { GroundednessGate } from "../graph/groundedness.js";
import type {
  OutputGuardrail,
  ToolEgressGuardrail,
} from "../graph/output-guardrails.js";
import type { FlowRegistry } from "../graph/flow-parser.js";

import {
  createGraphEngine,
  type GraphEngineService as GraphEngine,
  type LlmProviderFactory,
} from "../graph/graph-engine.js";
import { ProviderKeyPool } from "../graph/provider-key-pool.js";
import { createEmbeddingProvider, createLlmProvider } from "../graph/llm-factory.js";
import { AiSdkEmbedder, FallbackEmbedder } from "../graph/semantic-cache.js";
import { journaledModel } from "../durable/journaled-model.js";
import { createCheckpointer } from "../graph/checkpointer.js";
import { createRedisThreadLock } from "../graph/thread-lock.js";
import { createConcurrencyLimiterFromFactory } from "../graph/distributed-semaphore.js";
import { configureEndpointLoadShared } from "../graph/endpoint-load.js";
import {
  configuredProviderNames,
  getProviderInstance,
} from "../config/providers.js";
import type { StoreFactory } from "../db/store/index.js";
import { ModelQualityRegistry } from "../graph/model-quality.js";
import { InMemoryMediaStore, type MediaStore } from "../graph/media-store.js";
import { SharedMediaStore } from "../graph/shared-media-store.js";
import { InMemoryDebugTraceStore } from "../monitoring/debug-trace-store.js";
import {
  createReplayService,
  InMemoryReplayStore,
  PostgresReplayStore,
  type ReplayStore,
  type ReplayExecutor,
  type ReplayService,
} from "../graph/replay.js";
import { createLlmJudgeFromConfig } from "../eval/llm-judge.js";
import type { ExecutionAdmissionService } from "../graph/execution-admission.js";
import type { Tracer } from "../observability/tracing.js";
import { createProviderCircuitBreaker, type ProviderCircuitBreaker } from "../graph/provider-circuit-breaker.js";
import {
  PostgresCitationIndexStore,
  type CitationIndexStore,
} from "../compliance/citation-index.js";
import { FlowSloEvaluator } from "../observability/flow-slo.js";
export interface EngineResult {
  graphEngine: GraphEngine;
  modelQuality: ModelQualityRegistry;
  mediaStore: MediaStore;
  debugTraceStore: InMemoryDebugTraceStore;
  replayStore: ReplayStore | undefined;
  /** End-user answer ratings; present exactly when snapshots are captured. */
  feedbackStore: import("../feedback/execution-feedback.js").ExecutionFeedbackStore | undefined;
  replayService: ReplayService | undefined;
  replayExecutor: ReplayExecutor;
  /** Completes the bootstrap cycle once the central admission gate is available. */
  setReplayAdmission(admission: ExecutionAdmissionService): void;
  flowOptimizer: import("../graph/flow-optimizer.js").FlowOptimizer | undefined;
  traceAnalyzer: import("../graph/trace-analyzer.js").TraceAnalyzer | undefined;
  canaryJudge: ReturnType<typeof createLlmJudgeFromConfig> | undefined;
  llmProviderFactory: LlmProviderFactory | undefined;
  providerKeyPool: ProviderKeyPool;
  providerCircuitBreaker: ProviderCircuitBreaker;
  /** Process-local flow SLO evaluator — engine records, flow-health reads. */
  flowSlo: FlowSloEvaluator;
  behaviour: BehaviourMonitor | undefined;
  agentChains: AgentChainService | undefined;
}

export async function buildEngine(
  config: AppConfig,
  logger: Logger,
  database: Database | undefined,
  flowRegistry: FlowRegistry,
  mcpWrapper: McpWrapper,
  _knownToolIds: Set<string>,
  toolGroupSummarizer: ToolGroupSummarizer | undefined,
  metrics: Metrics,
  spendRecorder: SpendRecorder,
  tracer: Tracer,
  {
    semanticCache,
    responseCache,
    vectorStore,
    memoryStore,
    assistants,
    assistantReviewScheduler,
    ragEmbedder,
    reranker,
    outputGuardrail,
    scriptDriftFor,
    toolEgressGuardrail,
    approvalGate,
    groundednessGate,
    flowStore,
    storeFactory,
    toolOutputValidator,
    externalGuardrails,
    isProviderWithinBudget,
    informationFlowOf,
  }: {
    semanticCache: SemanticCache | undefined;
    responseCache: ResponseCache | undefined;
    vectorStore: VectorStore | undefined;
    memoryStore: MemoryStore | undefined;
    /**
     * Per-user assistant subsystem. Passed through to the handler factories so the
     * `assistant-context` / `assistant-learn` nodes can reach it via the runtime.
     */
    assistants?: import("../assistants/assistant-runtime.js").AssistantRuntime;
    /** Process-wide learning-pass scheduler. */
    assistantReviewScheduler?: import("../assistants/experience-review.js").ExperienceReviewScheduler;
    ragEmbedder: Embedder | undefined;
    reranker: Reranker | undefined;
    outputGuardrail: OutputGuardrail | undefined;
    scriptDriftFor?: import("../graph/graph-engine/handler-factories.js").GraphEngineOptions["scriptDriftFor"];
    toolEgressGuardrail: ToolEgressGuardrail | undefined;
    approvalGate: ApprovalGate | undefined;
    groundednessGate: GroundednessGate | undefined;
    flowStore: import("../graph/flow-store.js").FlowStore | undefined;
    storeFactory?: StoreFactory;
    toolOutputValidator?: import("../mcp/tool-output-validator.js").ToolOutputValidator;
    /** T14.9: external guardrail providers (GUARDRAIL_PROVIDERS). */
    externalGuardrails?: import("../graph/external-guardrails.js").ExternalGuardrailClient;
    /**
     * Operator provider-budget predicate (T14.6): model pools skip providers
     * whose token/cost/TPM budget is exhausted while other members remain
     * available. Absent means every provider is within budget.
     */
    isProviderWithinBudget?: (provider: string) => boolean;
    /** Information-flow verdict on a flow, for action proofs (ADR 0082). */
    informationFlowOf?: import("../graph/graph-engine/handler-factories.js").GraphEngineOptions["informationFlowOf"];
  },
): Promise<EngineResult> {
  // ── Provider key pool ──────────────────────────────────────────────────────
  const providerKeyPool = new ProviderKeyPool(config.providerKeys ?? {});
  const byokEnabled = config.byokEnabled === true;
  let llmProviderFactory: LlmProviderFactory | undefined =
    providerKeyPool.active || byokEnabled
      ? (llmConfig, appConfig, resolution) => {
          const provider = llmConfig.provider;
          const byokKey = resolution?.providerKeyOverrides?.[provider];
          if (byokKey !== undefined) {
            return createLlmProvider(llmConfig, appConfig, { apiKey: byokKey });
          }
          if (
            provider === "openai" ||
            provider === "google" ||
            provider === "azure" ||
            provider === "bedrock" ||
            provider === "anthropic"
          ) {
            const key = providerKeyPool.acquire(provider);
            if (key !== undefined) {
              return createLlmProvider(llmConfig, appConfig, { apiKey: key });
            }
          }
          return createLlmProvider(llmConfig, appConfig);
        }
      : undefined;
  if (config.durableRunsEnabled === true) {
    const create = llmProviderFactory ?? createLlmProvider;
    llmProviderFactory = (llmConfig, appConfig, resolution) =>
      journaledModel(create(llmConfig, appConfig, resolution));
  }
  if (providerKeyPool.active) {
    logger.info("Provider key pool enabled", {
      providers: Object.keys(config.providerKeys ?? {}),
    });
  }

  // ── Checkpointer + distributed thread lock ─────────────────────────────────
  const checkpointer = createCheckpointer(config, database, logger);
  const threadLock =
    config.redisUrl !== undefined && config.checkpointingEnabled === true
      ? createRedisThreadLock(config.redisUrl, logger, undefined, metrics)
      : undefined;
  if (threadLock !== undefined) {
    logger.info("Distributed conversation thread locking enabled via Redis");
  }

  // ── Shared endpoint load across replicas (T7.1) ────────────────────────────
  // Opt-in per provider via `loadSharing: "redis"`; enabling the backend here
  // is inert until such a provider exists. Fail-open: without REDIS_URL or a
  // usable client the endpoint counters stay process-local.
  configureEndpointLoadShared({ redisUrl: config.redisUrl, logger });
  if (
    config.redisUrl !== undefined &&
    configuredProviderNames().some(
      (name) =>
        getProviderInstance(name)?.loadSharing === "redis" &&
        getProviderInstance(name)?.maxConcurrent !== undefined,
    )
  ) {
    logger.info("Shared endpoint load enabled for loadSharing providers via Redis");
  }

  // ── Global concurrency limiter (Req. 2.4 — cluster-wide via StoreFactory) ──
  const globalConcurrencyCap = config.maxGlobalConcurrentExecutions ?? 0;
  const globalLimiter =
    globalConcurrencyCap > 0 && storeFactory !== undefined
      ? createConcurrencyLimiterFromFactory(
          storeFactory,
          {
            maxConcurrent: globalConcurrencyCap,
            ttlMs: (config.executionTimeoutMs ?? 120_000) + 30_000,
            redisUrl: config.redisUrl,
            database,
            // Req 7.8: count fail-open degradations of the cluster limiter.
            metrics,
          },
          logger,
        )
      : undefined;
  if (globalLimiter !== undefined) {
    logger.info("Cluster-wide concurrency limit enabled", {
      maxConcurrent: globalConcurrencyCap,
      backing: storeFactory?.backing() ?? "none",
    });
  }

  // ── Model quality registry ─────────────────────────────────────────────────
  const modelQuality = new ModelQualityRegistry(
    config.routerQualityHalfLifeMs !== undefined
      ? { halfLifeMs: config.routerQualityHalfLifeMs }
      : {},
  );

  // ── Media store ────────────────────────────────────────────────────────────
  // With a database the media links are shared between replicas (migration
  // 67); without one they stay per process, as before.
  const mediaStore: MediaStore =
    database !== undefined
      ? new SharedMediaStore(database, { local: new InMemoryMediaStore(), logger })
      : new InMemoryMediaStore();
  if (mediaStore instanceof SharedMediaStore) {
    const sweepTimer = setInterval(() => {
      mediaStore.sweep().catch((err: unknown) => {
        logger.warn("Media sweep failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, 15 * 60_000);
    sweepTimer.unref?.();
  }
  if (config.mediaBaseUrl === undefined) {
    logger.warn(
      "MEDIA_BASE_URL (and APPROVAL_BASE_URL) are unset — generated images will " +
        "be inlined as base64 data-URIs, which Open WebUI may fail to render. " +
        "Set MEDIA_BASE_URL to this instance's public URL to serve images via /v1/media/:id.",
    );
  }

  // ── Answer citation index (opt-in) ─────────────────────────────────────────
  // Only active with CITATION_INDEX_ENABLED=true AND a configured database;
  // without DATABASE_URL the feature stays off with a one-time startup
  // warning (the writes are fire-and-forget inside the engine, see
  // compliance/citation-index.ts).
  let citationIndex: CitationIndexStore | undefined;
  if (config.citationIndexEnabled === true) {
    if (database !== undefined) {
      citationIndex = new PostgresCitationIndexStore(database);
    } else {
      logger.warn(
        "CITATION_INDEX_ENABLED needs DATABASE_URL; the citation index is off",
      );
    }
  }

  // ── Topic guard embedder (T14.10) ──────────────────────────────────────────
  // Independent of the RAG embedder (which only exists with a vector store):
  // a flow may declare `topicGuard` in any deployment that has an embedding
  // model. Construction is I/O-free (the provider SDK is only contacted on the
  // first embed call), so building it eagerly costs nothing when no flow uses
  // the guard. Same primary/fallback shape as the shared embedder in cache.ts.
  let topicGuardEmbedder: Embedder | undefined;
  if (config.embeddingModel !== undefined) {
    try {
      const guardPrimary = new AiSdkEmbedder(
        createEmbeddingProvider(config.embeddingModel, config),
      );
      topicGuardEmbedder =
        config.embeddingFallbackModel !== undefined
          ? new FallbackEmbedder(
              guardPrimary,
              new AiSdkEmbedder(
                createEmbeddingProvider(config.embeddingFallbackModel, config),
              ),
              logger,
              config.embeddingExpectedDimension,
            )
          : guardPrimary;
    } catch (err) {
      logger.warn("Failed to create topic guard embedding model", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ── Graph engine ───────────────────────────────────────────────────────────
  const providerCircuitBreaker = createProviderCircuitBreaker();
  // Flow service objectives (flow `slo` block): process-local ring buffers per
  // flow, fed by the engine at execution end and surfaced by the flow-health
  // route. Always on — flows without `slo` never reach the evaluator.
  const flowSlo = new FlowSloEvaluator({ metrics, logger });
  const behaviour = behaviourMonitorFromEnv(process.env, { metrics, logger });
  const agentChains = agentChainServiceFromEnv(
    process.env,
    transactionTokenConfigFromEnv(),
    getTransactionOrchestrator()?.ledger,
  );
  const chainServer = config.mcpServers.find((server) => server.agentChain === true);
  if (chainServer !== undefined && agentChains === undefined)
    throw new Error(
      `MCP server ${chainServer.name} sets agentChain=true, which needs AGENT_CHAIN_ENABLED`,
    );
  const graphEngine = createGraphEngine(config, {
    flowRegistry,
    mcpWrapper,
    llmProviderFactory,
    metrics,
    costTracker: spendRecorder,
    checkpointer,
    threadLock,
    tracer,
    responseCache,
    semanticCache,
    globalLimiter,
    outputGuardrail,
    ...(scriptDriftFor !== undefined ? { scriptDriftFor } : {}),
    approvalGate,
    groundednessGate,
    embedder: ragEmbedder,
    vectorStore,
    memoryStore,
    ...(assistants !== undefined ? { assistants } : {}),
    ...(assistantReviewScheduler !== undefined
      ? { assistantReviewScheduler }
      : {}),
    modelQuality,
    toolEgressGuardrail,
    mediaStore,
    toolGroupSummarizer,
    reranker,
    toolOutputValidator,
    ...(externalGuardrails !== undefined ? { externalGuardrails } : {}),
    ...(topicGuardEmbedder !== undefined ? { topicGuardEmbedder } : {}),
    providerCircuitBreaker,
    ...(isProviderWithinBudget !== undefined
      ? { isProviderWithinBudget }
      : {}),
    ...(informationFlowOf !== undefined ? { informationFlowOf } : {}),
    ...(citationIndex !== undefined ? { citationIndex } : {}),
    flowSlo,
    ...(behaviour !== undefined ? { behaviour } : {}),
    ...(agentChains !== undefined ? { agentChains } : {}),
    logger,
  });

  // ── Debug trace store ──────────────────────────────────────────────────────
  const debugTraceStore = new InMemoryDebugTraceStore(200);
  graphEngine.setDebugStore?.(debugTraceStore);
  logger.info("Debug trace export enabled at /monitoring/debug/:executionId");

  // ── Replay store + service ─────────────────────────────────────────────────
  const replayStore: ReplayStore | undefined =
    config.replayEnabled === true
      ? database !== undefined
        ? new PostgresReplayStore(database, logger)
        : new InMemoryReplayStore()
      : undefined;

  // ── End-user answer feedback (joins the snapshots above) ──────────────────
  let feedbackStore: EngineResult["feedbackStore"];
  if (replayStore !== undefined) {
    const { PostgresExecutionFeedbackStore, InMemoryExecutionFeedbackStore } = await import(
      "../feedback/execution-feedback.js"
    );
    feedbackStore =
      database !== undefined
        ? new PostgresExecutionFeedbackStore(database, logger)
        : new InMemoryExecutionFeedbackStore();
  }

  let replayAdmission: ExecutionAdmissionService | undefined;
  const replayExecutor = createReplayExecutor({
    graphEngine,
    admission: () => replayAdmission,
  });

  const replayService: ReplayService | undefined =
    replayStore !== undefined
      ? createReplayService(replayStore, replayExecutor, logger)
      : undefined;
  if (replayService !== undefined) logger.info("Time-travel replay enabled");

  // ── Flow optimizer ─────────────────────────────────────────────────────────
  let flowOptimizer:
    | import("../graph/flow-optimizer.js").FlowOptimizer
    | undefined;
  let traceAnalyzer:
    | import("../graph/trace-analyzer.js").TraceAnalyzer
    | undefined;
  if (
    config.optimizerEnabled === true &&
    replayStore !== undefined &&
    flowStore !== undefined
  ) {
    const generatorLlm = (() => {
      const modelCfg = config.optimizerGeneratorModel ?? config.defaultLlm;
      if (modelCfg === undefined) return undefined;
      try {
        return createLlmProvider(modelCfg, config);
      } catch (err) {
        logger.warn("Failed to build optimizer generator model", {
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      }
    })();

    const judgeModelConfig =
      config.optimizerJudgeModel ??
      config.canaryJudgeModel ??
      config.defaultLlm;
    const judgeModel = (() => {
      if (judgeModelConfig === undefined) return undefined;
      try {
        return createLlmProvider(judgeModelConfig, config);
      } catch {
        return undefined;
      }
    })();

    if (generatorLlm !== undefined && judgeModel !== undefined) {
      const { createFlowOptimizer } = await import(
        "../graph/flow-optimizer.js"
      );
      const { createLlmJudge, createPairwiseJudge } = await import(
        "../eval/llm-judge.js"
      );
      flowOptimizer = createFlowOptimizer({
        replayStore,
        flowStore,
        executor: replayExecutor,
        judge: createLlmJudge(judgeModel),
        // Enables `judgeMode: "pairwise"` runs (T2.3) — only invoked when a
        // run explicitly requests that mode, never on the default path.
        pairwiseJudge: createPairwiseJudge(judgeModel),
        generatorModel: generatorLlm,
        logger,
        // The analyzer reasons over failure/latency evidence — use the judge
        // model (typically the strongest configured reasoning model), falling
        // back to the generator model inside the optimizer when absent.
        analyzerModel: judgeModel,
        debugTraceStore,
        // Thumbs up/down + explanations from chat users (POST /v1/feedback).
        ...(feedbackStore !== undefined ? { feedbackStore } : {}),
        // File flows (FLOWS_DIR) in source form, like the Studio edits them.
        fileFlows: (id) =>
          (flowRegistry.getSource?.(id)?.definition as FlowDefinition | undefined) ?? flowRegistry.get(id),
        // Variants run under `<flowId>@variant/<label>` — resolvable only once
        // registered in the outer (Studio test) layer of the registry.
        ...(supportsEphemeralFlows(flowRegistry)
          ? { registerFlow: (def: FlowDefinition) => flowRegistry.registerEphemeral(def) }
          : {}),
      });
      // Standalone trace analyzer, backing POST /optimizer/analyze/:executionId.
      const { createTraceAnalyzer } = await import(
        "../graph/trace-analyzer.js"
      );
      traceAnalyzer = createTraceAnalyzer({
        debugTraceStore,
        model: judgeModel,
        logger,
      });
      logger.info("Self-optimizing flow loop enabled at /optimizer/*", {
        generator:
          config.optimizerGeneratorModel?.model ?? config.defaultLlm?.model,
        judge: judgeModelConfig?.model,
      });
    } else {
      logger.warn(
        "OPTIMIZER_ENABLED is set but no generator model is available. " +
          "Set OPTIMIZER_GENERATOR_MODEL (and optionally OPTIMIZER_JUDGE_MODEL).",
      );
    }
  }

  // ── Canary judge ───────────────────────────────────────────────────────────
  const canaryJudge =
    config.canaryJudgeModel !== undefined
      ? createLlmJudgeFromConfig(config.canaryJudgeModel, config)
      : undefined;

  return {
    graphEngine,
    modelQuality,
    mediaStore,
    debugTraceStore,
    replayStore,
    feedbackStore,
    replayService,
    replayExecutor,
    setReplayAdmission(admission) {
      replayAdmission = admission;
    },
    flowOptimizer,
    traceAnalyzer,
    canaryJudge,
    llmProviderFactory,
    providerKeyPool,
    providerCircuitBreaker,
    flowSlo,
    behaviour,
    agentChains,
  };
}
