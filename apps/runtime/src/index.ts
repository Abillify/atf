// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * AI Agent Orchestration Platform — Backend Entry Point
 *
 * Startup sequence (import.meta.main):
 *   1.  loadConfig()              — validates env vars, exits 1 on failure
 *   2.  logger + tracer           — structured JSON logging + OTel
 *   3.  readiness gate            — refuses insecure prod config
 *   4.  buildPersistence()        — DB + migrations + all durable stores
 *   5.  buildObservability()      — metrics, budgets, token limits, audit log
 *   6.  buildCache()              — embedder, semantic/response cache, RAG, memory
 *   7.  flow registry             — parse + hot-reload YAML/JSON flows
 *   8.  buildMcp()                — connect MCP servers + periodic reconnect
 *   9.  buildGuardrails()         — input/output guardrails + approval gate
 *   10. buildEngine()             — graph engine + replay + optimizer
 *   11. Hono app                  — CORS, auth, all routes
 *   12. Bun.serve()               — HTTP server
 *   13. SIGTERM/SIGINT            — graceful shutdown
 *
 */

import { drainMemoryCaptures } from "./routes/chat/memory-capture-tasks.js";
import { getFlowLoadFailures } from "./graph/flow-parser/validate.js";
import { loadConfig, checkApprovalRuleFindings, checkCompliancePolicyRequirement, checkProductionReadiness, checkToolAuthzPolicyRequirement } from "./config/index.js";
import { buildOperatorAuthentication } from "./bootstrap/operator-auth.js";
import { createFlowParserService } from "./graph/flow-parser.js";
import {
  auditFlowIdentityForwarding,
  formatIdentityAuditWarnings,
} from "./graph/flow-identity-audit.js";
import { partitionFlowsByRecoveryDeclaration } from "./graph/flow-recovery.js";
import { isLocalInferenceProvider } from "./graph/model-capabilities.js";
import { defaultNodeHandlerRegistry } from "./graph/node-handler-registry.js";
import { loadHandlerPlugins } from "./graph/handler-loader.js";
import { createFlowDispatcher } from "./graph/flow-dispatcher.js";
import { createFlowAuthorizer } from "./graph/flow-authorizer.js";
import { createGuardrailPolicy } from "./graph/guardrail-policy.js";
import { FlowPiiDetectorResolver } from "./graph/pii-detector.js";
import { createCanaryManager } from "./graph/canary.js";
import { createCanaryCandidates, type CanaryCandidates } from "./graph/canary-candidates.js";
import { createSloRegistry, parseSloTargets } from "./graph/slo.js";
import { parseFlowFile, resolveConfigFile } from "./util/parse-flow-file.js";
import {
  createMonitoringService,
  createRedisPubSub,
} from "./monitoring/monitoring-service.js";
import { createLogger } from "./observability/logger.js";
import { createMetrics } from "./observability/metrics.js";
import { createTracer } from "./observability/tracing.js";
import {
  createDbFlowSource,
  createCompositeRegistry,
  createVersionedRegistry,
  findShadowedFlowIds,
  materializeStoredFlow,
} from "./graph/flow-registry-composite.js";
import { createStudioTestRegistry } from "./graph/flow-registry-studio.js";
import { createAbManager, type AbManager } from "./graph/flow-ab.js";
import { createToolAuthzLoader } from "./graph/tool-authz-loader.js";
import {
  approverRuleIdentityView,
  buildApprovalRuleScanInput,
  scanApprovalRules,
} from "./graph/approval-rule-scan.js";
import { loadCedar } from "./graph/cedar/cedar-engine.js";
import { loadAgentProfiles } from "./external-agents/config.js";
import { buildContentTrustLookup } from "./graph/graph-engine/handler-factories.js";
import { AgentSessions } from "./external-agents/session.js";
import { createFlowMcpServer } from "./mcp/flow-mcp-server.js";
import { initRuntimeEgress } from "./security/egress.js";
import { findTsaEgressViolations } from "./security/tsa-egress.js";
import { startRuntimeTlsListener } from "./server/tls-listener.js";
// ── Bootstrap modules ─────────────────────────────────────────────────────
import { buildPersistence } from "./bootstrap/persistence.js";
import { withPiiVault } from "./graph/pii-vault-engine.js";
import { createProxyRegistry } from "./graph/flow-registry-proxy.js";
import {
  createPiiContextScope,
  createPiiToolBoundary,
  setPiiContextScope,
  setPiiToolBoundary,
} from "./graph/pii-tool-boundary.js";
import { setPiiPromptScope } from "./graph/pii-prompt-scope.js";
import { issueTraceReceipts, withDecisionReceipts } from "./receipts/receipts-engine-decorator.js";
import { DurableJobs } from "./durable/durable-jobs.js";
import { journaledTools } from "./durable/journaled-tools.js";
import { PostgresDurableRunStore } from "./durable/run-store.js";
import {
  InMemoryReceiptSaltStore,
  PostgresReceiptSaltStore,
} from "./receipts/commitments.js";
import { InMemoryReceiptStore } from "./receipts/receipt-store.js";
import { parsePqSigningKey } from "./receipts/scitt.js";
import { parseReceiptSigningKey } from "./receipts/signing-key.js";
import {
  InMemoryTransparencyLog,
  type TransparencyLog,
} from "./receipts/transparency-log.js";
import { PostgresTransparencyLog } from "./receipts/postgres-transparency-log.js";
import { createTreeHeadSealer } from "./receipts/tree-head-sealer.js";
import {
  aibomContentDigest,
  aibomSerialNumberFromDigest,
  buildFlowAibom,
  extractPromptOriginsFromSource,
} from "./compliance/aibom.js";
import { COMPLIANCE_NONE_MARKER, sha256Canonical } from "./receipts/receipt-builder.js";
import { computeFlowDigest } from "./graph/flow-revision.js";
import {
  assertInformationFlow,
  createIfcLoadGate,
  ifcEnforcementMode,
  IFC_LOAD_FAILURE_PREFIX,
  type IfcLoadGateContext,
} from "./compliance/ifc/load-gate.js";
import type { IfcToolInfo } from "./compliance/ifc/analyze.js";
import { buildObservability } from "./bootstrap/observability.js";
import { buildCache } from "./bootstrap/cache.js";
import { buildMcp } from "./bootstrap/mcp.js";
import { buildGuardrails } from "./bootstrap/guardrails.js";
import { buildEngine } from "./bootstrap/engine.js";
import { buildAssistants } from "./bootstrap/assistants.js";
import { registerAssistantRunDispatcher } from "./bootstrap/assistant-run-dispatch.js";
import { createContentLoggingResolver } from "./types/content-logging.js";
import { buildRedTeam } from "./bootstrap/red-team.js";
import { createHttpMiddleware } from "./bootstrap/http-middleware.js";
import { registerInferenceRoutes } from "./bootstrap/routes-inference.js";
import { registerManagementRoutes } from "./bootstrap/routes-management.js";
import {
  buildOpenApiSpec,
  buildOpenApiYaml,
  resolveOpenApiServerUrl,
} from "./openapi.js";
import { ensureBunGlobals } from "./bun-globals.js";
import { createLlmProvider } from "./graph/llm-factory.js";
import { setDefaultCharsPerToken } from "./graph/context-window.js";
import { loadModelCatalog, setModelCatalog } from "./config/model-catalog.js";
import { ExecutionAdmissionService } from "./graph/execution-admission.js";
import { closeEndpointLoadShared } from "./graph/endpoint-load.js";
import { adaptiveRoutingRefusal } from "./graph/adaptive-governance.js";
import { adaptiveRouter } from "./graph/adaptive-router.js";
import { startApprovalBacklogWatcher } from "./alerting/approval-backlog-watcher.js";
import { alertControlNotSatisfied } from "./alerting/control-status-alert.js";
import {
  buildPostureReport,
  formatPostureStartupLine,
  postureCriticalFailures,
  postureMinScoreViolation,
} from "./compliance/posture.js";
import { startPostureMonitor } from "./compliance/posture-monitor.js";
import {
  ControlStatusTracker,
  observeControlStatuses,
} from "./compliance/control-status.js";
import { buildOscalSources } from "./compliance/oscal/export-context.js";
import { createPeerPostureChecker } from "./observability/peer-posture.js";
import { createPeerVersionsChecker } from "./observability/peer-versions.js";
import { SERVICE_CONTRACTS, SERVICE_VERSION } from "./service-info.js";
import { AdaptivePersistence, PostgresAdaptiveStateStore } from "./graph/adaptive-store.js";

if (import.meta.main) {
  // 0. Bun globals (SQL / RedisClient on globalThis).
  ensureBunGlobals();

  // 1. Config
  const config = loadConfig();
  // Seed the coarse token estimator with the configured chars-per-token ratio
  // (per-model `charsPerToken` still overrides this default per node).
  setDefaultCharsPerToken(config.charsPerToken ?? 4);

  // 1b. Egress_Guard (Req 7.1, 7.2): every outbound HTTP call goes through
  // this guard. Private/loopback targets need an explicit host exception in
  // EGRESS_ALLOW_PRIVATE_HOSTS; loopback exceptions only apply in development.
  // TSA hosts (ADR 0068): the hosts named in TSA_URLS are added to the
  // allowlist at composition time, so enabling timestamping never requires a
  // duplicate EGRESS_ALLOWED_HOSTS entry. Unset TSA_URLS changes nothing.
  const tsaHosts = (config.tsaUrls ?? [])
    .map((u) => {
      try {
        return new URL(u).hostname;
      } catch {
        return "";
      }
    })
    .filter((h) => h.length > 0);
  initRuntimeEgress({
    allowedPrivateHosts: config.egressAllowPrivateHosts ?? [],
    allowedHosts: [...(config.egressAllowedHosts ?? []), ...tsaHosts],
    maxResponseBytes: config.egressMaxResponseBytes,
    timeoutMs: config.egressTimeoutMs,
    allowLoopback: (config.appEnv ?? "development") !== "production",
    // Client mTLS toward Gate/Search & co (ADR 0070). Unset keeps
    // the platform default trust store with no client certificate.
    clientTls: config.clientTls ?? null,
  });
  // Timestamping misconfiguration is visible but never fatal (ADR 0068): anchors
  // simply stay unstamped when a TSA URL cannot pass the guard.
  for (const violation of findTsaEgressViolations(config.tsaUrls ?? [])) {
    console.warn(`[egress] TSA URL will be blocked by the egress guard: ${violation}`);
  }

  // 2. Logger + tracer
  const logger = createLogger(config.logLevel);
  logger.info("Starting aiperator backend", {
    port: config.port,
    env: config.appEnv ?? "development",
    ...(config.profile !== undefined ? { profile: config.profile } : {}),
  });
  const tracer = createTracer(config, logger);
  if (tracer.enabled) {
    logger.info("Distributed tracing enabled", {
      exporter: config.otelExporterOtlpEndpoint ?? "debug-log",
      service: config.otelServiceName ?? "aiperator",
    });
  }

  // 2b. Model catalog (T14.7): operator-supplied prices, context windows and
  // capabilities (MODEL_CATALOG_FILE). Loaded once; a broken path or invalid
  // JSON fails startup loudly. Unset = empty registry, behaviour unchanged.
  if (config.modelCatalogFile !== undefined) {
    setModelCatalog(loadModelCatalog(config.modelCatalogFile, logger));
  }

  // 3. Production-readiness gate
  const readiness = checkProductionReadiness(config);
  for (const w of readiness.warnings) logger.warn(`Readiness warning: ${w}`);
  if (readiness.fatal.length > 0) {
    for (const f of readiness.fatal) logger.error(`Readiness failure: ${f}`);
    logger.error(
      "Refusing to start in production with insecure configuration. " +
        "Fix the issues above or set ATF_PROFILE=development (or APP_ENV=development).",
    );
    process.exit(1);
  }

  // 4. Persistence
  const persistence = await buildPersistence(config, logger);
  const {
    database,
    storeFactory,
    executionStore,
    tenantStore,
    usageMeter,
    providerKeyStore,
    byokResolver,
    idempotencyStore,
    jobStore,
    flowStore,
    analysisArtifactStore,
    piiVault,
    piiVaultStore,
    piiDetectorFactory,
    rlsVerified,
    tenantCount,
  } = persistence;

  // 4b. Cluster-state readiness gate (Req 2.2, 2.3, 3.1)
  // Runs after persistence so we know the actual store backing.
  const clusterReadiness = checkProductionReadiness(config, {
    storeBacking: storeFactory.backing(),
    rlsVerified,
    ...(tenantCount !== undefined ? { tenantCount } : {}),
  });
  for (const w of clusterReadiness.warnings)
    logger.warn(`Readiness warning: ${w}`);
  if (clusterReadiness.fatal.length > 0) {
    for (const f of clusterReadiness.fatal)
      logger.error(`Readiness failure: ${f}`);
    logger.error(
      "Refusing to start in production with insecure cluster/RLS configuration. " +
        "Fix the issues above or set ATF_PROFILE=development (or APP_ENV=development).",
    );
    process.exit(1);
  }

  // 5. Cache (embedder must be ready before guardrails + engine)
  // Metrics are created up front (before the cache) because the memory
  // extractor built there reports its fail-open degradations through them
  // (Req 7.8); buildObservability below receives this same instance.
  const metrics = createMetrics(config.metricsEnabled ?? true);
  // Flow files that fail to load are a gauge, not just a line on stderr.
  metrics.setFlowLoadFailureProbe?.(() => getFlowLoadFailures().length);
  const cacheResult = await buildCache(
    config,
    logger,
    database,
    storeFactory,
    metrics,
  );
  const {
    stopSemanticCachePurge,
    embedder,
    semanticCache,
    responseCache,
    vectorStore,
    memoryStore,
    memoryExtractor,
    reranker,
  } = cacheResult;
  const ragEmbedder = vectorStore !== undefined ? embedder : undefined;

  // 6. Observability (retention needs memoryStore reference — passed later via
  //    buildObservability; we pass it now because retention targets are wired at
  //    construction time, not lazily).
  const obs = buildObservability(config, logger, database, {
    executionStore,
    memoryStore,
    piiVaultStore,
    semanticCache,
    metrics,
  });
  const {
    budgetService,
    spendRecorder,
    tokenLimitService,
    tokenLimitEnforcer,
    rateLimitEnforcer,
    providerBudgetFilter,
    tokenLimitStore,
    usageAnalytics,
    auditLog,
    retentionService,
    auditAnchor,
    auditForwarder,
    evidenceKey,
    tsaStamper,
  } = obs;

  // 7. Node-type handler plugins (before flow parsing so plugin types are known)
  if (config.pluginsDir !== undefined) {
    logger.warn(
      config.pluginsSandbox === true
        ? "Loading node-type handler plugins in SANDBOX mode (isolated Bun Workers, no env/secrets access). Ensure PLUGINS_DIR is trusted."
        : "Loading node-type handler plugins — plugin code runs in-process with full privileges. Ensure PLUGINS_DIR is trusted. Set PLUGINS_SANDBOX=true for isolation.",
      { dir: config.pluginsDir },
    );
    const pluginResult = await loadHandlerPlugins(
      defaultNodeHandlerRegistry,
      config.pluginsDir,
      logger,
      {
        allowlist: config.pluginsAllowlist,
        manifestPath:
          config.pluginsManifestPath ??
          (config.pluginsDir
            ? `${config.pluginsDir}/plugins.manifest.json`
            : undefined),
        appEnv: config.appEnv,
        logger,
        sandbox: config.pluginsSandbox,
        sandboxTimeoutMs: config.pluginsSandboxTimeoutMs,
      },
    );
    logger.info("Node-type plugin load complete", {
      loaded: pluginResult.loaded,
      failedCount: pluginResult.failed.length,
    });
  }

  // 7b. Flow dispatcher / authorizer / canary / guardrail policy
  const flowDispatcher = createFlowDispatcher(config.flowsDir, logger);
  const flowAuthorizer = createFlowAuthorizer(config.flowsDir, logger);
  if (flowAuthorizer.hasPolicy())
    logger.info("Flow access policy loaded (access.json)");
  const canaryManager = createCanaryManager(
    config.flowsDir,
    logger,
    auditLog,
    config.autopilotStateDir,
  );
  if (canaryManager.enabled) {
    logger.info("Canary rollout policy loaded (canary.json)", {
      deployments: canaryManager.status().length,
    });
  }
  const guardrailPolicy = createGuardrailPolicy(config.flowsDir, logger);
  if (guardrailPolicy.hasPolicy())
    logger.info("Guardrail policy loaded (guardrails.json)");

  // ── Declarative cost/quality SLO registry ─────────────────────────────────
  // Loads per-flow SLO targets from flows/slo.json|yaml (hot-reloaded) and
  // records quality/cost observations from the chat metering path. Attainment
  // is exposed at GET /monitoring/slo.
  const sloRegistry = createSloRegistry(
    Date.now,
    logger,
    config.sloAlertWebhookUrl !== undefined
      ? { webhookUrl: config.sloAlertWebhookUrl }
      : {},
  );
  const loadSloTargets = (): void => {
    const path = resolveConfigFile(config.flowsDir, "slo");
    if (path === null) {
      sloRegistry.setTargets([]);
      return;
    }
    try {
      sloRegistry.setTargets(parseSloTargets(parseFlowFile(path)));
    } catch {
      sloRegistry.setTargets([]);
    }
  };
  loadSloTargets();
  if (sloRegistry.enabled) {
    logger.info("Cost/quality SLO registry loaded (slo.json)", {
      flows: sloRegistry.report().map((r) => r.flow),
    });
  }

  // Wire the per-flow PII detector resolver (ADR-0015). The vault is built in
  // persistence (before the guardrail policy exists), so the resolver — which
  // reads the policy's per-flow `detectors` field — is injected here via a
  // setter, once both the detector factory and the guardrail policy are ready.
  if (piiVault !== undefined && piiDetectorFactory !== undefined) {
    const detectorResolver = new FlowPiiDetectorResolver({
      factory: piiDetectorFactory,
      ...(config.piiDetectors !== undefined
        ? { globalNames: config.piiDetectors }
        : {}),
      flowLookup: (flowId: string) =>
        guardrailPolicy.resolve(flowId)?.detectors,
      flowTypesLookup: (flowId: string) =>
        guardrailPolicy.resolve(flowId)?.piiTypes,
      generation: () => guardrailPolicy.generation(),
    });
    piiVault.setDetectorResolver(detectorResolver);
    piiVault.setMetrics(metrics);
    logger.info(
      "PII detector resolver wired (per-flow detector selection active)",
      {
        globalDetectors: config.piiDetectors ?? ["regex (legacy sync)"],
      },
    );
  }

  // PII vault at the tool boundary (ADR 0036): tools listed in
  // PII_VAULT_DETOKENIZE_TOOLS get the real values back in their arguments
  // right before the call. Empty list (the default) registers nothing, and
  // tools keep receiving placeholders.
  const piiToolPatterns = config.piiVaultDetokenizeTools ?? [];
  // PII_VAULT_SCOPE=messages+context (ADR 0036, step 4): tool results and
  // retrieved chunks are tokenized before they enter the model context.
  setPiiContextScope(
    piiVault !== undefined && config.piiVaultScope === "messages+context"
      ? createPiiContextScope(piiVault)
      : undefined,
  );
  // Nodes explain the placeholders to the model and fill prompts from a context
  // without the caller's name and address.
  setPiiPromptScope(piiVault);
  if (piiVault === undefined && config.piiVaultScope === "messages+context") {
    logger.warn(
      "PII_VAULT_SCOPE=messages+context is set but PII_VAULT_ENABLED is not — no effect",
    );
  } else if (piiVault !== undefined && config.piiVaultScope === "messages+context") {
    logger.info("PII vault scope: messages, tool results and retrieved content");
  }
  if (piiVault !== undefined) {
    const boundary = createPiiToolBoundary(piiVault, piiToolPatterns, metrics);
    setPiiToolBoundary(boundary);
    if (boundary !== undefined) {
      logger.warn(
        "PII vault: listed tools receive real values in their arguments " +
          "(PII_VAULT_DETOKENIZE_TOOLS) — every listed tool and its backend " +
          "are inside the personal-data boundary",
        { tools: piiToolPatterns },
      );
    }
  } else if (piiToolPatterns.length > 0) {
    logger.warn(
      "PII_VAULT_DETOKENIZE_TOOLS is set but PII_VAULT_ENABLED is not — the list has no effect",
    );
  }

  // ADR 0051: with TOOL_AUTHZ_ENGINE=cedar the module must load and pass its
  // self-test now; a runtime that cannot decide tool calls does not start.
  if (config.toolAuthzEngine === "cedar") loadCedar();
  const toolAuthzLoader = createToolAuthzLoader(config.flowsDir, logger, {
    failClosed: config.toolAuthzFailClosed === true,
    engine: config.toolAuthzEngine ?? "native",
    required: config.appEnv === "production",
    // Req 7.7: a failed policy reload increments aiperator_policy_stale_total
    // and flips the loader's policyStale flag (surfaced in /health/ready).
    metrics,
  });

  // 7c. Flow parser + hot-reload wiring
  let abManager: AbManager | undefined;
  // Lazy reference so the flow-parser watcher can call syncTools() on the
  // MCP server that's constructed after the parser starts.
  let flowMcpServerRef:
    | import("./mcp/flow-mcp-server.js").FlowMcpServer
    | undefined;
  // Lazy reference for the compliance policy loader (constructed after parser start).
  let compliancePolicyLoaderRef:
    | import("./compliance/policy-loader.js").CompliancePolicyLoader
    | undefined;
  // Lazy reference for the shadow mode service (constructed after engine is ready).
  let shadowModeServiceRef:
    | import("./graph/shadow-mode.js").ShadowModeService
    | undefined;
  // Lazy reference for the trigger scheduler (constructed after engine is ready).
  let triggerSchedulerRef:
    | import("./graph/trigger-scheduler.js").TriggerScheduler
    | undefined;

  // IFC load gate (WS23-T12, ADR 0077 §8): the facts the gate reads are not
  // built yet when the parser starts — the tool inventory arrives with MCP
  // (step 8), the approval gate with the guardrails (step 9), the policy with
  // the routes (step 11). Until the inventory exists the gate stays unarmed
  // and flows load unchecked; the deferred pass after the routes wiring
  // re-runs the load pipeline once every fact is in place.
  let ifcToolInventory: IfcToolInfo[] | undefined;
  let ifcApprovalGateActive = false;

  /**
   * Snapshot of the live IFC facts (policy, tool inventory, approval gate,
   * PII vault, provider configuration). Shared by the load gate and
   * `GET /admin/flows/:id/ifc-proof` (WS23-T14) so the served proof and the
   * load-time verdict are computed from identical facts. `undefined` while
   * the tool inventory has not loaded yet.
   */
  const ifcLiveFacts = (): IfcLoadGateContext | undefined =>
    ifcToolInventory === undefined
      ? undefined
      : {
          ...(compliancePolicyLoaderRef?.policy !== undefined
            ? { policy: compliancePolicyLoaderRef.policy }
            : {}),
          tools: ifcToolInventory,
          approvalGateActive: ifcApprovalGateActive,
          globalApprovalPatterns: config.approvalRequireTools ?? [],
          piiVault: {
            enabled: config.piiVaultEnabled === true,
            detokenizeTools: config.piiVaultDetokenizeTools ?? [],
            scope: config.piiVaultScope ?? "messages",
            failMode: config.piiDetectorFailMode ?? "open",
          },
          localProviders: new Set(config.localProviders ?? ["ollama"]),
          ...(config.providerRegions !== undefined
            ? { providerRegions: config.providerRegions }
            : {}),
          deploymentModels: {
            ...(config.defaultLlm !== undefined
              ? { defaultLlm: config.defaultLlm }
              : {}),
            fallbackLlms: [
              ...(config.fallbackLlm !== undefined ? [config.fallbackLlm] : []),
              ...(config.fallbackChain ?? []),
            ],
          },
        };
  const ifcGate = () => {
    const facts = ifcLiveFacts();
    return facts === undefined ? undefined : createIfcLoadGate(facts);
  };

  let dbFlowSource: ReturnType<typeof createDbFlowSource> | undefined;
  let canaryCandidates: CanaryCandidates | undefined;
  const flowParserService = createFlowParserService(config.flowsDir, {
    ...(config.autopilotStateDir !== undefined
      ? { autopilotStateDir: config.autopilotStateDir }
      : {}),
    onDispatchChange: () => flowDispatcher.reload(),
    onAccessChange: () => flowAuthorizer.reload(),
    onCanaryChange: () => {
      canaryManager.reload();
      void canaryCandidates?.refresh();
    },
    onGuardrailsChange: () => guardrailPolicy.reload(),
    onExperimentsChange: () => {
      void abManager?.reload();
    },
    onToolAuthzChange: () => {
      toolAuthzLoader.reload();
      graphEngine.setToolAuthzEngine?.(toolAuthzLoader.engine);
    },
    onFlowChange: () => {
      flowMcpServerRef?.syncTools();
      // Re-scan for schedule triggers so new/changed/removed scheduled flows
      // take effect without a restart.
      triggerSchedulerRef?.sync();
      // Reload SLO targets (slo.json) on any flow-dir change.
      loadSloTargets();
    },
    onComplianceChange: () => {
      compliancePolicyLoaderRef?.reload();
      graphEngine.setCompliancePolicy?.(compliancePolicyLoaderRef?.policy);
      // The IFC enforcement mode lives in the policy — a reload re-checks
      // every flow file against the new mode (WS23-T12).
      void flowParserService.reloadFlows();
      void dbFlowSource?.refresh();
    },
    onShadowChange: () => {
      shadowModeServiceRef?.reload(loadShadowConfig(config.flowsDir));
    },
    ifcGate,
  });
  await flowParserService.start();
  const fileRegistry = flowParserService.getRegistry();

  // 7d. Online flow store + composite registry
  let flowRegistry = fileRegistry;
  if (config.flowEditorEnabled === true && flowStore !== undefined) {
    const flowStoreForAb = flowStore;
    dbFlowSource = createDbFlowSource(
      flowStoreForAb,
      logger,
      config.flowsDir,
      ifcGate,
    );
    await dbFlowSource.refresh();
    dbFlowSource.startPolling(10_000);
    flowRegistry = createCompositeRegistry(fileRegistry, dbFlowSource);
    // A DB-published flow overrides a same-id file flow — a git push to that
    // file has no runtime effect. Name the shadowed flows at startup so the
    // override is visible in the logs, not just in the Studio (ADR 0034).
    const shadowedFlowIds = findShadowedFlowIds(fileRegistry, dbFlowSource);
    if (shadowedFlowIds.length > 0) {
      logger.warn(
        "Online (DB) flows override same-id file flows — git changes to these files have no runtime effect until the online flow is deleted",
        { flows: shadowedFlowIds, count: shadowedFlowIds.length },
      );
    }

    const resolveStoredVersion = async (flow: string, version: number) => {
      const versions = await flowStoreForAb.listVersions(flow);
      const def = versions.find((v) => v.version === version)?.definition;
      return def !== undefined
        ? materializeStoredFlow(def, config.flowsDir, logger)
        : undefined;
    };
    const activeAbManager = createAbManager(config.flowsDir, resolveStoredVersion, logger);
    abManager = activeAbManager;
    const activeCandidates = createCanaryCandidates(
      config.flowsDir,
      resolveStoredVersion,
      logger,
      config.autopilotStateDir,
    );
    canaryCandidates = activeCandidates;
    await Promise.all([activeAbManager.reload(), activeCandidates.refresh()]);
    // Always wrapped: experiments and canaries can appear while the runtime is
    // up, and their versions must be runnable then.
    flowRegistry = createVersionedRegistry(
      flowRegistry,
      (id) => activeAbManager.resolveVersioned(id) ?? activeCandidates.get(id),
    );
    if (activeAbManager.enabled) {
      logger.info("A/B experiments enabled", {
        experiments: activeAbManager.status().length,
      });
    }
  }
  // Outermost layer: throwaway definitions registered by the Studio's
  // "Run & Trace" so it executes the canvas, not the live version.
  const studioTests = createStudioTestRegistry(flowRegistry);
  flowRegistry = studioTests;
  // Trust-proxy mode (ADR 0038): model names from PROXY_MODELS resolve to
  // built-in pass-through flows. Real flows always win.
  if ((config.proxyModels ?? []).length > 0) {
    flowRegistry = createProxyRegistry(flowRegistry, config.proxyModels ?? []);
    logger.info("Trust-proxy model mapping active (PROXY_MODELS)", {
      entries: (config.proxyModels ?? []).map(
        (e) => `${e.match} → ${e.provider}/${e.model}`,
      ),
    });
  }

  canaryManager.setCandidateCheck((id) => flowRegistry.get(id) !== undefined);

  // 8. MCP
  const { mcpWrapper, knownToolIds, toolGroupSummarizer, toolInventory } =
    await buildMcp(config, logger, {
      compliancePolicy: () => compliancePolicyLoaderRef?.policy,
    });
  // The IFC gate analyses against the inventory MCP actually loaded — the
  // same list the runtime can call, not the list a flow file names.
  ifcToolInventory = toolInventory;

  // 8b. Approver-rule production scan (ADR 0060 point 8).
  // Needs the loaded flows and the discovered tool inventory, so it runs
  // here — after the parser and MCP — rather than in the config-only gate.
  // A finding marked fatal (load error: `{min:n}` without a gate or shared
  // store in production, unsatisfiable scope; or the tainted-write finding
  // under APPROVAL_ENFORCEMENT_LEVEL=strict) aborts the start like any other
  // readiness failure.
  // Latest approver-rule scan result, exposed to the posture report.
  // Undefined until the startup scan below has run.
  let approverRuleScan:
    { fatalCount: number; warningCount: number; details: readonly string[] }
    | undefined;
  {
    const authzDescription = toolAuthzLoader.engine.active
      ? toolAuthzLoader.engine.describe()
      : undefined;
    const findings = scanApprovalRules(
      buildApprovalRuleScanInput({
        config,
        flows: flowRegistry.list(),
        toolAuthzRules: (authzDescription?.rules ?? [])
          .filter((r) => r.approval !== undefined)
          .map((r) => ({
            ruleId: r.id,
            tool: r.tool,
            approval: r.approval,
          })),
        toolInventory,
      }),
    );
    const ruleReadiness = checkApprovalRuleFindings(findings);
    // the posture report surfaces the same findings the gate above
    // judges, so an auditor sees them on GET /monitoring/posture too.
    approverRuleScan = {
      fatalCount: ruleReadiness.fatal.length,
      warningCount: ruleReadiness.warnings.length,
      details: [...ruleReadiness.fatal, ...ruleReadiness.warnings].slice(0, 5),
    };
    for (const w of ruleReadiness.warnings)
      logger.warn(`Readiness warning: ${w}`);
    if (ruleReadiness.fatal.length > 0) {
      for (const f of ruleReadiness.fatal)
        logger.error(`Readiness failure: ${f}`);
      logger.error(
        "Refusing to start: the approver rules of the loaded flows cannot be " +
          "enforced in this deployment (see the failures above).",
      );
      process.exit(1);
    }
  }

  // The ADR 0060 effective approver-rule identity (ADR 0069): the
  // canonical view the AI-BOM `approver-rules` component digests, built from
  // the same state the production scan above judges. Rebuilt per call so a
  // flow reload or tool-authz hot-reload changes the digest immediately; the
  // identity depends on the declared configuration only (empty inventory),
  // so MCP reconnections never move it.
  const getApproverRuleIdentity = (): unknown =>
    approverRuleIdentityView(
      buildApprovalRuleScanInput({
        config,
        flows: flowRegistry.list(),
        toolAuthzRules: toolAuthzLoader.engine.active
          ? toolAuthzLoader.engine
              .describe()
              .rules.filter((r) => r.approval !== undefined)
              .map((r) => ({
                ruleId: r.id,
                tool: r.tool,
                approval: r.approval,
              }))
          : [],
        toolInventory,
      }),
    );

  // 9. JWT + operator auth
  const {
    jwtVerifier,
    operatorAuth,
    metricsOperatorAuth,
    metricsAuthRequiredFlag,
  } = buildOperatorAuthentication(config, logger);

  // 10. Guardrails
  if (
    config.durableRunsEnabled === true &&
    (database === undefined || jobStore === undefined || config.jobRecoveryEnabled !== true)
  ) {
    throw new Error(
      "DURABLE_RUNS_ENABLED needs DATABASE_URL, JOBS_ENABLED=true and JOB_RECOVERY_ENABLED=true",
    );
  }
  const durableStore =
    config.durableRunsEnabled === true && database !== undefined
      ? new PostgresDurableRunStore(database)
      : undefined;
  const guardrails = await buildGuardrails(
    config,
    logger,
    guardrailPolicy,
    embedder,
    durableStore,
  );
  const {
    inputGuardrail,
    inputGuardrailClassify,
    outputGuardrail,
    toolEgressGuardrail,
    toolOutputValidator,
    externalGuardrails,
    flowGuardrailResolver,
    approvalGate,
    groundednessGate,
  } = guardrails;
  // A proof that releases classes through approval rules is only sound while
  // the gate actually pauses those calls (WS23-T12 precondition check).
  ifcApprovalGateActive = approvalGate !== undefined;

  // 11. Monitoring service
  const pubsub =
    config.redisUrl !== undefined
      ? await createRedisPubSub(config.redisUrl, logger)
      : undefined;
  if (pubsub !== undefined)
    logger.info("Distributed monitoring enabled via Redis");
  const monitoringService = createMonitoringService(
    config,
    pubsub,
    logger,
    executionStore,
  );

  // 11b. Per-user assistants.
  //
  // Built BEFORE the engine because the engine's handler factories need the runtime
  // to hand to the assistant nodes. The learning-pass runner is bound afterwards
  // (see `assistantLearningRunner` below): it needs the engine, so passing it here
  // would be a construction cycle. Until it is bound, turns are still recorded and
  // canaries still settle — only capture waits.
  let assistantLearningRunner:
    | ((
        candidate: import("./assistants/experience-review.js").ReviewCandidate,
      ) => Promise<void>)
    | undefined;
  const assistantsResult = await buildAssistants({
    config,
    logger,
    ...(database !== undefined ? { db: database } : {}),
    ...(approvalGate !== undefined ? { approvals: approvalGate } : {}),
    runLearningPass: async (candidate) => {
      // Late-bound indirection: the scheduler is constructed inside
      // buildAssistants, but the pass it runs needs the engine that is built next.
      if (assistantLearningRunner === undefined) return;
      await assistantLearningRunner(candidate);
    },
  });

  // 12. Graph engine + replay + optimizer
  const _engineResult = await buildEngine(
    config,
    logger,
    database,
    flowRegistry,
    durableStore !== undefined ? journaledTools(mcpWrapper) : mcpWrapper,
    knownToolIds,
    toolGroupSummarizer,
    metrics,
    spendRecorder,
    tracer,
    {
      semanticCache,
      responseCache,
      vectorStore,
      memoryStore,
      ...(assistantsResult !== undefined
        ? { assistants: assistantsResult.runtime }
        : {}),
      ...(assistantsResult?.reviewScheduler !== undefined
        ? { assistantReviewScheduler: assistantsResult.reviewScheduler }
        : {}),
      ragEmbedder,
      reranker,
      outputGuardrail,
      scriptDriftFor: (flowId) => guardrailPolicy.resolve(flowId)?.scriptDrift,
      toolEgressGuardrail,
      approvalGate,
      groundednessGate,
      flowStore,
      storeFactory,
      toolOutputValidator,
      ...(externalGuardrails !== undefined ? { externalGuardrails } : {}),
      // T14.6: over-budget providers are skipped in model pools while other
      // members stay available (sync predicate over an async-refreshed cache).
      isProviderWithinBudget: (provider: string) =>
        providerBudgetFilter.isWithinBudget(provider),
      informationFlowOf: (flow) => {
        const facts = ifcLiveFacts();
        return facts === undefined ? undefined : assertInformationFlow(facts, flow);
      },
    },
  );
  const {
    graphEngine: rawGraphEngine,
    modelQuality,
    mediaStore,
    debugTraceStore,
    replayStore,
    feedbackStore,
    replayService,
    replayExecutor,
    flowOptimizer,
    traceAnalyzer,
    canaryJudge,
    providerKeyPool,
  } = _engineResult;

  // Close the learning loop. Bound here rather than inside buildAssistants because
  // the pass needs a model and the replay store, both of which come from the engine
  // built above — passing it in earlier would be a construction cycle. The scheduler
  // holds an indirection that becomes live at this assignment.
  if (assistantsResult !== undefined && replayStore !== undefined) {
    const { createLearningPassRunner } =
      await import("./assistants/learning-pass.js");
    // The deployment's memory-extraction model when configured, else its default:
    // the pass is a short judgement over a bounded transcript, so it belongs on the
    // same model that already serves the deployment's side tasks rather than on a
    // setting of its own.
    const reviewModelConfig = config.memoryExtractionModel ?? config.defaultLlm;
    if (reviewModelConfig === undefined) {
      // No model at all on this deployment. Learning cannot run, and saying so is
      // better than an assistant that silently never improves.
      logger.warn(
        "Assistant learning is enabled but no default LLM is configured, so no procedures can be captured.",
      );
    } else {
      assistantLearningRunner = createLearningPassRunner({
        runtime: assistantsResult.runtime,
        model: createLlmProvider(reviewModelConfig, config),
        loadTranscript: async (candidate) => {
          const snapshot = await replayStore.get(candidate.executionId);
          if (snapshot === undefined) return [];
          // The snapshot holds the request messages and the final answer. Appending the
          // answer reconstructs the full turn, which is what the pass must judge — the
          // request alone shows the goal but not how it was reached.
          return [
            ...snapshot.messages.map((message) => ({
              role: message.role,
              content: message.content,
            })),
            ...(snapshot.responseText.length > 0
              ? [{ role: "assistant", content: snapshot.responseText }]
              : []),
          ];
        },
        logger,
      });
      logger.info("Assistant learning pass wired to the replay store");
    }
  } else if (assistantsResult?.reviewScheduler !== undefined) {
    // Learning is on but there is nothing to learn FROM. Said plainly, because the
    // symptom otherwise is an assistant that never improves and no indication why.
    logger.warn(
      "Assistant learning is enabled but replay is not (REPLAY_ENABLED). " +
        "Turns are recorded and canaries settle, but no procedures can be captured — " +
        "the pass has no transcript to review.",
    );
  }

  // Auto session naming: same side-model choice as the learning pass (a short
  // generation over a bounded turn), same late binding (the provider factory
  // lives with the engine). Only meaningful with durable (Postgres) sessions.
  if (assistantsResult !== undefined && assistantsResult.runtime.stores.sessionStore !== undefined) {
    const namingModelConfig = config.memoryExtractionModel ?? config.defaultLlm;
    if (namingModelConfig !== undefined) {
      const { createSessionMetadataGenerator } = await import(
        "./assistants/session-metadata.js"
      );
      assistantsResult.runtime.setSessionMetadata(
        createSessionMetadataGenerator({
          sessionStore: assistantsResult.runtime.stores.sessionStore,
          model: createLlmProvider(namingModelConfig, config),
          indexDocument: (params) => assistantsResult.runtime.indexSessionDocument(params),
          logger,
        }),
      );
    } else {
      logger.warn(
        "Assistant sessions are durable but no default LLM is configured, " +
          "so sessions will not be titled or tagged automatically.",
      );
    }
  }

  // Wire the tracer into the engine — pass it to buildEngine via config (it reads
  // TRACING_ENABLED from config already; the tracer is passed at construction).
  // Note: setTracer() does not exist on GraphEngineService; the tracer is wired
  // inside buildEngine which now accepts it explicitly.

  // Reversible PII tokenization vault (Killer Feature): transparently
  // tokenizes inbound message text and detokenizes outbound chunks around
  // EVERY call path (chat, triggers, replay, MCP) by decorating the engine
  // once here — see src/graph/pii-vault-engine.ts.
  // Multimodal (image/file) PII handling (ADR-0016): image/file attachments
  // cannot be reversibly tokenized like text, so the vault applies a one-way
  // control — "block" (strip attachments before they reach the provider) or
  // "redact" (swap in a redacted copy via a configured image redactor). Off by
  // default, fully backward compatible.
  const piiMultimodalMode = config.piiVaultMultimodalMode ?? "off";
  let piiMultimodalOptions:
    | import("./graph/pii-image-scanner.js").MultimodalOptions
    | undefined;
  if (piiVault !== undefined && piiMultimodalMode !== "off") {
    const { createRemoteImageRedactor, createLlmImageDescriber } =
      await import("./graph/pii-image-scanner.js");
    const imageRedactor =
      config.piiImageRemoteEndpoint !== undefined
        ? createRemoteImageRedactor({
            endpoint: config.piiImageRemoteEndpoint,
            ...(config.piiImageRemoteApiKey !== undefined
              ? { apiKey: config.piiImageRemoteApiKey }
              : {}),
            ...(config.piiImageRemoteTimeoutMs !== undefined
              ? { timeoutMs: config.piiImageRemoteTimeoutMs }
              : {}),
            logger,
          })
        : undefined;
    // `describe` mode: build a vision-model describer. The description text is
    // then tokenized like normal content, so the downstream provider never sees
    // the raw image. The describer model SHOULD be local/on-prem (it sees the
    // raw pixels) — logged as a reminder when it isn't obviously local.
    const piiImageDescribeModel = config.piiImageDescribeModel;
    const imageDescriber =
      piiMultimodalMode === "describe" && piiImageDescribeModel !== undefined
        ? (() => {
            try {
              const model = createLlmProvider(piiImageDescribeModel, config);
              return createLlmImageDescriber(model, {
                logger,
                ...(config.piiImageDescribePrompt !== undefined
                  ? { prompt: config.piiImageDescribePrompt }
                  : {}),
              });
            } catch (err) {
              logger.warn(
                "Failed to build PII_IMAGE_DESCRIBE_MODEL — describe mode will STRIP attachments instead",
                { error: err instanceof Error ? err.message : String(err) },
              );
              return undefined;
            }
          })()
        : undefined;
    piiMultimodalOptions = {
      mode: piiMultimodalMode,
      failMode: config.piiVaultMultimodalFailMode ?? "open",
      logger,
      ...(imageRedactor !== undefined ? { redactor: imageRedactor } : {}),
      ...(imageDescriber !== undefined ? { describer: imageDescriber } : {}),
    };
    if (piiMultimodalMode === "redact" && imageRedactor === undefined) {
      logger.warn(
        "PII_VAULT_MULTIMODAL_MODE=redact but no PII_IMAGE_REMOTE_ENDPOINT configured — image/file attachments will be STRIPPED (blocked) instead of redacted.",
      );
    } else if (
      piiMultimodalMode === "describe" &&
      imageDescriber === undefined
    ) {
      logger.warn(
        "PII_VAULT_MULTIMODAL_MODE=describe but no PII_IMAGE_DESCRIBE_MODEL configured — image/file attachments will be STRIPPED (blocked) instead of described.",
      );
    } else {
      if (
        piiMultimodalMode === "describe" &&
        !isLocalInferenceProvider(config.piiImageDescribeModel?.provider)
      ) {
        logger.warn(
          "PII vault describe mode uses a non-local describer provider — the describer model SEES the raw image; prefer a local/on-prem vision model (e.g. Ollama) so PII never leaves your infrastructure.",
          { provider: config.piiImageDescribeModel?.provider },
        );
      }
      logger.info("PII vault multimodal handling active", {
        mode: piiMultimodalMode,
        redactor: imageRedactor !== undefined ? "remote" : "none",
        describer: imageDescriber !== undefined ? "llm" : "none",
        failMode: config.piiVaultMultimodalFailMode ?? "open",
      });
    }
  }

  // Decision_Receipts (Req 15): the receipt decorator wraps the RAW engine
  // (INSIDE the PII vault), so it reads the sealed Debug_Trace while the
  // vault's per-execution action summary is still readable and the trace
  // content already carries vault placeholders instead of raw PII.
  if (
    config.decisionReceiptsEnabled === true &&
    config.receiptSigningKey === undefined
  ) {
    throw new Error(
      "DECISION_RECEIPTS_ENABLED=true requires RECEIPT_SIGNING_KEY (Ed25519 PEM or base64 32-byte seed)",
    );
  }
  const receiptStore = new InMemoryReceiptStore();
  const receiptSaltStore =
    database !== undefined
      ? new PostgresReceiptSaltStore(database)
      : new InMemoryReceiptSaltStore();
  // RFC-6962 transparency log (Req 15.3): the in-memory tree answers
  // inclusion proofs; with a database the Postgres sink mirrors every append
  // and sealed tree head into the append-only `receipt_log` tables.
  const receiptSigningKey =
    config.decisionReceiptsEnabled === true &&
    config.receiptSigningKey !== undefined
      ? await parseReceiptSigningKey(config.receiptSigningKey)
      : undefined;
  const receiptPqKey =
    receiptSigningKey !== undefined && config.receiptPqSigningKey !== undefined
      ? await parsePqSigningKey(config.receiptPqSigningKey)
      : undefined;
  // With a database the log is shared between replicas (ADR 0039): leaf
  // order comes from `receipt_log`, appended under an advisory lock, so every
  // replica proves against the same tree. Without one it stays per process.
  let transparencyLog: TransparencyLog | undefined;
  if (receiptSigningKey !== undefined && database !== undefined) {
    const shared = new PostgresTransparencyLog(
      database,
      receiptSigningKey.privateKey,
      receiptSigningKey.kid,
      // Sealed heads are RFC 3161 stamped when TSA_URLS is set;
      // a disabled stamper leaves every head byte-identical (ADR 0068).
      tsaStamper,
    );
    await shared.refresh();
    logger.info("Decision-receipt transparency log shared via receipt_log", {
      entries: shared.size(),
      sealedHeads: shared.treeHeads().length,
    });
    transparencyLog = shared;
  } else if (receiptSigningKey !== undefined) {
    transparencyLog = new InMemoryTransparencyLog(
      receiptSigningKey.privateKey,
      receiptSigningKey.kid,
      undefined,
      tsaStamper,
    );
  }
  // Periodic signed tree heads (Req 15.3): sealed on the audit-anchor
  // interval while audit anchoring is active; persisted in receipt_tree_heads.
  const treeHeadSealer =
    transparencyLog !== undefined && auditAnchor !== undefined
      ? createTreeHeadSealer(
          transparencyLog,
          config.auditAnchorIntervalMs ?? 6 * 60 * 60_000,
          logger.child({ component: "decision-receipts" }),
        )
      : undefined;
  treeHeadSealer?.start();
  // Audit anchors become transparency-log entries (ADR 0068 (b)):
  // the witness, the sealed heads and the consistency proofs then cover both
  // artifact kinds. Mirroring is additive — a failed append never affects
  // anchoring — and idempotent per anchor, so the catch-up below cannot
  // duplicate. Without a transparency log (no receipt key) nothing changes.
  if (transparencyLog !== undefined && auditAnchor !== undefined) {
    const log = transparencyLog;
    auditAnchor.onAnchored(async (anchor) => {
      await log.appendAuditAnchor({
        uptoId: anchor.uptoId,
        tipHash: anchor.tipHash,
        anchoredAt: anchor.anchoredAt,
      });
    });
    const lastAnchor = auditAnchor.status().latest;
    if (lastAnchor !== undefined) {
      void log
        .appendAuditAnchor({
          uptoId: lastAnchor.uptoId,
          tipHash: lastAnchor.tipHash,
          anchoredAt: lastAnchor.anchoredAt,
        })
        .catch(() => {
          // The next anchor retries; anchoring itself is unaffected.
        });
    }
  }
  // AI-BOM binding for the receipts (ADR-0069 D6): the content digest of the
  // AI-BOM of the flow revision in force, so `atf-verify --aibom --receipt`
  // can check a presented AI-BOM against a receipt. Mirrors the inputs of the
  // delivery route (`GET /admin/flows/:id/aibom`) so both produce the same
  // digest for the same revision. Cached per (flow digest, compliance hash) —
  // the inputs that can change at runtime; the embedding config is fixed at
  // startup and prompt content changes move the flow digest. Best-effort:
  // errors degrade to no binding instead of failing receipt issuance.
  // Assumption: the composite registry (DB-published overrides file)
  // is the revision the engine executes; the route's draft fallback is the
  // editor's unpublished state, which the engine never runs.
  const aibomDigestCache = new Map<string, string>();
  const getAibomDigest = (flowId: string): string | undefined => {
    try {
      const flow = flowRegistry.get(flowId);
      if (flow === undefined) return undefined;
      const flowDigest = computeFlowDigest(flow);
      const policy = compliancePolicyLoaderRef?.policy;
      const complianceHash =
        policy === undefined ? COMPLIANCE_NONE_MARKER : sha256Canonical(policy);
      // the approver-rule identity is a build input of the digest,
      // so it is part of the cache key too — a tool-authz hot-reload must
      // not serve a stale binding.
      const approverRules = getApproverRuleIdentity();
      const approverRulesHash = sha256Canonical(approverRules);
      const cacheKey = `${flowDigest}|${complianceHash}|${approverRulesHash}`;
      const cached = aibomDigestCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const sourceDef = fileRegistry.getSource?.(flowId)?.definition;
      const promptPaths =
        sourceDef === undefined
          ? undefined
          : extractPromptOriginsFromSource(sourceDef);
      const digest = aibomContentDigest(
        buildFlowAibom({
          flow,
          // Excluded from the content digest (ADR-0069 D6); fixed so a cache
          // miss rebuilds the same digest.
          timestamp: "1970-01-01T00:00:00.000Z",
          serialNumber: aibomSerialNumberFromDigest(flowDigest),
          ...(promptPaths !== undefined ? { promptPaths } : {}),
          ...(config.embeddingModel !== undefined
            ? {
                embedding: {
                  model: config.embeddingModel.model,
                  ...(config.embeddingExpectedDimension !== undefined
                    ? { dimension: config.embeddingExpectedDimension }
                    : {}),
                },
              }
            : {}),
          policies: {
            compliance: complianceHash,
            approverRules,
          },
        }),
      );
      // Revisions churn with every editor publish; keep the cache bounded.
      if (aibomDigestCache.size > 256) aibomDigestCache.clear();
      aibomDigestCache.set(cacheKey, digest);
      return digest;
    } catch {
      return undefined;
    }
  };
  const receiptDeps =
    receiptSigningKey !== undefined
      ? {
          debugTraceStore,
          receiptStore,
          signingKey: receiptSigningKey,
          logger: logger.child({ component: "decision-receipts" }),
          getToolAuthzHash: () => toolAuthzLoader.engine.policyHash(),
          getCompliancePolicy: () => compliancePolicyLoaderRef?.policy,
          getFlowDefinition: (id: string) => flowRegistry.get(id),
          getAibomDigest,
          ...(piiVault !== undefined ? { vault: piiVault } : {}),
          ...(approvalGate !== undefined ? { approvalGate } : {}),
          transparencyLog,
          saltStore: receiptSaltStore,
        }
      : undefined;
  const receiptEngine =
    receiptDeps !== undefined ? withDecisionReceipts(rawGraphEngine, receiptDeps) : rawGraphEngine;

  const graphEngine =
    piiVault !== undefined
      ? withPiiVault(receiptEngine, piiVault, piiMultimodalOptions)
      : receiptEngine;

  // Durable assistant work uses the same public engine entry point as triggers.
  // Bootstrap is built before the engine, so this deliberately closes that cycle
  // only after the final (PII-decorated) engine exists.
  if (assistantsResult !== undefined) {
    registerAssistantRunDispatcher({
      assistantsResult,
      graphEngine,
      monitoringService,
      jwtVerifier,
      getExecutionAdmission: () => executionAdmission,
      // T14.12: durable assistant runs bypass the HTTP auth middleware, so
      // they resolve the tenant's content-logging mode here (same TTL-cached
      // store the middleware uses). Absent → default (full) applies.
      ...(config.tenantManagementEnabled === true && tenantStore !== undefined
        ? {
            contentLoggingResolver: createContentLoggingResolver(tenantStore),
          }
        : {}),
      // the Rocket.Chat approval notification uses the same
      // message catalog (language) as the in-chat approval widget.
      ...(config.approvalMessageLocale !== undefined
        ? { approvalMessageLocale: config.approvalMessageLocale }
        : {}),
      logger,
    });
  }

  // Wire tool authorization policy engine (hot-reload).
  graphEngine.setToolAuthzEngine?.(toolAuthzLoader.engine);

  // ── Shadow Mode — Continuous Quality Monitoring ────────────────────────────
  // Lazy-load shadow config (shadow.yaml / shadow.json in flows dir), build the
  // service with the canary judge (reused — same model, already configured), and
  // store the ref for hot-reload wiring above.
  const {
    parseFlowFile: _parseFlowFileFn,
    resolveConfigFile: _resolveConfigFileFn,
  } = await import("./util/parse-flow-file.js");
  const loadShadowConfig = (flowsDir: string): unknown => {
    const path = _resolveConfigFileFn(flowsDir, "shadow");
    if (path === null) return null;
    try {
      return _parseFlowFileFn(path);
    } catch {
      return null;
    }
  };

  const { createShadowModeService } = await import("./graph/shadow-mode.js");
  const shadowExecutor = replayExecutor; // same executor shape as replay
  const shadowModeService = createShadowModeService({
    ...(canaryJudge !== undefined ? { judge: canaryJudge } : {}),
    executor: shadowExecutor,
    shadowTimeoutMs: config.executionTimeoutMs ?? 120_000,
    judgeTimeoutMs: 30_000,
    logger,
  });
  shadowModeService.reload(loadShadowConfig(config.flowsDir));
  shadowModeServiceRef = shadowModeService;
  if (shadowModeService.runner !== undefined) {
    const cfgs = shadowModeService.configs();
    if (cfgs.length > 0) {
      logger.info("Shadow mode enabled (continuous quality monitoring)", {
        pairs: cfgs.map((c) => `${c.productionFlow}→${c.shadowFlow}`),
        totalPairs: cfgs.length,
      });
    }
  } else {
    logger.info(
      "Shadow mode loaded but no judge configured (set CANARY_JUDGE_MODEL to enable scoring). " +
        "Stats route /monitoring/shadow is available without scoring.",
    );
  }

  // One transport-neutral gate protects every engine entry point (HTTP,
  // async/recovery, MCP, webhooks and schedules) before executeFlow.
  const executionAdmission = new ExecutionAdmissionService({
    flowRegistry,
    graphEngine,
    authorizationEnabled: config.authzEnabled ?? true,
    authorizer: flowAuthorizer,
    flowScopeClaims: config.flowScopeClaims,
    compliancePolicyLoader: {
      get policy() {
        return compliancePolicyLoaderRef?.policy;
      },
      get enforcementBlocked() {
        return compliancePolicyLoaderRef?.enforcementBlocked ?? false;
      },
    },
    providerRegions: config.providerRegions,
    failClosedUnknownRegion:
      config.complianceFailClosedUnknownRegion ??
      config.appEnv === "production",
    costTracker: budgetService,
    budgetDailyPerTenant: config.budgetDailyPerTenant,
    limitEnforcer: tokenLimitEnforcer,
    rateEnforcer: rateLimitEnforcer,
    byokResolver,
    byokMode: config.byokMode,
    defaultLlm: config.defaultLlm,
    fallbackLlm: config.fallbackLlm,
    fallbackChain: config.fallbackChain,
    ifcGate,
  });
  _engineResult.setReplayAdmission(executionAdmission);

  // Flow-as-MCP-Server: expose every published flow as an MCP tool.
  // Synced whenever the flow registry reloads (chokidar hot-reload).
  const flowMcpServer = createFlowMcpServer({
    flowRegistry,
    graphEngine,
    ...(inputGuardrail !== undefined ? { inputGuardrail } : {}),
    authorizationEnabled: config.authzEnabled ?? true,
    flowAuthorizer,
    jwtVerifier,
    flowScopeClaims: config.flowScopeClaims,
    admission: executionAdmission,
    ...(_engineResult.agentChains !== undefined
      ? { agentChains: _engineResult.agentChains }
      : {}),
    serverName: "aiperator",
    serverVersion: "1.0.0",
    ...(config.aiDisclosure !== undefined ? { aiDisclosure: config.aiDisclosure } : {}),
    logger,
  });
  flowMcpServerRef = flowMcpServer;

  // ── Red-Team / AI Security Posture ───────────────────────────────────────────
  const {
    engine: redTeamEngine,
    scheduler: redTeamScheduler,
    executor: redTeamExecutorShared,
  } = await buildRedTeam({
    config,
    logger,
    graphEngine,
    inputGuardrail,
    replayStore,
    executionAdmission,
    ...(database !== undefined ? { database } : {}),
  });

  // Pending approvals piling up are reported to the alert sinks (no-op without sinks).
  const stopApprovalBacklogWatcher =
    approvalGate !== undefined
      ? startApprovalBacklogWatcher({ listPending: () => approvalGate.listPending() })
      : undefined;

  // Adaptive routing shares what it learned through Postgres when there is one;
  // the loop only starts on the first adaptive call.
  const adaptivePersistence =
    database !== undefined
      ? new AdaptivePersistence(
          adaptiveRouter,
          new PostgresAdaptiveStateStore(database),
          logger,
        )
      : undefined;
  adaptivePersistence?.attach();

  // Adaptive (learned) model routing is refused in the regulated profiles.
  {
    const refusal = adaptiveRoutingRefusal(config.profile, flowRegistry.list());
    if (refusal !== undefined) {
      logger.error(`Readiness failure: ${refusal}`);
      process.exit(1);
    }
  }

  // Pre-validate + cache graphs for all loaded flows
  for (const flow of flowRegistry.list()) {
    try {
      graphEngine.buildGraph(
        flow,
        knownToolIds.size > 0 ? knownToolIds : undefined,
      );
    } catch (err) {
      logger.warn("Flow failed graph validation", {
        flow: flow.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 12b. Flow ↔ MCP-server identity audit.
  // Reports flows that carry personal data through MCP servers which receive no
  // caller identity at all — those servers cannot apply a per-user ACL, so the
  // only separation left is whatever filter the flow itself sends. Reporting
  // only: a public corpus is a legitimate configuration, so this must not block
  // a start. See src/graph/flow-identity-audit.ts.
  {
    const loadedFlows = flowRegistry.list();
    const identityFindings = auditFlowIdentityForwarding(
      loadedFlows,
      config.mcpServers,
    );
    for (const line of formatIdentityAuditWarnings(identityFindings)) {
      logger.warn(`Readiness warning: ${line}`);
    }

    // Report flows that would be retried purely because of the global default.
    // The per-flow carve-out exists precisely so a flow with writing tools can
    // refuse a from-scratch re-run; a flow that never declares silently inherits
    // whatever the deployment set.
    if (config.jobRecoveryEnabled === true) {
      const { undeclared } = partitionFlowsByRecoveryDeclaration(loadedFlows);
      if (undeclared.length > 0) {
        logger.warn(
          `Readiness warning: JOB_RECOVERY_ENABLED is on and ${undeclared.length} flow(s) ` +
            `declare no \`recovery\` policy, so they inherit the deployment-wide retry ` +
            `default: ${undeclared.join(", ")}. A recovery retry re-runs a flow FROM THE ` +
            `BEGINNING (ADR-0023) — declare \`recovery: { retry: false }\` on any of these ` +
            `whose tools write to a foreign system, or \`retry: true\` to state that a ` +
            `re-run is safe.`,
        );
      }
    }
  }

  // 13. Hono app + middleware stack (CORS, security headers, CSRF, request
  // logging/tracing, body limit, rate limits, auth) — see bootstrap/http-middleware.ts.
  const { app, apiKeyResolver, rateLimitStore } = createHttpMiddleware({
    config,
    logger,
    tracer,
    metrics,
    storeFactory,
    jwtVerifier,
    tenantStore,
  });

  // OpenAPI documents — unauthenticated (auth middleware only guards /v1/*),
  // so tooling (Swagger UI, codegen, compat checks) can fetch them without a
  // credential. The inventory is parsed from the real router tree at request
  // time, so the document cannot drift from the mounted routes.
  app.get("/openapi.json", (c) =>
    c.json(buildOpenApiSpec(resolveOpenApiServerUrl(c.req.url))),
  );
  app.get("/openapi.yaml", (c) =>
    c.text(buildOpenApiYaml(resolveOpenApiServerUrl(c.req.url)), 200, {
      "Content-Type": "text/yaml; charset=utf-8",
    }),
  );

  // ── Routes ─────────────────────────────────────────────────────────────────
  // All HTTP routers are registered by two focused bootstrap modules, mounted
  // in the original single-file order: inference plane first, management
  // plane second (see bootstrap/routes-inference.ts / routes-management.ts).
  const contentTrustOf = buildContentTrustLookup(config.mcpServers);
  const agentSessions =
    config.externalAgentsFile !== undefined
      ? new AgentSessions({
          profiles: loadAgentProfiles(config.externalAgentsFile),
          mcpWrapper,
          logger: logger.child({ component: "external-agents" }),
          metrics,
          auditLog,
          ...(approvalGate !== undefined ? { approvalGate } : {}),
          ...(toolEgressGuardrail !== undefined ? { egress: toolEgressGuardrail } : {}),
          ...(toolOutputValidator !== undefined ? { validator: toolOutputValidator } : {}),
          ...(externalGuardrails !== undefined ? { externalGuardrails } : {}),
          getToolAuthz: () => toolAuthzLoader.engine,
          getCompliancePolicy: () => compliancePolicyLoaderRef?.policy,
          isBlocked: () => compliancePolicyLoaderRef?.enforcementBlocked ?? false,
          authorizationEnabled: config.authzEnabled ?? true,
          ...(config.taintMode === "on-untrusted-source" ? { taintMode: config.taintMode } : {}),
          contentTrustOf,
          ...(receiptDeps !== undefined
            ? {
                issueReceipt: (trace, ctx, receiptId) =>
                  issueTraceReceipts(
                    trace,
                    trace.flow_id ?? "",
                    { ...ctx, decisionReceiptId: receiptId },
                    receiptDeps,
                    "agent_session",
                  ),
              }
            : {}),
        })
      : undefined;
  // ADR 0066 decision 4: peer version check. Probes each configured peer's
  // health endpoint at startup and on an interval (unref'd, timeout-bounded,
  // through the Egress_Guard). The first probe runs in the background — a peer
  // that is down must not delay startup; readiness reports the check as
  // pending until it completes.
  const peerVersions =
    (config.peerHealthUrls ?? []).length > 0
      ? createPeerVersionsChecker({
          own: { version: SERVICE_VERSION, contracts: SERVICE_CONTRACTS },
          urls: config.peerHealthUrls ?? [],
          timeoutMs: config.peerProbeTimeoutMs,
          intervalMs: config.peerCheckIntervalMs,
          logger,
        })
      : undefined;
  if (peerVersions !== undefined) {
    void peerVersions.refresh();
    peerVersions.start();
    logger.info("Peer version check enabled (ADR 0066)", {
      peers: (config.peerHealthUrls ?? []).length,
      intervalMs: config.peerCheckIntervalMs ?? 300_000,
    });
  }
  // peer posture probe. Polls each configured peer's
  // /health/posture endpoint (service-authenticated) so the posture score
  // rates the deployment, not only this process. Same lifecycle rules as the
  // version check above: background first probe, unref'd interval.
  const peerPosture =
    (config.posturePeerUrls ?? []).length > 0
      ? createPeerPostureChecker({
          targets: config.posturePeerUrls ?? [],
          timeoutMs: config.posturePeerProbeTimeoutMs,
          intervalMs: config.posturePeerIntervalMs,
          logger,
        })
      : undefined;
  if (peerPosture !== undefined) {
    void peerPosture.refresh();
    peerPosture.start();
    logger.info("Peer posture check enabled", {
      peers: (config.posturePeerUrls ?? []).length,
      intervalMs: config.posturePeerIntervalMs ?? 300_000,
    });
  }

  await registerInferenceRoutes({
    ...(agentSessions !== undefined ? { agentSessions } : {}),
    ...(peerVersions !== undefined ? { peerVersions: () => peerVersions.report() } : {}),
    app,
    config,
    logger,
    storeFactory,
    flowRegistry,
    database,
    analysisArtifactStore,
    auditLog,
    toolAuthzLoader,
    jwtVerifier,
    flowAuthorizer,
    assistantsResult,
    mediaStore,
    jobStore,
    executionAdmission,
    budgetService,
    metrics,
    tokenLimitEnforcer,
    canaryManager,
    replayService,
    canaryJudge,
    modelQuality,
    sloRegistry,
    byokResolver,
    idempotencyStore,
    inputGuardrail,
    inputGuardrailClassify,
    ...(externalGuardrails !== undefined ? { externalGuardrails } : {}),
    guardrailPolicy,
    flowGuardrailResolver,
    memoryStore,
    memoryExtractor,
    debugTraceStore,
    abManager,
    shadowModeService,
    graphEngine,
    monitoringService,
    flowDispatcher,
    getCompliancePolicy: () => compliancePolicyLoaderRef?.policy,
    isCompliancePolicyBlocked: () =>
      compliancePolicyLoaderRef?.enforcementBlocked ?? false,
    ...(durableStore !== undefined
      ? { durableJobs: new DurableJobs(durableStore, logger) }
      : {}),
    // Decision_Receipts (Req 15.4): receipt lookup, inclusion proofs, JWKS.
    ...(receiptSigningKey !== undefined
      ? {
          receiptStore,
          receiptSaltStore,
          ...(transparencyLog !== undefined ? { transparencyLog } : {}),
          receiptSigningKey,
          ...(receiptPqKey !== undefined ? { receiptPqKey } : {}),
        }
      : {}),
    // Governed proxy endpoints (T14.14) tokenize outbound text with the vault.
    ...(piiVault !== undefined ? { piiVault } : {}),
    // Evidence-chain JWKS (ADR 0030).
    ...(evidenceKey !== undefined ? { evidenceKey } : {}),
    // AG-UI resume runs observe the approval gate (ADR 0072 decision 4).
    ...(approvalGate !== undefined ? { approvalGate } : {}),
  });
  const { optimizerScheduler, triggerScheduler } =
    await registerManagementRoutes({
      ...(agentSessions !== undefined ? { agentSessions } : {}),
      ...(peerVersions !== undefined
        ? { peerVersions: () => peerVersions.report() }
        : {}),
      ...(peerPosture !== undefined
        ? { peerPosture: () => peerPosture.report() }
        : {}),
      ...(approverRuleScan !== undefined
        ? { approverRules: () => approverRuleScan }
        : {}),
      app,
      config,
      logger,
      auditLog,
      database,
      flowRegistry,
      fileRegistry,
      studioTests,
      graphEngine,
      monitoringService,
      jwtVerifier,
      apiKeyResolver,
      ...(jobStore !== undefined ? { jobStore } : {}),
      rateLimitStore,
      operatorAuth,
      metricsOperatorAuth,
      metricsAuthRequiredFlag,
      toolAuthzLoader,
      flowAuthorizer,
      flowMcpServer,
      redTeamEngine,
      redTeamExecutorShared,
      inputGuardrail,
      vectorStore,
      ragEmbedder,
      memoryStore,
      assistantsResult,
      mcpWrapper,
      knownToolIds,
      toolInventory,
      flowParserService,
      providerKeyPool,
      providerCircuitBreaker: _engineResult.providerCircuitBreaker,
      llmProviderFactory: _engineResult.llmProviderFactory,
      flowSlo: _engineResult.flowSlo,
      behaviour: _engineResult.behaviour,
      piiVault,
      piiVaultStore,
      guardrailPolicy,
      tenantStore,
      usageMeter,
      providerKeyStore,
      byokResolver,
      approvalGate,
      mediaStore,
      replayService,
      replayStore,
      feedbackStore,
      benchExecutor: replayExecutor,
      canaryManager,
      ...(canaryCandidates !== undefined
        ? { refreshCanaryCandidates: () => canaryCandidates?.refresh() ?? Promise.resolve() }
        : {}),
      flowOptimizer,
      traceAnalyzer,
      debugTraceStore,
      executionAdmission,
      modelQuality,
      getCompliancePolicy: () => compliancePolicyLoaderRef?.policy,
      // Live IFC facts for GET /admin/flows/:id/ifc-proof (WS23-T14) — the
      // same snapshot the load gate is built from.
      getIfcFacts: ifcLiveFacts,
      onCompliancePolicyLoader: (loader) => {
        compliancePolicyLoaderRef = loader;
      },
      retentionService,
      auditAnchor,
      ...(evidenceKey !== undefined ? { evidenceKey } : {}),
      budgetService,
      metrics,
      usageAnalytics,
      tokenLimitService,
      tokenLimitStore,
      rateLimitEnforcer,
      sloRegistry,
      shadowModeService,
      abManager,
      flowStore,
      dbFlowSource,
    });
  triggerSchedulerRef = triggerScheduler;

  // IFC deferred initial pass (WS23-T12, ADR 0077 §8): the parser loaded the
  // flows before the compliance policy, the tool inventory and the approval-
  // gate state existed, so the gate was unarmed for that first pass. Now that
  // every fact is in place, re-run the load pipeline before the first request
  // is served — under `enforce` a violating flow is refused here (load-failure
  // ledger, readiness degraded); `warn` logs it and keeps it registered.
  if (ifcEnforcementMode(compliancePolicyLoaderRef?.policy) !== "off") {
    await flowParserService.reloadFlows();
    await dbFlowSource?.refresh();
    const ifcBlocked = getFlowLoadFailures().filter((f) =>
      f.reason.startsWith(IFC_LOAD_FAILURE_PREFIX),
    );
    if (ifcBlocked.length > 0) {
      logger.error(
        "IFC enforcement (informationFlow.enforcement) refused flows at load — " +
          "see the flow-load-failure ledger on /health/ready",
        { files: ifcBlocked.map((f) => f.file), count: ifcBlocked.length },
      );
    }
  }

  // COMPLIANCE_POLICY_REQUIRED: residency and data-class rules only exist when
  // compliance-policy.yaml loaded. Production without one refuses to start;
  // elsewhere it is a warning, so the same configuration surfaces the gap early.
  const complianceReadiness = checkCompliancePolicyRequirement(
    config,
    compliancePolicyLoaderRef?.policy !== undefined,
  );
  for (const w of complianceReadiness.warnings) logger.warn(`Readiness warning: ${w}`);
  if (complianceReadiness.fatal.length > 0) {
    for (const f of complianceReadiness.fatal) logger.error(`Readiness failure: ${f}`);
    process.exit(1);
  }
  // Without tool-authz.json every tool call is allowed; production has to
  // state that in the file.
  const toolAuthzReadiness = checkToolAuthzPolicyRequirement(
    config,
    toolAuthzLoader.state !== "missing",
  );
  for (const w of toolAuthzReadiness.warnings) logger.warn(`Readiness warning: ${w}`);
  if (toolAuthzReadiness.fatal.length > 0) {
    for (const f of toolAuthzReadiness.fatal) logger.error(`Readiness failure: ${f}`);
    process.exit(1);
  }
  // the posture report built from the current runtime facts.
  // Used for the one-line startup summary and, via the metrics probe, for
  // `atf_posture_score` / `atf_posture_check` on every /metrics render — the
  // same report the monitoring route serves (same function, no second
  // algorithm). Peers that have not answered their first probe yet show up as
  // the warn the peer checker already reports, never as a startup failure.
  const currentPostureReport = () => {
    const approverRules = approverRuleScan;
    const flowFailures = getFlowLoadFailures();
    return buildPostureReport(config, {
      compliancePolicyLoaded: compliancePolicyLoaderRef?.policy !== undefined,
      toolAuthz: toolAuthzLoader.state,
      flowLoadFailures: flowFailures.length,
      informationFlow: {
        mode: ifcEnforcementMode(compliancePolicyLoaderRef?.policy),
        refusalCount: flowFailures.filter((f) =>
          f.reason.startsWith(IFC_LOAD_FAILURE_PREFIX),
        ).length,
      },
      ...(peerVersions !== undefined
        ? { peerVersions: peerVersions.report() }
        : {}),
      ...(peerPosture !== undefined ? { peerPosture: peerPosture.report() } : {}),
      ...(approverRules !== undefined ? { approverRules } : {}),
    });
  };
  metrics.setPostureProbe?.(currentPostureReport);
  {
    const startupReport = currentPostureReport();
    logger.info(formatPostureStartupLine(startupReport), {
      score: startupReport.score,
      status: startupReport.status,
      criticalFailures: postureCriticalFailures(startupReport),
    });
    // POSTURE_MIN_SCORE (empty default) turns the score into a
    // startup gate. Production refuses to start below the threshold — the
    // same fail-closed posture as the readiness gates above; outside
    // production the same shortfall is a warning so dev/staging keep booting.
    const violation = postureMinScoreViolation(
      startupReport,
      config.postureMinScore,
    );
    if (violation !== null) {
      if (config.appEnv === "production") {
        logger.error(
          `Refusing to start: ${violation}. Fix the failing posture checks ` +
            `(see GET /monitoring/posture) or lower POSTURE_MIN_SCORE.`,
          { score: startupReport.score, minScore: config.postureMinScore },
        );
        process.exit(1);
      }
      logger.warn(`${violation} (warning only outside the production profile)`);
    }
  }
  // ADR 0078 (WS24-T13): continuous control monitoring recomputes the posture
  // report on a fixed cadence (15 min, no setting — see ADR for why) so drift
  // surfaces without an operator asking. A failed round never kills the timer:
  // the previous report stays served and the failure is logged.
  // WS24-T14: each round additionally derives the per-control finding status
  // (same derivation as the OSCAL export); a control whose status CHANGED
  // writes one audit entry `compliance.control_status_changed` — unchanged
  // rounds write nothing — and the tracker feeds the
  // `atf_compliance_control_status` gauge. WS24-T15: the onChange seam feeds
  // the alerting rule — a control falling to not-satisfied emits
  // `control_not_satisfied` on the ALERT_SINKS dispatcher (no-op without
  // sinks, cooldown per framework:control).
  const controlStatusTracker = new ControlStatusTracker();
  metrics.setControlStatusProbe?.(() => controlStatusTracker.series());
  const stopPostureMonitor = startPostureMonitor({
    report: currentPostureReport,
    onReport: (report) =>
      observeControlStatuses(report, {
        tracker: controlStatusTracker,
        sources: () => buildOscalSources(config, compliancePolicyLoaderRef),
        ...(auditLog !== undefined ? { auditLog } : {}),
        onChange: alertControlNotSatisfied,
      }),
    onError: (error) =>
      logger.warn(
        `Posture recomputation failed, keeping the previous report: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
  });
  // 14. HTTP Server — plain HTTP by default; TLS_CERT_FILE + TLS_KEY_FILE
  // switch the listener to HTTPS, TLS_CLIENT_CA_FILE additionally requires
  // client certificates (mTLS, ADR 0070). Bun.serve reads its TLS material
  // once and has no setSecureContext, so the listener swaps the whole server
  // when the certificate files change (ADR 0070 (b)).
  const listener = startRuntimeTlsListener({
    port: config.port,
    fetch: app.fetch,
    idleTimeout: 0,
    tls: config.tls ?? null,
    onReloaded: () => logger.info("TLS certificate reloaded"),
    onReloadError: (error) =>
      logger.error(
        `TLS certificate reload failed, keeping the previous certificate: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
  });
  logger.info("Server listening", {
    port: config.port,
    tls: config.tls !== null && config.tls !== undefined,
    mtls:
      config.tls !== null &&
      config.tls !== undefined &&
      config.tls.clientCaFile !== null &&
      config.tls.clientCaFile !== undefined,
    monitoringTransport: config.monitoringTransport,
    flows: flowRegistry.list().map((f) => f.id),
    jwtVerification: jwtVerifier.enabled,
    cors: config.corsOrigins,
    persistence: database !== undefined ? "postgres" : "in-memory",
  });

  // 15. Graceful shutdown
  const shutdown = async (signal: string): Promise<void> => {
    logger.info("Shutting down", { signal });
    for (const fn of [
      () => flowParserService.stop(),
      () => {
        budgetService.stop();
      },
      () => {
        retentionService?.stop();
      },
      () => {
        stopSemanticCachePurge();
      },
      () => {
        auditAnchor?.stop();
        auditForwarder?.stop();
        treeHeadSealer?.stop();
      },
      () => {
        dbFlowSource?.stop();
      },
      () => {
        redTeamScheduler?.stop();
      },
      () => {
        optimizerScheduler?.stop();
      },
      () => {
        triggerScheduler.stop();
      },
      () => {
        // Clears pending learning-pass timers and the delegated-token cache. Before
        // the database closes: the scheduler could otherwise fire a pass that queries
        // a closed connection.
        assistantsResult?.shutdown();
      },
      () => pubsub?.close(),
      // T7.1: release the shared endpoint-load Redis client (no-op when the
      // feature was never configured).
      () => closeEndpointLoadShared(),
      // Write the last adaptive-routing changes before the database closes.
      () => adaptivePersistence?.stop(),
      () => stopApprovalBacklogWatcher?.(),
      // ADR 0078 (WS24-T13): stop the posture recomputation interval.
      () => stopPostureMonitor(),
      // ADR 0066: stop the peer version probe interval.
      () => peerVersions?.stop(),
      // stop the peer posture probe interval.
      () => peerPosture?.stop(),
      // Flush any batched-but-not-yet-written node_events rows BEFORE closing
      // the database connection, so a shutdown during an open batch window
      // does not silently drop the tail of the audit trail.
      () => executionStore?.flush?.(),
      // Req 1.6 (platform-hardening): drain the audit write queue BEFORE the
      // database closes. Best-effort `record()` entries are persisted in order;
      // if the queue has not settled within the grace period, the still
      // unpersisted count is reported through the write-failure metric and an
      // error log — never dropped silently without a trace.
      async () => {
        const flush = auditLog.flush?.();
        if (flush === undefined) return;
        const graceMs = 5_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = await Promise.race([
          flush.then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), graceMs);
          }),
        ]);
        if (timer !== undefined) clearTimeout(timer);
        if (timedOut) {
          const pending = auditLog.pendingWrites?.() ?? 0;
          if (pending > 0) {
            metrics.recordCounter(
              "aiperator_audit_write_failures_total",
              {},
              pending,
            );
          }
          logger.error(
            "Audit write queue did not drain before shutdown grace expired",
            { graceMs, pending },
          );
        }
      },
      // Memory captures run after the answer; let the last ones finish while
      // the database is still open.
      async () => {
        const unfinished = await drainMemoryCaptures(5_000);
        if (unfinished > 0) {
          logger.warn("Memory captures did not finish before shutdown", {
            unfinished,
          });
        }
      },
      () => database?.close(),
      () => tracer.shutdown(),
    ]) {
      try {
        await fn();
      } catch {
        /* ignore */
      }
    }
    listener.stop(true);
    logger.info("Shutdown complete");
    process.exit(0);
  };
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
}
