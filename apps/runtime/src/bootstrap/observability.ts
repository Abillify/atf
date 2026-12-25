// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Observability builder (`src/bootstrap/observability.ts`)
 *
 * Creates all observability subsystems:
 *   - Metrics collector
 *   - Budget service + cost-anomaly detector + spend-recorder decorator
 *   - Token-limit service + enforcer
 *   - Audit log
 *   - Retention service
 *   - Data-retention sweep
 *
 * Grouped together because they all read from the same Database and share the
 * same webhook sink, keeping their wiring in one place rather than scattered
 * throughout index.ts.
 */

import type { AppConfig } from "../config/index.js";
import type { Logger } from "../observability/logger.js";
import type { Database } from "../db/database.js";
import type { MemoryStore } from "../graph/memory-store.js";
import { createMetrics, type Metrics } from "../observability/metrics.js";
import { BudgetService, PostgresCostStore } from "../observability/cost.js";
import type { SpendRecorder } from "../observability/cost.js";
import {
  PostgresTokenLimitStore,
  InMemoryTokenLimitStore,
  PostgresUsageAnalytics,
  EmptyUsageAnalytics,
  TokenLimitService,
  TokenLimitEnforcer,
  type TokenLimitStore,
  type UsageAnalytics,
} from "../observability/token-limits.js";
import {
  ProviderBudgetFilter,
  RequestRateLimitEnforcer,
} from "../observability/rate-limits.js";
import {
  BudgetAlerter,
  createWebhookSink,
} from "../observability/budget-alerts.js";
import { createCostAnomalyDetector } from "../observability/cost-anomaly.js";
import { createAuditLog, type AuditLog } from "../observability/audit-log.js";
import { createAuditAnchorService } from "../observability/audit-anchor.js";
import {
  createTsaStamper,
  TSA_FAILURE_METRIC,
} from "../observability/audit-timestamp.js";
import {
  createAuditForwarder,
  type AuditForwarder,
} from "../observability/audit-forwarder.js";
import {
  parseEvidenceSigningKey,
  type Ed25519EvidenceKey,
} from "../observability/evidence-key.js";
import {
  parseEvidencePqSigningKey,
  type MlDsaEvidenceKey,
} from "../observability/evidence-key-pq.js";
import {
  RetentionService,
  subjectUserIds,
  type ErasureSubject,
  type RetentionTarget,
} from "../observability/retention.js";
import {
  replayRetentionTarget,
  executionHistoryRetentionTarget,
  memoryRetentionTarget,
  piiVaultRetentionTarget,
} from "../observability/retention-targets.js";
import {
  analysisArtifactRetentionTarget,
  executionFeedbackRetentionTarget,
  evalCasesRetentionTarget,
  receiptSaltRetentionTarget,
  durableRunRetentionTarget,
  answerCitationsRetentionTarget,
  assistantDataRetentionTarget,
  assistantWorkspaceRetentionTarget,
  autopilotRunRetentionTarget,
  conversationCheckpointRetentionTarget,
  costLedgerRetentionTarget,
  DB_RETENTION_TARGET,
  rocketchatConnectRetentionTarget,
  uncoveredRetentionTarget,
} from "../observability/retention-db-targets.js";
import type { ReplayStore } from "../graph/replay.js";
import type { ExecutionStore } from "../monitoring/execution-store.js";
import type { PiiVaultStore } from "../graph/pii-vault.js";
import {
  AlertDispatcher,
  alertingActive,
  emitAlert,
  setAlertDispatcher,
} from "../alerting/alert-dispatcher.js";
import {
  SINGLE_TENANT_SCOPE,
  type SemanticCache,
} from "../graph/semantic-cache.js";

export interface ObservabilityResult {
  metrics: Metrics;
  budgetService: BudgetService;
  spendRecorder: SpendRecorder;
  tokenLimitService: TokenLimitService;
  tokenLimitEnforcer: TokenLimitEnforcer;
  /** Per-key/per-provider RPM+TPM caps (T14.6); always present, no-op by default. */
  rateLimitEnforcer: RequestRateLimitEnforcer;
  /** Pool-side provider budget predicate (T14.6); fail-open by default. */
  providerBudgetFilter: ProviderBudgetFilter;
  tokenLimitStore: TokenLimitStore;
  usageAnalytics: UsageAnalytics;
  auditLog: AuditLog;
  retentionService: RetentionService | undefined;
  auditAnchor:
    | import("../observability/audit-anchor.js").AuditAnchorService
    | undefined;
  /**
   * SIEM forwarder (`AUDIT_FORWARD_URL`, review follow-up G3) when
   * configured; undefined when forwarding is disabled or the audit trail is
   * not durable.
   */
  auditForwarder: AuditForwarder | undefined;
  /**
   * Parsed Ed25519 evidence key (`EVIDENCE_SIGNING_KEY`, ADR 0030) when
   * configured. Signs audit anchors, Evidence Bundles, and Erasure Receipts
   * asymmetrically; its public half is published at
   * `/.well-known/atf-evidence-jwks.json`.
   */
  evidenceKey: Ed25519EvidenceKey | undefined;
  /**
   * Parsed post-quantum companion key (`EVIDENCE_PQ_SIGNING_KEY`, ADR 0080)
   * when configured. Adds the additive `signatures[]` envelope to the artefacts
   * the Ed25519 evidence key signs; unset leaves them byte-identical.
   */
  evidencePqKey: MlDsaEvidenceKey | undefined;
  /**
   * RFC 3161 stamper (ADR 0068). Always present; `enabled` is false
   * without `TSA_URLS`, in which case every call is a no-op returning [].
   * Shared between the audit-anchor service and the receipt tree-head sealer
   * so one TSA configuration covers both artefact kinds.
   */
  tsaStamper: import("../observability/audit-timestamp.js").TsaStamper;
}

/**
 * Retention target for the semantic cache. Cached answers are keyed by tenant
 * and user (plus model, context and sampling params), so a subject is resolved
 * to the user identifiers it carries — the same resolution the other in-process
 * targets use — and every entry of those users is removed. A subject without
 * user identifiers erases nothing, because the cache cannot enumerate the users
 * of a tenant.
 *
 * With a database-backed cache the entries are deleted in the database, so an
 * erasure reaches every replica and entries written before a restart. When the
 * backing store cannot delete entries, the target keeps reporting the gap
 * instead of claiming an erasure it cannot perform.
 */
export function semanticCacheRetentionTarget(
  cache: SemanticCache,
): RetentionTarget {
  if (cache.erasureSupported === false) {
    return {
      name: "semantic_cache",
      erasureGap: "the configured vector store cannot delete entries",
    };
  }
  // Entries written before user scoping was stored cannot be found per user;
  // the first erasure after the start drops them (the cache refills).
  let unattributedDropped = false;
  return {
    name: "semantic_cache",
    ...(cache.purgeOlderThan !== undefined
      ? { purgeOlderThan: cache.purgeOlderThan.bind(cache) }
      : {}),
    eraseSubject: async (subject: ErasureSubject): Promise<number> => {
      const tenantScope = subject.tenantId?.trim() || SINGLE_TENANT_SCOPE;
      let erased = 0;
      for (const userId of subjectUserIds(subject)) {
        erased += await cache.eraseUser(tenantScope, userId);
      }
      if (!unattributedDropped && cache.eraseUnattributed !== undefined) {
        await cache.eraseUnattributed();
        unattributedDropped = true;
      }
      return erased;
    },
  };
}

export function buildObservability(
  config: AppConfig,
  logger: Logger,
  database: Database | undefined,
  {
    executionStore,
    replayStore,
    memoryStore,
    piiVaultStore,
    semanticCache,
    metrics: metricsOption,
  }: {
    executionStore?: ExecutionStore;
    replayStore?: ReplayStore;
    memoryStore?: MemoryStore;
    piiVaultStore?: PiiVaultStore;
    /**
     * Active semantic cache, registered as an erasure target so a
     * right-to-be-forgotten run removes that user's cached answers too.
     */
    semanticCache?: SemanticCache;
    /**
     * Pre-built metrics registry. index.ts creates metrics before the cache
     * bundle (the memory extractor reports degradations through them,
     * Req 7.8) and hands the same instance to this bundle so every
     * subsystem shares one registry. Defaults to a fresh registry
     * honoring `METRICS_ENABLED`.
     */
    metrics?: Metrics;
  } = {},
): ObservabilityResult {
  // ── Metrics ───────────────────────────────────────────────────────────────
  const metrics = metricsOption ?? createMetrics(config.metricsEnabled ?? true);

  // ── Budget service ────────────────────────────────────────────────────────
  const costStore =
    database !== undefined ? new PostgresCostStore(database) : undefined;
  const budgetService = new BudgetService(
    config.budgetDailyPerTenant ?? 0,
    costStore,
    logger,
  );

  // ── Budget alerter ────────────────────────────────────────────────────────
  const webhookSink =
    config.budgetAlertWebhookUrl !== undefined
      ? createWebhookSink(config.budgetAlertWebhookUrl, { logger })
      : undefined;

  // Central alert dispatcher (ALERT_SINKS). Without sinks it stays inactive and
  // every emitter is a no-op.
  setAlertDispatcher(
    (config.alertSinks?.length ?? 0) > 0
      ? new AlertDispatcher({ sinks: config.alertSinks ?? [], logger })
      : undefined,
  );

  // The budget threshold webhook keeps working as before; the central
  // dispatcher gets the same crossing as one more event.
  const budgetSink: import("../observability/budget-alerts.js").AlertSink | undefined =
    webhookSink !== undefined || alertingActive()
      ? async (alert) => {
          emitAlert({
            type: "budget_threshold",
            severity: alert.threshold >= 1 ? "critical" : "warning",
            key: `tenant:${alert.tenant}:${alert.threshold}`,
            summary: `Tenant ${alert.tenant} used ${Math.round(alert.utilization * 100)} % of its daily budget.`,
            fields: {
              scope: "tenant",
              tenant: alert.tenant,
              threshold: alert.threshold,
              spent: alert.spent,
              cap: alert.cap,
              utilization: alert.utilization,
            },
          });
          return webhookSink !== undefined ? webhookSink(alert) : true;
        }
      : undefined;

  const budgetAlerter =
    budgetSink !== undefined &&
    (config.budgetAlertThresholds?.length ?? 0) > 0 &&
    (config.budgetDailyPerTenant ?? 0) > 0
      ? new BudgetAlerter({
          thresholds: config.budgetAlertThresholds ?? [],
          cap: config.budgetDailyPerTenant ?? 0,
          sink: budgetSink,
          logger,
        })
      : undefined;
  if (budgetAlerter !== undefined) {
    logger.info("Budget alerts enabled", {
      thresholds: config.budgetAlertThresholds,
    });
  }

  // ── Cost anomaly detector ─────────────────────────────────────────────────
  const costAnomalyDetector = createCostAnomalyDetector(
    {
      enabled: config.costAnomalyEnabled ?? false,
      windowMs: config.costAnomalyWindowMs,
      baselineDays: config.costAnomalyBaselineDays,
      minBaselineDays: config.costAnomalyMinBaselineDays,
      spikeMultiplier: config.costAnomalySpikeMultiplier,
      minAbsolute: config.costAnomalyMinAbsolute,
      cooldownMs: config.costAnomalyCooldownMs,
    },
    webhookSink,
    logger,
  );

  // ── Token limits ──────────────────────────────────────────────────────────
  const tokenLimitStore: TokenLimitStore =
    database !== undefined
      ? new PostgresTokenLimitStore(database)
      : new InMemoryTokenLimitStore();
  const usageAnalytics: UsageAnalytics =
    database !== undefined
      ? new PostgresUsageAnalytics(database)
      : new EmptyUsageAnalytics();
  const tokenLimitService = new TokenLimitService(
    tokenLimitStore,
    usageAnalytics,
    { timeZone: config.limitsTimezone ?? "UTC" },
  );
  const tokenLimitEnforcer = new TokenLimitEnforcer(tokenLimitService);
  // Per-key / per-provider RPM+TPM caps (T14.6). Shared Redis buckets when
  // REDIS_URL is set; per-replica otherwise (the enforcer warns at REPLICAS>1).
  const rateLimitEnforcer = new RequestRateLimitEnforcer(
    () => tokenLimitStore.list(),
    {
      ...(config.redisUrl !== undefined ? { redisUrl: config.redisUrl } : {}),
      replicas: config.replicas ?? 1,
      logger,
    },
  );
  // Pool-side provider filter: an over-budget provider is SKIPPED while other
  // pool members remain available (never a hard failure by itself).
  const providerBudgetFilter = new ProviderBudgetFilter(
    tokenLimitService,
    rateLimitEnforcer,
  );

  // ── Spend recorder (decorator over budget service) ────────────────────────
  // Post-call TPM metering (T14.6): every recorded LLM spend also feeds the
  // ACTUAL token usage into the rate buckets. `consume` is a cached no-op
  // while no TPM rule exists, so the default path stays unchanged.
  const spendRecorder: SpendRecorder = {
    record: (tenant, amount, detail) => {
      budgetService.record(tenant, amount, detail);
      if (budgetAlerter !== undefined) {
        void budgetService
          .check(tenant)
          .then((d) => budgetAlerter.observe(tenant, d.spent))
          .catch(() => {});
      }
      if (costAnomalyDetector !== undefined && amount > 0) {
        void costAnomalyDetector.observe(tenant, amount).catch(() => {});
      }
      const tokens =
        (detail?.promptTokens ?? 0) + (detail?.completionTokens ?? 0);
      if (tokens > 0) {
        void rateLimitEnforcer
          .consume({
            ...(detail?.apiKeyId !== undefined
              ? { apiKeyId: detail.apiKeyId }
              : {}),
            ...(detail?.provider !== undefined
              ? { provider: detail.provider }
              : {}),
            tokens,
          })
          .catch(() => {});
      }
    },
  };

  // ── Audit log ─────────────────────────────────────────────────────────────
  // Req 1.9 (platform-hardening): every failed durable audit write increments
  // the write-failure counter (readiness surfaces it as `degraded`, Prod_Gate
  // and alerting key off it) — a silently lost trail must be observable.
  const auditLog: AuditLog = createAuditLog(database, logger, () => {
    metrics.recordCounter("aiperator_audit_write_failures_total", {});
  });

  // ── Audit chain external anchoring (key- or secret-gated) ─────────────────
  // Signs the chain tip periodically and stores the anchor OUTSIDE the audit
  // DB, so a wholesale internally-consistent chain rebuild is detectable — the
  // strong guarantee the dossier's `tamperEvident` relies on. With
  // EVIDENCE_SIGNING_KEY (ADR 0030) the anchors are Ed25519-signed and
  // third-party verifiable via the published JWKS; AUDIT_ANCHOR_SECRET remains
  // the legacy HMAC path.
  const evidenceKey = parseEvidenceSigningKey(config.evidenceSigningKey);
  // Post-quantum companion (ADR 0080). Parsed once here so the audit anchor
  // and every consumer share one key; a malformed value fails the start loudly.
  const evidencePqKey = parseEvidencePqSigningKey(config.evidencePqSigningKey);
  // RFC 3161 stamping (ADR 0068). Disabled without TSA_URLS — the
  // stamper is then a no-op and anchors stay byte-identical to an
  // untimestamped deployment (ADR 0068). Requests go through the Egress_Guard; a
  // TSA failure never blocks the anchor cadence, it increments
  // `aiperator_tsa_failures_total{reason}` and the restamp job retries.
  const tsaStamper = createTsaStamper({
    urls: config.tsaUrls ?? [],
    ...(config.tsaTrustAnchorsFile !== undefined
      ? { trustAnchorsFile: config.tsaTrustAnchorsFile }
      : {}),
    ...(config.tsaPolicyOid !== undefined
      ? { policyOid: config.tsaPolicyOid }
      : {}),
    ...(config.tsaTimeoutMs !== undefined
      ? { timeoutMs: config.tsaTimeoutMs }
      : {}),
    logger,
    onFailure: (reason) =>
      metrics.recordCounter(TSA_FAILURE_METRIC, { reason }),
  });
  const auditAnchor = createAuditAnchorService(auditLog, {
    ...(evidenceKey !== undefined ? { key: evidenceKey } : {}),
    ...(evidencePqKey !== undefined ? { pqKey: evidencePqKey } : {}),
    ...(config.auditAnchorSecret !== undefined
      ? { secret: config.auditAnchorSecret }
      : {}),
    ...(config.auditAnchorIntervalMs !== undefined
      ? { intervalMs: config.auditAnchorIntervalMs }
      : {}),
    ...(config.auditAnchorFile !== undefined
      ? { filePath: config.auditAnchorFile }
      : {}),
    ...(config.tsaUrls !== undefined && config.tsaUrls.length > 0
      ? { stamper: tsaStamper }
      : {}),
    ...(config.tsaRequired === true ? { tsaRequired: true } : {}),
    logger,
  });
  if (auditAnchor !== undefined) {
    auditAnchor.start();
    logger.info("Audit chain anchoring enabled (signed external checkpoints)", {
      intervalMs: config.auditAnchorIntervalMs ?? 6 * 60 * 60_000,
      file: config.auditAnchorFile ?? "(memory only)",
      algorithm: evidenceKey !== undefined ? "ed25519" : "hmac-sha256",
      ...(config.tsaUrls !== undefined && config.tsaUrls.length > 0
        ? {
            tsa: {
              urls: config.tsaUrls.length,
              required: config.tsaRequired === true,
              trustAnchors:
                config.tsaTrustAnchorsFile !== undefined ? "file" : "missing",
            },
          }
        : {}),
    });
  }

  // ── Audit SIEM forwarding (review follow-up G3) ──────────────────────────
  // Pushes the audit trail to an external webhook as NDJSON through the
  // Egress_Guard. Needs the durable (Postgres) audit log: the send position
  // lives in `audit_forward_state`, which an in-memory trail does not have.
  const auditForwarder = createAuditForwarder(
    database,
    {
      url: config.auditForwardUrl ?? "",
      ...(config.auditForwardToken !== undefined
        ? { token: config.auditForwardToken }
        : {}),
      ...(config.auditForwardBatchSize !== undefined
        ? { batchSize: config.auditForwardBatchSize }
        : {}),
      ...(config.auditForwardIntervalMs !== undefined
        ? { intervalMs: config.auditForwardIntervalMs }
        : {}),
      metrics,
    },
    logger,
  );
  if (auditForwarder !== undefined) {
    auditForwarder.start();
    logger.info("Audit SIEM forwarding enabled (NDJSON via Egress_Guard)", {
      intervalMs: config.auditForwardIntervalMs ?? 15_000,
      batchSize: config.auditForwardBatchSize ?? 100,
    });
  }

  // ── Retention service ─────────────────────────────────────────────────────
  let retentionService: RetentionService | undefined;
  if (config.retentionEnabled === true) {
    const targets = [];
    if (replayStore !== undefined)
      targets.push(replayRetentionTarget(replayStore));
    // The PII vault resolves a user to their executions, so it must erase
    // before the execution history removes that attribution.
    if (piiVaultStore !== undefined)
      targets.push(
        piiVaultRetentionTarget(
          piiVaultStore,
          executionStore !== undefined
            ? (subject) => executionStore.executionIdsForSubject(subject)
            : undefined,
        ),
      );
    // Conversation checkpoints resolve a subject to its threads through the
    // execution history, so they too must erase before it.
    if (config.checkpointingEnabled === true) {
      targets.push(
        database !== undefined && executionStore !== undefined
          ? conversationCheckpointRetentionTarget(database, (subject) =>
              executionStore.conversationThreadsForSubject(subject),
            )
          : uncoveredRetentionTarget(
              DB_RETENTION_TARGET.conversationCheckpoints,
              "in-memory conversation checkpoints (no DATABASE_URL) are only cleared by a restart",
            ),
      );
    }
    if (config.assistantsEnabled === true) {
      targets.push(
        database !== undefined
          ? assistantDataRetentionTarget(database)
          : uncoveredRetentionTarget(
              DB_RETENTION_TARGET.assistantData,
              "in-memory assistant stores (no DATABASE_URL) are only cleared by a restart",
            ),
        assistantWorkspaceRetentionTarget(
          config.assistantWorkspaceRoot ?? "./data/assistants",
        ),
      );
    }
    if (database !== undefined) {
      targets.push(
        costLedgerRetentionTarget(database),
        analysisArtifactRetentionTarget(database),
        rocketchatConnectRetentionTarget(database),
        autopilotRunRetentionTarget(database),
        // The table always exists (migration 50); with the feature off it
        // simply stays empty, so the age purge is a cheap no-op.
        answerCitationsRetentionTarget(database),
        // Migration 55; empty (cheap no-op) until a client sends feedback.
        executionFeedbackRetentionTarget(database),
        evalCasesRetentionTarget(database),
        receiptSaltRetentionTarget(database),
        durableRunRetentionTarget(database),
      );
    }
    if (semanticCache !== undefined) {
      targets.push(semanticCacheRetentionTarget(semanticCache));
    }
    if (executionStore !== undefined)
      targets.push(executionHistoryRetentionTarget(executionStore));
    if (memoryStore !== undefined)
      targets.push(memoryRetentionTarget(memoryStore));

    if (targets.length === 0) {
      logger.warn(
        "RETENTION_ENABLED is set but no retention-capable store is active " +
          "(enable REPLAY_ENABLED / MEMORY_ENABLED / DATABASE_URL). Retention is inert.",
      );
    } else {
      retentionService = new RetentionService(
        targets,
        {
          ...(config.retentionMaxAgeDays !== undefined
            ? { maxAgeDaysByTarget: config.retentionMaxAgeDays }
            : {}),
          ...(config.retentionDefaultMaxAgeDays !== undefined
            ? { defaultMaxAgeDays: config.retentionDefaultMaxAgeDays }
            : {}),
        },
        { logger },
      );
      retentionService.start(config.retentionSweepIntervalMs ?? 21_600_000);
      logger.info("Data retention & RTBF enabled", {
        targets: retentionService.describeTargets(),
      });
    }
  }

  return {
    metrics,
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
    evidencePqKey,
    // Shared with the receipt tree-head sealer: one stamper, both
    // artefact kinds. Disabled (no-op) without TSA_URLS.
    tsaStamper,
  };
}
