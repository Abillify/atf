// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Configuration profiles / presets (`src/config/profiles.ts`)
 *
 * The platform exposes a large and growing set of environment variables — see
 * `docs/CONFIGURATION.md` for the generated list and current count. Standing up
 * a correct regulated multi-tenant deployment means flipping a dozen of them on
 * in concert (guardrails, PII vault, retention, RLS, monitoring auth, …) — the
 * single biggest source of misconfiguration risk.
 *
 * `ATF_PRESET` picks a curated bundle of *defaults* for those flags (`PROFILE`
 * is a deprecated alias of it). The rule is strict and intentional:
 *
 *   explicit environment variable  >  profile default  >  built-in schema default
 *
 * i.e. a profile only fills a variable that the operator has NOT set. Setting a
 * variable in the environment always wins, so a profile can never override an
 * explicit operator choice — it only removes boilerplate. Profiles never carry
 * secrets (keys, URLs, tokens): they toggle behaviour and leave the operator to
 * supply credentials, so a feature a profile enables degrades gracefully
 * (e.g. the PII vault falls back to in-memory) rather than refusing to start
 * when a secret is absent.
 *
 * Pure and dependency-free so it is trivially unit-testable and runs before any
 * logger/service exists (it is applied inside `loadConfig`, before Zod parsing).
 *
 * No `any` at module boundaries.
 */

/** A raw (string-valued) environment map, as read from `process.env`. */
export type RawEnv = Record<string, string | undefined>;

/** Profile defaults are raw strings — they merge into the env before Zod coerces. */
type ProfileDefaults = Record<string, string>;

// ---------------------------------------------------------------------------
// Building blocks (composed into the shipped profiles below)
// ---------------------------------------------------------------------------

/** Hardened operator/edge posture — safe defaults for any production deployment. */
const SECURE_BASE: ProfileDefaults = {
  APP_ENV: "production",
  MONITORING_AUTH: "true",
  JWT_REQUIRE_VERIFICATION: "true",
  METRICS_AUTH: "true",
};

/** The guardrail + privacy stack a regulated flow should run with. */
const REGULATED_CONTROLS: ProfileDefaults = {
  INPUT_GUARDRAILS_ENABLED: "true",
  INPUT_GUARDRAIL_MODE: "block",
  // A regex-only input scan misses reworded injections; a regulated flow
  // should always get the model opinion too. Only effective when
  // INPUT_GUARDRAIL_MODEL is configured (profiles never carry that config) —
  // buildGuardrails warns at start when the mode has no model to run.
  INPUT_GUARDRAIL_MODEL_INVOCATION: "always",
  OUTPUT_GUARDRAILS_ENABLED: "true",
  GUARDRAIL_REDACT_PII: "true",
  TOOL_EGRESS_GUARDRAIL: "true",
  TOOL_OUTPUT_VALIDATOR_ENABLED: "true",
  PII_VAULT_ENABLED: "true",
  PII_VAULT_MULTIMODAL_MODE: "block",
  APPROVAL_GATE_ENABLED: "true",
  // A regulated flow must not let the caller who triggered an execution
  // approve its own pending tool call; a second principal decides.
  APPROVAL_REQUIRE_DIFFERENT_APPROVER: "true",
  RETENTION_ENABLED: "true",
  REPLAY_ENABLED: "true",
  IDEMPOTENCY_ENABLED: "true",
  // `DECISION_RECEIPTS_ENABLED` is deliberately NOT set here: it aborts the
  // start without a `RECEIPT_SIGNING_KEY`, and profiles never carry secrets.
  TAINT_MODE: "on-untrusted-source",
  // A regulated deployment also closes the harness gap (ADR-0047 §6): a
  // tainted run may only delegate to a verifiably read-only worker node.
  TAINT_AGENT_HARNESS: "on",
  // A tainted run must not write durable memory: with taint tracking always on
  // here, this closes the memory-poisoning path through prompt injection.
  MEMORY_CAPTURE_ON_TAINT: "skip",
  AI_DISCLOSURE: "header",
  COMPLIANCE_POLICY_REQUIRED: "true",
};

/** Cost/latency levers — safe to enable everywhere (no-ops without an embedder). */
const PERFORMANCE_CACHES: ProfileDefaults = {
  RESPONSE_CACHE_ENABLED: "true",
  SEMANTIC_CACHE_ENABLED: "true",
  EMBEDDING_CACHE_ENABLED: "true",
};

/** Caches that only hit on identical input — safe for regulated presets. The semantic cache matches on similarity and stays opt-in there. */
const EXACT_CACHES: ProfileDefaults = {
  RESPONSE_CACHE_ENABLED: "true",
  EMBEDDING_CACHE_ENABLED: "true",
};

// ---------------------------------------------------------------------------
// Shipped profiles
// ---------------------------------------------------------------------------

export const PROFILES: Record<string, ProfileDefaults> = {
  /** Local development convenience — verbose logs, explicit dev env. */
  dev: {
    APP_ENV: "development",
    LOG_LEVEL: "debug",
  },

  /** Hardened production edge without the regulated privacy stack. */
  secure: {
    ...SECURE_BASE,
    ...EXACT_CACHES,
  },

  /** Single-tenant regulated deployment (GDPR/EU-AI-Act posture). */
  regulated: {
    ...SECURE_BASE,
    ...REGULATED_CONTROLS,
    ...EXACT_CACHES,
  },

  /** Regulated deployment serving multiple tenants — adds isolation + BYOK. */
  "regulated-multitenant": {
    ...SECURE_BASE,
    ...REGULATED_CONTROLS,
    ...EXACT_CACHES,
    TENANT_MANAGEMENT_ENABLED: "true",
    BYOK_ENABLED: "true",
    TENANT_RLS_ENABLED: "true",
    TENANT_RLS_REQUIRED: "true",
  },

  /**
   * Trust-proxy gateway in front of existing AI clients (ADR 0038): the
   * controls that apply to pass-through traffic, without the production
   * operational profile (set `ATF_PROFILE=production` for that). Guardrails
   * flag rather than block, so a coding agent is not stopped by a heuristic;
   * the flags land in the audit trail. Decision receipts need a signing key and
   * stay explicit, like in every preset. `PROXY_MODELS` is still required.
   */
  "trust-proxy": {
    PII_VAULT_ENABLED: "true",
    INPUT_GUARDRAILS_ENABLED: "true",
    INPUT_GUARDRAIL_MODE: "flag",
    OUTPUT_GUARDRAILS_ENABLED: "true",
    CLIENT_TOOLS_ENABLED: "true",
    IDEMPOTENCY_ENABLED: "true",
    RETENTION_ENABLED: "true",
    AI_DISCLOSURE: "header",
  },

  /** Throughput/cost-optimised — caching levers only, no posture changes. */
  performance: {
    ...PERFORMANCE_CACHES,
  },
};

/** The valid profile names, for error messages and docs. */
export function listProfiles(): string[] {
  return Object.keys(PROFILES);
}

export interface ApplyProfileResult {
  /** The env map with profile defaults merged in for unset keys. */
  env: RawEnv;
  /** The resolved profile name, or undefined when none was requested. */
  profile?: string;
  /** Keys the profile actually filled (were unset in the input env). */
  applied: string[];
  /** True when the preset was requested through the deprecated `PROFILE` alias. */
  deprecatedAlias: boolean;
  /** Set when the requested preset is unknown or the two variables disagree — caller should fail fast. */
  error?: string;
}

/**
 * Merges the preset named by `env.ATF_PRESET` into a COPY of `env`, filling
 * only keys the caller has not already set (explicit env wins). Returns the
 * merged env plus a report of what was applied. Never mutates the input.
 *
 * `PROFILE` is a deprecated alias of `ATF_PRESET` (same values): when only the
 * alias is set the preset still applies and `deprecatedAlias` is set so the
 * loader can warn. When both are set to different values `error` is returned.
 *
 * When no preset is requested, returns the env unchanged. When the name is
 * unknown, returns `error` set (and the env unchanged) so the loader can fail
 * fast with a clear message rather than silently ignoring a typo.
 */
export function applyProfile(env: RawEnv): ApplyProfileResult {
  const preset = env.ATF_PRESET?.trim() || undefined;
  const legacy = env.PROFILE?.trim() || undefined;
  if (preset !== undefined && legacy !== undefined && preset !== legacy) {
    return {
      env,
      applied: [],
      deprecatedAlias: false,
      error: `ATF_PRESET="${preset}" and PROFILE="${legacy}" disagree; set only ATF_PRESET.`,
    };
  }
  const requested = preset ?? legacy;
  const deprecatedAlias = preset === undefined && legacy !== undefined;
  if (requested === undefined) {
    return { env, applied: [], deprecatedAlias };
  }

  const defaults = PROFILES[requested];
  if (defaults === undefined) {
    return {
      env,
      applied: [],
      deprecatedAlias,
      error: deprecatedAlias
        ? `Unknown PROFILE "${requested}". Valid profiles: ${listProfiles().join(", ")}.`
        : `Unknown ATF_PRESET "${requested}". Valid presets: ${listProfiles().join(", ")}.`,
    };
  }

  const merged: RawEnv = { ...env };
  const applied: string[] = [];
  for (const [key, value] of Object.entries(defaults)) {
    // Explicit env (including an explicit empty string) always wins.
    if (merged[key] === undefined) {
      merged[key] = value;
      applied.push(key);
    }
  }

  return { env: merged, profile: requested, applied, deprecatedAlias };
}
