// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Governance posture report (`src/compliance/posture.ts`).
 *
 * The prod-gate answers "may this config start in production?". The posture
 * report answers the auditor's question instead: "which controls are ACTIVE
 * right now?". Each control is judged independently as `ok`, `warn` or `fail`
 * with a concrete message, so the report doubles as evidence of the active
 * control set (EU AI Act Art. 9/17, GDPR Art. 32) rather than a pass/fail
 * verdict on one deployment mode.
 *
 * Pure — no I/O. The route/CLI pass in the loaded config plus the two runtime
 * facts that are only known after bootstrap (`compliancePolicyLoaded`,
 * `flowLoadFailures`).
 *
 * The check ids and their statuses are the established ones (snake_case,
 * e.g. `evidence_key`); a missing evidence key and failed flow loads are
 * `fail`. The report additionally names the operational profile, the preset
 * and the production-gate result, and every check carries an `area`.
 *
 * No `any` at module boundaries.
 */

import type { AppConfig } from "../config/schema.js";
import { checkProductionReadiness, piiDetectionIsPatternOnly } from "../config/prod-gate.js";
import type { ToolAuthzState } from "../graph/tool-authz-loader.js";
import {
  dpopBindingActive,
  transactionTokenBindingMode,
} from "../transaction/dpop.js";

/** Outcome of one posture check. */
export type PostureStatus = "ok" | "warn" | "fail";

/**
 * How much a check counts toward the posture score (ADR 0065 §5).
 * `critical` = 3, `high` = 2, `medium` = 1; `info` = 0 marks checks that are
 * reported but never move the score — required by ADR 0068, which keeps ATF fully
 * operable (and at the maximal score) without a TSA or witness.
 */
export type PostureSeverity = "critical" | "high" | "medium" | "info";

/** Numeric weight of each severity. */
export const POSTURE_SEVERITY_WEIGHT: Record<PostureSeverity, number> = {
  critical: 3,
  high: 2,
  medium: 1,
  info: 0,
};

/**
 * Severity per check id. The ranking follows the damage a missing
 * control does, not how likely the config error is:
 *
 * - `critical` (3): the control carries the deployment's core guarantee —
 *   tenant isolation, authentication, evidence signatures, taint enforcement,
 *   or the flows whose controls everything else hangs on.
 * - `high` (2): a named compliance/evidence control is off or weakened
 *   (policy, receipts, approval gate, transport, PII vault, anchors, …).
 * - `medium` (1): operational hardening or consistency that degrades trust
 *   gradually (egress allow-list, disclosure, shared state, replicas, …).
 * - `info` (0): reported for auditors only; never moves the score (ADR 0068).
 *
 * An id missing from this map is treated as `medium` — a new check must be
 * scored conservatively until someone ranks it deliberately.
 */
export const POSTURE_CHECK_WEIGHTS: Record<string, PostureSeverity> = {
  // Evidence chain: without a signing key nothing here verifies offline.
  evidence_key: "critical",
  anchors: "high",
  // ADR 0068: TSA/witness availability is operator choice, never a score penalty.
  timestamps: "info",
  independent_witness: "info",
  egress: "medium",
  // Write tools running unchecked is exactly the injection damage model.
  taint: "critical",
  disclosure: "medium",
  policy: "high",
  receipts: "high",
  shared_state: "medium",
  // Failed flow loads deactivate whole flows' controls — core guarantee.
  flow_load: "critical",
  audit_pseudonym_pepper: "medium",
  pii_vault: "high",
  tool_authz: "high",
  approval_gate: "high",
  // Unauthenticated surface in production is the worst posture there is.
  auth_mode: "critical",
  replicas: "medium",
  transport: "high",
  peer_versions: "medium",
  peer_posture: "medium",
  // posture score additions:
  rls: "critical",
  approver_rules: "high",
  sandbox: "medium",
  token_algorithm: "high",
  manifest_overrides: "medium",
  // ADR 0077: deliberately `medium`, not `high` — under `enforce` a violating
  // flow is refused at load and already fails the critical `flow_load` check,
  // so a higher weight here would double-count one incident and shift every
  // existing deployment's score (justified in ADR 0077).
  information_flow: "medium",
};

/** Weight of one check id; unknown ids score as `medium` (see above). */
export function postureCheckWeight(id: string): number {
  return POSTURE_SEVERITY_WEIGHT[POSTURE_CHECK_WEIGHTS[id] ?? "medium"];
}

/**
 * Score contribution of a status: `ok` counts fully, `warn` half (the control
 * exists but is weakened or unproven), `fail` not at all. Halving `warn` is
 * the deliberate choice: a warning should move the number visibly without
 * collapsing it like a hard failure.
 */
export const POSTURE_STATUS_FACTOR: Record<PostureStatus, number> = {
  ok: 1,
  warn: 0.5,
  fail: 0,
};

/**
 * Weighted posture score, 0–100:
 * `100 × Σ(weight × factor) / Σ(weight)` over all scored checks (weight 0
 * excluded), rounded to an integer. A report with no scored checks is 100 —
 * nothing active can be missing.
 */
export function computePostureScore(
  checks: readonly { id: string; status: PostureStatus }[],
): number {
  let total = 0;
  let earned = 0;
  for (const c of checks) {
    const w = postureCheckWeight(c.id);
    if (w === 0) continue;
    total += w;
    earned += w * POSTURE_STATUS_FACTOR[c.status];
  }
  if (total === 0) return 100;
  return Math.round((100 * earned) / total);
}

/** One posture check result. */
export interface PostureCheck {
  /** Stable machine-readable id (e.g. `"evidence_key"`). */
  id: string;
  /** Control area the check belongs to (e.g. `"evidence"`, `"privacy"`). */
  area: string;
  status: PostureStatus;
  /** Human-readable explanation of the status. */
  message: string;
  /**
   * Score weight of this check: 3 critical, 2 high, 1 medium,
   * 0 = informational (never moves the score).
   */
  weight: number;
}

/** Aggregated posture report. */
export interface PostureReport {
  /** ISO-8601 timestamp of report generation. */
  generatedAt: string;
  /** Effective operational profile (`ATF_PROFILE`/`APP_ENV`, default `development`). */
  operationalProfile: string;
  /** Applied configuration preset (`ATF_PRESET`), or `null`. */
  preset: string | null;
  /** Worst status across all checks (`fail` > `warn` > `ok`). */
  status: PostureStatus;
  /**
   * Weighted posture score, 0–100 (ADR 0065 §5). Informational
   * checks never move it, so a deployment without TSA/witness can still
   * reach 100 (ADR 0068). Manifest overrides lower it via `manifest_overrides`.
   */
  score: number;
  /** Number of checks per status. */
  summary: { ok: number; warn: number; fail: number };
  /** Individual check results, in report order. */
  checks: PostureCheck[];
  /** Result of the production-readiness gate for the same config. */
  productionGate: { fatal: string[]; warnings: string[] };
}

/**
 * A witness signature the deployment can present (ADR 0068 (c)).
 * `atf-witness` runs OUTSIDE the Runtime and keeps its state with itself, so
 * the bootstrap cannot supply these today — this is the seam for an operator
 * or a later lane to feed verified witness state in.
 */
export interface WitnessSignatureFact {
  /** The witness key id that signed the tree head. */
  kid: string;
  /** ISO-8601 time the witness signed. */
  signedAt: string;
}

/** Runtime facts the posture report cannot read from the config alone. */
export interface PostureContext {
  /** Whether a valid `compliance-policy.yaml` is loaded. */
  compliancePolicyLoaded: boolean;
  /** Number of flow files that failed to load at startup. */
  flowLoadFailures: number;
  /**
   * What the loaded `tool-authz.json` amounts to. Absent when the caller has
   * not looked — then no `tool_authz` check is reported.
   */
  toolAuthz?: ToolAuthzState;
  /** Injection point for the report timestamp (tests). */
  now?: Date;
  /** Environment for the production gate (default `process.env`; tests). */
  env?: Record<string, string | undefined>;
  /**
   * Latest peer version check state (ADR 0066 decision 4), read from the
   * Runtime's peer checker. Absent when no peers are configured
   * (`PEER_HEALTH_URLS` empty) — then no `peer_versions` check is reported.
   */
  peerVersions?: { status: "ok" | "warn" | "fail"; details: readonly string[] };
  /**
   * Latest peer posture probe state, read from the Runtime's peer
   * posture checker. Absent when no peers are configured
   * (`POSTURE_PEER_URLS` empty) — then no `peer_posture` check is reported.
   */
  peerPosture?: { status: "ok" | "warn" | "fail"; details: readonly string[] };
  /**
   * Witness signatures the deployment can present. Absent or
   * empty = no witness observed from here; the check stays informational.
   */
  witnessSignatures?: readonly WitnessSignatureFact[];
  /**
   * True when a verified RFC 3161 token exists whose trust anchor is NOT
   * operated by this deployment. The Runtime cannot tell whether a
   * configured anchor is its own — this is the seam for a verifier or a later
   * lane to report the fact. Absent = not observed.
   */
  independentTimestamp?: boolean;
  /** Anchor interval for the witness freshness window (ms, default 6 h). */
  anchorIntervalMs?: number;
  /**
   * Result of the startup approver-rule scan. Absent when
   * no scan has run (e.g. the CLI in local mode without loaded flows) — then
   * no `approver_rules` check is reported.
   */
  approverRules?: {
    /** Findings that must not run (the gate refuses startup for them). */
    fatalCount: number;
    /** Findings worth reviewing but not fatal. */
    warningCount: number;
    /** Short finding texts (already human readable, from the scan). */
    details: readonly string[];
  };
  /**
   * Static information-flow enforcement state (ADR 0077, WS23-T13). Absent
   * when the bootstrap has not wired the IFC facts (e.g. CLI local mode)
   * — then no `information_flow` check is reported.
   */
  informationFlow?: {
    /** Effective `informationFlow.enforcement` mode from the policy. */
    mode: "off" | "warn" | "enforce";
    /**
     * Flows currently refused by the IFC load gate (ledger entries the
     * gate wrote). Under `enforce` these flows are not registered; the
     * critical `flow_load` check already fails for them.
     */
    refusalCount: number;
  };
}

const TOOL_AUTHZ_FINDINGS: Record<
  ToolAuthzState,
  { status: PostureStatus; message: string }
> = {
  enforced: {
    status: "ok",
    message: "A tool-authz.json policy decides tool calls.",
  },
  allow_all: {
    status: "warn",
    message: "tool-authz.json has no rules and allows by default — every tool call is allowed.",
  },
  observe: {
    status: "warn",
    message: "tool-authz.json is in observe mode — its rules are evaluated and nothing is refused.",
  },
  stale: {
    status: "warn",
    message:
      "tool-authz.json is broken or was deleted — an earlier policy, or deny-all, is in effect instead of the file.",
  },
  missing: {
    status: "fail",
    message: "No usable tool-authz.json is loaded — every tool call is allowed.",
  },
};

/** Witness freshness window in anchor intervals (Assumption: N=3). */
const WITNESS_FRESHNESS_INTERVALS = 3;
/** Default anchor interval, matching `audit-anchor.ts` (6 h). */
const DEFAULT_ANCHOR_INTERVAL_MS = 6 * 60 * 60_000;

function worst(a: PostureStatus, b: PostureStatus): PostureStatus {
  const rank: Record<PostureStatus, number> = { ok: 0, warn: 1, fail: 2 };
  return rank[a] >= rank[b] ? a : b;
}

/**
 * Builds the governance posture report for a loaded config.
 *
 * Checks (in order): evidence key, anchors, timestamps, independent witness,
 * egress, taint, disclosure, policy, receipts, shared state, flow load, audit
 * pseudonym pepper, PII vault, tool authorization (present only when
 * `ctx.toolAuthz` is provided), approval gate, authentication mode, replicas,
 * transport (TLS mode and sender binding), information-flow enforcement
 * (ADR 0077, present only when `ctx.informationFlow` is provided), peer
 * versions (ADR 0066, present only when `ctx.peerVersions` is provided),
 * manifest overrides (ADR 0065 §5).
 *
 * Every check carries its score weight and the report carries the weighted
 * 0–100 score from {@link computePostureScore}.
 */
export function buildPostureReport(
  config: AppConfig,
  ctx: PostureContext,
): PostureReport {
  const checks: PostureCheck[] = [];
  const isProd = config.appEnv === "production";

  // ── Evidence key (ADR 0030, hybrid PQ per ADR 0080) ──────────────────────
  // The post-quantum key is reported as information only — never a warn or a
  // score deduction. ADR 0080 keeps PQ off by default and purely additive:
  // Ed25519 alone is still the supported baseline, the harvest-now-decrypt-
  // later window is an operator risk decision, and a warn would penalise
  // every deployment that has not rolled out the second key material yet.
  if (config.evidenceSigningKey !== undefined) {
    checks.push({
      id: "evidence_key",
      weight: postureCheckWeight("evidence_key"),
      area: "evidence",
      status: "ok",
      message:
        config.evidencePqSigningKey !== undefined
          ? "EVIDENCE_SIGNING_KEY (Ed25519) and EVIDENCE_PQ_SIGNING_KEY (ML-DSA-65) are configured — anchors, Evidence Bundles and Erasure Receipts carry hybrid post-quantum signatures (ADR 0080) for offline third-party verification via the evidence JWKS."
          : "EVIDENCE_SIGNING_KEY (Ed25519) is configured — anchors, Evidence Bundles and Erasure Receipts are signed for offline third-party verification via the evidence JWKS. Post-quantum signing (EVIDENCE_PQ_SIGNING_KEY, ML-DSA-65, ADR 0080) is not enabled — informational, not a deduction; enable it to protect long-retention evidence against future quantum forgeries.",
    });
  } else if (
    config.auditAnchorSecret !== undefined ||
    config.evidenceBundleSecret !== undefined
  ) {
    checks.push({
      id: "evidence_key",
      weight: postureCheckWeight("evidence_key"),
      area: "evidence",
      status: "warn",
      message:
        "The evidence chain is signed with an HMAC shared secret only — third parties cannot verify it independently. Configure EVIDENCE_SIGNING_KEY (Ed25519, ADR 0030)." +
        (config.evidencePqSigningKey !== undefined
          ? " EVIDENCE_PQ_SIGNING_KEY is set but has no effect without EVIDENCE_SIGNING_KEY — the hybrid envelope (ADR 0080) is emitted only on the Ed25519 path."
          : ""),
    });
  } else {
    checks.push({
      id: "evidence_key",
      weight: postureCheckWeight("evidence_key"),
      area: "evidence",
      status: "fail",
      message:
        "No evidence signing key is configured (EVIDENCE_SIGNING_KEY, nor a legacy HMAC secret) — audit anchors, Evidence Bundles and Erasure Receipts are not cryptographically signed.",
    });
  }

  // ── Anchors ──────────────────────────────────────────────────────────────
  if (config.auditAnchorFile !== undefined) {
    checks.push({
      id: "anchors",
      weight: postureCheckWeight("anchors"),
      area: "audit",
      status: "ok",
      message:
        "AUDIT_ANCHOR_FILE is set — signed audit-chain checkpoints persist outside the audit DB and survive restarts.",
    });
  } else {
    checks.push({
      id: "anchors",
      weight: postureCheckWeight("anchors"),
      area: "audit",
      status: "warn",
      message:
        "AUDIT_ANCHOR_FILE is not set — signed audit-chain checkpoints are kept in memory only and lost on restart. External anchoring of the audit chain is not durable.",
    });
  }

  // ── Trusted timestamps (ADR 0068 (d)) ─────────────────────────
  // Informational by design: ADR 0068 keeps ATF fully operable without a TSA, so
  // this check never warns or fails — it reports what timestamping is set up.
  {
    const urls = (config.tsaUrls ?? []).filter((u) => u.trim().length > 0);
    if (urls.length === 0) {
      checks.push({
        id: "timestamps",
        weight: postureCheckWeight("timestamps"),
        area: "evidence",
        status: "ok",
        message:
          "No RFC 3161 TSA is configured (TSA_URLS) — anchors and tree heads carry no trusted timestamp. This is a supported configuration; independence from your own operator comes from a witness (see independent_witness).",
      });
    } else if (
      config.tsaTrustAnchorsFile === undefined ||
      config.tsaTrustAnchorsFile.trim().length === 0
    ) {
      checks.push({
        id: "timestamps",
        weight: postureCheckWeight("timestamps"),
        area: "evidence",
        status: "ok",
        message: `TSA_URLS lists ${urls.length} endpoint(s) but TSA_TRUST_ANCHORS_FILE is unset — tokens cannot be verified, so stamping is skipped (fail closed) and anchors stay unstamped.`,
      });
    } else {
      checks.push({
        id: "timestamps",
        weight: postureCheckWeight("timestamps"),
        area: "evidence",
        status: "ok",
        message: `${urls.length} RFC 3161 TSA(s) configured with a trust-anchor file — every reachable TSA stamps each anchor and tree head, and only tokens that verify against ${config.tsaTrustAnchorsFile} are kept.`,
      });
    }
  }

  // ── Independent witness (ADR 0068 (c)) ────────────────────────
  // Two equivalent ways to satisfy it: a witness signature younger than N
  // anchor intervals, or a verified timestamp from a TSA this deployment does
  // not operate. Info-only (Spur G): it never warns or fails, so a deployment
  // without a TSA keeps the same overall status as before (ADR 0068) — the score
  // integration is 's.
  {
    const intervalMs = ctx.anchorIntervalMs ?? DEFAULT_ANCHOR_INTERVAL_MS;
    const windowMs = intervalMs * WITNESS_FRESHNESS_INTERVALS;
    const nowMs = (ctx.now ?? new Date()).getTime();
    const fresh = (ctx.witnessSignatures ?? []).filter((w) => {
      const at = Date.parse(w.signedAt);
      return Number.isFinite(at) && nowMs - at <= windowMs && nowMs - at >= 0;
    });
    const message =
      fresh.length > 0
        ? `${fresh.length} witness signature(s) within ${WITNESS_FRESHNESS_INTERVALS} anchor interval(s) — a third party confirms the transparency log (and with it the audit anchors) grew consistently.`
        : ctx.independentTimestamp === true
          ? "A verified RFC 3161 timestamp from a trust anchor this deployment does not operate — an outside party fixes the time of the evidence."
          : "No witness signature within the last three anchor intervals and no timestamp from a foreign trust anchor is visible here. This is informational: run atf-witness yourself, or point TSA_TRUST_ANCHORS_FILE at a TSA you do not operate, to prove the evidence independently of this operator.";
    checks.push({
      id: "independent_witness",
      weight: postureCheckWeight("independent_witness"),
      area: "evidence",
      status: "ok",
      message,
    });
  }

  // ── Egress guard ─────────────────────────────────────────────────────────
  if ((config.egressAllowedHosts ?? []).length > 0) {
    checks.push({
      id: "egress",
      weight: postureCheckWeight("egress"),
      area: "egress",
      status: "ok",
      message: `EGRESS_ALLOWED_HOSTS lists ${(config.egressAllowedHosts ?? []).length} allowed destination(s) — guarded outbound calls are restricted to them.`,
    });
  } else {
    checks.push({
      id: "egress",
      weight: postureCheckWeight("egress"),
      area: "egress",
      status: "warn",
      message:
        "EGRESS_ALLOWED_HOSTS is empty — every public host is a permitted destination for guarded outbound calls (private and metadata ranges stay blocked). Set the destinations you actually use.",
    });
  }

  // ── Taint tracking ───────────────────────────────────────────────────────
  if (config.taintWriteToolsRequireApproval === false) {
    checks.push({
      id: "taint",
      weight: postureCheckWeight("taint"),
      area: "injection",
      status: "fail",
      message:
        "TAINT_WRITE_TOOLS_REQUIRE_APPROVAL is disabled — write tools run without approval even when an execution is tainted.",
    });
  } else {
    checks.push({
      id: "taint",
      weight: postureCheckWeight("taint"),
      area: "injection",
      status: "ok",
      message:
        "Write tools require approval (TAINT_WRITE_TOOLS_REQUIRE_APPROVAL active) — tainted executions cannot trigger side effects unchecked.",
    });
  }

  // ── AI disclosure (EU AI Act Art. 50) ────────────────────────────────────
  if (config.aiDisclosure === "field" || config.aiDisclosure === "header") {
    checks.push({
      id: "disclosure",
      weight: postureCheckWeight("disclosure"),
      area: "disclosure",
      status: "ok",
      message: `Machine-readable AI disclosure is active via AI_DISCLOSURE=${config.aiDisclosure}.`,
    });
  } else {
    checks.push({
      id: "disclosure",
      weight: postureCheckWeight("disclosure"),
      area: "disclosure",
      status: "warn",
      message:
        "AI_DISCLOSURE is off — completions carry no machine-readable AI disclosure (EU AI Act Art. 50). Set AI_DISCLOSURE=header or field.",
    });
  }

  // ── Compliance policy ────────────────────────────────────────────────────
  if (ctx.compliancePolicyLoaded) {
    checks.push({
      id: "policy",
      weight: postureCheckWeight("policy"),
      area: "compliance",
      status: "ok",
      message:
        "A valid compliance-policy.yaml is loaded — data-class residency and provider rules are enforced.",
    });
  } else if (config.compliancePolicyRequired === true) {
    checks.push({
      id: "policy",
      weight: postureCheckWeight("policy"),
      area: "compliance",
      status: "fail",
      message:
        "COMPLIANCE_POLICY_REQUIRED is set but no valid compliance-policy.yaml is loaded — data-class residency and provider rules are not enforced.",
    });
  } else {
    checks.push({
      id: "policy",
      weight: postureCheckWeight("policy"),
      area: "compliance",
      status: "warn",
      message:
        "No compliance-policy.yaml is loaded — data-class residency and provider rules are not enforced. Add the policy to the flows directory (see compliance-policy.example.yaml).",
    });
  }

  // ── Decision receipts ────────────────────────────────────────────────────
  if (config.decisionReceiptsEnabled === true && config.receiptSigningKey !== undefined) {
    checks.push({
      id: "receipts",
      weight: postureCheckWeight("receipts"),
      area: "receipts",
      status: "ok",
      message:
        "DECISION_RECEIPTS_ENABLED with a signing key — executions yield signed receipts with a verifiable signature.",
    });
  } else if (config.decisionReceiptsEnabled === true) {
    checks.push({
      id: "receipts",
      weight: postureCheckWeight("receipts"),
      area: "receipts",
      status: "fail",
      message:
        "DECISION_RECEIPTS_ENABLED is set without RECEIPT_SIGNING_KEY — receipts cannot carry a verifiable signature.",
    });
  } else {
    checks.push({
      id: "receipts",
      weight: postureCheckWeight("receipts"),
      area: "receipts",
      status: "warn",
      message:
        "DECISION_RECEIPTS_ENABLED is off — executions do not produce signed Decision_Receipts.",
    });
  }

  // ── Shared state ─────────────────────────────────────────────────────────
  if (config.redisUrl !== undefined || config.databaseUrl !== undefined) {
    checks.push({
      id: "shared_state",
      weight: postureCheckWeight("shared_state"),
      area: "replicas",
      status: "ok",
      message:
        "A shared store (REDIS_URL or DATABASE_URL) is configured — rate limit, semaphore, approval log, monitoring history and semantic cache are shared through it. The media store (show_figure links) and the receipts transparency log stay per process.",
    });
  } else {
    checks.push({
      id: "shared_state",
      weight: postureCheckWeight("shared_state"),
      area: "replicas",
      status: "warn",
      message:
        "No shared store is configured (REDIS_URL/DATABASE_URL) — rate limit, semaphore, approval log, monitoring history and semantic cache are kept per replica and diverge across instances.",
    });
  }

  // ── Flow load ────────────────────────────────────────────────────────────
  if (ctx.flowLoadFailures === 0) {
    checks.push({
      id: "flow_load",
      weight: postureCheckWeight("flow_load"),
      area: "flows",
      status: "ok",
      message: "All flow files loaded without errors.",
    });
  } else {
    checks.push({
      id: "flow_load",
      weight: postureCheckWeight("flow_load"),
      area: "flows",
      status: "fail",
      message: `${ctx.flowLoadFailures} flow file(s) failed to load — those flows are unavailable and their controls inactive.`,
    });
  }

  // ── Audit pseudonym pepper ───────────────────────────────────────────────
  if (config.auditPseudonymPepper !== undefined) {
    checks.push({
      id: "audit_pseudonym_pepper",
      weight: postureCheckWeight("audit_pseudonym_pepper"),
      area: "privacy",
      status: "ok",
      message:
        "AUDIT_PSEUDONYM_PEPPER is set — erasure and policy audit entries carry keyed (HMAC) pseudonyms.",
    });
  } else {
    checks.push({
      id: "audit_pseudonym_pepper",
      weight: postureCheckWeight("audit_pseudonym_pepper"),
      area: "privacy",
      status: "warn",
      message:
        "AUDIT_PSEUDONYM_PEPPER is not set — audit pseudonyms are unkeyed SHA-256 values that anyone who guesses an identifier can recompute.",
    });
  }

  // ── PII vault ────────────────────────────────────────────────────────────
  if (config.piiVaultEnabled === true && piiDetectionIsPatternOnly(config)) {
    checks.push({
      id: "pii_vault",
      weight: postureCheckWeight("pii_vault"),
      area: "privacy",
      status: "warn",
      message:
        "The PII vault is active with pattern matching only (PII_DETECTORS) — names, places and street addresses reach the model providers in clear text. Set PII_DETECTORS=regex,ner.",
    });
  } else if (config.piiVaultEnabled === true) {
    checks.push({
      id: "pii_vault",
      weight: postureCheckWeight("pii_vault"),
      area: "privacy",
      status: "ok",
      message: "The PII vault is active — detected personal data is replaced by tokens before it reaches a provider.",
    });
  } else {
    checks.push({
      id: "pii_vault",
      weight: postureCheckWeight("pii_vault"),
      area: "privacy",
      status: "warn",
      message: "The PII vault is off (PII_VAULT_ENABLED) — personal data reaches the model providers in clear text.",
    });
  }

  // ── Tool authorization (ADR 0011) ────────────────────────────────────────
  if (ctx.toolAuthz !== undefined) {
    const { status, message } = TOOL_AUTHZ_FINDINGS[ctx.toolAuthz];
    checks.push({
      id: "tool_authz",
      weight: postureCheckWeight("tool_authz"),
      area: "authorization",
      // The production gate refuses to start without a policy; elsewhere warn.
      status: status === "fail" && !isProd ? "warn" : status,
      message,
    });
  }

  // ── Approval gate ────────────────────────────────────────────────────────
  if (config.approvalGateEnabled === true) {
    checks.push({
      id: "approval_gate",
      weight: postureCheckWeight("approval_gate"),
      area: "approval",
      status: "ok",
      message: "APPROVAL_GATE_ENABLED is set — tools that require approval wait for a human decision.",
    });
  } else {
    checks.push({
      id: "approval_gate",
      weight: postureCheckWeight("approval_gate"),
      area: "approval",
      status: "warn",
      message: "APPROVAL_GATE_ENABLED is off — no tool call waits for a human approval.",
    });
  }

  // ── Authentication ───────────────────────────────────────────────────────
  if (config.authnMode === "disabled") {
    checks.push({
      id: "auth_mode",
      weight: postureCheckWeight("auth_mode"),
      area: "auth",
      status: isProd ? "fail" : "warn",
      message: "AUTHN_MODE=disabled — every caller is accepted without authentication.",
    });
  } else {
    checks.push({
      id: "auth_mode",
      weight: postureCheckWeight("auth_mode"),
      area: "auth",
      status: "ok",
      message: `Requests are authenticated (AUTHN_MODE=${config.authnMode ?? "inferred from the verifier settings"}).`,
    });
  }

  // ── Replicas ─────────────────────────────────────────────────────────────
  const replicas = config.replicas ?? 1;
  if (replicas <= 1) {
    checks.push({
      id: "replicas",
      weight: postureCheckWeight("replicas"),
      area: "replicas",
      status: "ok",
      message: `REPLICAS=${replicas} — per-process state is not split across instances.`,
    });
  } else if (config.redisUrl !== undefined) {
    checks.push({
      id: "replicas",
      weight: postureCheckWeight("replicas"),
      area: "replicas",
      status: "warn",
      message: `REPLICAS=${replicas} with REDIS_URL — the media store (show_figure links) and the receipts transparency log still exist per replica.`,
    });
  } else {
    checks.push({
      id: "replicas",
      weight: postureCheckWeight("replicas"),
      area: "replicas",
      status: "fail",
      message: `REPLICAS=${replicas} without REDIS_URL — rate limits, semaphores and caches diverge across replicas.`,
    });
  }

  // ── Tenant row level security (ADR 0061) ──────────────────────
  // Defaults mirror `loadConfig`: RLS is enabled and required unless the
  // operator opted out. With tenant isolation on, separation relies on RLS,
  // so disabling it there fails; without isolation it is a defensible
  // single-tenant choice that still deserves to be visible.
  {
    const rlsEnabled = config.tenantRlsEnabled !== false;
    const rlsRequired = config.tenantRlsRequired !== false;
    const isolation = config.tenantIsolationEnabled === true;
    if (!rlsEnabled) {
      checks.push({
        id: "rls",
        weight: postureCheckWeight("rls"),
        area: "tenancy",
        status: isolation ? "fail" : "warn",
        message: isolation
          ? "TENANT_RLS_ENABLED=false with TENANT_ISOLATION_ENABLED=true — tenant separation relies on row level security (ADR 0061); queries are scoped by application code alone."
          : "TENANT_RLS_ENABLED=false — defensible only for a verified single-tenant database; tenant scoping then rests on application code alone (ADR 0061).",
      });
    } else if (!rlsRequired) {
      checks.push({
        id: "rls",
        weight: postureCheckWeight("rls"),
        area: "tenancy",
        status: "warn",
        message:
          "TENANT_RLS_REQUIRED=false — a superuser or BYPASSRLS connection role starts without proving row level security is enforced (ADR 0061).",
      });
    } else {
      checks.push({
        id: "rls",
        weight: postureCheckWeight("rls"),
        area: "tenancy",
        status: "ok",
        message:
          "Row level security is enabled and required (ADR 0061) — tenant-scoped tables enforce the tenant boundary in the database.",
      });
    }
  }

  // ── Approver rules ─────────────────────────────────────
  // The startup scan (index.ts) judges every declared approver rule against
  // this deployment (verifiable approvers, min>1 without a shared store, …).
  // The report surfaces its findings; absent when no scan has run (CLI local
  // mode without loaded flows), like `peer_versions` above.
  if (ctx.approverRules !== undefined) {
    const { fatalCount, warningCount, details } = ctx.approverRules;
    checks.push({
      id: "approver_rules",
      weight: postureCheckWeight("approver_rules"),
      area: "approval",
      status: fatalCount > 0 ? "fail" : warningCount > 0 ? "warn" : "ok",
      message:
        fatalCount > 0
          ? `${fatalCount} approver rule(s) cannot be enforced in this deployment: ${details.join("; ")}`
          : warningCount > 0
            ? `${warningCount} approver rule finding(s) to review: ${details.join("; ")}`
            : "Every declared approver rule is enforceable in this deployment (approver-rule scan).",
    });
  }

  // ── Information-flow enforcement (ADR 0077) ──────────────────────
  // The load gate (WS23-T12) refuses violating flows under `enforce`; those
  // refusals already fail the critical `flow_load` check above, so this check
  // reports the MODE (weight `medium`, see POSTURE_CHECK_WEIGHTS) instead of
  // doubling the penalty. Absent when no IFC facts are wired.
  if (ctx.informationFlow !== undefined) {
    const { mode, refusalCount } = ctx.informationFlow;
    checks.push({
      id: "information_flow",
      weight: postureCheckWeight("information_flow"),
      area: "compliance",
      status: mode === "enforce" && refusalCount === 0 ? "ok" : "warn",
      message:
        mode !== "enforce"
          ? `informationFlow.enforcement is '${mode}' — flows load without the static information-flow proof being enforced (ADR 0077). Set enforcement=enforce to refuse violating flows at load.`
          : refusalCount > 0
            ? `${refusalCount} flow(s) refused at load by information-flow enforcement (ADR 0077) — see the flow-load-failure ledger for the violated sinks.`
            : "Information-flow enforcement is active (ADR 0077) — every registered flow passed the static information-flow analysis at load.",
    });
  }

  // ── Sandbox stage (ADR 0064) ───────────────────────────────────
  // Disabled means no code-execution surface at all (sandbox tools are
  // unavailable), which is safe; enabled reports HOW isolated execution is:
  // the runner sidecar (production stance), the direct daemon mount
  // (development only — the prod gate refuses it), and an unbounded sandbox
  // network without an allow-list.
  {
    if (config.sandboxEnabled !== true) {
      checks.push({
        id: "sandbox",
        weight: postureCheckWeight("sandbox"),
        area: "execution",
        status: "ok",
        message:
          "SANDBOX_ENABLED=false — no script/code execution surface is exposed outside a sandbox (tools requiring one are unavailable).",
      });
    } else if (config.sandboxMode === "direct") {
      checks.push({
        id: "sandbox",
        weight: postureCheckWeight("sandbox"),
        area: "execution",
        status: "warn",
        message:
          "SANDBOX_MODE=direct — the Runtime mounts the container daemon itself, so a Runtime compromise reaches the host (development stance; the production gate refuses this, ADR 0064). Run the runner sidecar.",
      });
    } else if (
      config.sandboxNetworkEnabled === true &&
      (config.sandboxNetworkAllowlist?.trim() ?? "") === ""
    ) {
      checks.push({
        id: "sandbox",
        weight: postureCheckWeight("sandbox"),
        area: "execution",
        status: "warn",
        message:
          "SANDBOX_NETWORK_ENABLED=true without SANDBOX_NETWORK_ALLOWLIST — sandboxed scripts get the default bridge network, i.e. unrestricted egress from a container that holds a user's workspace.",
      });
    } else {
      checks.push({
        id: "sandbox",
        weight: postureCheckWeight("sandbox"),
        area: "execution",
        status: "ok",
        message:
          "Scripts run in the sandbox through the runner sidecar (ADR 0064) — the Runtime process does not hold the container daemon.",
      });
    }
  }

  // ── Transaction token algorithm (ADR 0063) ─────────────────────
  // Same resolution order as `transactionTokenConfigFromEnv`: an explicit
  // TRANSACTION_SIGNING_ALG wins, otherwise a PKCS8 key means EdDSA and the
  // legacy secret-only configuration means HS256. HS256 is a shared secret
  // every verifier must hold — warn, not fail, because it still authenticates.
  {
    const env = ctx.env ?? process.env;
    const pem = env.TRANSACTION_SIGNING_KEY?.trim() ?? "";
    const secret = env.AGENT_TRANSACTION_SECRET?.trim() ?? "";
    if (pem === "" && secret === "") {
      checks.push({
        id: "token_algorithm",
        weight: postureCheckWeight("token_algorithm"),
        area: "auth",
        status: "ok",
        message:
          "Transaction tokens are not issued (neither TRANSACTION_SIGNING_KEY nor AGENT_TRANSACTION_SECRET is set) — no token algorithm is in play.",
      });
    } else {
      const alg = env.TRANSACTION_SIGNING_ALG?.trim() ?? (pem !== "" ? "EdDSA" : "HS256");
      if (alg === "EdDSA" || alg === "ES256") {
        checks.push(
          pem === ""
            ? {
                id: "token_algorithm",
                weight: postureCheckWeight("token_algorithm"),
                area: "auth",
                status: "fail",
                message: `TRANSACTION_SIGNING_ALG=${alg} without TRANSACTION_SIGNING_KEY — token issuance would fail; provide the PKCS8 PEM (ADR 0063).`,
              }
            : {
                id: "token_algorithm",
                weight: postureCheckWeight("token_algorithm"),
                area: "auth",
                status: "ok",
                message: `Transaction tokens are signed with ${alg} (ADR 0063) — verifiers use the published JWKS, no shared secret.`,
              },
        );
      } else if (alg === "HS256") {
        checks.push({
          id: "token_algorithm",
          weight: postureCheckWeight("token_algorithm"),
          area: "auth",
          status: "warn",
          message:
            "Transaction tokens use HS256 — the legacy shared-secret algorithm (ADR 0063); every verifier must hold the secret. Configure TRANSACTION_SIGNING_KEY for EdDSA.",
        });
      } else {
        checks.push({
          id: "token_algorithm",
          weight: postureCheckWeight("token_algorithm"),
          area: "auth",
          status: "fail",
          message: `TRANSACTION_SIGNING_ALG=${alg} is not a known algorithm (HS256, ES256, EdDSA) — token issuance would fail (ADR 0063).`,
        });
      }
    }
  }

  // ── Transport (ADR 0070) ─────────────────────────────────────────────────
  {
    const env = ctx.env ?? process.env;
    const serverTls = config.tls != null;
    const serverMtls = serverTls && config.tls?.clientCaFile != null;
    const clientCert = config.clientTls?.clientCertFile != null;
    let binding: "mtls" | "dpop" | "none";
    try {
      // Same precedence as token issuance: the explicit
      // switch wins, otherwise a configured client certificate binds via mTLS
      // and DPoP applies when transaction tokens are configured without one.
      const mode = transactionTokenBindingMode(env);
      binding =
        mode ??
        (clientCert ? "mtls" : dpopBindingActive(env) ? "dpop" : "none");
    } catch {
      // An invalid TRANSACTION_TOKEN_BINDING is a prod-gate fatal; this check
      // reports the parse error not twice, just the resulting absence of a
      // sender constraint.
      binding = "none";
    }
    // Same token-configured criterion as the binding helpers: HS256 keys off
    // the shared secret, asymmetric modes off the PKCS8 signing key.
    const tokensConfigured =
      env.AGENT_TRANSACTION_SECRET !== undefined ||
      env.TRANSACTION_SIGNING_KEY !== undefined;
    const bindingLabel =
      binding === "mtls"
        ? "mTLS `x5t#S256`"
        : binding === "dpop"
          ? "DPoP `jkt`"
          : "none";
    if (binding !== "none") {
      checks.push({
        id: "transport",
        weight: postureCheckWeight("transport"),
        area: "transport",
        status: serverTls ? "ok" : "warn",
        message: serverTls
          ? `Server TLS is active${serverMtls ? " with client-certificate verification (mTLS)" : ""} and transaction tokens are sender-bound (${bindingLabel}).`
          : `Transaction tokens are sender-bound (${bindingLabel}) but the listener serves plain HTTP — set TLS_CERT_FILE/TLS_KEY_FILE so the transport itself is encrypted (ADR 0070).`,
      });
    } else if (serverTls && !tokensConfigured) {
      checks.push({
        id: "transport",
        weight: postureCheckWeight("transport"),
        area: "transport",
        status: "ok",
        message: `Server TLS is active${serverMtls ? " with client-certificate verification (mTLS)" : ""} — no transaction tokens are issued, so there is nothing to sender-bind.`,
      });
    } else if (serverTls) {
      checks.push({
        id: "transport",
        weight: postureCheckWeight("transport"),
        area: "transport",
        status: "warn",
        message: `Server TLS is active${serverMtls ? " with client-certificate verification (mTLS)" : ""} but transaction tokens carry no sender constraint (TRANSACTION_TOKEN_BINDING=none) — a captured token stays replayable from another host. Set TRANSACTION_TOKEN_BINDING=mtls or dpop (ADR 0070).`,
      });
    } else {
      // ADR 0070 keeps native TLS opt-in (ingress/mesh termination is a valid
      // deployment), so this is the strongest warning rather than a fail —
      // matching the prod-gate, which has no TLS fatal either.
      checks.push({
        id: "transport",
        weight: postureCheckWeight("transport"),
        area: "transport",
        status: "warn",
        message: tokensConfigured
          ? "Neither server TLS (TLS_CERT_FILE/TLS_KEY_FILE) nor a sender-bound transaction token is active — requests and tokens travel unencrypted unless a proxy terminates TLS, and a captured token is replayable from any host (ADR 0070)."
          : "The listener serves plain HTTP (TLS_CERT_FILE/TLS_KEY_FILE unset) — requests travel unencrypted unless a proxy terminates TLS (ADR 0070).",
      });
    }
  }

  // ── Peer versions (ADR 0066) ─────────────────────────────────────────────
  // Present only when peers are configured; the checker itself is a runtime
  // fact injected through the context, like the flow-load ledger above.
  if (ctx.peerVersions !== undefined) {
    const peerStatus = ctx.peerVersions.status;
    checks.push({
      id: "peer_versions",
      weight: postureCheckWeight("peer_versions"),
      area: "compatibility",
      status: peerStatus,
      message:
        peerStatus === "ok"
          ? "All configured peers (PEER_HEALTH_URLS) are within the product window and speak compatible contract wire versions (ADR 0066)."
          : peerStatus === "warn"
            ? `Peer version check (ADR 0066): ${ctx.peerVersions.details.join("; ") || "the first probe has not completed yet"} — supported, but verify before the next release.`
            : `Peer version check (ADR 0066): ${ctx.peerVersions.details.join("; ")} — a peer speaks a contract wire version this instance cannot; the replica is not ready.`,
    });
  }

  // ── Peer posture ──────────────────────────────────────────────
  // Present only when posture peers are configured; the score then rates the
  // deployment, not just this process. A peer that is unreachable or not
  // wired for posture is `warn` (the peer may simply be down), a peer that
  // reports a failing check is `fail` — its security state is ours to see.
  if (ctx.peerPosture !== undefined) {
    const postureStatus = ctx.peerPosture.status;
    checks.push({
      id: "peer_posture",
      weight: postureCheckWeight("peer_posture"),
      area: "deployment",
      status: postureStatus,
      message:
        postureStatus === "ok"
          ? "All configured posture peers (POSTURE_PEER_URLS) report a clean /health/posture."
          : postureStatus === "warn"
            ? `Peer posture check: ${ctx.peerPosture.details.join("; ") || "the first probe has not completed yet"} — verify the peers before relying on the deployment score.`
            : `Peer posture check: ${ctx.peerPosture.details.join("; ")} — a peer reports failing security checks.`,
    });
  }

  // ── Manifest overrides (ADR 0065 §5) ─────────────────────────
  // The deployment-manifest renderer records every `overrides` entry it
  // applied into ATF_MANIFEST_OVERRIDES as a comma-separated list of
  // `target.VAR` keys. The escape hatch stays available, but it must never
  // be invisible: each recorded override lowers the score visibly (medium
  // weight, warn status) and is named in the message. Unset = the Runtime
  // was not rendered from a manifest (or the manifest had no overrides).
  {
    // Read as `env.NAME` (not `(ctx.env ?? process.env).NAME`) so the
    // config-reference scan sees the variable and lists it in
    // docs/CONFIGURATION.md.
    const env = ctx.env ?? process.env;
    const raw = env.ATF_MANIFEST_OVERRIDES ?? "";
    const keys = raw
      .split(",")
      .map((k) => k.trim())
      .filter((k) => k.length > 0);
    checks.push(
      keys.length > 0
        ? {
            id: "manifest_overrides",
            area: "manifest",
            status: "warn",
            message: `The deployment manifest applied ${keys.length} override(s) (escape hatch, ADR 0065 §5): ${keys.join(", ")} — each one replaces a validated default and should be reviewed.`,
            weight: postureCheckWeight("manifest_overrides"),
          }
        : {
            id: "manifest_overrides",
            area: "manifest",
            status: "ok",
            message:
              "No deployment-manifest overrides are recorded (ATF_MANIFEST_OVERRIDES unset) — every variable comes from a validated default.",
            weight: postureCheckWeight("manifest_overrides"),
          },
    );
  }

  let status: PostureStatus = "ok";
  const summary = { ok: 0, warn: 0, fail: 0 };
  for (const c of checks) {
    summary[c.status] += 1;
    status = worst(status, c.status);
  }

  return {
    generatedAt: (ctx.now ?? new Date()).toISOString(),
    operationalProfile: config.appEnv ?? "development",
    preset: config.profile ?? null,
    status,
    score: computePostureScore(checks),
    summary,
    checks,
    productionGate: checkProductionReadiness(config, undefined, ctx.env ?? process.env),
  };
}

/**
 * Ids of the checks that failed with `critical` severity. These are
 * the failures that break the deployment's core guarantee (tenant isolation,
 * authentication, evidence signatures, taint enforcement, flow loading), so
 * they are the ones worth naming on every operator surface that has room for
 * only a short list — the startup log first among them.
 */
export function postureCriticalFailures(report: PostureReport): string[] {
  return report.checks
    .filter(
      (c) => c.status === "fail" && POSTURE_CHECK_WEIGHTS[c.id] === "critical",
    )
    .map((c) => c.id);
}

/**
 * The one-line startup summary:
 * `posture score=NN critical_failures=[id,...]`.
 *
 * Deliberately terse — the full report stays on `GET /monitoring/posture`.
 * `critical_failures` lists failing checks of `critical` severity
 * ({@link postureCriticalFailures}); an empty list means no core guarantee is
 * broken, not that nothing is warned about.
 */
export function formatPostureStartupLine(report: PostureReport): string {
  return `posture score=${report.score} critical_failures=[${postureCriticalFailures(report).join(",")}]`;
}

/**
 * Startup-gate decision for `POSTURE_MIN_SCORE`. Returns the
 * shortfall message when the report scores below the threshold, or `null`
 * when the gate passes (including the empty/unset default). The caller
 * decides fatal vs. warn from the operational profile — keeping this pure
 * makes both the threshold parsing and the comparison testable.
 */
export function postureMinScoreViolation(
  report: PostureReport,
  minScore: number | undefined,
): string | null {
  if (minScore === undefined) return null;
  if (report.score >= minScore) return null;
  return `posture score ${report.score} is below POSTURE_MIN_SCORE ${minScore}`;
}

/**
 * Renders the report as the `STATUS  ID  MESSAGE` table used by the CLI.
 */
export function formatPostureReportAsTable(report: PostureReport): string {
  const width = Math.max(6, ...report.checks.map((c) => c.id.length));
  const lines = report.checks.map(
    (c) => `${c.status.toUpperCase().padEnd(6)}${c.id.padEnd(width)}  ${c.message}`,
  );
  lines.push("");
  // Tolerate reports from older servers (or test stubs) without a score.
  if (typeof report.score === "number") {
    lines.push(`score ${report.score}/100`);
  }
  lines.push(
    `${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail (overall: ${report.status.toUpperCase()})`,
  );
  return lines.join("\n");
}
