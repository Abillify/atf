// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Guardrails builder (`src/bootstrap/guardrails.ts`)
 *
 * Constructs every guardrail and safety gate:
 *   - Input guardrail (heuristic + optional model-based second opinion)
 *   - Output guardrail (PII redaction / content blocklist)
 *   - Tool-egress DLP guardrail
 *   - Per-flow guardrail resolver
 *   - Human-in-the-loop approval gate (local + optional distributed/Redis)
 *   - Groundedness / citation gate (LLM or semantic)
 *
 * Keeping every "safety control" together makes it easy to audit, and the
 * fail-open/fail-closed semantics (ADR-0002) are visible in one place.
 */

import type { AppConfig } from "../config/index.js";
import type { Logger } from "../observability/logger.js";
import type { GuardrailPolicyService as GuardrailPolicy } from "../graph/guardrail-policy.js";
import type { Embedder } from "../graph/semantic-cache.js";
import { InputGuardrail } from "../graph/input-guardrails.js";
import { createModelInputClassifier } from "../graph/input-guardrail-model.js";
import {
  createOutputGuardrail,
  createToolEgressGuardrail,
  type OutputGuardrail,
  type ToolEgressGuardrail,
} from "../graph/output-guardrails.js";
import {
  createCalibratedBound,
  loadGroundingCalibration,
  type CalibratedBound,
} from "../graph/claims/calibration.js";
import { createFlowGuardrailResolver } from "../graph/flow-guardrail-resolver.js";
import {
  createApprovalGate,
  idempotentApprovalGate,
  type ApprovalRegistry as ApprovalGate,
} from "../graph/approval-gate.js";
import { serviceDefaultApproverRule } from "../graph/approver-rule.js";
import { approvalProgressBus } from "../graph/approval-progress-bus.js";
import {
  loadApprovalVerifier,
  signedApprovalGate,
} from "../security/approval-signature.js";
import { createDistributedApprovalGate } from "../graph/distributed-approval.js";
import {
  createGroundednessGate,
  type GroundednessGate,
} from "../graph/groundedness.js";
import { createClaimsAnswerStageRunner } from "../graph/claims/answer-stage.js";
import { createClaimVerifier } from "../graph/claims/verify.js";
import {
  createLlmProvider,
  createEmbeddingProvider,
} from "../graph/llm-factory.js";
import { AiSdkEmbedder } from "../graph/semantic-cache.js";
import { maybeCacheEmbedder } from "../graph/embedding-cache.js";
import {
  createToolOutputValidator,
  type ToolOutputValidator,
} from "../mcp/tool-output-validator.js";
import {
  createExternalGuardrailClient,
  type ExternalGuardrailClient,
} from "../graph/external-guardrails.js";

import { durableApprovalGate } from "../durable/durable-approvals.js";
import type { DurableRunStore } from "../durable/run-store.js";

export interface GuardrailsResult {
  inputGuardrail: InputGuardrail | undefined;
  inputGuardrailClassify:
    | ReturnType<typeof createModelInputClassifier>
    | undefined;
  outputGuardrail: OutputGuardrail | undefined;
  toolEgressGuardrail: ToolEgressGuardrail | undefined;
  toolOutputValidator: ToolOutputValidator | undefined;
  /**
   * External guardrail providers (GUARDRAIL_PROVIDERS, T14.9). Undefined
   * when no provider is configured — every hook then stays a no-op.
   */
  externalGuardrails: ExternalGuardrailClient | undefined;
  flowGuardrailResolver: ReturnType<typeof createFlowGuardrailResolver>;
  approvalGate: ApprovalGate | undefined;
  groundednessGate: GroundednessGate | undefined;
}

export async function buildGuardrails(
  config: AppConfig,
  logger: Logger,
  guardrailPolicy: GuardrailPolicy,
  sharedEmbedder: Embedder | undefined,
  durableStore?: DurableRunStore,
): Promise<GuardrailsResult> {
  // ── Heuristic input guardrail ─────────────────────────────────────────────
  const inputGuardrail =
    config.inputGuardrailsEnabled === true
      ? new InputGuardrail({ threshold: config.inputGuardrailThreshold ?? 0.8 })
      : undefined;
  if (inputGuardrail !== undefined) {
    logger.info("Input guardrails enabled", {
      mode: config.inputGuardrailMode ?? "flag",
    });
  }

  // ── Optional model-based second opinion ──────────────────────────────────
  let inputGuardrailClassify:
    | ReturnType<typeof createModelInputClassifier>
    | undefined;
  if (
    inputGuardrail !== undefined &&
    config.inputGuardrailModel !== undefined
  ) {
    try {
      const guardrailModel = createLlmProvider(
        config.inputGuardrailModel,
        config,
      );
      inputGuardrailClassify = createModelInputClassifier(guardrailModel, {
        logger,
        failMode: config.inputGuardrailModelFailMode ?? "open",
        maxChars: config.inputGuardrailMaxChars,
      });
      logger.info("Model-based input guardrail enabled", {
        provider: config.inputGuardrailModel.provider,
        model: config.inputGuardrailModel.model,
        minScore: config.inputGuardrailModelMinScore ?? 0.3,
        invocation: config.inputGuardrailModelInvocation ?? "gray-zone",
        sampleRate: config.inputGuardrailModelSampleRate ?? 0,
        failMode: config.inputGuardrailModelFailMode ?? "open",
        maxChars: config.inputGuardrailMaxChars ?? 8000,
      });
    } catch (err) {
      logger.warn("Failed to build model-based input guardrail — disabled", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (
    inputGuardrail !== undefined &&
    config.inputGuardrailModel === undefined &&
    (config.inputGuardrailModelInvocation === "always" ||
      (config.inputGuardrailModelInvocation === "sample" &&
        (config.inputGuardrailModelSampleRate ?? 0) > 0))
  ) {
    // T1.2: the invocation mode asks for a model opinion that cannot run —
    // INPUT_GUARDRAIL_MODEL is not configured. Warn, do not fail the start
    // (the heuristic guardrail still works on its own).
    logger.warn(
      "INPUT_GUARDRAIL_MODEL_INVOCATION asks for model classification but " +
        "INPUT_GUARDRAIL_MODEL is not set — running heuristic-only",
      {
        invocation: config.inputGuardrailModelInvocation,
        sampleRate: config.inputGuardrailModelSampleRate ?? 0,
      },
    );
  }

  // ── Output guardrail ──────────────────────────────────────────────────────
  const outputGuardrailOpts = {
    enabled: config.outputGuardrailsEnabled ?? false,
    redactPii: config.guardrailRedactPii ?? true,
    ...(config.guardrailPiiTypes !== undefined
      ? { piiTypes: config.guardrailPiiTypes }
      : {}),
    ...(config.guardrailBlockedPatterns !== undefined
      ? { blockedPatterns: config.guardrailBlockedPatterns }
      : {}),
    mode: config.guardrailMode ?? "redact",
  } as const;
  const outputGuardrail = createOutputGuardrail(outputGuardrailOpts, logger);

  // ── Tool-egress DLP guardrail ─────────────────────────────────────────────
  const toolEgressGuardrail = createToolEgressGuardrail(
    {
      enabled: config.toolEgressGuardrailEnabled ?? false,
      redactPii: config.guardrailRedactPii ?? true,
      ...(config.guardrailPiiTypes !== undefined
        ? { piiTypes: config.guardrailPiiTypes }
        : {}),
      ...(config.guardrailBlockedPatterns !== undefined
        ? { blockedPatterns: config.guardrailBlockedPatterns }
        : {}),
      mode: config.toolEgressMode ?? "redact",
    },
    logger,
  );

  // ── Per-flow guardrail resolver ───────────────────────────────────────────
  const flowGuardrailResolver = createFlowGuardrailResolver(
    guardrailPolicy,
    {
      output: outputGuardrailOpts,
      egress: {
        enabled: config.toolEgressGuardrailEnabled ?? false,
        redactPii: config.guardrailRedactPii ?? true,
        ...(config.guardrailPiiTypes !== undefined
          ? { piiTypes: config.guardrailPiiTypes }
          : {}),
        ...(config.guardrailBlockedPatterns !== undefined
          ? { blockedPatterns: config.guardrailBlockedPatterns }
          : {}),
        mode: config.toolEgressMode ?? "redact",
      },
    },
    logger,
  );

  // ── Approval gate ─────────────────────────────────────────────────────────
  const approvalTimeoutMs = config.approvalTimeoutMs ?? 30_000;
  // The global four-eyes switch becomes the service default rule (ADR 0060
  // point 2): tools without a per-tool `approvers` rule behave exactly as
  // before, per-tool rules override it (strictest wins).
  const approvalServiceDefaultRule = serviceDefaultApproverRule(
    config.approvalRequireDifferentApprover === true,
  );
  let approvalGate: ApprovalGate | undefined = createApprovalGate(
    {
      enabled: config.approvalGateEnabled ?? false,
      ...(config.approvalRequireTools !== undefined
        ? { requireApprovalTools: config.approvalRequireTools }
        : {}),
      timeoutMs: approvalTimeoutMs,
      serviceDefaultRule: approvalServiceDefaultRule,
    },
    logger,
  );
  if (approvalGate !== undefined && config.redisUrl !== undefined) {
    approvalGate = await createDistributedApprovalGate(
      approvalGate,
      config.redisUrl,
      approvalTimeoutMs,
      logger,
    );
  }
  // Approvals of durable runs outlive the process (ADR 0056).
  if (approvalGate !== undefined && durableStore !== undefined) {
    approvalGate = durableApprovalGate(
      approvalGate,
      durableStore,
      config.durableApprovalTtlMs ?? 86_400_000,
      approvalServiceDefaultRule,
    );
  }
  // One approval per logical call; no re-ask after a denial (N-33).
  if (approvalGate !== undefined) {
    approvalGate = idempotentApprovalGate(approvalGate, logger);
  }
  if (approvalGate !== undefined && config.approvalWebauthnFile !== undefined) {
    approvalGate = signedApprovalGate(
      approvalGate,
      loadApprovalVerifier(config.approvalWebauthnFile),
    );
    logger.info("Approvals need a WebAuthn signature");
  }
  // Partial quorums ("1 of 2", ADR 0060) reach the SSE stream of the
  // execution that owns the approval through the progress bus.
  // Set once on the fully wrapped gate; every wrapper forwards the hook.
  // Where no stream is open for the execution (batch trigger, another
  // replica admitted the vote), the bus drops the event — inboxes and the
  // pending list still show the counts.
  approvalGate?.setProgressListener?.(
    (pending, summary) => approvalProgressBus.emit(pending, summary),
  );

  // ── Groundedness gate ─────────────────────────────────────────────────────
  let groundednessLlm: import("ai").LanguageModel | undefined;
  if (
    config.groundednessEnabled === true &&
    config.groundednessType === "llm" &&
    config.groundednessJudgeModel !== undefined
  ) {
    try {
      groundednessLlm = createLlmProvider(
        config.groundednessJudgeModel,
        config,
      );
    } catch (err) {
      logger.warn("Failed to build model-based groundedness judge", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Dedicated groundedness embedder — optional, falls back to sharedEmbedder.
  let groundednessEmbedder: Embedder | undefined = sharedEmbedder;
  if (
    config.groundednessEnabled === true &&
    config.groundednessType === "semantic" &&
    config.groundednessEmbeddingModel !== undefined
  ) {
    try {
      const raw: Embedder = new AiSdkEmbedder(
        createEmbeddingProvider(config.groundednessEmbeddingModel, config),
      );
      const cached = maybeCacheEmbedder(raw, {
        enabled: config.embeddingCacheEnabled ?? false,
        maxEntries: config.embeddingCacheMaxEntries ?? 2000,
        ttlSeconds: config.embeddingCacheTtlSeconds ?? 3600,
        logger,
      });
      groundednessEmbedder = cached ?? raw;
      logger.info("Dedicated groundedness embedding model enabled", {
        provider: config.groundednessEmbeddingModel.provider,
        model: config.groundednessEmbeddingModel.model,
      });
    } catch (err) {
      logger.warn(
        "Failed to build dedicated groundedness embedder — falling back to shared embedder",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }

  // Claims answer stage (T3.4 / ADR-0046): decompose + verify per claim. The
  // gate takes the evaluator as an injected runner — `graph/claims/verify.ts`
  // imports the lexical scorer from `graph/groundedness.ts` at runtime, so the
  // gate must not import the claims package back. A verifier outage is not a
  // startup failure: the claims type then scores lexically with a warning, and
  // `GROUNDING_FAIL_MODE=closed` turns a runtime outage into abstention.
  let claimsRunner:
    | ReturnType<typeof createClaimsAnswerStageRunner>
    | undefined;
  let claimsVerifier: { kind: string; model: string } | undefined;
  if (
    config.groundednessEnabled === true &&
    config.groundednessType === "claims"
  ) {
    try {
      const judgeModel =
        config.groundednessJudgeModel !== undefined
          ? createLlmProvider(config.groundednessJudgeModel, config)
          : undefined;
      const decomposerModel =
        config.groundednessDecomposerModel !== undefined
          ? createLlmProvider(config.groundednessDecomposerModel, config)
          : undefined;
      const verifier = createClaimVerifier(
        {
          ...(config.groundingNliUrl !== undefined
            ? { nliUrl: config.groundingNliUrl }
            : {}),
          ...(config.groundingNliModel !== undefined
            ? { nliModel: config.groundingNliModel }
            : {}),
          ...(config.groundingNliToken !== undefined
            ? { nliToken: config.groundingNliToken }
            : {}),
          ...(judgeModel !== undefined ? { llmModel: judgeModel } : {}),
          ...(config.groundednessJudgeModel !== undefined
            ? {
                llmModelId: `${config.groundednessJudgeModel.provider}/${config.groundednessJudgeModel.model}`,
              }
            : {}),
        },
        logger,
      );
      claimsRunner = createClaimsAnswerStageRunner(
        {
          verifier,
          ...(decomposerModel !== undefined ? { decomposerModel } : {}),
          ...(config.groundingFailMode !== undefined
            ? { failMode: config.groundingFailMode }
            : {}),
        },
        config.groundednessPassThreshold ?? 0.7,
      );
      claimsVerifier = { kind: verifier.kind, model: verifier.model };
      logger.info("Claims answer stage enabled", {
        verifier: verifier.kind,
        verifier_model: verifier.model,
        decomposer:
          config.groundednessDecomposerModel !== undefined ? "llm" : "deterministic",
        fail_mode: config.groundingFailMode ?? "open",
      });
    } catch (err) {
      logger.warn(
        "Failed to build the claims answer stage — groundedness falls back to lexical",
        { error: err instanceof Error ? err.message : String(err) },
      );
    }
  }

  const groundingBound = buildGroundingBound(config, claimsVerifier, logger);

  const groundednessGate = createGroundednessGate(
    {
      enabled: config.groundednessEnabled ?? false,
      mode: config.groundednessMode ?? "annotate",
      passThreshold: config.groundednessPassThreshold ?? 0.7,
      groundednessType: config.groundednessType,
      semanticThreshold: config.groundednessSemanticThreshold,
      maxSourceChunks: config.groundednessMaxSourceChunks,
      embedder: groundednessEmbedder,
      llmModel: groundednessLlm,
      ...(claimsRunner !== undefined ? { claimsRunner } : {}),
      ...(config.groundednessAbstainThreshold !== undefined
        ? { abstainThreshold: config.groundednessAbstainThreshold }
        : {}),
      ...(config.groundednessAbstainResponse !== undefined
        ? { abstainResponse: config.groundednessAbstainResponse }
        : {}),
      ...(groundingBound !== undefined ? { bound: groundingBound } : {}),
    },
    logger,
  );

  // ── Tool output / retrieval injection validator ──────────────────────────
  // Default mode is "redact", not "flag": an in-band warning next to
  // adversarial text is not a reliable defence for a model already
  // susceptible to it. See tool-output-validator.ts for the full reasoning.
  const toolOutputValidator = createToolOutputValidator({
    // On by default in production: retrieved and tool-produced text is the
    // indirect-injection surface, and it reaches the model unseen by a human.
    enabled: config.toolOutputValidatorEnabled ?? config.appEnv === "production",
    mode: config.toolOutputValidatorMode ?? "redact",
    threshold: config.toolOutputValidatorThreshold ?? 0.7,
    logger,
  });

  // ── External guardrail providers (T14.9) ───────────────────────────────
  // Undefined unless GUARDRAIL_PROVIDERS lists at least one provider; the
  // provider list itself is validated by the EnvSchema (startup fails on a
  // malformed entry rather than silently dropping it).
  const externalGuardrails = createExternalGuardrailClient({
    providers: config.guardrailProviders ?? [],
    logger,
  });

  return {
    inputGuardrail,
    inputGuardrailClassify,
    outputGuardrail,
    toolEgressGuardrail,
    toolOutputValidator,
    externalGuardrails,
    flowGuardrailResolver,
    approvalGate,
    groundednessGate,
  };
}

/**
 * The calibrated abstention bound (ADR 0083). A file that cannot apply stops
 * the start: an operator who configured an error bound must not run without it.
 * An expired calibration only loses its statement, because an outage on a date
 * is worse; the threshold stays.
 */
export function buildGroundingBound(
  config: Pick<
    AppConfig,
    | "groundednessCalibrationFile"
    | "groundednessEnabled"
    | "groundednessMode"
    | "groundednessType"
    | "groundednessDecomposerModel"
  >,
  verifier: { kind: string; model: string } | undefined,
  logger: Pick<Logger, "info" | "warn">,
): CalibratedBound | undefined {
  if (config.groundednessCalibrationFile === undefined) return undefined;
  if (
    config.groundednessEnabled !== true ||
    config.groundednessMode !== "abstain" ||
    config.groundednessType !== "claims"
  ) {
    throw new Error(
      "GROUNDEDNESS_CALIBRATION_FILE needs GROUNDEDNESS_ENABLED=true, GROUNDEDNESS_MODE=abstain and GROUNDEDNESS_TYPE=claims",
    );
  }
  const calibration = loadGroundingCalibration(config.groundednessCalibrationFile);
  const decomposer =
    config.groundednessDecomposerModel !== undefined ? "llm" : "deterministic";
  if (
    verifier?.kind !== calibration.verifier.kind ||
    verifier.model !== calibration.verifier.model ||
    decomposer !== calibration.decomposer
  ) {
    throw new Error(
      `GROUNDEDNESS_CALIBRATION_FILE was made with verifier ${calibration.verifier.kind}/${calibration.verifier.model} ` +
        `and decomposer ${calibration.decomposer}, but this deployment uses ` +
        `${verifier === undefined ? "no claim verifier" : `verifier ${verifier.kind}/${verifier.model}`} ` +
        `and decomposer ${decomposer}. Calibrate again.`,
    );
  }
  if (Date.parse(calibration.valid_until) <= Date.now()) {
    logger.warn(
      "The grounding calibration has expired: its threshold still applies, but receipts no longer state an error bound",
      { valid_until: calibration.valid_until },
    );
  }
  logger.info("Calibrated abstention enabled", {
    alpha: calibration.alpha,
    threshold: calibration.threshold,
    answers: calibration.answers,
  });
  return createCalibratedBound(calibration);
}
