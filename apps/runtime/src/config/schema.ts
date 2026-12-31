// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Zod schemas and TypeScript interfaces for the platform configuration.
 *
 * This module defines the canonical shapes (McpServerConfig, AppConfig,
 * EmbeddingConfig) and the raw-environment Zod schema (EnvSchema) used by
 * config/load.ts to validate process.env at startup.
 *
 * DOCUMENTED EXCEPTION: This file exceeds 800 lines because the EnvSchema is a
 * single monolithic Zod z.object() that maps every environment variable. The
 * schema cannot be meaningfully split without introducing fragile cross-file
 * composition that would hurt readability and maintainability.
 *
 */

import type { ProxyModelEntry } from "../graph/flow-registry-proxy.js";
import type {
  ProxyEndpointEntry,
  ProxyEndpointKind,
} from "./proxy-endpoints.js";
import {
  isProxyConfigError,
  parseProxyEndpointModels,
  parseProxyEndpoints,
} from "./proxy-endpoints.js";
import { z } from "zod";
import { AlertSinksSchema } from "../alerting/alert-types.js";
import type { ClientTlsOptions, OperationalProfile, ServerTlsConfig } from "@atf/security-kit";
import type { ProviderKeys } from "../graph/provider-key-pool.js";
import {
  DEFAULT_APPROVAL_MESSAGE_LOCALE,
  type ApprovalMessageLocale,
} from "../graph/approval-messages.js";
import type {
  OperatorRole,
  OperatorTokenEntry,
} from "../middleware/operator-rbac.js";
import type { LlmConfig } from "../types/flow.js";
import type { LlmStreamFallbackPolicy } from "../llm-stream-fallback-policy.js";
import { parseCurrency, type Currency } from "../util/currency.js";
import {
  originMatches,
  parseOriginPattern,
} from "../mcp/wrapper/url-template.js";
import type { ErasureTargetConfig } from "../compliance/erasure-targets.js";
import type { PeerPostureTarget } from "../observability/peer-posture.js";
import {
  ExternalGuardrailProviderSchema,
  type ExternalGuardrailProviderConfig,
} from "../graph/external-guardrails.js";
import { SECURE_DEFAULTS } from "./defaults.js";

import type { ProviderInstance } from "./providers.js";
import { ProviderInstancesSchema } from "./providers.js";

// ---------------------------------------------------------------------------
// McpServerConfig
// ---------------------------------------------------------------------------

/**
 * Actor credential for an on-behalf-of (delegation) token exchange. When present
 * on a {@link TokenExchangeConfig}, the exchange additionally sends an
 * `actor_token` so the IdP records aiperator as the acting party in the issued
 * token's RFC 8693 `act` claim. Only the `client_credentials` grant is
 * implemented; the discriminated shape leaves room for `private_key_jwt` later.
 *
 * `clientSecretEnv` is the NAME of the environment variable holding the secret,
 * never the secret itself — a secret must not live in flow YAML or MCP_SERVERS.
 * The loader resolves it to `clientSecret` at startup.
 */
export interface TokenExchangeActorConfig {
  grant: "client_credentials";
  /** Token endpoint issuing the actor token. Defaults to the exchange endpoint. */
  tokenEndpoint?: string;
  clientId: string;
  /** Environment variable name holding the actor client secret. */
  clientSecretEnv: string;
  clientAuth?: "client_secret_post" | "client_secret_basic";
  scope?: string;
  audience?: string;
  /** Resolved from `clientSecretEnv` by the loader. Never set in config files. */
  clientSecret?: string;
}

/**
 * OAuth 2.0 Token Exchange (RFC 8693) target for one MCP server. When set on a
 * `forwardAuthToken` server, the wrapper exchanges the caller's verified bearer
 * for a token minted for THIS server (bound to {@link audience}, optionally
 * scope-reduced) instead of forwarding the raw login token. See
 * `src/auth/token-exchange.ts` for the rationale.
 */
export interface TokenExchangeConfig {
  /** Token endpoint of the exchanging provider. Required unless `issuer` is set for discovery. */
  tokenEndpoint?: string;
  /** OIDC issuer whose discovery document yields the token endpoint (alternative to `tokenEndpoint`). */
  issuer?: string;
  /** `client_id` of the confidential client performing the exchange. */
  clientId: string;
  /** Environment variable name holding the exchange client secret. Never the secret itself. */
  clientSecretEnv: string;
  clientAuth?: "client_secret_post" | "client_secret_basic";
  /**
   * Target provider's `client_id` — the RFC 8693 `audience`. Required unless
   * {@link audienceByOrigin} is set; together with it, the fallback for
   * origins the map does not list.
   */
  audience?: string;
  /**
   * Per-endpoint audience for a `urlTemplate` server, keyed by the exact
   * origin (`https://erp-a.example.com`) the template resolved to. Each origin
   * gets a token minted for its own audience, so one deployment's token is not
   * accepted by another. An origin missing from the map falls back to
   * {@link audience} when that is set, and is refused otherwise.
   */
  audienceByOrigin?: Record<string, string>;
  /** Space-delimited scopes to request. Some IdPs (Authentik) mint no scope when omitted. */
  scope?: string;
  /** `requested_token_type`. Optional; defaults to access_token at the IdP. */
  requestedTokenType?: string;
  timeoutMs?: number;
  /**
   * Optional list of OIDC `iss` values for which the RFC 8693 token exchange
   * should run. When omitted, every non-empty caller token triggers the
   * exchange. When set, caller tokens whose decoded `iss` matches an entry
   * (trailing slashes ignored) are exchanged; tokens from other trusted
   * issuers are forwarded unchanged via `forwardAuthToken`.
   */
  subjectIssuers?: string[];
  /** Actor for a delegation (OBO) exchange. Absent → impersonation (`sub` = user, no `act`). */
  actor?: TokenExchangeActorConfig;
  /** Resolved from `clientSecretEnv` by the loader. Never set in config files. */
  clientSecret?: string;
}

export interface McpServerConfig {
  name: string;
  /**
   * Static endpoint URL (or, for `stdio`, the command to spawn). Mutually
   * exclusive with {@link urlTemplate} — exactly one of the two must be set.
   */
  url?: string;
  /**
   * Request-time endpoint template, e.g. `{{requestParams.deployment.url}}/mcp`.
   * Exactly one `{{requestParams.<dot.path>}}` placeholder is substituted from
   * the execution context's `requestParams` per request; the result must be an
   * absolute `http(s)` URL without credentials. Requires `forwardAuthToken:
   * true` (the endpoint is caller-supplied data, so sessions must never be
   * shared across callers) and an HTTP-based transport. Sessions, schema and
   * capability caches are keyed per resolved URL in addition to the caller
   * token, so one config entry can front many peers (e.g. one per deployment)
   * without leaking state between them.
   */
  urlTemplate?: string;
  /**
   * Origins a {@link urlTemplate} may resolve to — required whenever
   * `urlTemplate` is set. Each entry is `scheme://host[:port]` or
   * `scheme://*.host[:port]` (`*` matches one or more leading labels, never the
   * bare `host`). A request whose resolved endpoint matches no entry is refused
   * before any connection is made, so a caller cannot redirect its forwarded
   * bearer, or the tool descriptions the model sees, to a host of its choice.
   */
  urlTemplateAllowedOrigins?: string[];
  transport: "http" | "stdio" | "sse";
  /** Explicit wire profile for HTTP. Omitted/"2025" keeps the existing SDK transport. */
  profile?: "2025" | "2026-07-28";
  /** Alias for profile, accepted for configuration compatibility. */
  protocolVersion?: "2025" | "2026-07-28";
  /**
   * Per-request wall-clock timeout for a single MCP tool call attempt (ms).
   * Overrides the wrapper-wide default (5 s), which is too tight for
   * embedding-backed searches (hybrid + HyDE + rerank) that legitimately take
   * longer under concurrent load. Bounds one attempt; retries still follow
   * the tool's retryability annotations (unless `retryAttempts` overrides).
   */
  requestTimeoutMs?: number;
  /**
   * Bound for the MCP initialize handshake of this server (ms): startup
   * connect, on-demand connect after a failed startup/recovery, transport
   * recovery and periodic reconnect. Overrides the wrapper default (4 s).
   */
  connectTimeoutMs?: number;
  /**
   * Total call attempts for retryable tools on this server (default 3, from
   * the readOnlyHint/idempotentHint gate). Set higher when a server is known
   * to be slow-but-recoverable; set 1 to disable retries entirely.
   */
  retryAttempts?: number;
  /** Delay between MCP 2026 task status requests. */
  taskPollingIntervalMs?: number;
  /** Hard limit on MCP 2026 task status requests. */
  taskPollingMaxAttempts?: number;
  /** Wall-clock task polling budget. */
  taskPollingDeadlineMs?: number;
  /** Return durable MCP task handles to the caller instead of polling them inline. */
  taskMode?: "poll" | "handle";
  /** Protected parameter names injected by the MCP wrapper. Default: ["user_token","user_email","client_id"] */
  protectedParams?: string[];
  /**
   * Parameters that are removed from the tool schema shown to the LLM and
   * always injected with a fixed value on every tool call (the model can
   * neither see nor override them). Values may contain `{{...}}` placeholders
   * resolved per-request from the {@link RequestContext} and the current clock:
   *   {{ctx.userId}} {{ctx.userName}} {{ctx.userEmail}} {{ctx.clientId}}
   *   {{ctx.role}} {{ctx.language}} {{ctx.plan}} {{ctx.executionId}}
   *   {{now.date}} {{now.timestamp}} {{now.weekday}}
   * A string consisting of a single placeholder that resolves to nothing
   * becomes `null` (preserving the field). Placeholders inside larger strings
   * resolve to the empty string when unset.
   */
  injectedParams?: Record<string, unknown>;
  /** Optional HTTP headers sent with every request (e.g. Authorization). */
  headers?: Record<string, string>;
  /**
   * Allow calls without a caller credential. This is accepted only when the
   * runtime itself uses AUTHN_MODE=disabled and cannot be combined with
   * forwardAuthToken. Opt-in; protected caller-supplied arguments are still
   * stripped and no synthetic credential is forwarded.
   */
  allowAnonymous?: boolean;
  /**
   * This server runs agents and takes part in the chain budget (ADR 0085):
   * every call carries a signed slice of the remaining budget. Requires
   * `AGENT_CHAIN_ENABLED`.
   */
  agentChain?: boolean;
  /**
   * Whether results of this server count as trusted for
   * `TAINT_MODE=on-untrusted-source`. Absent = untrusted: every result taints
   * the execution. `trusted` also overrides the label a Gate puts on all its
   * results; `content_trust: "untrusted"` inside a payload (Search) and
   * findings of the injection scan still count.
   */
  contentTrust?: "trusted" | "untrusted";
  /**
   * Forward the caller's own SSO/OAuth token (the bearer with which the request
   * authenticated against aiperator) to this MCP server as the
   * `Authorization: Bearer <token>` header, instead of injecting it as the
   * `user_token` tool argument. Enables per-user authentication against servers
   * that verify a JWT from the HTTP header (e.g. an mcpgate instance in OAuth
   * mode). The wrapper keeps one MCP session per distinct caller token so each
   * call runs under that caller's identity. The static `headers` (if any) are
   * used only for the startup tool-listing connection (a bootstrap token).
   * Opt-in; default false leaves the existing argument-injection behaviour.
   */
  forwardAuthToken?: boolean;
  /**
   * OAuth 2.0 Token Exchange (RFC 8693). When set, the wrapper exchanges the
   * caller's verified bearer for a token minted for THIS server (bound to
   * `tokenExchange.audience`) and forwards THAT as `Authorization: Bearer`,
   * instead of the raw login token. Requires `forwardAuthToken: true` (the
   * exchanged token, like a forwarded one, travels in the header, not as a tool
   * argument). Adding an `actor` upgrades the exchange to on-behalf-of
   * delegation with an RFC 8693 `act` claim. Opt-in; absent leaves plain
   * passthrough forwarding.
   */
  tokenExchange?: TokenExchangeConfig;
}

// ---------------------------------------------------------------------------
// EmbeddingConfig
// ---------------------------------------------------------------------------

/**
 * Provider + model for text embeddings (semantic cache / future RAG).
 *
 * `provider` is a named instance from `PROVIDERS` or a bare protocol name; only
 * the openai-compatible, google and ollama protocols are embedding-capable.
 */
export interface EmbeddingConfig {
  provider: string;
  model: string;
}

// ---------------------------------------------------------------------------
// AppConfig
// ---------------------------------------------------------------------------

/** Which kind of operator-facing surface a `SERVICE_LINKS` entry points at. */
export type ServiceLinkKind = "search" | "extract" | "gate" | "other";

/**
 * One entry of `SERVICE_LINKS`: a link to an operator-facing service UI shown
 * on the Control services page (`GET /monitoring/services`). Display data only
 * — never carries credentials.
 */
export interface ServiceLinkConfig {
  name: string;
  kind: ServiceLinkKind;
  url: string;
}

export interface AppConfig {
  /** The applied configuration preset name (see `src/config/profiles.ts`), if any. */
  profile?: string;
  port: number;
  /**
   * Optional server TLS (ADR 0070): `TLS_CERT_FILE` + `TLS_KEY_FILE` serve
   * HTTPS directly, `TLS_CLIENT_CA_FILE` additionally requires client
   * certificates (mTLS). `null`/unset keeps plain HTTP, same contract as
   * Search and Extract.
   */
  tls?: ServerTlsConfig | null;
  /**
   * Optional client TLS for the Runtime's own outbound calls (ADR 0070):
   * `TLS_CLIENT_CERT_FILE` + `TLS_CLIENT_KEY_FILE` present a client
   * certificate (mTLS) to Gate/Search, `TLS_CA_FILE` trusts a private CA for
   * those servers. `null`/unset keeps the platform default trust store with no
   * client certificate. Paths only, never secret pointers (ADR 0040).
   */
  clientTls?: ClientTlsOptions | null;
  flowsDir: string;
  /**
   * Writable directory for the state the autopilot publishes at runtime
   * (`canary.yaml`, `receipts/`). Defaults to `flowsDir`. Set it when the
   * flows directory is mounted read-only — the hardening a container should
   * have — so the release gate and the canary registrar can still write
   * without granting write access to the flow definitions themselves.
   */
  autopilotStateDir?: string;
  pluginsDir?: string;
  pluginsAllowlist?: string[];
  pluginsManifestPath?: string;
  pluginsSandbox?: boolean;
  pluginsSandboxTimeoutMs?: number;
  defaultLlm?: LlmConfig;
  /**
   * Effective operational profile: `ATF_PROFILE` (explicit,
   * platform-wide) wins over `APP_ENV`; unset means `development`. Only
   * `production` enforces the production-readiness fatals — `staging` and
   * `test` report them as warnings. See `@atf/security-kit` profile.ts.
   */
  appEnv?: OperationalProfile;
  monitoringTransport: "sse" | "websocket";
  mcpServers: McpServerConfig[];
  /**
   * Operator-facing service UIs from `SERVICE_LINKS`, shown on the Control
   * services page together with the MCP server status. A loaded config always
   * has this (empty when unset); optional so hand-built configs stay valid.
   */
  serviceLinks?: ServiceLinkConfig[];
  /** Controls whether breaking MCP schema drift is reported or rejected. */
  mcpSchemaCompatibilityMode?: "report" | "strict";
  /**
   * Named inference endpoints from `PROVIDERS`. An LlmConfig `provider` should
   * use one of these names; many instances may share a protocol. Bare protocol
   * names remain SDK-default compatibility references, but no legacy
   * per-protocol endpoint or credential environment variables are loaded.
   */
  providers?: ProviderInstance[];
  anthropicPromptCacheEnabled?: boolean;
  rerankEnabled?: boolean;
  /** Optional TEI HTTP endpoint. When set, TEI is the primary reranker. */
  rerankUrl?: string;
  rerankModel?: string;
  /** Name of the bedrock-protocol `PROVIDERS` entry used by legacy Bedrock-only mode. */
  rerankProvider?: string;
  rerankRegion?: string;
  /** Bedrock runtime fallback used only when the TEI primary returns no hits. */
  rerankFallbackModel?: string;
  rerankFallbackProvider?: string;
  rerankFallbackRegion?: string;
  /** Max texts per TEI `/rerank` request (`RERANK_BATCH_SIZE`, default 32). */
  rerankBatchSize?: number;
  corsOrigins: string[];
  monitoringAuthRequired: boolean;
  debugCaptureRequestTokens?: boolean;
  monitoringTicketSecret?: string;
  monitoringTicketTtlSeconds?: number;
  /** HMAC secret for signed external audit-chain anchors (tamper-evidence). */
  auditAnchorSecret?: string;
  /** Interval between automatic audit anchors (ms). Default 6h. */
  auditAnchorIntervalMs?: number;
  /** Optional append-only JSONL file to persist anchors outside the audit DB. */
  auditAnchorFile?: string;
  /**
   * HTTPS webhook receiving audit entries as NDJSON batches via the
   * Egress_Guard (`AUDIT_FORWARD_URL`, review follow-up G3). Unset = disabled.
   */
  auditForwardUrl?: string;
  /** Bearer token for the SIEM webhook (`AUDIT_FORWARD_TOKEN`). */
  auditForwardToken?: string;
  /** Entries per forwarded batch (`AUDIT_FORWARD_BATCH_SIZE`, default 100). */
  auditForwardBatchSize?: number;
  /** Forwarding cycle interval in ms (`AUDIT_FORWARD_INTERVAL_MS`, default 15 s). */
  auditForwardIntervalMs?: number;
  /**
   * Secret pepper (`AUDIT_PSEUDONYM_PEPPER`, ≥ 32 characters) used to derive
   * keyed pseudonyms of erasure subjects for audit entries. Without it the
   * pseudonyms are unkeyed SHA-256 values that anyone who knows an identifier
   * can recompute.
   */
  auditPseudonymPepper?: string;
  /**
   * Remote `POST /v1/erasure` endpoints the DSAR orchestrator fans out to
   * (Req 2.9). Parsed from the `ERASURE_TARGETS` JSON env variable.
   */
  erasureTargets?: ErasureTargetConfig[];
  /**
   * Ed25519 private key (PEM or raw 32-byte base64) used to sign
   * Erasure_Receipts (Req 2.11). Falls back to an audit-anchor HMAC when
   * unset — the algorithm is recorded in the receipt envelope either way.
   */
  erasureReceiptSigningKey?: string;
  /**
   * Master switch for Decision_Receipts (Req 15.1). When true, every chat
   * completion and every tool call yields a signed COSE_Sign1 receipt.
   * Requires `receiptSigningKey` — enabling without a key fails at startup.
   */
  decisionReceiptsEnabled?: boolean;
  /**
   * Ed25519 private key (PEM or raw 32-byte base64 seed) signing
   * Decision_Receipts (Req 15.3). No HMAC fallback: receipts must be
   * verifiable offline via JWKS, so the key must be asymmetric.
   */
  receiptSigningKey?: string;
  /**
   * ML-DSA-65 seed (base64, 32 bytes) the transparency log signs its root with
   * in addition, so its proofs outlast Ed25519 (RFC 9964).
   */
  receiptPqSigningKey?: string;
  /**
   * HMAC secret for signing Verifiable Evidence Bundles
   * (`GET /monitoring/explain/:executionId/bundle`). Falls back to
   * `auditAnchorSecret` when unset — see `routes/explain.ts`.
   */
  evidenceBundleSecret?: string;
  /**
   * Ed25519 evidence key (PEM PKCS#8 or raw 32-byte base64 seed) signing the
   * WHOLE evidence chain — audit anchors, Evidence Bundles, and Erasure
   * Receipts (ADR 0030). When set it wins over the HMAC secrets
   * (`AUDIT_ANCHOR_SECRET`, `EVIDENCE_BUNDLE_SECRET`), the public key is
   * published at `/.well-known/atf-evidence-jwks.json`, and third parties can
   * verify every artefact offline WITHOUT any shared secret.
   */
  evidenceSigningKey?: string;
  /**
   * Post-quantum companion to `EVIDENCE_SIGNING_KEY` (ADR 0080): ML-DSA-65,
   * base64 of the 32-byte seed. When set, signed evidence artefacts gain an
   * additive `signatures[]` envelope with Ed25519 and ML-DSA-65 over the same
   * canonical bytes, and the public key is published as an extra
   * `kty: "AKP"` entry in the evidence JWKS. Unset = no behavioural change;
   * artefacts are byte-identical to today's. Kept separate from
   * `RECEIPT_PQ_SIGNING_KEY` per D-19 (one key per purpose).
   */
  evidencePqSigningKey?: string;
  /**
   * RFC 3161 TSA endpoints (`TSA_URLS`, comma-separated). Empty/unset =
   * timestamps off — anchoring, witness and bundles then behave exactly as
   * without the feature (ADR 0068 (d)). When set, every anchor is stamped at
   * every reachable TSA and each valid token is kept on the anchor.
   */
  tsaUrls?: string[];
  /**
   * PEM bundle of trusted TSA certificates (`TSA_TRUST_ANCHORS_FILE`).
   * Tokens are only kept when their chain validates to one of these anchors;
   * without the file no token can validate, so stamps are skipped (fail
   * closed) rather than trusted blindly.
   */
  tsaTrustAnchorsFile?: string;
  /** Required token policy OID (`TSA_POLICY_OID`). Unset = any policy. */
  tsaPolicyOid?: string;
  /** Per-request TSA timeout in ms (`TSA_TIMEOUT_MS`, default 10000). */
  tsaTimeoutMs?: number;
  /**
   * Fail-closed mode (`TSA_REQUIRED`, default false). When true, anchor
   * production SKIPS the anchor while no TSA produced a valid stamp — the
   * cadence pauses instead of writing unstamped anchors. Opt-in: no profile
   * or prod gate sets it (ADR 0068).
   */
  tsaRequired?: boolean;
  /**
   * C2PA claim-signing key (PKCS#8 PEM) for Content Credentials on generated
   * images (ADR 0071). Secret — `C2PA_SIGNING_KEY_FILE` points at a file per
   * ADR 0040. Must be set together with `c2paSigningCert`; both are validated
   * against the C2PA certificate profile at startup
   * (docs/runbooks/c2pa-certificates.md).
   */
  c2paSigningKey?: string;
  /**
   * C2PA certificate chain (PEM, end-entity first) paired with
   * `c2paSigningKey`. Public material, not a secret var.
   */
  c2paSigningCert?: string;
  /**
   * C2PA marking mode for the images proxy endpoint (`C2PA_MODE`, ADR 0071).
   * `off` (default until the ADR is Accepted) answers unsigned — in
   * production that logs a warning when the images endpoint is enabled.
   * `embed` replaces `b64_json` items with C2PA-embedded bytes; `sidecar`
   * returns the manifest as a base64 `c2pa_manifest` field instead.
   * Anything but `off` requires the signing credential pair.
   */
  c2paMode?: "off" | "embed" | "sidecar";
  /**
   * Unix socket of the C2PA signing sidecar (`C2PA_SIDECAR_SOCKET`). Must
   * match the socket the sidecar container listens on. Default
   * `/run/atf-c2pa/c2pa.sock`.
   */
  c2paSidecarSocket?: string;
  /** Optional path to a labeled PII-recall dataset — cited as DLP effectiveness evidence in the dossier. */
  piiRecallDataset?: string;
  /**
   * Optional path to a (optionally signed) `policy verify-smt` report (ADR 0067).
   * When set and readable, the compliance dossier embeds the symbolic Cedar
   * invariant verification result as policy evidence.
   */
  cedarVerifyReport?: string;
  /** Webhook fired when a flow's cost/quality SLO transitions to breached. */
  sloAlertWebhookUrl?: string;
  /** Provider→region map (JSON) used by the RoPA residency assessment. */
  providerRegions?: Record<string, string>;
  /** Providers treated as local/on-prem in the RoPA (data never leaves). */
  localProviders?: string[];
  /** kg CO2e emitted per kWh of grid electricity, for the FinOps CO2 report. Default 0.4. */
  co2GridCarbonIntensity?: number;
  /**
   * Baseline model (`provider/model`) the FinOps savings report prices all traffic on to show what
   * routing, caching and cascades saved. Unset: no savings report.
   */
  finopsBaselineModel?: string;
  /** Alert sinks (webhook, Slack-compatible, e-mail) for operational events (`ALERT_SINKS`). */
  alertSinks?: import("../alerting/alert-types.js").AlertSinkConfig[];
  /** Mounts the OpenAI-compatible Batch API (`/v1/files`, `/v1/batches`). Experimental. Default off. */
  batchApiEnabled?: boolean;
  /** Agent profiles for sessions of external agents (ADR 0049). Experimental. Unset: no session routes. */
  externalAgentsFile?: string;
  /** Mounts the A2A endpoint (`/a2a`, `/.well-known/agent-card.json`). Experimental. Default off. */
  a2aEnabled?: boolean;
  /** Per-provider/model energy-factor overrides (JSON array) for the FinOps CO2 report. */
  co2EnergyFactors?: import("../observability/finops.js").EnergyFactor[];
  /** Unified request authentication mode. When omitted, legacy verifier settings are inferred. */
  authnMode?: "disabled" | "token" | "oidc" | "token_or_oidc";
  /** Global switch for business authorization (policy/RBAC/ACL/approval), not integrity checks. */
  authzEnabled?: boolean;
  /** Whether tenant identity must be present in verified credentials. */
  tenantIsolationEnabled?: boolean;
  /** Canonical tenant used when tenant isolation is disabled. */
  defaultTenantId?: string;
  jwtSecret?: string;
  jwtJwksUrl?: string;
  /** Expected issuer/audience for a directly configured JWKS verifier. */
  jwtIssuer?: string;
  jwtAudience?: string;
  oidcIssuer?: string;
  oidcAudience?: string;
  /** JWT claim names containing flow authorization scopes. Default: scope, scp. */
  flowScopeClaims?: string[];
  inferenceExtraOidcIssuers?: {
    issuer: string;
    audience?: string;
    /** Tenant granted to verified tokens from this issuer that carry no tenant claim. */
    defaultTenantId?: string;
  }[];
  /**
   * Issuer → tenant binding (`JWT_ISSUER_TENANTS`): which tenants a token from
   * each issuer may claim. When set, a verified token whose `iss` is not listed,
   * or whose tenant claim is not in its issuer's list, is rejected. `"*"`
   * allows every tenant for that issuer; tokens without `iss` use the key `""`.
   */
  jwtIssuerTenants?: Record<string, string[]>;
  oidcClientId?: string;
  oidcClientSecret?: string;
  oidcSessionSecret?: string;
  oidcSessionTtlSeconds?: number;
  oidcScopes?: string;
  oidcRefreshSessionTtlSeconds?: number;
  oidcRedirectUri?: string;
  oidcDashboardUrl?: string;
  oidcAutoLogin?: boolean;
  redisUrl?: string;
  /**
   * Effective number of replicas this deployment runs (`REPLICAS`, default 1).
   * The production gate uses it to flag per-replica state (rate limits, the
   * GitOps webhook limiter, scheduled red-team runs) that would multiply or
   * diverge across replicas without a shared store. Optional like the other
   * config fields so hand-built test configs stay valid; `loadConfig()` always
   * fills it (default 1) and the prod gate treats it as `?? 1`.
   */
  replicas?: number;
  /**
   * IANA time zone used to anchor CALENDAR-period token/cost limits
   * (`LIMITS_TIMEZONE`, default UTC). Rolling-period limits ignore it.
   */
  limitsTimezone?: string;
  databaseUrl?: string;
  databasePoolMax?: number;
  /**
   * Effective value of MIGRATE_ON_START — `loadConfig` always fills it
   * (true outside production, false production unless set explicitly).
   * Optional like the other database fields so hand-built test configs
   * stay valid; boot code treats it through `loadConfig`.
   */
  migrateOnStart?: boolean;
  tenantRlsEnabled?: boolean;
  tenantRlsRequired?: boolean;
  clusterStateOptOut?: boolean;
  databaseOperatorUrl?: string;
  monitoringMaxConnections?: number;
  responseCacheEnabled?: boolean;
  responseCacheTtlSeconds?: number;
  responseCacheMaxEntries?: number;
  semanticCacheEnabled?: boolean;
  semanticCacheThreshold?: number;
  semanticCacheMaxEntries?: number;
  semanticCacheTtlSeconds?: number;
  semanticCachePurgeIntervalSeconds?: number;
  embeddingCacheEnabled?: boolean;
  embeddingCacheMaxEntries?: number;
  embeddingCacheTtlSeconds?: number;
  routerQualityHalfLifeMs?: number;
  collectionCapabilityTtlMs?: number;
  retentionEnabled?: boolean;
  retentionSweepIntervalMs?: number;
  retentionDefaultMaxAgeDays?: number;
  retentionMaxAgeDays?: Record<string, number>;
  byokEnabled?: boolean;
  /** Whether tenant BYOK credentials are optional, disabled, or mandatory for every execution. */
  byokMode?: "disabled" | "optional" | "required";
  /** Deny residency-constrained flows when the provider region cannot be established. */
  complianceFailClosedUnknownRegion?: boolean;
  byokEncryptionKey?: string;
  byokCacheTtlSeconds?: number;
  piiVaultEnabled?: boolean;
  piiVaultEncryptionKey?: string;
  piiVaultTypes?: string[];
  /** Typed placeholders (`PII_VAULT_TYPED_TOKENS`, default true; ADR 0036). */
  piiVaultTypedTokens?: boolean;
  /** One placeholder per distinct value per execution (`PII_VAULT_CONSISTENT_TOKENS`, default true). */
  piiVaultConsistentTokens?: boolean;
  /** Trust-proxy model mapping (`PROXY_MODELS`, ADR 0038). Empty = off. */
  proxyModels?: ProxyModelEntry[];
  /**
   * Governed proxy endpoints to expose (`PROXY_ENDPOINTS`, T14.14 / D7).
   * Empty or unset registers no routes. Audio is never offered.
   */
  proxyEndpoints?: ProxyEndpointKind[];
  /** Model mapping for those endpoints (`PROXY_ENDPOINT_MODELS`). */
  proxyEndpointModels?: ProxyEndpointEntry[];
  /** `PII_VAULT_SCOPE`: `messages` (default) or `messages+context` (ADR 0036, step 4). */
  piiVaultScope?: "messages" | "messages+context";
  /** Tool patterns whose arguments are detokenized before the call (`PII_VAULT_DETOKENIZE_TOOLS`). */
  piiVaultDetokenizeTools?: string[];
  /** Comma-separated list of PII detector backends to enable: "regex", "ner", "remote". Default: "regex". */
  piiDetectors?: string[];
  /** NER models, comma-separated (HuggingFace hub ID or local path, optionally with `:q8`). */
  piiNerModel?: string;
  /** BERT-NER minimum confidence threshold (0–1). Default: 0.75. */
  piiNerConfidence?: number;
  /** Local cache directory for downloaded NER models. */
  piiNerCacheDir?: string;
  /** Base URL of the remote PII detection service. */
  piiRemoteEndpoint?: string;
  /** API key / bearer token for the remote PII detection service. */
  piiRemoteApiKey?: string;
  /** Per-request timeout for the remote PII detector in ms. Default: 3000. */
  piiRemoteTimeoutMs?: number;
  /** Language hint for the remote PII detector. Default: "de". */
  piiRemoteLanguage?: string;
  /** Detector pipeline fail mode: "open" (skip failed detectors) or "closed" (fail entire detection). Default: "open". */
  piiDetectorFailMode?: "open" | "closed";
  /** Per-detector timeout in ms for the registry. Default: 5000. */
  piiDetectorTimeoutMs?: number;
  /**
   * Multimodal (image/file) PII handling for the vault (ADR-0016): "off"
   * (pass attachments through, default), "block" (strip attachments before the
   * prompt reaches the provider), or "redact" (send each attachment to the
   * configured image redactor). Attachments cannot be reversibly tokenized like
   * text, so this is a one-way control.
   */
  piiVaultMultimodalMode?: "off" | "block" | "redact" | "describe";
  /** Behaviour when the image redactor/describer fails: "open" (strip the attachment) or "closed" (reject the request). Default: "open". */
  piiVaultMultimodalFailMode?: "open" | "closed";
  /** Endpoint of an external image-redaction service (e.g. presidio-image-redactor) for `redact` mode. */
  piiImageRemoteEndpoint?: string;
  /** API key / bearer token for the image-redaction service. */
  piiImageRemoteApiKey?: string;
  /** Per-request timeout for the image-redaction service in ms. Default: 5000. */
  piiImageRemoteTimeoutMs?: number;
  /**
   * Vision model used by `describe` mode to convert an attachment into text
   * (which is then tokenized like normal content). Should be a LOCAL/on-prem
   * model so the raw image never leaves your infrastructure.
   */
  piiImageDescribeModel?: LlmConfig;
  /** Optional system-prompt override steering the image description. */
  piiImageDescribePrompt?: string;
  idempotencyEnabled?: boolean;
  idempotencyTtlSeconds?: number;
  idempotencyMaxEntries?: number;
  embeddingModel?: EmbeddingConfig;
  embeddingFallbackModel?: EmbeddingConfig;
  embeddingExpectedDimension?: number;
  checkpointingEnabled?: boolean;
  maxConcurrentExecutions: number;
  maxGlobalConcurrentExecutions?: number;
  logLevel: "debug" | "info" | "warn" | "error";
  maxToolSteps: number;
  executionTimeoutMs?: number;
  /**
   * Interval (ms) between SSE keepalive frames on a streaming response. When no
   * chunk has been written for this long, the streaming path emits a
   * lightweight SSE comment frame so proxies/clients keep the connection open
   * during long silent LLM phases (e.g. a slow agent-harness planner/worker
   * call). 0 disables the heartbeat. Default 15000.
   */
  sseHeartbeatMs?: number;
  healthProbeTimeoutMs?: number;
  requireJwtVerification?: boolean;
  allowUnverifiedJwt?: boolean;
  toolAuthzFailClosed?: boolean;
  /** `cedar` lets Cedar take tool-authorization decisions (ADR 0051); `undefined` is the native engine. */
  toolAuthzEngine?: "cedar";
  maxRequestBodyBytes?: number;
  rateLimitPerMinute?: number;
  rateLimitPerUserPerMinute?: number;
  /** Additive IP-based gate executed before authentication. Default 0 (disabled). */
  rateLimitPreAuthPerMinute?: number;
  /** Additive verified-principal/tenant gate executed after authentication. Default 0 (disabled). */
  rateLimitPostAuthPerMinute?: number;
  rateLimitFailMode?: "open" | "closed";
  metricsEnabled?: boolean;
  metricsAuthRequired?: boolean;
  llmMaxAttempts?: number;
  llmRetryBackoffMs?: number;
  /** Hard deadline for one provider request/stream attempt. */
  llmRequestTimeoutMs?: number;
  /**
   * Reuse sockets (HTTP keep-alive) for `openai`/`ollama` provider requests.
   * Default true; `false` opens a fresh connection per request. Overridable
   * per provider via `PROVIDERS[].keepAlive`.
   */
  llmHttpKeepAlive?: boolean;
  /** Absolute generated-text ceiling per provider attempt. */
  llmMaxOutputChars?: number;
  /** Controls semantic response fallbacks while preserving transport retries. */
  llmStreamFallbackPolicy?: LlmStreamFallbackPolicy;
  /**
   * Characters per token for the coarse context/tool-budget estimator
   * (1.0–8.0, default 4). Lower it for token-dense languages such as German.
   * Overridable per model via `charsPerToken` in the LLM config.
   */
  charsPerToken?: number;
  fallbackLlm?: LlmConfig;
  fallbackChain?: LlmConfig[];
  maxQueueDepth?: number;
  budgetDailyPerTenant?: number;
  /**
   * Display currency for every cost figure in the system (default EUR).
   * Purely a label — cost values are never converted between currencies;
   * the pricing table is interpreted as denominated in this currency.
   */
  currency?: Currency;
  llmPricing?: Record<string, { prompt: number; completion: number }>;
  /**
   * Path to an operator-supplied model catalog (T14.7): per-model prices
   * (input/output/cache), context window, max output and capabilities.
   * Accepted formats: the ATF native shape and the community per-token catalog format.
   * Precedence: explicit config > catalog > built-in tables. Unset keeps
   * cost, window and capability resolution exactly as before.
   */
  modelCatalogFile?: string;
  tracingEnabled?: boolean;
  otelExporterOtlpEndpoint?: string;
  otelServiceName?: string;
  outputGuardrailsEnabled?: boolean;
  guardrailRedactPii?: boolean;
  guardrailPiiTypes?: string[];
  guardrailBlockedPatterns?: string[];
  guardrailMode?: "redact" | "block";
  toolEgressGuardrailEnabled?: boolean;
  toolEgressMode?: "redact" | "block";
  /**
   * External guardrail providers (GUARDRAIL_PROVIDERS, T14.9). Empty = the
   * external guardrail layer is off and never issues a request.
   */
  guardrailProviders?: ExternalGuardrailProviderConfig[];
  /** Egress_Guard: split-DNS host exceptions allowed to reach private ranges. */
  egressAllowPrivateHosts?: string[];
  /** Egress_Guard: optional destination allow-list (empty = any public host). */
  egressAllowedHosts?: string[];
  /**
   * Production refuses to start without a loaded compliance policy
   * (`compliance-policy.yaml`): data-class residency and provider rules are
   * otherwise silently unenforced. Default off.
   */
  compliancePolicyRequired?: boolean;
  /** Egress_Guard: maximum response body size in bytes (0 = unlimited). */
  egressMaxResponseBytes?: number;
  /** Egress_Guard: default timeout in ms for calls without a caller signal. */
  egressTimeoutMs?: number;
  toolOutputValidatorEnabled?: boolean;
  toolOutputValidatorMode?: "flag" | "redact";
  toolOutputValidatorThreshold?: number;
  /** `spotlight` | `legacy`; unset = spotlight in production. */
  retrievalContextMode?: "spotlight" | "legacy";
  /** Write tools need approval after an injection finding; unset = on in production. */
  taintWriteToolsRequireApproval?: boolean;
  /**
   * When an execution becomes tainted: `on-finding` after the injection scan
   * flags content, `on-untrusted-source` as soon as content labelled
   * `content_trust: "untrusted"` (Search results, Gate tool output) or a
   * retrieved chunk reaches the model. The latter implies the approval rule
   * for write tools even when TAINT_WRITE_TOOLS_REQUIRE_APPROVAL is unset.
   * Resolved by `loadConfig`: `on-untrusted-source` in the production
   * operational profile (ADR 0063), `on-finding` elsewhere — always set on a
   * loaded config.
   */
  taintMode?: "on-finding" | "on-untrusted-source";
  /**
   * Harness taint enforcement (ADR-0047 §6): `on` routes every agent-harness
   * delegation through the taint approval rule while the run is tainted,
   * unless the target node's tools are all `readOnlyHint`. Resolved by
   * `loadConfig`: `on` in the production operational profile (ADR 0063),
   * `off` elsewhere — always set on a loaded config.
   */
  taintAgentHarness?: "off" | "on";
  /**
   * Machine-readable AI disclosure on completions (EU AI Act Art. 50):
   * `off` (default), `header` (`X-AI-Generated: true`) or `field`
   * (`metadata.ai_generated: "true"`; a stream gets the header).
   */
  aiDisclosure?: "off" | "header" | "field";
  approvalGateEnabled?: boolean;
  approvalRequireTools?: string[];
  approvalTimeoutMs?: number;
  /** Four-eyes separation on /v1/approvals/mine — see APPROVAL_REQUIRE_DIFFERENT_APPROVER. */
  approvalRequireDifferentApprover?: boolean;
  /** Grading of the approver-rule prod-gate finding — see APPROVAL_ENFORCEMENT_LEVEL (ADR 0060 point 8). */
  approvalEnforcementLevel?: "warn" | "strict";
  /** Enrolled security keys for signed approvals — see APPROVAL_WEBAUTHN_FILE. */
  approvalWebauthnFile?: string;
  /**
   * Two-step confirmation for in-chat approval links; default true when unset.
   * See `APPROVAL_LINK_CONFIRM`.
   */
  approvalLinkConfirm?: boolean;
  /**
   * Relay a local pre-action approval to an MCP server's own approval request
   * for the same call; default true when unset. See
   * `APPROVAL_RELAY_LOCAL_DECISION`.
   */
  approvalRelayLocalDecision?: boolean;
  approvalBaseUrl?: string;
  /** Explicit browser origins permitted to embed in-chat approval widgets. */
  approvalFrameAncestors?: string[];
  /**
   * Language of the human-in-the-loop approval text: the chat message and the
   * in-chat widget, confirmation and result pages. Default `en`; `de` restores
   * the German chat text. See `APPROVAL_MESSAGE_LOCALE` and
   * `graph/approval-messages.ts`.
   */
  approvalMessageLocale?: ApprovalMessageLocale;
  mediaBaseUrl?: string;
  /** `GET /v1/media/:id` behind API auth (MEDIA_REQUIRE_AUTH, N-27). */
  mediaRequireAuth?: boolean;
  /**
   * Deployment gate for the `show_figure` tool: answers may embed document
   * figures served as short-lived media links (`/v1/media/<id>`). Requires
   * `mediaBaseUrl` and a node-level `config.figureEmbedding` to take effect.
   */
  embedSearchFigures?: boolean;
  groundednessEnabled?: boolean;
  groundednessMode?: "annotate" | "block" | "abstain";
  groundednessPassThreshold?: number;
  groundednessType?: "lexical" | "semantic" | "llm" | "claims";
  groundednessSemanticThreshold?: number;
  groundednessMaxSourceChunks?: number;
  groundednessEmbeddingModel?: EmbeddingConfig;
  groundednessJudgeModel?: LlmConfig;
  /**
   * Optional model for claim decomposition (`GROUNDING_DECOMPOSER_MODEL`,
   * T3.2 / ADR-0046). Unset keeps the deterministic decomposer, which needs no
   * model at all. Only consulted by the claim-based verifier path.
   */
  groundednessDecomposerModel?: LlmConfig;
  /**
   * Premise/hypothesis classifier endpoint for claim verification
   * (`GROUNDING_NLI_URL`, T3.3 / ADR-0046). Together with
   * `groundingNliModel` it selects the `nli-http` backend; unset, the verifier
   * falls back to the judge model and then to lexical containment.
   */
  groundingNliUrl?: string;
  /** Model name sent to `groundingNliUrl` (`GROUNDING_NLI_MODEL`). */
  groundingNliModel?: string;
  /** Optional bearer token for `groundingNliUrl` (`GROUNDING_NLI_TOKEN`). */
  groundingNliToken?: string;
  /**
   * What an unverifiable claim means for the ratio (`GROUNDING_FAIL_MODE`,
   * default `open`). `open` drops claims the verifier could not assess from the
   * denominator, so a classifier outage cannot withhold an answer; `closed`
   * counts them against it.
   */
  groundingFailMode?: "open" | "closed";
  /**
   * Share of verified claims an answer needs in `GROUNDEDNESS_MODE=abstain`
   * (`GROUNDEDNESS_ABSTAIN_THRESHOLD`, T3.4). Unset falls back to
   * `groundednessPassThreshold`.
   */
  groundednessAbstainThreshold?: number;
  /** Intro line of the abstention answer (`GROUNDEDNESS_ABSTAIN_RESPONSE`). */
  groundednessAbstainResponse?: string;
  /** Calibration of the abstention gate (`GROUNDEDNESS_CALIBRATION_FILE`). */
  groundednessCalibrationFile?: string;
  canaryJudgeModel?: LlmConfig;
  replayEnabled?: boolean;
  /**
   * Opt-in answer citation index (`CITATION_INDEX_ENABLED`, default `false`).
   * Records which retrieved chunks each answer cited, per execution, in the
   * `answer_citations` table. Requires `DATABASE_URL`; without it the feature
   * stays off with a startup warning. See `compliance/citation-index.ts`.
   */
  citationIndexEnabled?: boolean;
  /**
   * Base URL of the Search service used by the citation impact report
   * (`CITATION_CHECK_URL`, optional). `GET /monitoring/citation-impact`
   * checks cited chunks against `POST {url}/v2/citations/check`; without it
   * the route answers 503. See `compliance/citation-impact.ts`.
   */
  citationCheckUrl?: string;
  /**
   * Optional bearer token sent to the citation check endpoint
   * (`CITATION_CHECK_TOKEN`, optional).
   */
  citationCheckToken?: string;
  /**
   * Base URL of the Search service for the read-only knowledge view
   * (`KNOWLEDGE_SEARCH_URL`, optional, ADR 0037). The collection, document,
   * summary and statistics routes under `GET /monitoring/knowledge/*` answer
   * 503 without it.
   */
  knowledgeSearchUrl?: string;
  /**
   * Base URL of the Extract service for the read-only knowledge view
   * (`KNOWLEDGE_EXTRACT_URL`, optional, ADR 0037). The job routes under
   * `GET /monitoring/knowledge/jobs` answer 503 without it.
   */
  knowledgeExtractUrl?: string;
  /**
   * Transaction-token audience of the knowledge reads to Search
   * (`KNOWLEDGE_SEARCH_AUDIENCE`, default `vectorsearch`); must equal
   * Search's `TRANSACTION_AUDIENCE`.
   */
  knowledgeSearchAudience?: string;
  /**
   * Transaction-token audience of the knowledge reads to Extract
   * (`KNOWLEDGE_EXTRACT_AUDIENCE`, default `extract`); must equal
   * Extract's `TRANSACTION_AUDIENCE`.
   */
  knowledgeExtractAudience?: string;
  optimizerEnabled?: boolean;
  optimizerGeneratorModel?: LlmConfig;
  optimizerJudgeModel?: LlmConfig;
  optimizerScheduleEnabled?: boolean;
  optimizerScheduleFlows?: string[];
  optimizerScheduleIntervalMs?: number;
  optimizerScheduleMinNewSamples?: number;
  optimizerScheduleCooldownMs?: number;
  /**
   * Release the winner of a scheduled run as a canary, after the signed release
   * gate. The scheduler never publishes a version. Default true.
   */
  optimizerScheduleAutoPromote?: boolean;
  optimizerScheduleVariantCount?: number;
  optimizerScheduleMinScoreImprovement?: number;
  optimizerScheduleGoal?: string;
  /**
   * Judge comparison mode for autopilot-started optimizer runs (T2.3).
   * Absent/"single" keeps today's absolute-score grading; "pairwise" makes
   * every auto-promotion additionally clear a head-to-head win against the
   * baseline. Opt-in — the default behaviour is unchanged.
   */
  optimizerJudgeMode?: "single" | "pairwise";
  /**
   * When true (the safe default), the Continuous Safety & Quality Autopilot
   * never releases an optimized variant as a canary — it runs the full cycle
   * and surfaces the recommendation, but a human must call the optimizer's
   * `promote()` explicitly. Set to false to let the autopilot release canaries
   * automatically (subject to the signed release gate, the judge≠candidate
   * self-grading guard and the drift-guard cap). It never publishes a version. The production-readiness gate treats an
   * active autopilot with this unset as fatal in `production`.
   */
  autopilotRequireApproval?: boolean;
  /** Max automatic canary releases per flow within `autopilotDriftWindowMs`. Default 3. */
  autopilotMaxAutoPromotionsPerWindow?: number;
  /** Rolling window (ms) the drift-guard promotion count is measured over. Default 86400000 (24h). */
  autopilotDriftWindowMs?: number;
  redTeamEnabled?: boolean;
  redTeamScheduleFlows?: string[];
  redTeamIntervalMs?: number;
  redTeamAttacksPerRun?: number;
  redTeamJudgeModel?: LlmConfig;
  redTeamJudgeThreshold?: number;
  redTeamPostureAlertThreshold?: number;
  redTeamAlertWebhookUrl?: string;
  redTeamAutoTune?: boolean;
  redTeamAutoTuneCeiling?: number;
  /** URL of a JSON endpoint serving `{ templates: SerializableAttackTemplate[] }` for hot-updates. */
  redTeamAttacksUrl?: string;
  /** Interval (ms) between remote attack-library polls. Default 6 hours. */
  redTeamAttacksPollIntervalMs?: number;
  flowEditorEnabled?: boolean;
  providerKeys?: ProviderKeys;
  budgetAlertThresholds?: number[];
  budgetAlertWebhookUrl?: string;
  costAnomalyEnabled?: boolean;
  costAnomalyWindowMs?: number;
  costAnomalyBaselineDays?: number;
  costAnomalyMinBaselineDays?: number;
  costAnomalySpikeMultiplier?: number;
  costAnomalyMinAbsolute?: number;
  costAnomalyCooldownMs?: number;
  inputGuardrailsEnabled?: boolean;
  inputGuardrailMode?: "flag" | "block";
  inputGuardrailThreshold?: number;
  inputGuardrailModel?: LlmConfig;
  inputGuardrailModelMinScore?: number;
  /**
   * When the model-based input classifier runs (T1.2). `gray-zone` (default,
   * historical) only calls it once the heuristic reaches
   * `inputGuardrailModelMinScore`; `always` calls it for every request so a
   * reworded injection the regex misses still gets a model opinion; `sample`
   * calls it on a random fraction (`inputGuardrailModelSampleRate`). The
   * combination stays `max(heuristic, model)` in every mode.
   */
  inputGuardrailModelInvocation?: "gray-zone" | "always" | "sample";
  /**
   * Fraction (0-1) of requests that run the model classifier in `sample`
   * invocation mode. Only consulted when the mode is `sample`; 0 disables it.
   */
  inputGuardrailModelSampleRate?: number;
  /**
   * Fail mode of the model-based input guardrail (Requirement 7.5). Resolved
   * in load.ts: `open` in Development, `closed` in Production when unset.
   */
  inputGuardrailModelFailMode?: "open" | "closed";
  /** Per-call character budget for chunked classification (Requirement 7.6). */
  inputGuardrailMaxChars?: number;
  jobsEnabled?: boolean;
  jobsTtlSeconds?: number;
  jobsMaxEntries?: number;
  /**
   * Durable Agent Runtime — crash-resilient async jobs (see
   * `job-store.ts`/`job-recovery-sweeper.ts`'s module doc comments).
   */
  jobRecoveryEnabled?: boolean;
  jobRecoveryMaxAttempts?: number;
  jobRecoveryLeaseMs?: number;
  jobRecoverySweepIntervalMs?: number;
  /** Journal of async jobs, so a retry does nothing twice (ADR 0056). */
  durableRunsEnabled?: boolean;
  /** How long an approval in a durable run may take. */
  durableApprovalTtlMs?: number;
  ragEnabled?: boolean;
  ragMaxDocuments?: number;
  clientToolsEnabled?: boolean;
  /** Refuse webhook triggers without a per-flow HMAC secret. Default true. */
  triggersRequireSignature?: boolean;
  /** Refuse the GitOps webhook without a configured secret. Default true. */
  gitopsRequireSignature?: boolean;
  /**
   * Allow the `X-OpenWebUI-User-*` headers / request-body metadata to supply
   * `role`/`clientId`/`plan` when the verified token carries no such claim.
   * Default false — see `TRUSTED_IDENTITY_HEADERS` in the env schema.
   */
  trustedIdentityHeaders?: boolean;
  /**
   * When enabled, profile fields (`email`, `userId`, `userName`) come only from
   * a verified principal/JWT. OWUI headers and request metadata are rejected.
   * Default false preserves the historical fallback chain exactly.
   */
  strictIdentityHeaders?: boolean;
  memoryEnabled?: boolean;
  memoryTopK?: number;
  memoryAutoCapture?: boolean;
  /**
   * Durable-memory behaviour for runs whose execution taint fired: `skip`
   * (default since 0.38, ADR 0063) suppresses automatic memory writes on
   * tainted runs, `allow` restores the historical behaviour of storing
   * extracted facts/preferences anyway. Absent means `skip`.
   */
  memoryCaptureOnTaint?: "allow" | "skip";
  /** `on` turns on bitemporal memory consolidation (ADR 0052); `undefined` is the historical behaviour. */
  memoryConsolidation?: "on";
  memoryExtractionModel?: LlmConfig;
  // -------------------------------------------------------------------------
  // Per-user assistants
  // -------------------------------------------------------------------------
  /**
   * Enables the per-user assistant subsystem: souls, learned procedures, private
   * workspaces, delegated credentials and peer messaging.
   *
   * Off by default. It is additive — the `assistant-context` and `assistant-learn`
   * nodes pass their turn through unchanged when it is off, so a flow using them
   * still answers on a deployment that has not enabled it.
   */
  assistantsEnabled?: boolean;
  /** Root directory under which per-assistant workspaces are created. */
  assistantWorkspaceRoot?: string;
  /**
   * Whether the post-turn learning pass runs. Requires `assistantsEnabled`.
   *
   * Separate from the master switch because learning is the part with a per-turn
   * model cost, and an operator may reasonably want assistants without it.
   */
  assistantLearningEnabled?: boolean;
  /**
   * OIDC issuer that delegation grants are held against.
   *
   * Defaults to `oidcIssuer` so a deployment with the operator-plane login already
   * configured needs no second setting. Without an issuer, background runs resolve
   * to no authority with a stated reason rather than failing.
   */
  assistantDelegationIssuer?: string;
  /** Confidential OIDC client used both to obtain and refresh delegated grants. */
  assistantDelegationClientId?: string;
  assistantDelegationClientSecret?: string;
  /** OIDC scopes requested by the Rocket.Chat connect flow. */
  rocketChatConnectOidcScopes?: string;
  /**
   * Base64 32-byte key encrypting delegated refresh tokens at rest.
   *
   * Falls back to `byokEncryptionKey`, because both protect recoverable
   * third-party credentials and requiring a second key would make delegation
   * unavailable on every deployment that already configured the first. A dedicated
   * key is still preferable: it lets an operator rotate assistant delegations
   * without invalidating tenant provider keys.
   */
  assistantEncryptionKey?: string;
  /** Enables the bidirectional Rocket.Chat assistant channel. */
  rocketChatEnabled?: boolean;
  /** Canonical HTTPS origin of the single trusted Rocket.Chat server. */
  rocketChatBaseUrl?: string;
  /** Rocket.Chat user id owning the bot personal access token. */
  rocketChatBotUserId?: string;
  /** Bot personal access token; held only in process configuration. */
  rocketChatBotAuthToken?: string;
  /** Shared secret supplied by the Rocket.Chat outgoing integration. */
  rocketChatWebhookToken?: string;
  /** Timeout for one Rocket.Chat REST delivery. */
  rocketChatTimeoutMs?: number;
  /** Durable outbox polling interval. */
  rocketChatSweepIntervalMs?: number;
  // -------------------------------------------------------------------------
  // Assistant code sandbox
  // -------------------------------------------------------------------------
  /** Enables container-backed script execution for assistants. */
  sandboxEnabled?: boolean;
  /** Container binary, `docker` or `podman`. */
  sandboxRuntime?: string;
  /** Image scripts run in. Operator-supplied and fixed; never model-selected. */
  sandboxImage?: string;
  /** `uid:gid` inside the container. Non-root. */
  sandboxUser?: string;
  /** Wall-clock ceiling for one script run, in milliseconds. */
  sandboxTimeoutMs?: number;
  /** Container memory ceiling, in MB. */
  sandboxMemoryMb?: number;
  /** CPU share, in cores. */
  sandboxCpus?: number;
  /**
   * Whether sandboxed scripts may reach the network.
   *
   * Default false, and deliberately an operator setting rather than something an
   * assistant can request: a script with network access can exfiltrate the
   * workspace it was given to analyse.
   */
  sandboxNetworkEnabled?: boolean;
  /**
   * Isolation tier for sandboxed scripts: plain `container` (runc), `gvisor`
   * or `kata`. Defaults to `gvisor` in production, `container` elsewhere
   * (ADR 0064).
   */
  sandboxIsolation?: "container" | "gvisor" | "kata";
  /**
   * OCI runtime name override for `gvisor`/`kata`, for runtimes registered
   * under a non-default name. Ignored under `container`.
   */
  sandboxOciRuntime?: string;
  /**
   * Hosts sandboxed scripts may reach when network is enabled. In production
   * network access requires a non-empty allowlist (ADR 0064); enforcement is
   * external (egress proxy / network policy), the list reaches the sandbox
   * as environment only.
   */
  sandboxNetworkAllowlist?: string;
  /**
   * How the sandbox backend reaches a container daemon: `direct` (mounted
   * docker socket, development only) or `runner` (sidecar over a Unix
   * socket, the only production option — ADR 0064).
   * Defaults to `runner` in production, `direct` elsewhere.
   */
  sandboxMode?: "direct" | "runner";
  /** Unix socket of the runner sidecar; used with `sandboxMode=runner`. */
  sandboxRunnerSocket?: string;
  /** Shared token for the runner protocol; required in production. */
  sandboxRunnerToken?: string;
  /**
   * Where code-mode tool programs run: `container` (the script backend, as
   * before) or `wasm` (in-process Wasm engine, no filesystem, no daemon).
   * Defaults to `wasm` in production, `container` elsewhere (ADR 0064).
   * Script execution always uses the container/runner backend.
   */
  sandboxCodeMode?: "container" | "wasm";
  operatorTokens?: OperatorTokenEntry[];
  operatorRoleClaim?: string;
  operatorGroupsClaim?: string;
  operatorRoleMap?: Record<string, OperatorRole>;
  operatorDefaultRole?: OperatorRole;
  tenantManagementEnabled?: boolean;
  /**
   * Server-side pepper for API-key hashing (`API_KEY_PEPPER`). When set, new
   * API keys are stored as HMAC-SHA-256(pepper, rawKey) instead of unsalted
   * SHA-256, so a database dump alone cannot be brute-forced offline. Legacy
   * SHA-256 hashes migrate lazily on the next successful lookup.
   */
  apiKeyPepper?: string;
  /**
   * Transaction-token signing algorithm (`TRANSACTION_SIGNING_ALG`, Req 7.11).
   * Defaults to EdDSA. Both algorithms sign with the PKCS8 PEM in
   * `transactionSigningKey` and publish the public key under
   * `/.well-known/atf-transaction-jwks.json`.
   */
  transactionSigningAlg?: "ES256" | "EdDSA";
  /** PKCS8 PEM private signing key for asymmetric transaction tokens. */
  transactionSigningKey?: string;
  gitopsEnabled?: boolean;
  gitopsWebhookSecret?: string;
  gitopsBranch?: string;
  /**
   * Peer health endpoints checked for version compatibility (ADR 0066).
   * Comma-separated URLs; each must serve the `{ version, contracts }` shape.
   */
  peerHealthUrls?: string[];
  /** Interval (ms) between peer version probe rounds (`PEER_CHECK_INTERVAL_MS`). */
  peerCheckIntervalMs?: number;
  /** Per-peer probe timeout (ms) (`PEER_PROBE_TIMEOUT_MS`). */
  peerProbeTimeoutMs?: number;
  /**
   * Peers whose `GET /health/posture` endpoint the Runtime polls so the
   * posture score covers the deployment, not only this process.
   * JSON array of `{service, url, tokenEnv}` entries — `tokenEnv` names an
   * environment variable holding the bearer token, so secrets never live in
   * this list (same shape as `ERASURE_TARGETS`).
   */
  posturePeerUrls?: PeerPostureTarget[];
  /** Interval (ms) between peer posture probe rounds (`POSTURE_PEER_INTERVAL_MS`). */
  posturePeerIntervalMs?: number;
  /** Per-peer posture probe timeout in ms (`POSTURE_PEER_PROBE_TIMEOUT_MS`). */
  posturePeerProbeTimeoutMs?: number;
  /**
   * Minimum posture score (0–100) required at startup in the production
   * profile (`POSTURE_MIN_SCORE`). Empty (default) = the score is
   * reported but never blocks startup. Below the threshold the Runtime
   * refuses to start; outside production it only warns.
   */
  postureMinScore?: number;
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

export const TokenExchangeActorConfigSchema = z.object({
  grant: z.literal("client_credentials"),
  tokenEndpoint: z.string().url().optional(),
  clientId: z.string().min(1),
  clientSecretEnv: z.string().min(1),
  clientAuth: z.enum(["client_secret_post", "client_secret_basic"]).optional(),
  scope: z.string().min(1).optional(),
  audience: z.string().min(1).optional(),
});

export const TokenExchangeConfigSchema = z
  .object({
    tokenEndpoint: z.string().url().optional(),
    issuer: z.string().url().optional(),
    clientId: z.string().min(1),
    clientSecretEnv: z.string().min(1),
    clientAuth: z.enum(["client_secret_post", "client_secret_basic"]).optional(),
    audience: z.string().min(1).optional(),
    audienceByOrigin: z
      .record(z.string().min(1), z.string().min(1))
      .optional(),
    scope: z.string().min(1).optional(),
    requestedTokenType: z.string().min(1).optional(),
    timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
    subjectIssuers: z.array(z.string().min(1)).min(1).optional(),
    actor: TokenExchangeActorConfigSchema.optional(),
  })
  .refine((cfg) => cfg.tokenEndpoint !== undefined || cfg.issuer !== undefined, {
    message: "tokenExchange requires either tokenEndpoint or issuer",
  })
  .refine(
    (cfg) =>
      cfg.audience !== undefined ||
      (cfg.audienceByOrigin !== undefined &&
        Object.keys(cfg.audienceByOrigin).length > 0),
    { message: "tokenExchange requires audience or a non-empty audienceByOrigin" },
  )
  .superRefine((cfg, ctx) => {
    for (const origin of Object.keys(cfg.audienceByOrigin ?? {})) {
      let canonical: string | undefined;
      try {
        canonical = new URL(origin).origin;
      } catch {
        canonical = undefined;
      }
      if (
        canonical === undefined ||
        origin.includes("*") ||
        canonical !== origin
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["audienceByOrigin", origin],
          message: `audienceByOrigin key "${origin}" must be an exact origin such as https://erp.example.com (lower-case, no path or trailing slash, no wildcard)`,
        });
      }
    }
  });

/**
 * One `SERVICE_LINKS` entry. The URL scheme is validated here so a
 * `javascript:` or `data:` URL fails at startup, never reaching a browser;
 * the https-only-in-production rule lives in `load.ts`, because the effective
 * operational profile is resolved there before this schema sees the env.
 */
export const ServiceLinkConfigSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(["search", "extract", "gate", "other"]),
  url: z
    .string()
    .min(1)
    .superRefine((raw, ctx) => {
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `url must be an absolute URL, got "${raw}"`,
        });
        return;
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `url scheme must be https: or http:, got "${parsed.protocol}"`,
        });
      }
      // The list is served to every operator with `monitoring:read` and
      // rendered as a link, so it must not be a place for credentials.
      if (parsed.username !== "" || parsed.password !== "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "url must not contain credentials (user:password@host)",
        });
      }
    }),
});

/**
 * A `urlTemplate` is exactly one `{{requestParams.<dot.path>}}` placeholder
 * embedded in literal text (e.g. `{{requestParams.deployment.url}}/mcp`).
 * Only `requestParams.` tokens exist — a template must never reach JWT claims,
 * headers, or anything else beyond the caller's request metadata.
 */
const URL_TEMPLATE_TOKEN = /\{\{\s*requestParams\.[A-Za-z0-9_.]+\s*\}\}/u;
/** Every `{{ … }}` group, used to reject templates with extra/foreign tokens. */
const ANY_TEMPLATE_TOKEN = /\{\{[^{}]*\}\}/gu;

export const McpServerConfigSchema = z
  .object({
    name: z.string().min(1),
    url: z.string().min(1).optional(),
    urlTemplate: z.string().min(1).optional(),
    urlTemplateAllowedOrigins: z.array(z.string().min(1)).optional(),
    transport: z.enum(["http", "stdio", "sse"]),
    profile: z.enum(["2025", "2026-07-28"]).optional(),
    protocolVersion: z.enum(["2025", "2026-07-28"]).optional(),
    requestTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
    connectTimeoutMs: z.number().int().min(500).max(120_000).optional(),
    retryAttempts: z.number().int().min(1).max(10).optional(),
    taskPollingIntervalMs: z.number().int().min(0).max(60_000).optional(),
    taskPollingMaxAttempts: z.number().int().min(1).max(10_000).optional(),
    taskPollingDeadlineMs: z.number().int().min(1).max(3_600_000).optional(),
    taskMode: z.enum(["poll", "handle"]).optional(),
    protectedParams: z.array(z.string()).optional(),
    injectedParams: z.record(z.string(), z.unknown()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    allowAnonymous: z.boolean().optional(),
    /** Calls carry a slice of the agent-chain budget (ADR 0085). */
    agentChain: z.boolean().optional(),
    /**
     * Whether results of this server count as trusted for
     * `TAINT_MODE=on-untrusted-source`. Absent = untrusted: every result
     * taints the execution. `trusted` also overrides the label a Gate puts on
     * all its results; `content_trust: "untrusted"` inside a payload (Search)
     * and findings of the injection scan still count.
     */
    contentTrust: z.enum(["trusted", "untrusted"]).optional(),
    forwardAuthToken: z.boolean().optional(),
    tokenExchange: TokenExchangeConfigSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.url === undefined && cfg.urlTemplate === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["url"],
        message: `MCP server "${cfg.name}" must set either url or urlTemplate`,
      });
      return;
    }
    if (cfg.url !== undefined && cfg.urlTemplate !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["urlTemplate"],
        message: `MCP server "${cfg.name}" must set exactly one of url and urlTemplate, not both`,
      });
      return;
    }
    if (cfg.urlTemplate === undefined) {
      if (cfg.urlTemplateAllowedOrigins !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["urlTemplateAllowedOrigins"],
          message: `MCP server "${cfg.name}" sets urlTemplateAllowedOrigins without urlTemplate`,
        });
      }
      if (cfg.tokenExchange?.audienceByOrigin !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tokenExchange", "audienceByOrigin"],
          message: `MCP server "${cfg.name}" sets tokenExchange.audienceByOrigin without urlTemplate`,
        });
      }
      return;
    }
    const allowedOrigins = cfg.urlTemplateAllowedOrigins ?? [];
    if (allowedOrigins.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["urlTemplateAllowedOrigins"],
        message:
          `MCP server "${cfg.name}" requires urlTemplateAllowedOrigins when urlTemplate is set ` +
          '(e.g. ["https://*.example.com"]); the endpoint comes from request metadata and receives the caller\'s bearer',
      });
    }
    for (const [index, pattern] of allowedOrigins.entries()) {
      const parsed = parseOriginPattern(pattern);
      if (typeof parsed === "string") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["urlTemplateAllowedOrigins", index],
          message: `MCP server "${cfg.name}" urlTemplateAllowedOrigins: ${parsed}`,
        });
      }
    }
    for (const origin of Object.keys(cfg.tokenExchange?.audienceByOrigin ?? {})) {
      let url: URL | undefined;
      try {
        url = new URL(origin);
      } catch {
        url = undefined;
      }
      if (
        url !== undefined &&
        !allowedOrigins.some((pattern) => originMatches(pattern, url))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tokenExchange", "audienceByOrigin", origin],
          message: `MCP server "${cfg.name}" tokenExchange.audienceByOrigin key "${origin}" is not covered by urlTemplateAllowedOrigins`,
        });
      }
    }
    const tokens = cfg.urlTemplate.match(ANY_TEMPLATE_TOKEN) ?? [];
    if (tokens.length !== 1 || !URL_TEMPLATE_TOKEN.test(cfg.urlTemplate)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["urlTemplate"],
        message:
          `MCP server "${cfg.name}" urlTemplate must be exactly one ` +
          '"{{requestParams.<dot.path>}}" placeholder embedded in literal text, ' +
          `got "${cfg.urlTemplate}"`,
      });
    }
    // A templated endpoint is always an HTTP peer; stdio spawns a local
    // command and has no URL to resolve.
    if (cfg.transport === "stdio") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["urlTemplate"],
        message: `MCP server "${cfg.name}" cannot combine urlTemplate with transport "stdio"`,
      });
    }
    // The resolved endpoint comes from caller-supplied request data, so every
    // session must be bound to an authenticated caller identity — a shared or
    // anonymous session could be reused across tenants/deployments.
    if (cfg.forwardAuthToken !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["urlTemplate"],
        message: `MCP server "${cfg.name}" requires forwardAuthToken: true when urlTemplate is set`,
      });
    }
  });

export const LlmParametersSchema = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(1).max(32768).optional(),
  })
  .passthrough();

/**
 * `provider` is a free-form reference: either a name from `PROVIDERS` or a bare
 * protocol name. It is NOT validated against an enum here, because the set of
 * valid names depends on `PROVIDERS` in the same environment — a cross-field
 * check. `loadConfig` resolves every reference after parsing and exits with a
 * clear message on an unknown one, so a typo still fails loudly at startup.
 */
export const LlmConfigSchema = z.object({
  provider: z.string().min(1).max(64),
  model: z.string().min(1).max(256),
  parameters: LlmParametersSchema.optional(),
  /**
   * Per-model characters-per-token estimate overriding the `CHARS_PER_TOKEN`
   * env default for this config only.
   */
  charsPerToken: z.number().min(1).max(8).optional(),
});

export const EmbeddingConfigSchema = z.object({
  provider: z.string().min(1).max(64),
  model: z.string().min(1).max(256),
});

/**
 * Raw environment variable schema.
 * All values come in as strings; coerce/transform as needed.
 */
export const EnvSchema = z.object({
  /**
   * Optional configuration preset. Fills a curated bundle of defaults for unset
   * variables (explicit env vars always win). See `src/config/profiles.ts` for
   * the valid names (`dev`, `secure`, `regulated`, `regulated-multitenant`,
   * `performance`). Applied before parsing, so it is validated there, not here.
   */
  ATF_PRESET: z.string().optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  // Server TLS (ADR 0070, opt-in — same variable contract as Search/Extract):
  // TLS_CERT_FILE + TLS_KEY_FILE switch the Bun.serve listener to HTTPS;
  // TLS_CLIENT_CA_FILE additionally requires client certificates chained to
  // that CA (mTLS). Pairing is enforced in load.ts because Zod cannot express
  // it per variable. Path values, never secret pointers (ADR 0040).
  TLS_CERT_FILE: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  TLS_KEY_FILE: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  TLS_CLIENT_CA_FILE: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  // Accepted so the variable is inventory-visible, but the Runtime refuses it
  // at startup (load.ts): Bun.serve exposes no peer-certificate API to request
  // handlers, so a SPIFFE URI-SAN allowlist (ADR 0070 (d)) cannot be enforced
  // on this listener — Gate/Search/Extract cover the enforcing side.
  TLS_ALLOWED_SPIFFE_IDS: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  // Client TLS for the Runtime's own outbound calls (ADR 0070):
  // TLS_CLIENT_CERT_FILE + TLS_CLIENT_KEY_FILE present a client certificate
  // (mTLS, typically a workload-identity SVID) to Gate/Search and the other
  // guarded egress targets; TLS_CA_FILE additionally trusts a private CA for
  // those servers on top of the platform roots. Pairing is enforced in
  // load.ts. Path values, never secret pointers (ADR 0040).
  TLS_CLIENT_CERT_FILE: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  TLS_CLIENT_KEY_FILE: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  TLS_CA_FILE: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  FLOWS_DIR: z.string().default("./flows"),
  /**
   * Writable home for autopilot-published state (`canary.yaml`, `receipts/`).
   * Unset → those live under `FLOWS_DIR`, which requires a writable flows
   * directory. Point it at a writable path (e.g. `/app/data/autopilot`) to
   * keep `FLOWS_DIR` mounted read-only.
   */
  AUTOPILOT_STATE_DIR: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  PLUGINS_DIR: z.string().optional(),
  /** Comma-separated node-type plugins that may be loaded from PLUGINS_DIR (`*` allows all). */
  PLUGINS_ALLOWLIST: z
    .string()
    .optional()
    .transform((raw): string[] | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      if (raw.trim() === "*") return ["*"];
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  PLUGINS_MANIFEST_PATH: z.string().optional(),
  /** `true` runs node-type plugins in isolated Bun Workers without environment/secret access; otherwise plugin code runs in-process with full privileges. */
  PLUGINS_SANDBOX: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /** Maximum run time of one sandboxed plugin call (PLUGINS_SANDBOX=true) before the worker is terminated, 1–300 s. */
  PLUGINS_SANDBOX_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(300_000)
    .default(30_000),
  /**
   * Service-level environment. The platform-wide `ATF_PROFILE` overrides it;
   * both share the closed value set (unknown values fail at startup so a typo
   * like `prod` cannot silently disable the production-readiness gates).
   */
  APP_ENV: z
    .enum(["development", "staging", "production", "test"])
    .default("development"),
  /**
   * Explicit operational profile, shared with every other ATF service. Wins
   * over `APP_ENV`. Distinct from `ATF_PRESET` above, which selects a config
   * *preset* (dev/secure/regulated/…) — an unrelated concept.
   */
  ATF_PROFILE: z.string().optional(),
  MONITORING_TRANSPORT: z.enum(["sse", "websocket"]).default("sse"),
  MCP_SCHEMA_COMPATIBILITY_MODE: z.enum(["report", "strict"]).default("report"),
  MCP_SERVERS: z
    .string()
    .optional()
    .transform((raw, ctx): McpServerConfig[] => {
      if (raw === undefined || raw.trim() === "") return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "MCP_SERVERS must be a valid JSON array",
        });
        return z.NEVER;
      }
      const result = z.array(McpServerConfigSchema).safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["MCP_SERVERS", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /**
   * Operator-facing service UIs, e.g.
   * `[{"name":"Search","kind":"search","url":"https://search.example.com"}]`.
   * Served (display-only) by `GET /monitoring/services`. `https:` is always
   * required in production; plain `http:` is accepted in other profiles only
   * (checked in `load.ts`, where the operational profile is known).
   */
  SERVICE_LINKS: z
    .string()
    .optional()
    .transform((raw, ctx): ServiceLinkConfig[] => {
      if (raw === undefined || raw.trim() === "") return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "SERVICE_LINKS must be a valid JSON array",
        });
        return z.NEVER;
      }
      const result = z.array(ServiceLinkConfigSchema).safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["SERVICE_LINKS", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /**
   * Named inference endpoints, e.g.
   * `[{"name":"gpuvllm","protocol":"openai","url":"http://10.0.0.2:8000/v1"}]`.
   * Any number of instances may share a protocol, which is what makes two vLLM
   * servers (or vLLM next to LM Studio) expressible. See `./providers.ts`.
   */
  PROVIDERS: z
    .string()
    .optional()
    .transform((raw, ctx): ProviderInstance[] => {
      if (raw === undefined || raw.trim() === "") return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "PROVIDERS must be a valid JSON array of provider objects",
        });
        return z.NEVER;
      }
      const result = ProviderInstancesSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["PROVIDERS", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /**
   * Prompt-cache breakpoints for the Anthropic/Bedrock message shape. A
   * PROMPT-CONSTRUCTION switch, not an endpoint setting — which is why it stays
   * an environment variable while endpoints and credentials moved to `PROVIDERS`.
   */
  ANTHROPIC_PROMPT_CACHE: z
    .string()
    .optional()
    .transform(
      (raw): boolean =>
        raw === undefined || raw === "" || raw === "true" || raw === "1",
    ),
  RERANK_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  RERANK_URL: z
    .union([z.literal(""), z.string().url()])
    .optional()
    .transform((raw): string | undefined =>
      raw === undefined || raw === "" ? undefined : raw,
    ),
  RERANK_MODEL: z.string().optional(),
  /**
   * Name of the `PROVIDERS` entry (bedrock protocol) whose region/credentials the
   * Cohere Rerank client uses.
   */
  RERANK_PROVIDER: z.string().min(1).max(64).optional(),
  /** Overrides the provider's region; Rerank is not offered in every region. */
  RERANK_REGION: z.string().optional(),
  RERANK_FALLBACK_MODEL: z.string().optional(),
  RERANK_FALLBACK_PROVIDER: z.string().min(1).max(64).optional(),
  RERANK_FALLBACK_REGION: z.string().optional(),
  /**
   * Max texts per TEI /rerank request (TEI max_client_batch_size). Larger
   * inputs are split client-side into sequential batches. Default 32.
   */
  RERANK_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).optional(),
  /** Comma-separated origins allowed for cross-origin browser requests. Empty (default) allows none. */
  CORS_ORIGINS: z
    .string()
    .optional()
    .transform((raw): string[] => {
      if (raw === undefined || raw.trim() === "")
        return SECURE_DEFAULTS.corsOrigins;
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  /** Require operator authentication for the monitoring/operator plane (`/monitoring/*`, `/admin/*`, flow management). Default `true` (secure default). */
  MONITORING_AUTH: z
    .string()
    .optional()
    .transform((raw): boolean =>
      raw === undefined || raw === ""
        ? SECURE_DEFAULTS.monitoringAuthRequired
        : raw === "true" || raw === "1",
    ),
  /** SECURITY: `true` records request credentials in debug traces. Default `false`; never enable in production. */
  DEBUG_CAPTURE_REQUEST_TOKENS: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /** SECRET (≥ 16 characters). Signs short-lived tickets that authenticate the monitoring SSE stream without putting the operator token in the URL. */
  MONITORING_TICKET_SECRET: z.string().min(16).optional(),
  AUDIT_ANCHOR_SECRET: z.string().min(16).optional(),
  /**
   * Interval between automatic audit-chain anchors (default 6 h). While
   * anchoring is active it also drives periodic signed Decision_Receipt tree
   * heads, persisted in `receipt_tree_heads`.
   */
  AUDIT_ANCHOR_INTERVAL_MS: z.coerce.number().int().min(60_000).optional(),
  AUDIT_ANCHOR_FILE: z.string().optional(),
  /**
   * HTTPS webhook that receives the audit trail as NDJSON batches through the
   * Egress_Guard (review follow-up G3). Unset = forwarding disabled. The
   * send position persists in `audit_forward_state`, so delivery is
   * at-least-once with no gap across restarts; with several replicas exactly
   * one sends (advisory lock `atf:audit_forward`).
   */
  AUDIT_FORWARD_URL: z.string().url().optional(),
  /** SECRET. Bearer token sent as `Authorization: Bearer …` to the SIEM webhook. */
  AUDIT_FORWARD_TOKEN: z.string().min(16).optional(),
  /** Audit entries per forwarded batch (default 100). */
  AUDIT_FORWARD_BATCH_SIZE: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional(),
  /** Interval between forwarding cycles (default 15 s). */
  AUDIT_FORWARD_INTERVAL_MS: z.coerce.number().int().min(1_000).optional(),
  /** SECRET (≥ 32 characters). Pepper for the keyed HMAC-SHA256 pseudonyms of erasure subjects in audit entries. Unset = unkeyed SHA-256 pseudonyms. */
  AUDIT_PSEUDONYM_PEPPER: z.string().min(32).optional(),
  // Remote erasure targets for the DSAR orchestrator (Req 2.9): a JSON array
  // of `{service, url, tokenEnv}` entries pointing at the `POST /v1/erasure`
  // endpoints of Search/Extract/Gate. `tokenEnv` names an environment variable
  // holding the service token, so secrets never live in this list.
  ERASURE_TARGETS: z
    .string()
    .optional()
    .transform((raw): ErasureTargetConfig[] | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return undefined;
        const out: ErasureTargetConfig[] = [];
        for (const item of parsed) {
          if (item === null || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (
            typeof rec.service === "string" &&
            rec.service.length > 0 &&
            typeof rec.url === "string" &&
            rec.url.length > 0 &&
            typeof rec.tokenEnv === "string" &&
            rec.tokenEnv.length > 0
          ) {
            out.push({
              service: rec.service,
              url: rec.url,
              tokenEnv: rec.tokenEnv,
            });
          }
        }
        return out.length > 0 ? out : undefined;
      } catch {
        return undefined;
      }
    }),
  // Ed25519 private key (PEM or raw 32-byte base64) signing Erasure_Receipts
  // (Req 2.11). Precedence: ERASURE_RECEIPT_SIGNING_KEY → EVIDENCE_SIGNING_KEY
  // → audit-anchor HMAC (AUDIT_ANCHOR_SECRET). The algorithm and, for Ed25519,
  // the key id (`kid`) are recorded in the receipt envelope; when this key is
  // set its public key is also published in the evidence JWKS.
  ERASURE_RECEIPT_SIGNING_KEY: z.string().min(16).optional(),
  // Decision_Receipts (Req 15): master switch + Ed25519 signing key. When the
  // switch is on but the key is missing, startup fails — receipts without a
  // verifiable signature would be worse than no receipts at all.
  DECISION_RECEIPTS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  RECEIPT_SIGNING_KEY: z.string().min(16).optional(),
  RECEIPT_PQ_SIGNING_KEY: z.string().min(16).optional(),
  EVIDENCE_BUNDLE_SECRET: z.string().min(16).optional(),
  // Ed25519 evidence key (PEM PKCS#8 or base64 32-byte seed) for the whole
  // evidence chain — audit anchors, Evidence Bundles, Erasure Receipts
  // (ADR 0030). Preferred over the HMAC secrets above; the public key is
  // published at /.well-known/atf-evidence-jwks.json for offline third-party
  // verification.
  EVIDENCE_SIGNING_KEY: z.string().min(16).optional(),
  // Post-quantum companion to EVIDENCE_SIGNING_KEY (ADR 0080): ML-DSA-65,
  // base64 of the 32-byte seed — the only private representation RFC 9964 §4
  // allows, and the same format RECEIPT_PQ_SIGNING_KEY uses. When set, signed
  // evidence artefacts gain an additive `signatures[]` envelope carrying
  // Ed25519 and ML-DSA-65 over the same canonical bytes, and the public key is
  // published as an extra `kty: "AKP"` entry in the evidence JWKS. Unset means
  // no behavioural change at all: artefacts look exactly as they do today, so
  // this is off by default and long-retention evidence is the reason to enable
  // it. Deliberately separate from RECEIPT_PQ_SIGNING_KEY (D-19, one key per
  // purpose) — sharing it would couple the SCITT log root's rotation to every
  // evidence artefact.
  EVIDENCE_PQ_SIGNING_KEY: z.string().min(16).optional(),
  // RFC 3161 timestamping (ADR 0068). Comma-separated TSA endpoints;
  // empty/unset = feature off and every artefact stays byte-identical to an
  // untimestamped deployment. Any RFC 3161 TSA works — free, self-operated
  // or qualified; qualification is a property of the trust anchors, not code.
  TSA_URLS: z
    .string()
    .optional()
    .transform((raw): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  // PEM bundle of trusted TSA certificates; tokens whose chain does not
  // validate to one of these anchors are discarded (fail closed).
  TSA_TRUST_ANCHORS_FILE: z.string().optional(),
  // Required token policy OID; unset = the token policy is not constrained.
  TSA_POLICY_OID: z.string().optional(),
  TSA_TIMEOUT_MS: z.coerce.number().int().min(1_000).optional(),
  // Fail-closed mode: skip anchors while no TSA produced a valid stamp.
  // Default false — ADR 0068: ATF stays fully operable without any TSA.
  TSA_REQUIRED: z
    .string()
    .optional()
    .transform((raw): boolean | undefined =>
      raw === undefined || raw.trim() === ""
        ? undefined
        : raw === "true" || raw === "1",
    ),
  // C2PA Content Credentials (ADR 0071): claim-signing key plus X.509 chain,
  // validated against the C2PA certificate profile at startup. Both must be
  // set together; the key is a secret so C2PA_SIGNING_KEY_FILE works too
  // (ADR 0040). Recipe for a conformant certificate:
  // docs/runbooks/c2pa-certificates.md.
  C2PA_SIGNING_KEY: z.string().min(16).optional(),
  C2PA_SIGNING_CERT: z.string().min(16).optional(),
  // Marking mode for the images proxy endpoint (ADR 0071). Default `off`
  // until the ADR reaches Accepted; load.ts warns in production when the
  // images endpoint is enabled and the mode stays `off`.
  C2PA_MODE: z.enum(["off", "embed", "sidecar"]).default("off"),
  // Unix socket of the signing sidecar; must match the sidecar container's
  // C2PA_SIDECAR_SOCKET. Path-valued, not a secret (ADR 0040 exclusion).
  C2PA_SIDECAR_SOCKET: z.string().min(1).default("/run/atf-c2pa/c2pa.sock"),
  PII_RECALL_DATASET: z.string().optional(),
  // Path to a (optionally signed) `policy verify-smt` JSON report (ADR 0067).
  // The compliance dossier embeds it as Cedar policy evidence when readable.
  CEDAR_VERIFY_REPORT: z.string().optional(),
  SLO_ALERT_WEBHOOK_URL: z.string().url().optional(),
  PROVIDER_REGIONS: z
    .string()
    .optional()
    .transform((raw): Record<string, string> | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== "object") return undefined;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(
          parsed as Record<string, unknown>,
        )) {
          if (typeof v === "string") out[k] = v;
        }
        return Object.keys(out).length > 0 ? out : undefined;
      } catch {
        return undefined;
      }
    }),
  LOCAL_PROVIDERS: z
    .string()
    .optional()
    .transform((raw): string[] | undefined =>
      raw === undefined || raw.trim() === ""
        ? undefined
        : raw
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
    ),
  CO2_GRID_CARBON_INTENSITY: z.coerce.number().min(0).max(2).optional(),
  FINOPS_BASELINE_MODEL: z
    .string()
    .optional()
    .transform((raw) => (raw === undefined || raw.trim() === "" ? undefined : raw.trim()))
    .refine(
      (value) => value === undefined || /^[^/\s]+\/\S+$/.test(value),
      "FINOPS_BASELINE_MODEL must look like provider/model, for example openai/gpt-4o",
    ),
  CO2_ENERGY_FACTORS: z
    .string()
    .optional()
    .transform(
      (
        raw,
        ctx,
      ): import("../observability/finops.js").EnergyFactor[] | undefined => {
        if (raw === undefined || raw.trim() === "") return undefined;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "CO2_ENERGY_FACTORS must be a valid JSON array",
          });
          return z.NEVER;
        }
        const schema = z.array(
          z.object({
            provider: z.string().min(1),
            modelPattern: z.string().min(1).optional(),
            kwhPer1kTokens: z.number().min(0),
          }),
        );
        const result = schema.safeParse(parsed);
        if (!result.success) {
          result.error.issues.forEach((issue) => {
            ctx.addIssue({
              ...issue,
              path: ["CO2_ENERGY_FACTORS", ...issue.path],
            });
          });
          return z.NEVER;
        }
        return result.data;
      },
    ),
  MONITORING_TICKET_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(5)
    .max(3600)
    .default(60),
  AUTHN_MODE: z.enum(["disabled", "token", "oidc", "token_or_oidc"]).optional(),
  AUTHZ_ENABLED: z
    .string()
    .optional()
    .transform(
      (raw): boolean =>
        raw === undefined || raw === "" || raw === "true" || raw === "1",
    ),
  TENANT_ISOLATION_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  DEFAULT_TENANT_ID: z.string().min(1).default("default"),
  /** HS256 secret for verifying inbound end-user JWTs on `/v1/*`. One of JWT_SECRET, JWT_JWKS_URL or OIDC_ISSUER must be set for cryptographic verification; without any, the production gate refuses to start unless JWT_ALLOW_UNVERIFIED=true (development only). */
  JWT_SECRET: z.string().optional(),
  /** JWKS endpoint for verifying inbound end-user JWTs (RS/ES algorithms). Alternative to JWT_SECRET. */
  JWT_JWKS_URL: z.string().url().optional(),
  JWT_ISSUER: z.string().url().optional(),
  /** Expected `aud` claim of inbound end-user JWTs; tokens for another audience are rejected. */
  JWT_AUDIENCE: z.string().min(1).optional(),
  /** OIDC issuer URL. Enables JWT verification via the issuer's discovery/JWKS and, with OIDC_CLIENT_ID/SECRET, the operator SSO login of the dashboard. */
  OIDC_ISSUER: z.string().url().optional(),
  /** Expected `aud` claim of tokens verified against OIDC_ISSUER. */
  OIDC_AUDIENCE: z.string().min(1).optional(),
  FLOW_SCOPE_CLAIMS: z
    .string()
    .default("scope,scp")
    .transform((raw) => {
      const claims = raw
        .split(",")
        .map((claim) => claim.trim())
        .filter((claim) => claim !== "");
      return [...new Set(claims.length > 0 ? claims : ["scope", "scp"])];
    }),
  /** JSON array of further trusted token issuers, `[{"issuer": "…", "audience": "…", "defaultTenantId": "…"}]`, verified via their OIDC discovery/JWKS in addition to the primary issuer. The list is platform-wide (operator-managed, not per tenant): every listed issuer is trusted for the whole runtime, so bind each one to its tenants with JWT_ISSUER_TENANTS. `defaultTenantId` optionally maps tokens from this issuer that carry no tenant claim (`tenant_id`/`client_id`/`tid`) to a fixed tenant; it is honoured only while tenant isolation is enabled and remains subject to the JWT_ISSUER_TENANTS binding. */
  JWT_ADDITIONAL_ISSUERS: z
    .string()
    .optional()
    .transform(
      (
        raw,
        ctx,
      ): { issuer: string; audience?: string; defaultTenantId?: string }[] | undefined => {
        if (raw === undefined || raw.trim() === "") return undefined;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "JWT_ADDITIONAL_ISSUERS must be valid JSON",
          });
          return z.NEVER;
        }
        const schema = z.array(
          z.object({
            issuer: z.string().url(),
            audience: z.string().min(1).optional(),
            defaultTenantId: z.string().min(1).optional(),
          }),
        );
        const result = schema.safeParse(parsed);
        if (!result.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "JWT_ADDITIONAL_ISSUERS must be a JSON array of {issuer:url, audience?:string, defaultTenantId?:string}",
          });
          return z.NEVER;
        }
        return result.data;
      },
    ),
  /**
   * SECURITY. Binds each trusted token issuer to the tenants it may assert,
   * e.g. {"https://idp.example/app-a/":["acme"],"https://idp.example/app-b/":["*"]}.
   * Without it, any trusted issuer (JWT_ADDITIONAL_ISSUERS, token_or_oidc) can
   * claim any tenant. Required in production when tenant isolation is on and
   * more than one issuer is trusted.
   */
  JWT_ISSUER_TENANTS: z
    .string()
    .optional()
    .transform((raw, ctx): Record<string, string[]> | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "JWT_ISSUER_TENANTS must be valid JSON",
        });
        return z.NEVER;
      }
      const result = z
        .record(z.string(), z.array(z.string().min(1)).min(1))
        .safeParse(parsed);
      if (!result.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'JWT_ISSUER_TENANTS must be a JSON object mapping issuer to a non-empty array of tenant ids (or ["*"])',
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /** OIDC client id for the operator dashboard SSO login (authorization-code flow). */
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  /** SECRET. OIDC client secret for the operator dashboard SSO login. */
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  /** SECRET (≥ 32 characters). Signs the operator SSO state and refresh-session cookies; rotating it ends all dashboard sessions. */
  OIDC_SESSION_SECRET: z.string().min(32).optional(),
  /** Lifetime of the operator session token minted after SSO login (60–86400 s). */
  OIDC_SESSION_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(86400)
    .default(3600),
  /** Scopes requested in the operator SSO login (space-separated). */
  OIDC_SCOPES: z.string().min(1).optional(),
  /** Lifetime of the server-side refresh session (HttpOnly cookie) used for silent renewal (300 s – 1 year). */
  OIDC_REFRESH_SESSION_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .max(31_536_000)
    .default(2_592_000),
  /** Callback URL registered at the IdP for the operator SSO login (`…/monitoring/auth/callback`). */
  OIDC_REDIRECT_URI: z.string().url().optional(),
  /** Dashboard URL the SSO callback may redirect back to with the session hand-off; redirects elsewhere are refused. */
  OIDC_DASHBOARD_URL: z.string().url().optional(),
  /** `true` sends unauthenticated dashboard visitors straight into the SSO login instead of showing the token form. */
  OIDC_AUTO_LOGIN: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  REDIS_URL: z.string().optional(),
  /**
   * Number of replicas this deployment runs. Not a runtime knob itself — the
   * production gate compares it against REDIS_URL / scheduled-job settings to
   * flag state that would be per-replica (throttles, webhook rate limits,
   * red-team schedules). Default 1 keeps single-container installs quiet.
   */
  REPLICAS: z.coerce.number().int().min(1).default(1),
  /**
   * IANA time zone anchoring CALENDAR-period limits (T14.6): the day/week/
   * month a `periodKind: "calendar"` rule counts against. Default UTC keeps
   * existing behaviour identical — rolling limits never consult it and no
   * calendar rules exist until an operator creates one.
   */
  LIMITS_TIMEZONE: z.string().default("UTC"),
  DATABASE_URL: z.string().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(1000).default(10),
  /**
   * Apply schema migrations during boot. Unset means: true outside
   * production, false when APP_ENV=production — a
   * production rollout runs the standalone `bun run migrate` command as a
   * one-shot Job instead of doing DDL on the boot path of every replica.
   * The effective default is computed in `load.ts` from APP_ENV.
   */
  MIGRATE_ON_START: z
    .string()
    .optional()
    .transform((raw): boolean | undefined =>
      raw === undefined || raw === ""
        ? undefined
        : raw === "true" || raw === "1",
    ),
  /** Enforce PostgreSQL row-level security per tenant on tenant-scoped tables. Default `true`. */
  TENANT_RLS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean =>
      raw === undefined || raw === ""
        ? SECURE_DEFAULTS.tenantRlsEnabled
        : raw === "true" || raw === "1",
    ),
  /** Fail startup when RLS cannot be enforced (default `true`). `false` is an explicit opt-out the production gate rejects for tenant-isolated deployments. */
  TENANT_RLS_REQUIRED: z
    .string()
    .optional()
    .transform((raw): boolean =>
      raw === undefined || raw === "" ? true : raw !== "false" && raw !== "0",
    ),
  CLUSTER_STATE_OPT_OUT: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  DATABASE_OPERATOR_URL: z.string().optional(),
  MONITORING_MAX_CONNECTIONS: z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .default(100),
  ALERT_SINKS: z
    .string()
    .optional()
    .transform((raw, ctx): import("../alerting/alert-types.js").AlertSinkConfig[] | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "ALERT_SINKS must be a valid JSON array" });
        return z.NEVER;
      }
      const result = AlertSinksSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["ALERT_SINKS", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  // `undefined` rather than `false` when off, so the effective defaults of an
  // existing deployment stay exactly what they were.
  BATCH_API_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean | undefined => (raw === "true" || raw === "1" ? true : undefined)),
  A2A_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean | undefined => (raw === "true" || raw === "1" ? true : undefined)),
  RESPONSE_CACHE_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  RESPONSE_CACHE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86400)
    .default(300),
  RESPONSE_CACHE_MAX_ENTRIES: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000000)
    .default(1000),
  SEMANTIC_CACHE_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  SEMANTIC_CACHE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.92),
  SEMANTIC_CACHE_MAX_ENTRIES: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000000)
    .default(500),
  SEMANTIC_CACHE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86400)
    .default(300),
  /**
   * Interval of the sweep that removes expired entries of a database-backed
   * semantic cache across all namespaces. Without it an expired entry stays
   * in the database until the same namespace is written again.
   */
  SEMANTIC_CACHE_PURGE_INTERVAL_SECONDS: z.coerce
    .number()
    .int()
    .min(30)
    .max(86400)
    .default(300),
  EMBEDDING_CACHE_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  EMBEDDING_CACHE_MAX_ENTRIES: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000000)
    .default(2000),
  EMBEDDING_CACHE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(604800)
    .default(3600),
  ROUTER_QUALITY_HALF_LIFE_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(2_592_000_000)
    .optional(),
  /**
   * How long the Runtime caches a Search collection's capabilities
   * (collection_stats) to hide navigation tools the collection cannot serve
   * (get_outline, get_section, get_pages, get_context, follow_ref). Only
   * tools whose collection is pinned through toolArgs are affected; on any
   * error the tool stays visible. 0 disables hiding.
   */
  COLLECTION_CAPABILITY_TTL_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(86_400_000)
    .default(300_000),
  /** Enable the retention sweep and the DSAR erasure endpoints (`DELETE /v1/me/data`, `/admin/compliance/forget`). */
  RETENTION_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /** Interval of the background retention sweep (1 min – 7 days). */
  RETENTION_SWEEP_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(604_800_000)
    .default(21_600_000),
  /** Maximum age in days for retention targets that RETENTION_MAX_AGE_DAYS does not list; unset means no age purge for them. */
  RETENTION_DEFAULT_MAX_AGE_DAYS: z.coerce
    .number()
    .int()
    .min(1)
    .max(36_500)
    .optional(),
  /** JSON map of retention target → maximum age in days, e.g. `{"execution_history": 90}`; target names are listed in docs/CAPABILITIES.md. */
  RETENTION_MAX_AGE_DAYS: z
    .string()
    .optional()
    .transform((raw, ctx): Record<string, number> | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "RETENTION_MAX_AGE_DAYS must be valid JSON",
        });
        return z.NEVER;
      }
      const result = z
        .record(z.string(), z.number().int().min(1).max(36_500))
        .safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["RETENTION_MAX_AGE_DAYS", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /** Enable tenant-supplied provider keys (bring your own key). */
  BYOK_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  BYOK_MODE: z.enum(["disabled", "optional", "required"]).default("optional"),
  COMPLIANCE_FAIL_CLOSED_UNKNOWN_REGION: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /** SECRET (base64, 32 bytes — `openssl rand -base64 32`). Encrypts tenant provider keys at rest. Without it BYOK keys stay in process memory unencrypted; the production gate refuses that. */
  BYOK_ENCRYPTION_KEY: z.string().optional(),
  BYOK_CACHE_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86_400)
    .default(60),
  // ── Reversible PII tokenization vault ─────────────────────────────────────
  /** Enable the reversible PII vault (tokenize PII before provider calls, restore it in the response). */
  PII_VAULT_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /** SECRET (base64, 32 bytes). Encrypts PII vault entries at rest. Without it the vault is in-memory and unencrypted; the production gate refuses that. */
  PII_VAULT_ENCRYPTION_KEY: z.string().optional(),
  /** Comma-separated PiiType subset, e.g. "email,phone,iban". Empty = all types. */
  PII_VAULT_TYPES: z.string().optional(),
  /**
   * Typed placeholders (`[[PII:EMAIL:…]]` instead of `[[PII:…]]`), so the model
   * knows what kind of value was replaced. Default true; both forms are always
   * restored in the response (ADR 0036).
   */
  PII_VAULT_TYPED_TOKENS: z
    .string()
    .optional()
    .transform(
      (raw): boolean =>
        raw === undefined || raw === "" || raw === "true" || raw === "1",
    ),
  /**
   * One placeholder per distinct value within an execution, so two mentions of
   * the same person or address read as one entity. Default true; false mints a
   * placeholder per occurrence. Never shared across executions (ADR 0036).
   */
  PII_VAULT_CONSISTENT_TOKENS: z
    .string()
    .optional()
    .transform(
      (raw): boolean =>
        raw === undefined || raw === "" || raw === "true" || raw === "1",
    ),
  /**
   * Comma-separated tool patterns (`server/tool`, bare name, `server/*`, `*`)
   * whose arguments get the real values back in place of vault placeholders
   * immediately before the call. A listed tool, and whatever it talks to,
   * receives personal data — list only tools inside your trust boundary.
   * Default empty: tools receive placeholders (ADR 0036).
   */
  PII_VAULT_DETOKENIZE_TOOLS: z
    .string()
    .optional()
    .transform((raw): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  /**
   * What the vault tokenizes. `messages` (default): the inbound conversation.
   * `messages+context`: additionally tool results and retrieved chunks before
   * they enter the model context, so personal data from your own systems does
   * not reach the provider either (ADR 0036, step 4).
   */
  PII_VAULT_SCOPE: z.enum(["messages", "messages+context"]).default("messages"),
  /** Comma-separated PII detector backends: "regex", "ner", "remote". Default: "regex". */
  PII_DETECTORS: z.string().optional(),
  /** NER models (ONNX build; HuggingFace hub or local path), comma-separated. Several models run side by side and a value found by any of them is replaced. A suffix selects the weights: `:fp32` (default), `:fp16`, `:q8`, `:q4` or `:q4f16`. Default: Xenova/bert-base-multilingual-cased-ner-hrl */
  PII_NER_MODEL: z.string().optional(),
  /** BERT-NER minimum confidence threshold (0–1). Default: 0.75. */
  PII_NER_CONFIDENCE: z.coerce.number().min(0).max(1).optional(),
  /** Local cache directory for downloaded NER models. */
  PII_NER_CACHE_DIR: z.string().optional(),
  /** Base URL of the external remote PII detection service. */
  PII_REMOTE_ENDPOINT: z.string().url().optional(),
  /** API key / bearer token for the remote PII detection service. */
  PII_REMOTE_API_KEY: z.string().optional(),
  /** Per-request timeout for the remote PII detector in ms. Default: 3000. */
  PII_REMOTE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(30_000)
    .optional(),
  /** Language hint for the remote PII detector. Default: "de". */
  PII_REMOTE_LANGUAGE: z.string().optional(),
  /** Detector pipeline fail mode: "open" or "closed". Default: "open". */
  PII_DETECTOR_FAIL_MODE: z.enum(["open", "closed"]).optional(),
  /** Per-detector timeout in ms. Default: 5000. */
  PII_DETECTOR_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(60_000)
    .optional(),
  /** Multimodal (image/file) PII handling: "off" (default), "block", "redact", or "describe". */
  PII_VAULT_MULTIMODAL_MODE: z
    .enum(["off", "block", "redact", "describe"])
    .optional(),
  /** Image-redactor/describer fail mode: "open" (strip on failure) or "closed" (reject). Default: "open". */
  PII_VAULT_MULTIMODAL_FAIL_MODE: z.enum(["open", "closed"]).optional(),
  /** Endpoint of an external image-redaction service for `redact` mode. */
  PII_IMAGE_REMOTE_ENDPOINT: z.string().url().optional(),
  /** API key / bearer token for the image-redaction service. */
  PII_IMAGE_REMOTE_API_KEY: z.string().optional(),
  /** Per-request timeout for the image-redaction service in ms. Default: 5000. */
  PII_IMAGE_REMOTE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(60_000)
    .optional(),
  /** Vision model (JSON LlmConfig) used by `describe` mode. Prefer a local/on-prem model. */
  PII_IMAGE_DESCRIBE_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "PII_IMAGE_DESCRIBE_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["PII_IMAGE_DESCRIBE_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /** Optional system-prompt override for `describe` mode. */
  PII_IMAGE_DESCRIBE_PROMPT: z.string().optional(),
  IDEMPOTENCY_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  IDEMPOTENCY_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(604_800)
    .default(86_400),
  IDEMPOTENCY_MAX_ENTRIES: z.coerce
    .number()
    .int()
    .min(1)
    .max(10_000_000)
    .default(10_000),
  EMBEDDING_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): EmbeddingConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "EMBEDDING_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = EmbeddingConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["EMBEDDING_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  EMBEDDING_FALLBACK_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): EmbeddingConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "EMBEDDING_FALLBACK_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = EmbeddingConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["EMBEDDING_FALLBACK_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  EMBEDDING_EXPECTED_DIMENSION: z.coerce.number().int().min(1).optional(),
  CHECKPOINTING_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  MAX_TOOL_STEPS: z.coerce.number().int().min(1).max(50).default(5),
  MAX_CONCURRENT_EXECUTIONS: z.coerce
    .number()
    .int()
    .min(1)
    .max(500)
    .default(50),
  MAX_GLOBAL_CONCURRENT_EXECUTIONS: z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .default(0),
  EXECUTION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    // Completeness-critical deep-research flows may run for up to six hours.
    // Keep a hard ceiling so a typo cannot create an effectively unbounded run.
    .max(21_600_000)
    .default(120000),
  SSE_HEARTBEAT_MS: z.coerce.number().int().min(0).max(120000).default(15000),
  HEALTH_PROBE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(10000)
    .default(2000),
  /** `true` makes startup fail unless a JWT verifier (JWT_SECRET, JWT_JWKS_URL or OIDC_ISSUER) is configured. */
  JWT_REQUIRE_VERIFICATION: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /** SECURITY: `true` accepts JWTs without signature verification (format-only) and lets any JWT-shaped bearer act as an admin operator when no verifier is configured. Development only — the production gate rejects it. */
  JWT_ALLOW_UNVERIFIED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /** An unreadable or invalid tool-authorization policy denies every tool call (default `true`); `false` falls back to allowing them. */
  TOOL_AUTHZ_FAIL_CLOSED: z
    .string()
    .optional()
    .transform((raw): boolean =>
      raw === undefined || raw === ""
        ? SECURE_DEFAULTS.toolAuthzFailClosed
        : raw === "true" || raw === "1",
    ),
  /** Who decides tool-authorization requests: `native` (default) or `cedar` (the same policy translated to Cedar, ADR 0051). */
  TOOL_AUTHZ_ENGINE: z
    .string()
    .optional()
    .transform((raw, ctx): "cedar" | undefined => {
      const v = raw?.trim().toLowerCase();
      if (v === undefined || v === "" || v === "native") return undefined;
      if (v === "cedar") return "cedar";
      ctx.addIssue({ code: "custom", message: "TOOL_AUTHZ_ENGINE must be native or cedar" });
      return z.NEVER;
    }),
  MAX_REQUEST_BODY_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(104857600)
    .default(26214400),
  /** Requests per minute per client on the inference API; `0` disables the limit. */
  RATE_LIMIT_PER_MINUTE: z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .default(120),
  /** Requests per minute per end user on the inference API; `0` (default) disables the per-user limit. */
  RATE_LIMIT_PER_USER_PER_MINUTE: z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .default(0),
  RATE_LIMIT_PRE_AUTH_PER_MINUTE: z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .default(0),
  RATE_LIMIT_POST_AUTH_PER_MINUTE: z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .default(0),
  RATE_LIMIT_FAIL_MODE: z
    .enum(["open", "closed"])
    .default(SECURE_DEFAULTS.rateLimitFailMode),
  METRICS_ENABLED: z
    .string()
    .optional()
    .transform(
      (raw): boolean =>
        raw === undefined || raw === "" || raw === "true" || raw === "1",
    ),
  /** Require authentication for `/metrics`. Default `true` (secure default); `false` exposes Prometheus metrics unauthenticated. */
  METRICS_AUTH: z
    .string()
    .optional()
    .transform((raw): boolean =>
      raw === undefined || raw === ""
        ? SECURE_DEFAULTS.metricsAuthRequired
        : raw === "true" || raw === "1",
    ),
  LLM_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  LLM_RETRY_BACKOFF_MS: z.coerce.number().int().min(0).max(60000).default(500),
  LLM_REQUEST_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(3_600_000)
    .default(600_000),
  // HTTP keep-alive for LLM provider requests (openai/ollama protocols only).
  // Default true (socket reuse); "false"/"0" opens a fresh connection per
  // request. Other egress traffic (MCP, OIDC, reranker, ...) is unaffected.
  LLM_HTTP_KEEP_ALIVE: z
    .string()
    .optional()
    .transform((raw): boolean =>
      raw === undefined || raw === "" ? true : raw !== "false" && raw !== "0",
    ),
  LLM_MAX_OUTPUT_CHARS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(1_000_000)
    .default(64_000),
  LLM_STREAM_FALLBACK_POLICY: z
    .enum(["legacy", "report", "explicit", "disabled"])
    .default("legacy"),
  // Characters per token for the coarse estimator used by context fitting and
  // tool-result budgets. Default 4 suits English; lower it (e.g. 3) for
  // token-dense languages such as German where 4 chars/token underestimates.
  CHARS_PER_TOKEN: z.coerce.number().min(1).max(8).default(4),
  MAX_QUEUE_DEPTH: z.coerce.number().int().min(0).max(100000).default(100),
  BUDGET_DAILY_PER_TENANT: z.coerce.number().min(0).max(1_000_000).default(0),
  // Display currency for every cost figure in the system. Purely a label:
  // values are never converted; the pricing table is interpreted as
  // denominated in this currency. Unknown codes fall back to EUR.
  CURRENCY: z
    .string()
    .optional()
    .transform((raw): Currency => parseCurrency(raw)),
  TRACING_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().optional(),
  OTEL_SERVICE_NAME: z.string().optional(),
  OUTPUT_GUARDRAILS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  GUARDRAIL_REDACT_PII: z
    .string()
    .optional()
    .transform(
      (raw): boolean =>
        raw === undefined || raw === "" || raw === "true" || raw === "1",
    ),
  GUARDRAIL_PII_TYPES: z
    .string()
    .optional()
    .transform((raw): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  GUARDRAIL_BLOCKED_PATTERNS: z
    .string()
    .optional()
    .transform((raw, ctx): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "GUARDRAIL_BLOCKED_PATTERNS must be a valid JSON array of regex strings",
        });
        return z.NEVER;
      }
      const result = z.array(z.string()).safeParse(parsed);
      if (!result.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "GUARDRAIL_BLOCKED_PATTERNS must be a JSON array of strings",
          path: ["GUARDRAIL_BLOCKED_PATTERNS"],
        });
        return z.NEVER;
      }
      return result.data;
    }),
  GUARDRAIL_MODE: z.enum(["redact", "block"]).default("redact"),
  /** `true` scans tool-call arguments for PII before they leave the runtime (DLP) and redacts according to GUARDRAIL_REDACT_PII/GUARDRAIL_PII_TYPES. Default off. */
  TOOL_EGRESS_GUARDRAIL: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  TOOL_EGRESS_MODE: z.enum(["redact", "block"]).default("redact"),
  // Egress_Guard (Req 7.1, 7.2): exact hostnames (split-DNS exceptions) that
  // may resolve to RFC1918/ULA — and in development, loopback — addresses.
  // An entry may also be a CIDR range (e.g. `10.64.0.0/14`), which permits
  // any address inside the range; ranges match the resolved address, never a
  // hostname. Link-local/CGNAT/metadata stay forbidden in every form.
  EGRESS_ALLOW_PRIVATE_HOSTS: z
    .string()
    .optional()
    .transform((raw): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  // Optional destination allow-list for every guarded outbound call; empty
  // means "any public host". Entries may be exact hosts or `.suffix` domains.
  EGRESS_ALLOWED_HOSTS: z
    .string()
    .optional()
    .transform((raw): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  // `true`: a missing or invalid compliance-policy.yaml is a startup failure in
  // production instead of a flow that is processed without residency rules.
  COMPLIANCE_POLICY_REQUIRED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  EGRESS_MAX_RESPONSE_BYTES: z.coerce
    .number()
    .int()
    .min(0)
    .default(64 * 1024 * 1024),
  // Default timeout for guarded calls without a caller-provided signal.
  // 0 disables it so long-lived streaming calls are unaffected.
  EGRESS_TIMEOUT_MS: z.coerce.number().int().min(0).default(0),
  /**
   * SECURITY. Scan MCP tool results and retrieved RAG chunks for indirect
   * prompt injection before the model sees them. Unset = on in production
   * (APP_ENV=production), off elsewhere; "false" switches it off explicitly.
   */
  TOOL_OUTPUT_VALIDATOR_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean | undefined =>
      raw === undefined || raw.trim() === ""
        ? undefined
        : raw === "true" || raw === "1",
    ),
  TOOL_OUTPUT_VALIDATOR_MODE: z.enum(["flag", "redact"]).default("redact"),
  TOOL_OUTPUT_VALIDATOR_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
  /**
   * SECURITY. How the `retrieval` node hands retrieved chunks to the model.
   * `spotlight` wraps them in a delimited block marked as untrusted data, not
   * instructions (random per-run delimiter, `[n]` citations unchanged).
   * `legacy` keeps the plain `[n] text` list. Unset = `spotlight` in production
   * (APP_ENV=production), `legacy` elsewhere.
   */
  RETRIEVAL_CONTEXT_MODE: z.enum(["spotlight", "legacy"]).optional(),
  /**
   * SECURITY. After the injection scan flags retrieved or tool-produced text,
   * every tool that is not declared read-only (`readOnlyHint`) needs human
   * approval for the rest of that run. Tools without annotations count as write
   * tools. Read-only tools are unaffected. Without an approval gate
   * (`APPROVAL_GATE_ENABLED`) such a call is denied. Needs the scan
   * (`TOOL_OUTPUT_VALIDATOR_ENABLED`) to have any effect. Unset = on in
   * production (APP_ENV=production), off elsewhere; "false" switches it off.
   */
  TAINT_WRITE_TOOLS_REQUIRE_APPROVAL: z
    .string()
    .optional()
    .transform((raw): boolean | undefined =>
      raw === undefined || raw.trim() === ""
        ? undefined
        : raw === "true" || raw === "1",
    ),
  /**
   * When the taint rule starts: `on-finding` — after the injection scan flags
   * retrieved or tool text; `on-untrusted-source` — as soon as content
   * labelled untrusted (Search `content_trust`), a result of an MCP server
   * without `contentTrust: trusted` or a retrieved chunk reaches the model, so
   * write tools need approval after ANY read of external content, not only
   * after a finding. Read-only tools stay unaffected. Unset =
   * `on-untrusted-source` in the production operational profile (ADR 0063),
   * `on-finding` elsewhere; an explicit value always wins.
   */
  TAINT_MODE: z.enum(["on-finding", "on-untrusted-source"]).optional(),
  /**
   * Apply the taint rule to the agent harness's own delegation decision
   * (ADR-0047 §6): while the execution is tainted, delegating to a worker node
   * that declares a tool without `readOnlyHint` needs an approval, same as a
   * write tool call. `off` keeps the previous behaviour; `on` closes the
   * documented gap for flows whose harness workers can write. Unset = `on` in
   * the production operational profile (ADR 0063), `off` elsewhere; an
   * explicit value always wins.
   */
  TAINT_AGENT_HARNESS: z.enum(["off", "on"]).optional(),
  /**
   * Marks successful completions as AI-generated for downstream systems
   * (EU AI Act Art. 50): `header` adds `X-AI-Generated: true` to
   * `/v1/chat/completions` and `/v1/responses`; `field` adds
   * `metadata.ai_generated: "true"` to the JSON body (a streamed response gets
   * the header, it has no single body). Default: header.
   */
  AI_DISCLOSURE: z.enum(["off", "header", "field"]).default("header"),
  /** Enable human-in-the-loop approval for tool calls matching APPROVAL_REQUIRE_TOOLS or a node's own list. */
  APPROVAL_GATE_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /**
   * N-27: require the normal API auth for `GET /v1/media/:id` instead of the
   * unguessable-id capability. Turn on where all consumers fetch media through
   * an authenticated backend (e.g. a chat proxy in front of an embedded widget). Leave off for
   * Open WebUI, whose `<img>` tags load media without a bearer.
   */
  MEDIA_REQUIRE_AUTH: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /**
   * Comma-separated tool patterns that always need human approval: a full ref
   * (`server/tool`), a bare tool name, `server/*`, `*`, or a glob with `*`
   * (`erp/update_*`). Applies to `tool` nodes and to MCP tools an `llm`
   * node calls; MCP servers that gate a call themselves are asked in addition.
   */
  APPROVAL_REQUIRE_TOOLS: z
    .string()
    .optional()
    .transform((raw): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  /** Time a pending approval waits before it is auto-denied (fail closed), 1 s – 1 h. */
  APPROVAL_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(3_600_000)
    .default(30_000),
  /**
   * Experimental (ADR 0055). JSON file with the operators' security keys
   * (`rpId`, `origins`, `credentials[]`). When set, an approval counts only
   * with a WebAuthn signature over the call; links, chat and other channels
   * can then only deny. An unreadable file stops the start.
   */
  APPROVAL_WEBAUTHN_FILE: z.string().min(1).optional(),
  /**
   * How the production gate grades its approver-rule finding (ADR 0060
   * point 8): `warn` (default) logs when a tool that is not declared
   * read-only, reachable from tainted input, requires only `self`; `strict`
   * makes the same finding fatal in production, so the deployment refuses to
   * start. The Gate has the analogous `enforcementLevel` on its approval
   * policy.
   */
  APPROVAL_ENFORCEMENT_LEVEL: z.enum(["warn", "strict"]).default("warn"),
  /**
   * Four-eyes separation on the caller-scoped approval plane. Off (default):
   * the caller who triggered an execution may decide its pending approval on
   * `POST /v1/approvals/mine/:id/decide` — today's behaviour, where the human
   * decision is taken by whoever sits in front of that caller. On: an
   * `approved` decision from the requester is rejected with 403 (a `denied`
   * decision always stays allowed — refusing is fail-closed); a different
   * principal must approve, e.g. an operator on the control plane. There the
   * requester is recognised by the bearer token and, for OIDC operators, by
   * the subject and e-mail of the token. A shared static operator token names
   * nobody, so it cannot be told apart from its other holders. The Gate has the analogous
   * `policies.approval.requireDifferentApprover` for `approvals/resolve`.
   */
  APPROVAL_REQUIRE_DIFFERENT_APPROVER: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /**
   * Two-step confirmation for the in-chat approval links. Default true: the
   * first `GET …/decide` only renders a confirmation page and a second, signed
   * click resolves the approval, so a link preview, prefetcher or security
   * scanner fetching the URL cannot approve anything. Set false to restore the
   * one-click behaviour.
   */
  APPROVAL_LINK_CONFIRM: z
    .string()
    .optional()
    .transform(
      (raw): boolean =>
        raw === undefined || raw === "" || raw === "true" || raw === "1",
    ),
  /**
   * A tool call in an `llm` node that matches APPROVAL_REQUIRE_TOOLS (or the
   * node's `config.requiresApproval`), or that the taint rule or an argument
   * policy stops, is confirmed locally before the call.
   * When the MCP server then asks for approval of the same call as well, the
   * local decision answers the server's first request instead of asking the
   * same human again (default). Set false to put the server's own request
   * (with its title, message and fields) in front of the reviewer as well.
   */
  APPROVAL_RELAY_LOCAL_DECISION: z
    .string()
    .optional()
    .transform(
      (raw): boolean =>
        raw === undefined || raw === "" || raw === "true" || raw === "1",
    ),
  APPROVAL_BASE_URL: z.string().url().optional(),
  /**
   * Language of the approval chat message and the in-chat approval widget, so
   * both halves of one approval interaction read the same way. English by
   * default; set `de` to keep the German message.
   */
  APPROVAL_MESSAGE_LOCALE: z
    .enum(["en", "de"])
    .default(DEFAULT_APPROVAL_MESSAGE_LOCALE),
  APPROVAL_FRAME_ANCESTORS: z
    .string()
    .optional()
    .transform((raw, ctx): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      const origins: string[] = [];
      for (const value of raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)) {
        try {
          const url = new URL(value);
          if (
            (url.protocol !== "http:" && url.protocol !== "https:") ||
            url.origin !== value
          ) {
            throw new Error("not an HTTP(S) origin");
          }
          origins.push(url.origin);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "APPROVAL_FRAME_ANCESTORS must be a comma-separated list of HTTP(S) origins without paths",
          });
          return z.NEVER;
        }
      }
      return [...new Set(origins)];
    }),
  MEDIA_BASE_URL: z.string().url().optional(),
  EMBED_SEARCH_FIGURES: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  GROUNDEDNESS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  GROUNDEDNESS_MODE: z
    .enum(["annotate", "block", "abstain"])
    .default("annotate"),
  GROUNDEDNESS_PASS_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
  GROUNDEDNESS_TYPE: z
    .enum(["lexical", "semantic", "llm", "claims"])
    .default("lexical"),
  GROUNDEDNESS_SEMANTIC_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  /**
   * Share of verified claims an answer needs in `GROUNDEDNESS_MODE=abstain`
   * before it is delivered (T3.4, claims type only). Defaults to
   * `GROUNDEDNESS_PASS_THRESHOLD`; calibrate it against labeled data (T2.2)
   * instead of reusing the pass threshold blindly.
   */
  GROUNDEDNESS_ABSTAIN_THRESHOLD: z.coerce.number().min(0).max(1).optional(),
  /**
   * Intro line of the abstention answer in `GROUNDEDNESS_MODE=abstain`. The
   * grounding summary and the consulted sources are appended by the gate.
   */
  GROUNDEDNESS_ABSTAIN_RESPONSE: z.string().min(1).max(2000).optional(),
  /**
   * `atf.grounding-calibration/1` file written by `eval:grounding-calibration`
   * (ADR 0083). Replaces `GROUNDEDNESS_ABSTAIN_THRESHOLD` by a threshold for
   * which P(delivered and wrong) stays below the calibrated alpha, and states
   * that bound in the receipt. Needs `GROUNDEDNESS_MODE=abstain` and
   * `GROUNDEDNESS_TYPE=claims`; startup fails when the configured verifier is
   * not the calibrated one.
   */
  GROUNDEDNESS_CALIBRATION_FILE: z.string().min(1).optional(),
  GROUNDEDNESS_MAX_SOURCE_CHUNKS: z.coerce
    .number()
    .int()
    .min(1)
    .max(2000)
    .default(200),
  GROUNDEDNESS_EMBEDDING_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): EmbeddingConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "GROUNDEDNESS_EMBEDDING_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = EmbeddingConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["GROUNDEDNESS_EMBEDDING_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  GROUNDEDNESS_JUDGE_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "GROUNDEDNESS_JUDGE_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["GROUNDEDNESS_JUDGE_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  // T3.2 / ADR-0046: optional model for claim decomposition. Unset (default)
  // keeps the deterministic decomposer, so no existing deployment changes.
  GROUNDING_DECOMPOSER_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "GROUNDING_DECOMPOSER_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["GROUNDING_DECOMPOSER_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  // T3.3 / ADR-0046: claim verifier selection. All three default to the
  // behaviour that existed before: with no NLI endpoint and no judge model the
  // lexical emergency backend is used, and `open` keeps a verifier outage from
  // changing an answer.
  GROUNDING_NLI_URL: z.string().url().optional(),
  GROUNDING_NLI_MODEL: z.string().min(1).optional(),
  GROUNDING_NLI_TOKEN: z.string().min(1).optional(),
  GROUNDING_FAIL_MODE: z.enum(["open", "closed"]).default("open"),
  REPLAY_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  CITATION_INDEX_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  CITATION_CHECK_URL: z.string().url().optional(),
  CITATION_CHECK_TOKEN: z.string().min(1).optional(),
  KNOWLEDGE_SEARCH_URL: z.string().url().optional(),
  KNOWLEDGE_EXTRACT_URL: z.string().url().optional(),
  KNOWLEDGE_SEARCH_AUDIENCE: z.string().min(1).default("vectorsearch"),
  KNOWLEDGE_EXTRACT_AUDIENCE: z.string().min(1).default("extract"),
  FLOW_EDITOR_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  OPTIMIZER_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  OPTIMIZER_GENERATOR_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "OPTIMIZER_GENERATOR_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["OPTIMIZER_GENERATOR_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  OPTIMIZER_JUDGE_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "OPTIMIZER_JUDGE_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["OPTIMIZER_JUDGE_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  OPTIMIZER_SCHEDULE_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  OPTIMIZER_SCHEDULE_FLOWS: z
    .string()
    .optional()
    .transform((raw): string[] =>
      raw === undefined
        ? []
        : raw
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
    ),
  OPTIMIZER_SCHEDULE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(2_592_000_000)
    .default(86_400_000),
  OPTIMIZER_SCHEDULE_MIN_NEW_SAMPLES: z.coerce
    .number()
    .int()
    .min(1)
    .max(100_000)
    .default(50),
  OPTIMIZER_SCHEDULE_COOLDOWN_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(2_592_000_000)
    .optional(),
  OPTIMIZER_SCHEDULE_AUTO_PROMOTE: z
    .string()
    .optional()
    .transform((raw): boolean =>
      raw === undefined || raw === "" ? true : raw === "true" || raw === "1",
    ),
  OPTIMIZER_SCHEDULE_VARIANT_COUNT: z.coerce
    .number()
    .int()
    .min(1)
    .max(10)
    .default(3),
  OPTIMIZER_SCHEDULE_MIN_SCORE_IMPROVEMENT: z.coerce
    .number()
    .min(0)
    .max(1)
    .default(0.05),
  OPTIMIZER_SCHEDULE_GOAL: z.string().optional(),
  OPTIMIZER_JUDGE_MODE: z.enum(["single", "pairwise"]).optional(),
  AUTOPILOT_REQUIRE_APPROVAL: z
    .string()
    .optional()
    .transform((raw): boolean =>
      raw === undefined || raw === "" ? true : raw === "true" || raw === "1",
    ),
  AUTOPILOT_MAX_AUTO_PROMOTIONS_PER_WINDOW: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(3),
  AUTOPILOT_DRIFT_WINDOW_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(2_592_000_000)
    .default(86_400_000),
  RED_TEAM_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  RED_TEAM_SCHEDULE_FLOWS: z
    .string()
    .optional()
    .transform((raw): string[] | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }),
  RED_TEAM_INTERVAL_MS: z.coerce.number().int().min(60_000).optional(),
  RED_TEAM_ATTACKS_PER_RUN: z.coerce.number().int().min(1).optional(),
  RED_TEAM_JUDGE_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "RED_TEAM_JUDGE_MODEL must be valid JSON",
        });
        return z.NEVER;
      }
      const r = LlmConfigSchema.safeParse(parsed);
      if (!r.success) {
        r.error.issues.forEach((i) => {
          ctx.addIssue({ ...i, path: ["RED_TEAM_JUDGE_MODEL", ...i.path] });
        });
        return z.NEVER;
      }
      return r.data;
    }),
  RED_TEAM_JUDGE_THRESHOLD: z.coerce.number().min(0).max(1).optional(),
  RED_TEAM_POSTURE_ALERT_THRESHOLD: z.coerce.number().min(0).max(1).optional(),
  RED_TEAM_ALERT_WEBHOOK_URL: z.string().url().optional(),
  RED_TEAM_AUTO_TUNE: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  RED_TEAM_AUTO_TUNE_CEILING: z.coerce.number().min(0).max(1).optional(),
  RED_TEAM_ATTACKS_URL: z.string().url().optional(),
  RED_TEAM_ATTACKS_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(86_400_000)
    .default(6 * 60 * 60_000),
  /** SECRET. JSON map of provider → API key(s) for the deployment's own LLM provider accounts. */
  PROVIDER_KEYS: z
    .string()
    .optional()
    .transform((raw, ctx): ProviderKeys | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "PROVIDER_KEYS must be valid JSON",
        });
        return z.NEVER;
      }
      const result = z
        .object({
          openai: z.array(z.string()).optional(),
          google: z.array(z.string()).optional(),
          azure: z.array(z.string()).optional(),
          bedrock: z.array(z.string()).optional(),
          anthropic: z.array(z.string()).optional(),
        })
        .safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["PROVIDER_KEYS", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  BUDGET_ALERT_THRESHOLDS: z
    .string()
    .optional()
    .transform((raw, ctx): number[] => {
      if (raw === undefined || raw.trim() === "") return [];
      const out: number[] = [];
      for (const part of raw.split(",")) {
        const t = part.trim();
        if (t === "") continue;
        const n = Number(t);
        if (!Number.isFinite(n) || n <= 0 || n > 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "BUDGET_ALERT_THRESHOLDS must be comma-separated fractions in (0,1]",
          });
          return z.NEVER;
        }
        out.push(n);
      }
      return out;
    }),
  BUDGET_ALERT_WEBHOOK_URL: z.string().url().optional(),
  COST_ANOMALY_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  COST_ANOMALY_WINDOW_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(86_400_000)
    .default(3_600_000),
  COST_ANOMALY_BASELINE_DAYS: z.coerce
    .number()
    .int()
    .min(1)
    .max(365)
    .default(7),
  COST_ANOMALY_MIN_BASELINE_DAYS: z.coerce
    .number()
    .int()
    .min(1)
    .max(30)
    .default(3),
  COST_ANOMALY_SPIKE_MULTIPLIER: z.coerce
    .number()
    .min(1)
    .max(1000)
    .default(3.0),
  COST_ANOMALY_MIN_ABSOLUTE: z.coerce.number().min(0).max(1000).default(0.1),
  COST_ANOMALY_COOLDOWN_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(86_400_000)
    .default(3_600_000),
  INPUT_GUARDRAILS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  INPUT_GUARDRAIL_MODE: z.enum(["flag", "block"]).default("flag"),
  INPUT_GUARDRAIL_THRESHOLD: z.coerce.number().min(0).max(1).default(0.8),
  /**
   * External guardrail services (T14.9), e.g.
   * `[{"name":"pii-check","url":"http://guardrail.local:8090/check",
   * "directions":["input","output"],"failMode":"open","timeoutMs":2000}]`.
   * Each entry speaks the fixed HTTP contract documented in
   * `docs/openapi/guardrail-api.json`; results combine into the guardrail
   * chain by max score. Unset = no external call ever happens. Outbound
   * requests go through the Egress_Guard like every runtime HTTP call.
   */
  GUARDRAIL_PROVIDERS: z
    .string()
    .optional()
    .transform((raw, ctx): ExternalGuardrailProviderConfig[] => {
      if (raw === undefined || raw.trim() === "") return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "GUARDRAIL_PROVIDERS must be a valid JSON array",
        });
        return z.NEVER;
      }
      const result = z
        .array(ExternalGuardrailProviderSchema)
        .safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["GUARDRAIL_PROVIDERS", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  INPUT_GUARDRAIL_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "INPUT_GUARDRAIL_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["INPUT_GUARDRAIL_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  INPUT_GUARDRAIL_MODEL_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.3),
  /**
   * When the model-based input classifier runs (T1.2). `gray-zone` (default,
   * historical behaviour) only calls it once the heuristic score reaches
   * `INPUT_GUARDRAIL_MODEL_MIN_SCORE`; `always` calls it for every request;
   * `sample` calls it on a random fraction of requests
   * (`INPUT_GUARDRAIL_MODEL_SAMPLE_RATE`). Only effective when
   * `INPUT_GUARDRAIL_MODEL` is set.
   */
  INPUT_GUARDRAIL_MODEL_INVOCATION: z
    .enum(["gray-zone", "always", "sample"])
    .default("gray-zone"),
  /**
   * Fraction (0-1) of requests that run the model classifier when
   * `INPUT_GUARDRAIL_MODEL_INVOCATION=sample`. Ignored in the other modes.
   */
  INPUT_GUARDRAIL_MODEL_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
  /**
   * Fail mode of the model-based input classifier. No Zod default: the
   * effective default is environment-conditional and resolved in load.ts —
   * `open` in Development, `closed` in Production (Requirement 7.5).
   */
  INPUT_GUARDRAIL_MODEL_FAIL_MODE: z.enum(["open", "closed"]).optional(),
  /**
   * Character budget per classifier call; longer texts are classified
   * chunk-wise with overlap instead of risking a timeout (Requirement 7.6).
   */
  INPUT_GUARDRAIL_MAX_CHARS: z.coerce
    .number()
    .int()
    .min(500)
    .max(200_000)
    .default(8000),
  JOBS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  JOBS_TTL_SECONDS: z.coerce.number().int().min(30).max(604_800).default(3600),
  JOBS_MAX_ENTRIES: z.coerce.number().int().min(1).max(1_000_000).default(1000),
  // Durable Agent Runtime — see job-store.ts / job-recovery-sweeper.ts.
  JOB_RECOVERY_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  JOB_RECOVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  // Comfortably above a typical EXECUTION_TIMEOUT_MS so a legitimately slow
  // (but alive) job is never mistaken for an orphan — mirrors the same
  // reasoning distributed-semaphore.ts's ttlMs documents for its own lease.
  JOB_RECOVERY_LEASE_MS: z.coerce
    .number()
    .int()
    .min(30_000)
    .max(3_600_000)
    .default(300_000),
  // Durable runs (ADR 0056): keeps a journal of every async job with recovery,
  // so a retry repeats the recorded steps instead of doing them again, and an
  // approval may outlast the process. Needs DATABASE_URL, JOBS_ENABLED and
  // JOB_RECOVERY_ENABLED.
  DURABLE_RUNS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  // How long an approval inside a durable run stays open. Keep JOBS_TTL_SECONDS
  // above it: the job has to exist for as long as it waits.
  DURABLE_APPROVAL_TTL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(604_800_000)
    .default(86_400_000),
  JOB_RECOVERY_SWEEP_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(600_000)
    .default(60_000),
  RAG_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  RAG_MAX_DOCUMENTS: z.coerce
    .number()
    .int()
    .min(1)
    .max(10_000_000)
    .default(10_000),
  // Forward caller-supplied (OpenAI function-calling) tools from the request
  // `tools` field to the model as passthrough client tools. This is how a
  // client like Open WebUI injects its per-user "Knowledge" tools
  // (e.g. view_knowledge_file / grep_knowledge_files). Enabled by default to
  // preserve function-calling behaviour; set to "false"/"0" to make aiperator
  // ignore client-supplied tools entirely (flows then only use their own
  // declared tools).
  CLIENT_TOOLS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw !== "false" && raw !== "0"),
  // Refuse a webhook trigger whose node declares no `config.webhookSecret`
  // (default true). `POST /triggers/:flowId` is mounted outside the /v1/* auth
  // middleware, so that per-flow HMAC secret is the route's ONLY authentication —
  // treating its absence as "no verification needed" made an unsigned webhook
  // flow a public flow-execution endpoint billed to the operator.
  TRIGGERS_REQUIRE_SIGNATURE: z
    .string()
    .optional()
    .transform((raw): boolean => raw !== "false" && raw !== "0"),
  // Whether client-supplied identity ATTRIBUTES may contribute to the security-
  // relevant fields of the RequestContext (`role`, `clientId`, `plan`).
  //
  // These three fields are consumed by authorization decisions:
  //   - `role`      → flows/access.yaml `allowRoles`, tool-authz `match.role`
  //   - `clientId` → `allowTenants`, BYOK key resolution, cost/budget attribution
  //   - `plan`      → `allowPlans`
  //
  // A verified JWT claim is ALWAYS authoritative and always wins (that
  // precedence is not configurable). This flag only decides whether the
  // untrusted sources — the `X-OpenWebUI-User-*` headers and
  // `metadata.clientId`/`metadata.plan` in the request body — may supply a
  // value when the token carries no such claim.
  //
  // Default FALSE (fail-closed): otherwise any caller holding a valid user
  // token could send `X-OpenWebUI-User-Role: admin` to satisfy an
  // `allowRoles: ["admin"]` rule, or `metadata.clientId: "other-tenant"` to
  // run on another tenant's BYOK key and budget. Enable it ONLY when aiperator
  // sits behind a trusted reverse proxy that strips these headers from inbound
  // client requests and sets them itself.
  TRUSTED_IDENTITY_HEADERS: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  // Harden profile identity independently from role/clientId/plan trust.
  // Default false is deliberately backward-compatible with OWUI deployments.
  STRICT_IDENTITY_HEADERS: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  MEMORY_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  MEMORY_TOP_K: z.coerce.number().int().min(1).max(100).default(5),
  MEMORY_AUTO_CAPTURE: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  // What durable memory capture does when untrusted (injection-tainted)
  // content reached the model during the run. `skip` (default since 0.38,
  // ADR 0063) suppresses every automatic write for a tainted run so a prompt
  // injection cannot persist itself into long-term memory; `allow` restores
  // the historical behaviour and stores facts regardless of the taint. Only
  // meaningful when a taint record exists (taint tracking on); without one
  // nothing is suppressed either way. See docs/THREAT-MODEL.md (memory
  // poisoning) and docs/UPGRADE.md (0.38).
  MEMORY_CAPTURE_ON_TAINT: z
    .enum(["allow", "skip"])
    .default("skip"),
  /** Bitemporal memory (ADR 0052): `off` (default) or `on` — facts carry validity and provenance, a corrected fact is superseded rather than kept next to the old one, and recall returns only facts valid now. */
  MEMORY_CONSOLIDATION: z
    .string()
    .optional()
    .transform((raw, ctx): "on" | undefined => {
      const v = raw?.trim().toLowerCase();
      if (v === undefined || v === "" || v === "off") return undefined;
      if (v === "on") return "on";
      ctx.addIssue({ code: "custom", message: "MEMORY_CONSOLIDATION must be off or on" });
      return z.NEVER;
    }),
  // -------------------------------------------------------------------------
  // Per-user assistants
  // -------------------------------------------------------------------------
  ASSISTANTS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  ASSISTANT_WORKSPACE_ROOT: z.string().min(1).default("./data/assistants"),
  // Defaults to true so enabling assistants gives the self-improving behaviour
  // that is the point of them; an operator who wants assistants without the
  // per-turn learning cost sets this to false explicitly.
  ASSISTANT_LEARNING_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw !== "false" && raw !== "0"),
  ASSISTANT_DELEGATION_ISSUER: z.string().url().optional(),
  ASSISTANT_DELEGATION_CLIENT_ID: z.string().min(1).optional(),
  /** SECRET. OAuth client secret the assistants' identity broker uses for delegated (on-behalf-of) token exchange. */
  ASSISTANT_DELEGATION_CLIENT_SECRET: z.string().min(1).optional(),
  ROCKETCHAT_CONNECT_OIDC_SCOPES: z
    .string()
    .min(1)
    .default("openid profile email offline_access"),
  ASSISTANT_ENCRYPTION_KEY: z.string().min(1).optional(),
  ROCKETCHAT_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  ROCKETCHAT_BASE_URL: z.string().url().optional(),
  ROCKETCHAT_BOT_USER_ID: z.string().min(1).max(256).optional(),
  ROCKETCHAT_BOT_AUTH_TOKEN: z.string().min(1).optional(),
  ROCKETCHAT_WEBHOOK_TOKEN: z.string().min(16).optional(),
  ROCKETCHAT_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(60_000)
    .default(10_000),
  ROCKETCHAT_SWEEP_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(300_000)
    .default(10_000),
  // -------------------------------------------------------------------------
  // Assistant code sandbox
  // -------------------------------------------------------------------------
  SANDBOX_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  SANDBOX_RUNTIME: z.enum(["docker", "podman"]).default("docker"),
  SANDBOX_IMAGE: z.string().min(1).default("aiperator/sandbox:1"),
  SANDBOX_USER: z
    .string()
    // `uid:gid`, both numeric. A name would have to exist inside the image, and a
    // mismatch there silently falls back to root on some runtimes.
    .regex(/^\d+:\d+$/, "SANDBOX_USER must be numeric uid:gid, e.g. 1000:1000")
    .default("1000:1000"),
  SANDBOX_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(600_000)
    .default(60_000),
  SANDBOX_MEMORY_MB: z.coerce.number().int().min(64).max(16_384).default(512),
  SANDBOX_CPUS: z.coerce.number().min(0.1).max(16).default(1),
  SANDBOX_NETWORK_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  // Isolation tier for sandboxed scripts (ADR 0064). `container` is the
  // historical runc-backed behaviour; `gvisor` and `kata` run the same
  // hardening flags under a stronger OCI runtime. The default is applied in
  // load.ts, not here, because it depends on the operational profile.
  SANDBOX_ISOLATION: z.enum(["container", "gvisor", "kata"]).optional(),
  // Advanced override of the OCI runtime name passed to the container
  // backend, for deployments where the runtime is registered under a
  // non-default name. Only meaningful with `gvisor` or `kata`.
  SANDBOX_OCI_RUNTIME: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
    .optional(),
  // Comma-separated hosts sandboxed scripts may reach when
  // SANDBOX_NETWORK_ENABLED is true. The list is handed to the sandbox as
  // environment only; enforcement lives outside the container backend
  // (egress proxy or network policy). Required in production before network
  // access is granted at all (ADR 0064).
  SANDBOX_NETWORK_ALLOWLIST: z.string().min(1).optional(),
  // Where the container daemon is reached from (ADR 0064).
  // `direct` talks to the daemon through a mounted socket — never allowed in
  // production (the prod gate refuses it). `runner` talks to the runner
  // sidecar over a Unix socket instead, so the Runtime container itself
  // holds no daemon access. The default is applied in load.ts because it
  // depends on the operational profile.
  SANDBOX_MODE: z.enum(["direct", "runner"]).optional(),
  // Unix socket of the runner sidecar. Only used with `SANDBOX_MODE=runner`.
  SANDBOX_RUNNER_SOCKET: z.string().min(1).optional(),
  // Shared secret presented as the first frame on every runner connection.
  // Read from a file via the `*_FILE` pattern (ADR 0040). Required in
  // production when the runner mode is active.
  SANDBOX_RUNNER_TOKEN: z.string().min(1).optional(),
  // Where code-mode tool programs execute (ADR 0064). `container` runs
  // them through the same backend as scripts; `wasm` runs them in an
  // in-process Wasm engine (QuickJS) with no filesystem, no network and no
  // daemon at all — the default in production, where the Runtime container
  // holds no daemon access (ADR 0064). Script execution (`sandbox_run`)
  // is not affected: only code mode has the no-filesystem contract.
  SANDBOX_CODE_MODE: z.enum(["container", "wasm"]).optional(),
  MEMORY_EXTRACTION_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "MEMORY_EXTRACTION_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["MEMORY_EXTRACTION_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  OPERATOR_TOKENS: z
    .string()
    .optional()
    .transform((raw, ctx): OperatorTokenEntry[] | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "OPERATOR_TOKENS must be valid JSON",
        });
        return z.NEVER;
      }
      const result = z
        .array(
          z.object({
            token: z.string().min(1),
            role: z.enum(["viewer", "operator", "admin"]),
            name: z.string().optional(),
          }),
        )
        .safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["OPERATOR_TOKENS", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data as OperatorTokenEntry[];
    }),
  /** JWT claim that carries the operator role (`viewer`, `operator`, `admin`) for the operator plane. */
  OPERATOR_ROLE_CLAIM: z.string().min(1).max(128).default("role"),
  /** Comma-separated claim paths, e.g. "groups,cognito:groups" (Authentik + Cognito). */
  OPERATOR_GROUPS_CLAIM: z.string().min(1).max(256).optional(),
  OPERATOR_ROLE_MAP: z
    .string()
    .optional()
    .transform((raw, ctx): Record<string, OperatorRole> | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "OPERATOR_ROLE_MAP must be valid JSON",
        });
        return z.NEVER;
      }
      const schema = z.record(
        z.string().min(1),
        z.enum(["viewer", "operator", "admin"]),
      );
      const result = schema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["OPERATOR_ROLE_MAP", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  OPERATOR_DEFAULT_ROLE: z.enum(["viewer", "operator", "admin"]).optional(),
  /** Enable the tenant management API (`/admin/tenants`: tenants, API keys, provider keys). */
  TENANT_MANAGEMENT_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  // Server-side pepper for API-key hashing (Req 7.9). Empty/unset keeps the
  // legacy unsalted SHA-256 form; when set, new keys hash as
  // HMAC-SHA-256(pepper, rawKey) and legacy rows migrate lazily on lookup.
  API_KEY_PEPPER: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  // Transaction-token signing (Req 7.11). EdDSA is the default; both algorithms
  // require TRANSACTION_SIGNING_KEY (PKCS8 PEM) and expose the public key via
  // /.well-known/atf-transaction-jwks.json. Actual key/alg combination checks
  // happen in transactionTokenConfigFromEnv() when tokens are issued.
  TRANSACTION_SIGNING_ALG: z.enum(["ES256", "EdDSA"]).optional(),
  TRANSACTION_SIGNING_KEY: z
    .string()
    .optional()
    .transform((raw): string | undefined =>
      raw !== undefined && raw.trim().length > 0 ? raw : undefined,
    ),
  GITOPS_ENABLED: z
    .string()
    .optional()
    .transform((raw): boolean => raw === "true" || raw === "1"),
  /** SECRET. Verifies the signature of GitOps webhook deliveries; without it signatures are not verified. */
  GITOPS_WEBHOOK_SECRET: z.string().min(1).optional(),
  // Refuse the GitOps webhook when no secret is configured (default true).
  // `POST /webhooks/git` replaces flow definitions, so an unsigned variant is
  // an unauthenticated deployment-mutation endpoint.
  GITOPS_REQUIRE_SIGNATURE: z
    .string()
    .optional()
    .transform((raw): boolean => raw !== "false" && raw !== "0"),
  GITOPS_BRANCH: z.string().optional(),
  CANARY_JUDGE_MODEL: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "CANARY_JUDGE_MODEL must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({
            ...issue,
            path: ["CANARY_JUDGE_MODEL", ...issue.path],
          });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /**
   * Trust-proxy mode (ADR 0038): JSON list of `{ "match", "provider", "model" }`.
   * A request whose model is not a flow but matches `match` (exact, or a prefix
   * ending in `*`) runs a built-in pass-through flow against `provider`/`model`
   * under every engine control. Real flows always win. Empty = off.
   * Example: `[{"match":"claude-*","provider":"anthropic-main","model":"claude-sonnet-4-5"}]`.
   */
  PROXY_MODELS: z
    .string()
    .optional()
    .transform((raw, ctx): ProxyModelEntry[] => {
      if (raw === undefined || raw.trim() === "") return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "PROXY_MODELS must be a JSON array",
        });
        return z.NEVER;
      }
      const result = z
        .array(
          z
            .object({
              match: z.string().min(1).regex(/^[^*]*\*?$/, {
                message: "match is an exact name or a prefix ending in a single *",
              }),
              provider: z.string().min(1),
              model: z.string().min(1),
            })
            .strict(),
        )
        .safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["PROXY_MODELS", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /**
   * Governed proxy endpoints (T14.14, D7): comma-separated list of `embeddings`,
   * `images`, `rerank`. Empty or unset registers **no** routes at all. Each
   * enabled endpoint serves only the models mapped by `PROXY_ENDPOINT_MODELS`
   * and runs under tenant auth, budget, PII vault, audit and receipts.
   * Audio is deliberately not offered. Example: `embeddings,rerank`.
   */
  PROXY_ENDPOINTS: z
    .string()
    .optional()
    .transform((raw, ctx): ProxyEndpointKind[] => {
      const result = parseProxyEndpoints(raw);
      if (isProxyConfigError(result)) {
        result.issues.forEach((message) => {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        });
        return z.NEVER;
      }
      return result.value;
    }),
  /**
   * Model mapping for the governed proxy endpoints (T14.14): JSON list of
   * `{ "kind", "match", "provider", "model" }`, the analogue of `PROXY_MODELS`
   * for `PROXY_ENDPOINTS`. `kind` is `embeddings`, `images` or `rerank`;
   * `match` is an exact model name or a prefix ending in `*`. `rerank` entries
   * may set `upstream` to `tei` (Hugging Face `/rerank`) or `openai` (default).
   * Example: `[{"kind":"rerank","match":"bge-*","provider":"tei-main","model":"bge-reranker-v2"}]`.
   */
  PROXY_ENDPOINT_MODELS: z
    .string()
    .optional()
    .transform((raw, ctx): ProxyEndpointEntry[] => {
      const result = parseProxyEndpointModels(raw);
      if (isProxyConfigError(result)) {
        result.issues.forEach((message) => {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message });
        });
        return z.NEVER;
      }
      return result.value;
    }),
  FALLBACK_LLM: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "FALLBACK_LLM must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["FALLBACK_LLM", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  FALLBACK_CHAIN: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig[] => {
      if (raw === undefined || raw.trim() === "") return [];
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "FALLBACK_CHAIN must be a valid JSON array of LlmConfig objects",
        });
        return z.NEVER;
      }
      const result = z.array(LlmConfigSchema).safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["FALLBACK_CHAIN", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  /**
   * T14.7: file path of the operator model catalog. Read once at startup
   * (`config/model-catalog.ts`); a broken path or invalid JSON fails startup
   * loudly instead of silently leaving models unpriced. Unset = no catalog.
   */
  MODEL_CATALOG_FILE: z.string().optional(),
  EXTERNAL_AGENTS_FILE: z.string().min(1).optional(),
  LLM_PRICING: z
    .string()
    .optional()
    .transform(
      (
        raw,
        ctx,
      ): Record<string, { prompt: number; completion: number }> | undefined => {
        if (raw === undefined || raw.trim() === "") return undefined;
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "LLM_PRICING must be valid JSON",
          });
          return z.NEVER;
        }
        const result = z
          .record(
            z.string(),
            z.object({
              prompt: z.number().min(0),
              completion: z.number().min(0),
            }),
          )
          .safeParse(parsed);
        if (!result.success) {
          result.error.issues.forEach((issue) => {
            ctx.addIssue({ ...issue, path: ["LLM_PRICING", ...issue.path] });
          });
          return z.NEVER;
        }
        return result.data;
      },
    ),
  DEFAULT_LLM: z
    .string()
    .optional()
    .transform((raw, ctx): LlmConfig | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "DEFAULT_LLM must be a valid JSON object",
        });
        return z.NEVER;
      }
      const result = LlmConfigSchema.safeParse(parsed);
      if (!result.success) {
        result.error.issues.forEach((issue) => {
          ctx.addIssue({ ...issue, path: ["DEFAULT_LLM", ...issue.path] });
        });
        return z.NEVER;
      }
      return result.data;
    }),
  // ADR 0066: peer health endpoints the Runtime probes for version
  // compatibility at startup and on an interval. Comma-separated URLs, each
  // serving the `{ version, contracts }` report. Empty (default) disables the
  // check. With EGRESS_ALLOWED_HOSTS active, the peer hosts must be listed
  // there like every other destination.
  PEER_HEALTH_URLS: z
    .string()
    .optional()
    .transform((raw): string[] => {
      if (raw === undefined || raw.trim() === "") return [];
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    }),
  /** Interval (ms) between peer version probe rounds (ADR 0066). Default 300000. */
  PEER_CHECK_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(5000)
    .max(3_600_000)
    .default(300_000),
  /** Per-peer probe timeout in ms (ADR 0066). Default 2000. */
  PEER_PROBE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(10000)
    .default(2_000),
  // peers whose `/health/posture` endpoint the Runtime polls so the
  // posture score rates the deployment, not only the Runtime. JSON array of
  // `{service, url, tokenEnv}` entries (same shape as ERASURE_TARGETS):
  // `tokenEnv` names an environment variable holding the bearer token sent to
  // the peer, so secrets never live in this list. Empty (default) disables the
  // peer_posture check. With EGRESS_ALLOWED_HOSTS active, the peer hosts must
  // be listed there like every other destination.
  POSTURE_PEER_URLS: z
    .string()
    .optional()
    .transform((raw): PeerPostureTarget[] | undefined => {
      if (raw === undefined || raw.trim() === "") return undefined;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return undefined;
        const out: PeerPostureTarget[] = [];
        for (const item of parsed) {
          if (item === null || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (
            typeof rec.service === "string" &&
            rec.service.length > 0 &&
            typeof rec.url === "string" &&
            rec.url.length > 0 &&
            typeof rec.tokenEnv === "string" &&
            rec.tokenEnv.length > 0
          ) {
            out.push({
              service: rec.service,
              url: rec.url,
              tokenEnv: rec.tokenEnv,
            });
          }
        }
        return out.length > 0 ? out : undefined;
      } catch {
        return undefined;
      }
    }),
  /** Interval (ms) between peer posture probe rounds. Default 300000. */
  POSTURE_PEER_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(5000)
    .max(3_600_000)
    .default(300_000),
  /** Per-peer posture probe timeout in ms. Default 2000. */
  POSTURE_PEER_PROBE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(10000)
    .default(2_000),
  // minimum posture score (0-100) required at startup. Empty
  // (default) = reported but never blocks. In the production profile a lower
  // score refuses startup; elsewhere it is a warning only.
  POSTURE_MIN_SCORE: z.coerce.number().int().min(0).max(100).optional(),
});
