// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Inference-plane HTTP routes (`src/bootstrap/routes-inference.ts`)
 *
 * Extracted verbatim from `index.ts` (Req 13.6 composition-root split): the
 * analysis-artifacts, health/readiness, transaction JWKS, models, media,
 * OpenAI-compatible Chat Completions + Responses, async job status, and the
 * durable-job recovery sweeper. Mounted FIRST so route precedence matches the
 * original single-file order exactly.
 *
 * The compliance-policy loader is constructed later in bootstrap (management
 * plane); `getCompliancePolicy` is read lazily at request time, mirroring the
 * original `compliancePolicyLoaderRef` proxy. The recovery sweeper is
 * deliberately never stopped — same (pre-existing) lifecycle as before.
 *
 * No `any` at module boundaries.
 */

import type { Hono as HonoApp } from "hono";
import { getFlowLoadFailures } from "../graph/flow-parser/validate.js";
import { AnalysisArtifactService } from "../artifacts/analysis-artifacts.js";
import type { CompliancePolicy } from "../compliance/policy-schema.js";
import type { AppConfig } from "../config/index.js";
import type { CanaryManager } from "../graph/canary.js";
import type { ExecutionAdmissionService } from "../graph/execution-admission.js";
import type { AbManager } from "../graph/flow-ab.js";
import type { FlowAuthorizer } from "../graph/flow-authorizer.js";
import type { FlowDispatcher } from "../graph/flow-dispatcher.js";
import type { FlowRegistry } from "../graph/flow-parser/loader.js";
import type { GuardrailPolicyService } from "../graph/guardrail-policy.js";
import type { GraphEngineService } from "../graph/graph-engine.js";
import type { SloRegistry } from "../graph/slo.js";
import type { ShadowModeService } from "../graph/shadow-mode.js";
import type { ToolAuthzLoader } from "../graph/tool-authz-loader.js";
import type { AuthContext } from "../middleware/auth.js";
import type { JwtVerifier } from "../middleware/jwt-verifier.js";
import type { MonitoringServiceInterface } from "../monitoring/monitoring-service.js";
import type { Logger } from "../observability/logger.js";
import type { Metrics } from "../observability/metrics.js";
import { createAnalysisArtifactsRouter } from "../routes/analysis-artifacts.js";
import { createChatRouter } from "../routes/chat.js";
import { createHealthRouter } from "../routes/health.js";
import { createJobsRouter } from "../routes/jobs.js";
import { createBatchRouter } from "../routes/batch.js";
import { BatchRunner } from "../batch/batch-runner.js";
import { BatchStores, type StoredBatch, type StoredFile } from "../batch/batch-store.js";
import type { StoreFactory } from "../db/store/index.js";
import { createMediaRouter } from "../routes/media.js";
import { aiDisclosureMiddleware } from "../middleware/ai-disclosure.js";
import { createModelsRouter } from "../routes/models.js";
import { createProxyEndpointsRouter } from "../routes/proxy-endpoints.js";
import {
  createC2paImageMarking,
  DEFAULT_C2PA_SIDECAR_SOCKET,
  type C2paImageMarking,
} from "../compliance/c2pa-sidecar.js";
import type { PiiVault } from "../graph/pii-vault.js";
import { createReceiptJwksRouter } from "../routes/receipt-jwks.js";
import { createEvidenceJwksRouter } from "../routes/evidence-jwks.js";
import {
  parseEvidenceSigningKey,
  type Ed25519EvidenceKey,
} from "../observability/evidence-key.js";
import { parseEvidencePqSigningKey } from "../observability/evidence-key-pq.js";
import { createReceiptsRouter } from "../routes/receipts.js";
import { createResponsesRouter } from "../routes/responses.js";
import { createMessagesRouter } from "../routes/messages.js";
import { createAgUiRouter } from "../routes/ag-ui.js";
import { createAtfJwksRouter } from "../routes/atf-jwks.js";
import { createTransactionJwksRouter, createTransactionJwksSource } from "../routes/transaction-jwks.js";
import type { ReceiptSigningKey } from "../receipts/signing-key.js";
import type { LogSigner, MlDsaPublicJwk } from "../receipts/scitt.js";
import type { ReceiptStore } from "../receipts/receipt-store.js";
import type { AgentSessions } from "../external-agents/session.js";
import { createAgentSessionsRouter } from "../routes/agent-sessions.js";
import type { TransparencyLog } from "../receipts/transparency-log.js";
import type { AssistantsResult } from "./assistants.js";
import type { CacheResult } from "./cache.js";
import type { EngineResult } from "./engine.js";
import type { GuardrailsResult } from "./guardrails.js";
import type { ObservabilityResult } from "./observability.js";
import type { PersistenceResult } from "./persistence.js";

export interface InferenceRouteDeps {
  app: HonoApp<AuthContext>;
  config: AppConfig;
  logger: Logger;
  flowRegistry: FlowRegistry;
  database: PersistenceResult["database"];
  analysisArtifactStore: PersistenceResult["analysisArtifactStore"];
  auditLog: ObservabilityResult["auditLog"];
  toolAuthzLoader: ToolAuthzLoader;
  jwtVerifier: JwtVerifier;
  flowAuthorizer: FlowAuthorizer;
  assistantsResult: AssistantsResult | undefined;
  mediaStore: EngineResult["mediaStore"];
  jobStore: PersistenceResult["jobStore"];
  executionAdmission: ExecutionAdmissionService;
  budgetService: ObservabilityResult["budgetService"];
  metrics: Metrics;
  tokenLimitEnforcer: ObservabilityResult["tokenLimitEnforcer"];
  canaryManager: CanaryManager;
  replayService: EngineResult["replayService"];
  canaryJudge: EngineResult["canaryJudge"];
  modelQuality: EngineResult["modelQuality"];
  sloRegistry: SloRegistry;
  byokResolver: PersistenceResult["byokResolver"];
  idempotencyStore: PersistenceResult["idempotencyStore"];
  inputGuardrail: GuardrailsResult["inputGuardrail"];
  inputGuardrailClassify: GuardrailsResult["inputGuardrailClassify"];
  /** T14.9: external guardrail providers (GUARDRAIL_PROVIDERS). */
  externalGuardrails?: GuardrailsResult["externalGuardrails"];
  guardrailPolicy: GuardrailPolicyService;
  flowGuardrailResolver: GuardrailsResult["flowGuardrailResolver"];
  memoryStore: CacheResult["memoryStore"];
  memoryExtractor: CacheResult["memoryExtractor"];
  /** Debug trace store — post-execution diagnostics (MEMORY_CAPTURE_ON_TAINT). */
  debugTraceStore: EngineResult["debugTraceStore"];
  abManager: AbManager | undefined;
  shadowModeService: ShadowModeService;
  graphEngine: GraphEngineService;
  monitoringService: MonitoringServiceInterface;
  flowDispatcher: FlowDispatcher;
  /** Backing for the Batch API's files and batch records (BATCH_API_ENABLED). */
  storeFactory?: StoreFactory;
  /** Lazy read of the compliance policy — the loader is built in the management plane. */
  getCompliancePolicy: () => CompliancePolicy | undefined;
  /** Lazy read of the loader's `enforcementBlocked` (invalid policy, none loaded). */
  isCompliancePolicyBlocked?: () => boolean;
  /** Decision_Receipts wiring (Req 15.4) — all three present only when enabled. */
  receiptStore?: ReceiptStore;
  /** Journal of durable runs (ADR 0056). */
  durableJobs?: import("../durable/durable-jobs.js").DurableJobs;
  receiptSaltStore?: import("../receipts/commitments.js").ReceiptSaltStore;
  transparencyLog?: TransparencyLog;
  receiptSigningKey?: ReceiptSigningKey;
  receiptPqKey?: LogSigner & { jwk: MlDsaPublicJwk };
  /**
   * PII vault (T14.14) — the governed proxy endpoints tokenize outbound text
   * with it when enabled. Present only when PII_VAULT is on.
   */
  piiVault?: PiiVault;
  /**
   * Ed25519 evidence key (ADR 0030) — when present, its public half is
   * published at `/.well-known/atf-evidence-jwks.json` for offline
   * third-party verification of audit anchors, Evidence Bundles, and
   * Erasure Receipts.
   */
  evidenceKey?: Ed25519EvidenceKey;
  /** Sessions of external agents (ADR 0049); present only with EXTERNAL_AGENTS_FILE. */
  agentSessions?: AgentSessions;
  /**
   * Latest peer version state for `/health/ready` (ADR 0066 decision 4).
   * Present only when PEER_HEALTH_URLS is configured; the composition root
   * owns the checker and its lifecycle.
   */
  peerVersions?: () => { status: "ok" | "warn" | "fail"; summary: string };
  /**
   * Approval registry behind the approval API. The AG-UI resume run observes
   * it (never decides through it — ADR 0072 decision 4); absent ≡ resume runs
   * refuse with 409.
   */
  approvalGate?: GuardrailsResult["approvalGate"];
}

/**
 * Mounts every inference-plane router on `app`, in the original bootstrap order.
 */
export async function registerInferenceRoutes(
  deps: InferenceRouteDeps,
): Promise<void> {
  const {
    app,
    config,
    logger,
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
    externalGuardrails,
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
    getCompliancePolicy,
    receiptStore,
    receiptSaltStore,
    durableJobs,
    transparencyLog,
    receiptSigningKey,
    receiptPqKey,
    piiVault,
    evidenceKey,
    approvalGate,
  } = deps;
  // Decision_Receipts (Req 15.4): routes + public JWKS only exist when the
  // feature is fully wired (store, log, and signing key all present).
  const receiptsEnabled =
    receiptStore !== undefined && receiptSigningKey !== undefined;

  app.route(
    "/",
    createAnalysisArtifactsRouter(
      new AnalysisArtifactService(analysisArtifactStore),
    ),
  );
  let healthRedisClient:
    | import("../routes/health.js").RedisProbeClient
    | undefined;
  if (config.redisUrl !== undefined) {
    const { createRedisClient } = await import("../util/redis-client.js");
    const rc = createRedisClient<{ ping: () => Promise<unknown> }>(
      config.redisUrl,
      "Readiness probe",
      logger,
    );
    if (rc !== undefined && typeof rc.ping === "function") {
      const rcPing = rc.ping.bind(rc);
      healthRedisClient = { ping: () => rcPing() };
    }
  }
  app.route(
    "/",
    createHealthRouter(flowRegistry, {
      database,
      ...(healthRedisClient !== undefined
        ? { redisClient: healthRedisClient }
        : {}),
      redisRequired: config.redisUrl !== undefined,
      probeTimeoutMs: config.healthProbeTimeoutMs,
      // Req 1.9: surface failed durable audit writes as a degraded (never 503)
      // readiness hint.
      audit: auditLog,
      // Req 7.7: a failed tool-authz.json reload surfaces as a degraded
      // (never 503) policy_stale hint — the last-known-good policy still holds.
      toolAuthz: toolAuthzLoader,
      // Flow files that fail to load are an informational readiness
      // hint, and the aiperator_flow_load_failures gauge reads the same ledger.
      flowLoad: getFlowLoadFailures,
      // COMPLIANCE_POLICY_REQUIRED: a missing (or no longer loadable) policy is
      // an informational readiness hint, read lazily so hot-reloads count.
      compliancePolicy: {
        required: config.compliancePolicyRequired === true,
        loaded: () => getCompliancePolicy() !== undefined,
      },
      // An instance without authentication says so on /health.
      authDisabled: config.authnMode === "disabled",
      // ADR 0066 decision 4: peer version compatibility (contract-incompatible
      // peers flip readiness; unreachable/outside-window stay informational).
      ...(deps.peerVersions !== undefined ? { peerVersions: deps.peerVersions } : {}),
    }),
  );
  // Req 7.11: public JWKS for asymmetrically signed transaction tokens
  // (TRANSACTION_SIGNING_ALG=ES256|EdDSA). Unauthenticated by design — it only
  // ever serves public key material; without a signing key the set is empty.
  app.route("/", createTransactionJwksRouter());
  app.route(
    "/",
    createModelsRouter(flowRegistry, {
      jwtVerifier,
      authorizer: flowAuthorizer,
      authzEnabled: config.authzEnabled ?? true,
      flowScopeClaims: config.flowScopeClaims,
      // Lets a user SEE their own assistants in the model picker. Without it the
      // `assistant-<id>` selector exists in the dispatcher and nowhere a person looks.
      ...(assistantsResult !== undefined
        ? { assistants: assistantsResult.runtime.stores.assistants }
        : {}),
    }),
  );
  app.route("/", createMediaRouter(mediaStore));
  // Durable Agent Runtime opt-in for async/batch jobs (JOB_RECOVERY_ENABLED).
  // Requires a job store — recovery has nothing to recover without one.
  const executionContextSecret = process.env.AGENT_TRANSACTION_SECRET;
  const jobRecoveryOptions:
    | import("../graph/flow-recovery.js").GlobalJobRecovery
    | undefined =
    jobStore !== undefined && config.jobRecoveryEnabled === true
      ? {
          maxAttempts: config.jobRecoveryMaxAttempts ?? 3,
          leaseMs: config.jobRecoveryLeaseMs ?? 300_000,
          ...(executionContextSecret !== undefined &&
          executionContextSecret.length > 0
            ? { contextSecret: executionContextSecret }
            : {}),
          ...(durableJobs !== undefined ? { durable: durableJobs } : {}),
        }
      : undefined;
  // Shared option set for the OpenAI-compatible inference endpoints. Both the
  // Chat Completions (`/v1/chat/completions`) and Responses (`/v1/responses`)
  // routers wire into the same services, so the options are built once and
  // passed to both — keeping their admission/execution behaviour identical.
  const inferenceRouterOptions = {
    mediaStore,
    ...(config.mediaBaseUrl !== undefined
      ? { mediaBaseUrl: config.mediaBaseUrl }
      : {}),
    admission: executionAdmission,
    costTracker: budgetService,
    metrics,
    llmStreamFallbackPolicy: config.llmStreamFallbackPolicy,
    budgetDailyPerTenant: config.budgetDailyPerTenant ?? 0,
    limitEnforcer: tokenLimitEnforcer,
    authorizer: flowAuthorizer,
    flowScopeClaims: config.flowScopeClaims,
    canaryManager,
    ...(replayService !== undefined ? { replayService } : {}),
    ...(canaryJudge !== undefined ? { canaryJudge } : {}),
    modelQuality,
    sloRegistry,
    ...(byokResolver !== undefined ? { byokResolver } : {}),
    ...(idempotencyStore !== undefined ? { idempotencyStore } : {}),
    ...(jobStore !== undefined ? { jobStore } : {}),
    ...(jobRecoveryOptions !== undefined
      ? { jobRecovery: jobRecoveryOptions }
      : {}),
    ...(executionContextSecret !== undefined &&
    executionContextSecret.length > 0
      ? { executionContextSecret }
      : {}),
    ...(inputGuardrail !== undefined
      ? {
          inputGuardrail,
          inputGuardrailMode: config.inputGuardrailMode ?? "flag",
          ...(inputGuardrailClassify !== undefined
            ? {
                inputGuardrailClassify,
                inputGuardrailModelMinScore:
                  config.inputGuardrailModelMinScore ?? 0.3,
                inputGuardrailModelInvocation:
                  config.inputGuardrailModelInvocation ?? "gray-zone",
                inputGuardrailModelSampleRate:
                  config.inputGuardrailModelSampleRate ?? 0,
              }
            : {}),
        }
      : {}),
    // T14.9: independent of the heuristic layer — GUARDRAIL_PROVIDERS works
    // even with INPUT_GUARDRAILS_ENABLED=false.
    ...(externalGuardrails !== undefined ? { externalGuardrails } : {}),
    guardrailPolicy,
    flowGuardrailResolver,
    clientToolsEnabled: config.clientToolsEnabled ?? true,
    trustedIdentityHeaders: config.trustedIdentityHeaders ?? false,
    strictIdentityHeaders: config.strictIdentityHeaders ?? false,
    ...(memoryStore !== undefined
      ? {
          memoryStore,
          memoryAutoCapture: memoryExtractor !== undefined,
          ...(memoryExtractor !== undefined ? { memoryExtractor } : {}),
        }
      : {}),
    // Default `skip` since 0.38 (ADR 0063): durable memory writes on tainted
    // runs are suppressed unless the operator set `allow` explicitly.
    memoryCaptureOnTaint: config.memoryCaptureOnTaint ?? "skip",
    debugTraceStore,
    ...(abManager !== undefined ? { abManager } : {}),
    captureRequestTokens: config.debugCaptureRequestTokens,
    shadowModeService,
    // Lazy — the real loader is constructed later (Compliance Policy-as-Code
    // section below); this proxy defers to compliancePolicyLoaderRef so the
    // router only reads it at request time, once bootstrap has finished.
    compliancePolicyLoader: {
      get policy() {
        return getCompliancePolicy();
      },
      get enforcementBlocked() {
        return deps.isCompliancePolicyBlocked?.() ?? false;
      },
    },
    auditLog,
    ...(config.sseHeartbeatMs !== undefined
      ? { sseHeartbeatMs: config.sseHeartbeatMs }
      : {}),
    ...(receiptsEnabled ? { decisionReceiptsEnabled: true } : {}),
  };

  // Art. 50 AI Act: machine-readable marker on successful completions.
  if (config.aiDisclosure !== undefined && config.aiDisclosure !== "off") {
    const disclosure = aiDisclosureMiddleware(config.aiDisclosure);
    app.use("/v1/chat/completions", disclosure);
    app.use("/v1/responses", disclosure);
    app.use("/v1/responses/*", disclosure);
    app.use("/v1/messages", disclosure);
    app.use("/v1/ag-ui", disclosure);
  }
  const chatRouter = createChatRouter(
    flowRegistry,
    graphEngine,
    monitoringService,
    jwtVerifier,
    flowDispatcher,
    inferenceRouterOptions,
  );
  app.route("/", chatRouter);

  // Anthropic Messages API (`POST /v1/messages`, ADR 0038) — a translation
  // layer that hands every request to the chat router above in-process, so it
  // runs the identical pipeline. The trust-proxy entry point for clients that
  // speak the Anthropic API.
  app.route("/", createMessagesRouter(chatRouter));

  // AG-UI protocol (`POST /v1/ag-ui`, ADR 0072) — a translation layer that
  // hands every run to the chat router above in-process, so it runs the
  // identical pipeline, and re-emits the chunk stream as AG-UI 1.0 events.
  // The transport entry point for agent frontends that speak AG-UI. Resume
  // runs observe the approval gate (ADR 0072 decision 4) — never decide.
  app.route(
    "/",
    createAgUiRouter(
      chatRouter,
      approvalGate !== undefined ? { approvalGate, logger } : { logger },
    ),
  );

  // OpenAI Responses API (`POST /v1/responses`) — same pipeline as chat, with a
  // translation layer for the Responses request/response shapes. Clients like
  // n8n's OpenAI node target this endpoint instead of chat completions.
  app.route(
    "/",
    createResponsesRouter(
      flowRegistry,
      graphEngine,
      monitoringService,
      jwtVerifier,
      flowDispatcher,
      inferenceRouterOptions,
    ),
  );

  if (jobStore !== undefined) {
    app.route("/", createJobsRouter(jobStore));
    logger.info("Async job status API enabled at /v1/jobs/:id");
  }

  // Batch API (T14.15, experimental): `/v1/files` and `/v1/batches`. Only with
  // BATCH_API_ENABLED=true. Each line runs as a normal chat request through
  // this very app, so every governance step applies.
  if (config.batchApiEnabled === true && deps.storeFactory !== undefined) {
    const stores = new BatchStores(
      deps.storeFactory.keyValue<string, StoredFile>("batch-files"),
      deps.storeFactory.keyValue<string, StoredBatch>("batches"),
    );
    const runner = new BatchRunner(
      stores,
      (request) => Promise.resolve(app.fetch(request)),
      logger.child({ component: "batch" }),
    );
    app.route("/", createBatchRouter({ stores, runner }));
    logger.info("Batch API enabled at /v1/files and /v1/batches (experimental)");
  }

  // Sessions of external agents (ADR 0049, experimental).
  const { agentSessions } = deps;
  if (agentSessions !== undefined) {
    app.route(
      "/",
      createAgentSessionsRouter({
        sessions: agentSessions,
        flowAuthorizer,
        ...(config.flowScopeClaims !== undefined ? { flowScopeClaims: config.flowScopeClaims } : {}),
        authorizationEnabled: config.authzEnabled ?? true,
      }),
    );
    logger.info("External agent sessions enabled at /v1/agent-sessions (experimental)");
  }

  // Governed proxy endpoints (T14.14, decision D7): `POST /v1/embeddings`,
  // `/v1/images/generations` and `/v1/rerank`. Absent unless PROXY_ENDPOINTS
  // names at least one endpoint, so a default deployment does not expose them
  // at all — the route reference lists them as a conditional group.
  if (config.proxyEndpoints !== undefined && config.proxyEndpoints.length > 0) {
    // C2PA Content Credentials (ADR 0071): with C2PA_MODE=embed or
    // `sidecar` every images answer is marked through the signing sidecar —
    // loadConfig() already guarantees the credential pair exists and fails
    // startup when it does not. A key the sidecar could not sign with fails
    // here, at wiring time, rather than on the first request; enabling the
    // mode without credentials is a wiring contradiction and throws too
    // (fail-visible, never a silently unsigned answer).
    const c2paMode = config.c2paMode ?? "off";
    let c2paMarking: C2paImageMarking | undefined;
    if (c2paMode !== "off") {
      if (
        config.c2paSigningKey === undefined ||
        config.c2paSigningCert === undefined
      ) {
        throw new Error(
          `C2PA_MODE=${c2paMode} requires C2PA_SIGNING_KEY and C2PA_SIGNING_CERT`,
        );
      }
      c2paMarking = createC2paImageMarking({
        mode: c2paMode,
        socketPath: config.c2paSidecarSocket ?? DEFAULT_C2PA_SIDECAR_SOCKET,
        keyPem: config.c2paSigningKey,
        certChainPem: config.c2paSigningCert,
      });
    }
    app.route(
      "/",
      createProxyEndpointsRouter({
        endpoints: config.proxyEndpoints,
        entries: config.proxyEndpointModels ?? [],
        logger: logger.child({ component: "proxy-endpoints" }),
        metrics,
        auditLog,
        ...(budgetService !== undefined ? { costTracker: budgetService } : {}),
        budgetDailyPerTenant: config.budgetDailyPerTenant ?? 0,
        // Same pricing source a flow node uses, so a proxy call is never
        // silently free for a model the operator priced in LLM_PRICING.
        ...(config.llmPricing !== undefined
          ? { pricingOverrides: config.llmPricing }
          : {}),
        ...(piiVault !== undefined ? { vault: piiVault } : {}),
        ...(receiptStore !== undefined ? { receiptStore } : {}),
        ...(transparencyLog !== undefined ? { transparencyLog } : {}),
        ...(receiptSigningKey !== undefined ? { receiptSigningKey } : {}),
        ...(c2paMarking !== undefined ? { c2pa: c2paMarking } : {}),
        getToolAuthzHash: () => toolAuthzLoader.engine.policyHash(),
        getCompliancePolicy,
      }),
    );
    logger.info("Governed proxy endpoints enabled", {
      endpoints: config.proxyEndpoints.join(","),
      mappings: (config.proxyEndpointModels ?? []).length,
      ...(config.c2paMode !== undefined && config.c2paMode !== "off"
        ? { c2paMode: config.c2paMode }
        : {}),
    });
  }

  // Decision_Receipts (Req 15.4): tenant-scoped receipt lookup, Merkle
  // inclusion proofs, and the public verification JWKS.
  if (receiptsEnabled && receiptStore !== undefined) {
    app.route(
      "/",
      createReceiptsRouter({
        receiptStore,
        signingKey: receiptSigningKey,
        ...(transparencyLog !== undefined ? { transparencyLog } : {}),
        ...(receiptSaltStore !== undefined ? { saltStore: receiptSaltStore } : {}),
        logSigners: [
          {
            alg: "EdDSA",
            privateKey: receiptSigningKey.privateKey,
            kid: receiptSigningKey.kid,
          },
          ...(receiptPqKey !== undefined ? [receiptPqKey] : []),
        ],
      }),
    );
    app.route("/", createReceiptJwksRouter(receiptSigningKey, receiptPqKey));
    logger.info("Decision receipts API enabled at /v1/receipts/:id");
  }

  // Evidence-chain JWKS (ADR 0030): the public half of EVIDENCE_SIGNING_KEY
  // plus, when set, the public half of ERASURE_RECEIPT_SIGNING_KEY, so
  // auditors can verify audit anchors / Evidence Bundles / Erasure Receipts
  // offline without any shared secret. A malformed erasure key fails the
  // start loudly, like the evidence key.
  const erasureJwksKey = parseEvidenceSigningKey(config.erasureReceiptSigningKey);
  // Post-quantum companion (ADR 0080): published as an extra AKP/ML-DSA-65
  // entry so the ML-DSA half of the hybrid envelope verifies from this same
  // document. A malformed PQ key fails the start loudly, like the others.
  const evidencePqKey = parseEvidencePqSigningKey(config.evidencePqSigningKey);
  if (
    evidenceKey !== undefined ||
    erasureJwksKey !== undefined ||
    evidencePqKey !== undefined
  ) {
    app.route(
      "/",
      createEvidenceJwksRouter(
        evidenceKey,
        erasureJwksKey !== undefined ? [erasureJwksKey] : [],
        evidencePqKey,
      ),
    );
    logger.info(
      "Evidence-chain JWKS enabled at /.well-known/atf-evidence-jwks.json",
    );
  }
  // One URL for every public signing key, each with its purpose. The
  // per-purpose endpoints above and below stay as they are.
  app.route(
    "/",
    createAtfJwksRouter({
      evidenceKey,
      erasureKey: erasureJwksKey,
      receiptKey: receiptsEnabled && receiptStore !== undefined ? receiptSigningKey : undefined,
      receiptPqKey: receiptsEnabled && receiptStore !== undefined ? receiptPqKey : undefined,
      transactionJwks: createTransactionJwksSource(),
    }),
  );

  // Durable Agent Runtime — recovery sweeper (see job-store.ts /
  // job-recovery-sweeper.ts module doc comments). Only meaningful with a
  // job store AND JOB_RECOVERY_ENABLED; otherwise async jobs keep their
  // pre-existing (non-recoverable) behaviour.
  let jobRecoverySweeper:
    | import("../graph/job-recovery-sweeper.js").JobRecoverySweeper
    | undefined;
  if (jobStore !== undefined && jobRecoveryOptions !== undefined) {
    const { createJobRecoverySweeper } =
      await import("../graph/job-recovery-sweeper.js");
    const { createJobRetryRunner } = await import("../routes/chat/metering.js");
    const retryJob = createJobRetryRunner({
      graphEngine,
      jobStore,
      admission: executionAdmission,
      leaseMs: jobRecoveryOptions.leaseMs,
      ...(jobRecoveryOptions.contextSecret !== undefined
        ? { contextSecret: jobRecoveryOptions.contextSecret }
        : {}),
      ...(durableJobs !== undefined ? { durable: durableJobs } : {}),
    });
    jobRecoverySweeper = createJobRecoverySweeper(
      { intervalMs: config.jobRecoverySweepIntervalMs ?? 60_000 },
      {
        jobStore,
        retry: retryJob,
        logger,
      },
    );
    jobRecoverySweeper.start();
    durableJobs?.start({
      jobStore,
      run: retryJob,
      sweepMs: config.jobRecoverySweepIntervalMs ?? 60_000,
      maxAgeMs: (config.jobsTtlSeconds ?? 3600) * 1000,
    });
    logger.info(
      "Durable Agent Runtime enabled — async jobs recover from a crash",
      {
        maxAttempts: jobRecoveryOptions.maxAttempts,
        leaseMs: jobRecoveryOptions.leaseMs,
        sweepIntervalMs: config.jobRecoverySweepIntervalMs ?? 60_000,
      },
    );
  }
}
