// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * prod-gate.ts
 *
 * Production-readiness gate for the extraction service.
 *
 * Same contract as `apps/search/src/prod-gate.ts` and the equivalents in Gate
 * and Runtime: **a permissive setting is a startup failure in production and a
 * loud warning everywhere else.**
 *
 * This service needs the gate for a reason specific to what it does. Its
 * defaults are built for a laptop: with no `API_TOKEN`, no OIDC and no JWT
 * issuers, the auth middleware waves everything through — and "everything" here
 * means an endpoint that accepts an arbitrary file upload, spawns LibreOffice on
 * it, and spends model tokens per page. An unauthenticated deployment is
 * therefore not only a data-exfiltration path via `/v1/ingest` but an
 * unmetered bill and a remote-code-execution surface through a document parser.
 * Nothing in the process said so before this file existed.
 *
 * The gate is pure: it takes a config and returns findings. `src/index.ts`
 * decides whether to exit, which keeps this fully testable.
 */

import type { OperationalProfile } from "@atf/security-kit";
import type { Config } from "./config.js";

export interface ProductionReadinessReport {
  /** Issues that must abort startup in production. */
  fatal: string[];
  /** Issues that are surfaced but do not abort. */
  warnings: string[];
  /** The operational profile the gate judged against. */
  environment: OperationalProfile;
}

/** True when no credential is configured and every endpoint is public. */
export function isAuthDisabled(config: Config): boolean {
  return config.authnMode === "disabled";
}

export function checkProductionReadiness(
  config: Config,
  environment: OperationalProfile = config.nodeEnv,
): ProductionReadinessReport {
  const fatal: string[] = [];
  const warnings: string[] = [];
  const isProd = environment === "production";
  const flag = (msg: string): void => {
    if (isProd) fatal.push(msg);
    else warnings.push(msg);
  };

  // ── Authentication ────────────────────────────────────────────────────────

  if (isAuthDisabled(config)) {
    flag(
      "No authentication is configured (AUTHN_MODE=disabled) — document conversion, " +
        "Search ingest and the async callback are open to anyone who can reach the port.",
    );
  }
  if (isProd && config.authnMode !== "oidc") {
    fatal.push("Production requires AUTHN_MODE=oidc.");
  }
  if (
    isProd &&
    (config.apiToken !== null ||
      config.monitorToken !== null ||
      config.apiTokenNext != null)
  ) {
    fatal.push(
      "API_TOKEN, API_TOKEN_NEXT and MONITOR_TOKEN must be unset in the OIDC-only production profile.",
    );
  }

  const tokenEnabled =
    config.authnMode === "token" || config.authnMode === "token_or_oidc";
  if (tokenEnabled && config.apiToken !== null && config.apiToken.length < 32) {
    flag(
      "API_TOKEN is shorter than 32 characters — it is a single shared secret granting " +
        "conversion and ingest. Use a high-entropy value.",
    );
  }
  if (
    tokenEnabled &&
    config.apiTokenNext != null &&
    config.apiTokenNext.length < 32
  ) {
    flag(
      "API_TOKEN_NEXT is shorter than 32 characters — the rotation token grants the same access as " +
        "API_TOKEN. Use a high-entropy value.",
    );
  }
  if (
    tokenEnabled &&
    config.apiToken != null &&
    config.apiTokenNext != null &&
    config.apiToken === config.apiTokenNext
  ) {
    flag(
      "API_TOKEN and API_TOKEN_NEXT are identical — a rotation token must differ from the token " +
        "it replaces, otherwise the rotation has no effect.",
    );
  }
  if (config.monitorToken !== null && config.monitorToken.length < 32) {
    flag(
      "MONITOR_TOKEN is shorter than 32 characters — use a high-entropy value.",
    );
  }
  if (
    config.apiToken !== null &&
    config.monitorToken !== null &&
    config.apiToken === config.monitorToken
  ) {
    flag(
      "API_TOKEN and MONITOR_TOKEN are identical — the UI credential and the programmatic " +
        "credential cannot then be rotated or revoked independently.",
    );
  }
  if (config.authzEnabled !== true) {
    flag("AUTHZ_ENABLED must be true in production.");
  }
  if (config.tenantIsolationEnabled !== true) {
    flag("TENANT_ISOLATION_ENABLED must be true in production.");
  }
  // ── Row level security (ADR 0061) ───────────────────────────────
  // Tenant isolation without RLS is application-level filtering only: one
  // missing predicate in one code path leaks across tenants. The startup role
  // check refuses a superuser or BYPASSRLS connection while
  // TENANT_RLS_REQUIRED=true — disabling RLS, or disabling the requirement,
  // is exactly what would downgrade that refusal to a warning. Both are fatal
  // in production; the runtime role check itself needs the database and lives
  // in index.ts. Mirrors Search's gate.
  if (config.tenantIsolationEnabled === true && config.tenantRlsEnabled !== true) {
    flag(
      "TENANT_RLS_ENABLED=false with TENANT_ISOLATION_ENABLED=true — tenant " +
        "isolation would rely solely on application-level predicates. Enable " +
        "row level security.",
    );
  }
  if (config.tenantRlsEnabled === true && config.tenantRlsRequired !== true) {
    flag(
      "TENANT_RLS_REQUIRED=false — a superuser or BYPASSRLS connection role " +
        "would only be warned about at startup instead of refused, making " +
        "every RLS policy decorative. Keep TENANT_RLS_REQUIRED=true in production.",
    );
  }
  if (!config.defaultTenantId.trim()) {
    flag("DEFAULT_TENANT_ID must be non-empty.");
  }
  if (tokenEnabled) {
    const required = ["extract.convert", "extract.ingest"];
    const missing = required.filter(
      (scope) => !config.apiServiceScopes.includes(scope),
    );
    if (missing.length > 0) {
      flag(
        `API_SERVICE_SCOPES is missing required static-service scopes: ${missing.join(", ")}.`,
      );
    }
  }

  // ── JWT issuer pinning ────────────────────────────────────────────────────
  // Without `audience`, a token the same IdP minted for a DIFFERENT service
  // verifies here and is accepted.
  for (const [i, issuer] of config.apiOidcIssuers.entries()) {
    if (issuer.audience === undefined || issuer.audience.trim().length === 0) {
      flag(
        `API_OIDC_ISSUERS[${i}] ("${issuer.issuer}") has no "audience" — a token minted by ` +
          "the same issuer for a different service would authenticate here " +
          "(audience confusion). Set the expected aud/client_id.",
      );
    }
    if (!issuer.issuer.startsWith("https://")) {
      flag(
        `API_OIDC_ISSUERS[${i}] ("${issuer.issuer}") is not https — discovery and JWKS would be ` +
          "fetched over an unauthenticated channel.",
      );
    }
    if (config.authzEnabled && !issuer.scopesClaim) {
      flag(
        `API_OIDC_ISSUERS[${i}] must configure scopesClaim when AUTHZ_ENABLED=true.`,
      );
    }
    if (config.tenantIsolationEnabled && !issuer.tenantClaim) {
      flag(
        `API_OIDC_ISSUERS[${i}] must configure tenantClaim when TENANT_ISOLATION_ENABLED=true.`,
      );
    }
  }

  // ── Outbound credentials ──────────────────────────────────────────────────

  if (config.search !== null) {
    if (config.search.token === null && config.search.tenantTokens === null) {
      flag(
        "SEARCH_URL is configured without SEARCH_TOKEN or SEARCH_TOKEN_URL — ingest would be attempted " +
          "unauthenticated, which either fails or means Search itself is open.",
      );
    }
    // Inside one container network there is often no TLS between the services.
    // That is a decision of the operator, so it takes an explicit setting.
    const insecure = [
      ["SEARCH_URL", config.search.url, "ingest carries document content"],
      ["SEARCH_TOKEN_URL", config.search.tenantTokens?.url, "the request carries credentials"],
    ] as const;
    for (const [name, url, reason] of insecure) {
      if (!isProd || url === undefined || url.startsWith("https://")) continue;
      if (config.search.allowHttp) {
        warnings.push(`${name} is not https; SEARCH_ALLOW_HTTP=true acknowledges it. ${reason}.`);
      } else {
        fatal.push(
          `${name} must be https in production; ${reason}. On a private container network, ` +
            "acknowledge plain http with SEARCH_ALLOW_HTTP=true.",
        );
      }
    }
  }
  if (
    isProd &&
    config.visionApiKey === null &&
    !config.visionUrl.startsWith("http://")
  ) {
    // A public HTTPS endpoint with no key is almost certainly a misconfiguration;
    // an in-cluster plain-HTTP vLLM legitimately has none.
    warnings.push(
      "VISION_API_KEY is unset for a non-local VISION_URL — confirm the endpoint really is " +
        "unauthenticated rather than silently rejecting every page.",
    );
  }

  // ── Error disclosure ──────────────────────────────────────────────────────

  if (config.exposeErrorDetail) {
    flag(
      "EXPOSE_ERROR_DETAIL is enabled — internal error messages, including converter " +
        "command lines and temporary file paths, are returned to clients.",
    );
  }

  // ── Throttling / proxy / resource limits ──────────────────────────────────

  if (config.rateLimit === 0) {
    flag(
      "RATE_LIMIT is 0 — request throttling is disabled entirely on an endpoint where each " +
        "request spawns a document converter and spends model tokens.",
    );
  }
  // Declaring REPLICAS > 1 without a shared store means every replica keeps
  // its own GCRA budget: the effective service-wide limit is REPLICAS ×
  // RATE_LIMIT — and here a burst is a bill, not just load. REPLICAS defaults
  // to 1, so existing single-replica deployments are unaffected.
  if (config.replicas > 1 && !config.rateLimitRedisUrl) {
    flag(
      `REPLICAS is ${config.replicas} but RATE_LIMIT_REDIS_URL is unset — the rate ` +
        `limit (including RENDER_RATE_LIMIT) is per replica, so clients get up to ` +
        `${config.replicas}× the budget. Set RATE_LIMIT_REDIS_URL to share the ` +
        "throttle across replicas.",
    );
  }
  if (!config.trustProxy) {
    warnings.push(
      "TRUST_PROXY is disabled — behind a reverse proxy every request appears to come from " +
        "the proxy's IP, so the per-IP rate limit is shared by all clients.",
    );
  }
  if (config.maxPages === 0) {
    flag(
      "MAX_PAGES is 0 — a single upload can occupy the converter and spend model tokens " +
        "without bound. Set a ceiling that matches your document corpus.",
    );
  }
  if (config.visionBudgetPagesPerDay === 0) {
    warnings.push(
      "VISION_BUDGET_PAGES_PER_DAY is 0 — the per-tenant daily vision-page budget is " +
        "disabled. The per-job token budget caps one job, but a tenant running many jobs " +
        "has no ceiling on its aggregate daily model spend (requirement 5.8).",
    );
  }
  if (config.visionTimeoutMs === 0) {
    flag(
      "VISION_TIMEOUT_MS is 0 — a stalled model connection holds a conversion slot forever.",
    );
  }
  if (config.subprocessTimeoutMs === 0) {
    flag(
      "SUBPROCESS_TIMEOUT_MS is 0 — a hung LibreOffice or poppler invocation holds a " +
        "conversion slot and its job indefinitely. Requirement 5.5: a positive timeout " +
        "is mandatory in production.",
    );
  }

  // ── Server-side request forgery ───────────────────────────────────────────
  // X-Callback-URL makes this service issue a request to an address the caller
  // chose. Link-local and metadata addresses are always refused, but everything
  // else the container can reach is fair game without an allowlist.
  if (config.callbackAllowedHosts.length === 0) {
    flag(
      "CALLBACK_ALLOWED_HOSTS is empty — X-Callback-URL may target any public host, which is " +
        "a blind server-side request forgery primitive towards the internet, and internal " +
        "receivers are refused. List the hosts your orchestrator actually uses.",
    );
  }
  // The `source_url` pull is the same SSRF primitive, and is only reachable when
  // the v2 upload routes are mounted (i.e. a database is configured). With the
  // routes live, an empty allowlist fails closed in production.
  if (config.database !== null && config.sourceUrl.allowedHosts.length === 0) {
    flag(
      "SOURCE_URL_ALLOWED_HOSTS is empty — a v2 upload's source_url may target any host this " +
        "container can reach, which is a server-side request forgery primitive. List the hosts " +
        "your sources actually come from.",
    );
  }

  // ── Converter isolation ───────────────────────────────────────────────────
  // CONVERTER_MODE=local runs LibreOffice (and the HTML/office pipeline) as a
  // subprocess of this service, inside its network namespace and file system.
  // For HTML that is the dangerous case: the page's own markup decides what the
  // converter loads (http:// as well as file://), and the reference
  // neutraliser is a deny-list, not a boundary. So in production a local
  // converter is refused unless the operator acknowledges it explicitly with
  // CONVERTER_ALLOW_LOCAL_HTML=true (then it stays a warning, because the
  // in-process mode is the documented single-container deployment shape).
  // The isolated mode runs the converter in a separate container.
  if (config.converterMode === "local") {
    const message =
      "CONVERTER_MODE is local — LibreOffice converts documents, HTML pages included, inside " +
      "this service's container, so a converter escape or a missed reference in an HTML page " +
      "is container access (SSRF, local file read). Run CONVERTER_MODE=isolated (requirement " +
      "5.7), or acknowledge the risk explicitly with CONVERTER_ALLOW_LOCAL_HTML=true.";
    if (config.converterAllowLocalHtml) {
      if (isProd) {
        warnings.push(
          "CONVERTER_ALLOW_LOCAL_HTML=true acknowledges the in-process converter. " + message,
        );
      }
    } else {
      // Fatal in production; a warning in staging and development so the same
      // configuration surfaces the finding before it is promoted.
      flag(message);
    }
  }
  // ── Persistence ───────────────────────────────────────────────────────────
  // Without a database the service runs the v1 synchronous paths only: no
  // persistent, resumable v2 jobs, no resumable uploads and no source_url
  // pulls. A legitimate deployment shape, so a warning rather than a failure.
  if (isProd && config.database === null) {
    warnings.push(
      "EXTRACT_DATABASE_URL is unset — v2 jobs, resumable uploads and source_url pulls are " +
        "disabled, and an interrupted conversion cannot resume. Configure it for large documents.",
    );
  }

  // ── Retention ─────────────────────────────────────────────────────────────
  // A finished job keeps the persisted model response of every page and the
  // outboxes. Without a retention rule they live as long as the database does.
  if (isProd && config.database !== null && config.jobRetentionDays === 0) {
    warnings.push(
      "JOB_RETENTION_DAYS is 0 — finished jobs (page content in the persisted model responses) " +
        "are kept forever. Set a retention period that matches your records of processing; " +
        "DELETE /v2/documents and POST /v1/erasure remove a document's jobs on request.",
    );
  }
  return { fatal, warnings, environment };
}
