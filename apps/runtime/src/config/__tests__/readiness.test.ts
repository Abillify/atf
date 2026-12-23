// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for checkProductionReadiness() — the secure-defaults gate.
 */

import { describe, test, expect } from "bun:test";
import { checkApprovalRuleFindings, checkCompliancePolicyRequirement, checkProductionReadiness, checkToolAuthzPolicyRequirement, type AppConfig } from "../index.js";

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    flowsDir: "./flows",
    monitoringTransport: "sse",
    mcpServers: [],
    corsOrigins: ["https://app.example.com"],
    monitoringAuthRequired: true,
    monitoringTicketSecret: "test-monitoring-ticket-secret",
    debugCaptureRequestTokens: false,
    logLevel: "error",
    maxToolSteps: 5,
    maxConcurrentExecutions: 50,
    jwtSecret: "shhh",
    metricsAuthRequired: true,
    metricsEnabled: true,
    ...overrides,
  };
}

function productionConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return baseConfig({
    appEnv: "production",
    authnMode: "oidc",
    authzEnabled: true,
    tenantIsolationEnabled: true,
    oidcIssuer: "https://idp.example.com/application/o/aiperator/",
    oidcAudience: "aiperator",
    jwtSecret: undefined,
    tenantRlsEnabled: true,
    tenantRlsRequired: true,
    databaseOperatorUrl: "postgres://operator@example/db",
    ...overrides,
  });
}

describe("checkProductionReadiness", () => {
  test("several trusted issuers with tenant isolation need JWT_ISSUER_TENANTS", () => {
    const extra = {
      inferenceExtraOidcIssuers: [
        { issuer: "https://idp.example.com/application/o/taiga/", audience: "taiga" },
      ],
    };
    const unbound = checkProductionReadiness(productionConfig(extra));
    expect(unbound.fatal.some((f) => f.includes("JWT_ISSUER_TENANTS"))).toBe(true);
    const bound = checkProductionReadiness(
      productionConfig({
        ...extra,
        jwtIssuerTenants: {
          "https://idp.example.com/application/o/aiperator/": ["*"],
          "https://idp.example.com/application/o/taiga/": ["taiga"],
        },
      }),
    );
    expect(bound.fatal.some((f) => f.includes("JWT_ISSUER_TENANTS"))).toBe(false);
  });

  test("warns on an explicit opt-out of taint approval or spotlighting in production, not on the defaults", () => {
    const taintOff = checkProductionReadiness(productionConfig({ taintWriteToolsRequireApproval: false }));
    expect(taintOff.warnings.some((w) => w.includes("TAINT_WRITE_TOOLS_REQUIRE_APPROVAL=false"))).toBe(true);
    const legacy = checkProductionReadiness(productionConfig({ retrievalContextMode: "legacy" }));
    expect(legacy.warnings.some((w) => w.includes("RETRIEVAL_CONTEXT_MODE=legacy"))).toBe(true);
    const unset = checkProductionReadiness(productionConfig());
    expect(unset.warnings.some((w) => w.includes("TAINT_WRITE_TOOLS") || w.includes("RETRIEVAL_CONTEXT_MODE"))).toBe(false);
  });

  test("warns on an explicit opt-out of the 0.38 taint defaults, not on the defaults", () => {
    // ADR 0063: production resolves unset to on-untrusted-source / on, so a
    // loaded production config must stay clean; only an explicit downgrade
    // warns.
    const unset = checkProductionReadiness(productionConfig());
    expect(
      unset.warnings.some(
        (w) => w.includes("TAINT_MODE=on-finding") || w.includes("TAINT_AGENT_HARNESS=off"),
      ),
    ).toBe(false);
    const modeOff = checkProductionReadiness(productionConfig({ taintMode: "on-finding" }));
    expect(modeOff.warnings.some((w) => w.includes("TAINT_MODE=on-finding"))).toBe(true);
    const harnessOff = checkProductionReadiness(productionConfig({ taintAgentHarness: "off" }));
    expect(harnessOff.warnings.some((w) => w.includes("TAINT_AGENT_HARNESS=off"))).toBe(true);
  });

  test("warns when the indirect-injection scan is switched off in production", () => {
    const off = checkProductionReadiness(productionConfig({ toolOutputValidatorEnabled: false }));
    expect(off.warnings.some((w) => w.includes("TOOL_OUTPUT_VALIDATOR_ENABLED=false"))).toBe(true);
    const unset = checkProductionReadiness(productionConfig());
    expect(unset.warnings.some((w) => w.includes("TOOL_OUTPUT_VALIDATOR_ENABLED"))).toBe(false);
  });

  test("a hardened production config has no fatal issues", () => {
    const { fatal } = checkProductionReadiness(productionConfig());
    expect(fatal).toEqual([]);
  });

  test("warns in production when AUDIT_ANCHOR_FILE is unset (Req 1.8)", () => {
    const { warnings } = checkProductionReadiness(productionConfig());
    expect(
      warnings.some((w) => w.includes("AUDIT_ANCHOR_FILE is not set")),
    ).toBe(true);
  });

  test("the anchor warning recommends the Ed25519 evidence key, not the HMAC secret alone", () => {
    const { warnings } = checkProductionReadiness(productionConfig());
    const warning = warnings.find((w) => w.includes("AUDIT_ANCHOR_FILE is not set")) ?? "";
    expect(warning).toContain(
      "Configure AUDIT_ANCHOR_FILE (with EVIDENCE_SIGNING_KEY, Ed25519; AUDIT_ANCHOR_SECRET only for legacy HMAC anchors)",
    );
  });

  test("no anchor warning when AUDIT_ANCHOR_FILE is configured", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        auditAnchorFile: "/var/lib/aiperator/audit-anchors.jsonl",
        auditAnchorSecret: "anchor-secret",
      }),
    );
    expect(
      warnings.some((w) => w.includes("AUDIT_ANCHOR_FILE is not set")),
    ).toBe(false);
  });

  test("no anchor warning outside production", () => {
    const { warnings } = checkProductionReadiness(
      baseConfig({ appEnv: "development" }),
    );
    expect(
      warnings.some((w) => w.includes("AUDIT_ANCHOR_FILE is not set")),
    ).toBe(false);
  });

  test("warns in production when AUDIT_PSEUDONYM_PEPPER is unset", () => {
    const { warnings } = checkProductionReadiness(productionConfig());
    expect(
      warnings.some((w) => w.includes("AUDIT_PSEUDONYM_PEPPER is not set")),
    ).toBe(true);
  });

  test("no pseudonym pepper warning when AUDIT_PSEUDONYM_PEPPER is configured", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        auditPseudonymPepper: "p".repeat(32),
      }),
    );
    expect(
      warnings.some((w) => w.includes("AUDIT_PSEUDONYM_PEPPER is not set")),
    ).toBe(false);
  });

  test("no pseudonym pepper warning outside production", () => {
    const { warnings } = checkProductionReadiness(
      baseConfig({ appEnv: "development" }),
    );
    expect(
      warnings.some((w) => w.includes("AUDIT_PSEUDONYM_PEPPER is not set")),
    ).toBe(false);
  });

  test("warns about process-local media and receipt state when several replicas run", () => {
    const single = checkProductionReadiness(
      productionConfig({ replicas: 1, embedSearchFigures: true, mediaBaseUrl: "https://atf.example.com", decisionReceiptsEnabled: true }),
    );
    expect(single.warnings.some((w) => w.includes("per-process media store"))).toBe(false);
    const many = checkProductionReadiness(
      productionConfig({ replicas: 3, embedSearchFigures: true, mediaBaseUrl: "https://atf.example.com", decisionReceiptsEnabled: true }),
    );
    expect(many.warnings.some((w) => w.includes("per-process media store"))).toBe(true);
    expect(many.warnings.some((w) => w.includes("transparency log numbers its leaves and builds its tree per process"))).toBe(true);
    // With a database the log is shared through receipt_log (ADR 0039).
    const shared = checkProductionReadiness(
      productionConfig({ replicas: 3, decisionReceiptsEnabled: true, databaseUrl: "postgres://db/atf" }),
    );
    expect(shared.warnings.some((w) => w.includes("transparency log"))).toBe(false);
    const unrelated = checkProductionReadiness(productionConfig({ replicas: 3 }));
    expect(unrelated.warnings.some((w) => w.includes("per-process media store"))).toBe(false);
    expect(unrelated.warnings.some((w) => w.includes("transparency log"))).toBe(false);
  });

  test("warns outside production when AUTHN_MODE=disabled", () => {
    const dev = checkProductionReadiness(baseConfig({ appEnv: "development", authnMode: "disabled" }));
    expect(dev.warnings.some((w) => w.includes("AUTHN_MODE=disabled: every endpoint"))).toBe(true);
    const secured = checkProductionReadiness(baseConfig({ appEnv: "development", authnMode: "oidc" }));
    expect(secured.warnings.some((w) => w.includes("AUTHN_MODE=disabled: every endpoint"))).toBe(false);
    // Production keeps refusing it (fatal), not just warning.
    const prod = checkProductionReadiness(productionConfig({ authnMode: "disabled" }));
    expect(prod.fatal.length).toBeGreaterThan(0);
  });

  test("warns in production when EGRESS_ALLOWED_HOSTS is empty", () => {
    const open = checkProductionReadiness(productionConfig());
    expect(open.warnings.some((w) => w.includes("EGRESS_ALLOWED_HOSTS is empty"))).toBe(true);
    expect(open.fatal.some((w) => w.includes("EGRESS_ALLOWED_HOSTS"))).toBe(false);
    const pinned = checkProductionReadiness(
      productionConfig({ egressAllowedHosts: ["api.openai.com", ".svc.cluster.local"] }),
    );
    expect(pinned.warnings.some((w) => w.includes("EGRESS_ALLOWED_HOSTS"))).toBe(false);
    const dev = checkProductionReadiness(baseConfig({ appEnv: "development" }));
    expect(dev.warnings.some((w) => w.includes("EGRESS_ALLOWED_HOSTS"))).toBe(false);
  });

  test("regulated preset in production makes the three controls fatal", () => {
    const { fatal, warnings } = checkProductionReadiness(
      productionConfig({ profile: "regulated" }),
    );
    expect(
      fatal.filter((f) => f.startsWith('Preset "regulated" in production: ')),
    ).toHaveLength(3);
    expect(
      fatal.some((f) => f.includes("AUDIT_ANCHOR_FILE is not set")),
    ).toBe(true);
    expect(
      fatal.some((f) => f.includes("EGRESS_ALLOWED_HOSTS is empty")),
    ).toBe(true);
    expect(
      fatal.some((f) => f.includes("EVIDENCE_SIGNING_KEY is not set")),
    ).toBe(true);
    // The findings moved from warnings to fatal, they are not reported twice.
    expect(
      warnings.some(
        (w) =>
          w.includes("AUDIT_ANCHOR_FILE is not set") ||
          w.includes("EGRESS_ALLOWED_HOSTS is empty"),
      ),
    ).toBe(false);
  });

  test("regulated-multitenant preset is fatal too; a complete config is not", () => {
    const bare = checkProductionReadiness(
      productionConfig({ profile: "regulated-multitenant" }),
    );
    expect(
      bare.fatal.filter((f) =>
        f.startsWith('Preset "regulated-multitenant" in production: '),
      ),
    ).toHaveLength(3);
    const complete = checkProductionReadiness(
      productionConfig({
        profile: "regulated-multitenant",
        auditAnchorFile: "/var/lib/aiperator/audit-anchors.jsonl",
        egressAllowedHosts: ["api.openai.com"],
        evidenceSigningKey: "a-base64-or-pem-ed25519-key-value",
      }),
    );
    expect(
      complete.fatal.some((f) => f.includes("Preset ")),
    ).toBe(false);
  });

  test("missing evidence key is fatal under the preset even without HMAC secrets", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({
        profile: "regulated",
        auditAnchorFile: "/var/lib/aiperator/audit-anchors.jsonl",
        egressAllowedHosts: ["api.openai.com"],
      }),
    );
    expect(
      fatal.some(
        (f) =>
          f.startsWith('Preset "regulated" in production: ') &&
          f.includes("EVIDENCE_SIGNING_KEY is not set"),
      ),
    ).toBe(true);
  });

  test("production without a preset keeps the three findings as warnings", () => {
    const { fatal, warnings } = checkProductionReadiness(
      productionConfig({
        auditAnchorSecret: "anchor-secret-at-least-16-chars",
      }),
    );
    expect(fatal.some((f) => f.includes("Preset "))).toBe(false);
    expect(
      warnings.some((w) => w.includes("AUDIT_ANCHOR_FILE is not set")),
    ).toBe(true);
    expect(
      warnings.some((w) => w.includes("EGRESS_ALLOWED_HOSTS is empty")),
    ).toBe(true);
    expect(
      warnings.some((w) => w.includes("cannot verify it independently")),
    ).toBe(true);
  });

  test("warns in production when the evidence chain is HMAC-only (ADR 0030)", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        auditAnchorFile: "/var/lib/aiperator/audit-anchors.jsonl",
        auditAnchorSecret: "anchor-secret-at-least-16-chars",
      }),
    );
    expect(
      warnings.some((w) => w.includes("cannot verify it independently")),
    ).toBe(true);
  });

  test("no HMAC warning when EVIDENCE_SIGNING_KEY is configured", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        auditAnchorFile: "/var/lib/aiperator/audit-anchors.jsonl",
        auditAnchorSecret: "anchor-secret-at-least-16-chars",
        evidenceSigningKey: "a-base64-or-pem-ed25519-key-value",
      }),
    );
    expect(
      warnings.some((w) => w.includes("cannot verify it independently")),
    ).toBe(false);
  });

  test("no HMAC warning when the evidence chain is inactive entirely", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        auditAnchorFile: "/var/lib/aiperator/audit-anchors.jsonl",
      }),
    );
    expect(
      warnings.some((w) => w.includes("cannot verify it independently")),
    ).toBe(false);
  });

  test("warns in production when API_KEY_PEPPER is unset (Req 7.9)", () => {
    const { warnings } = checkProductionReadiness(productionConfig());
    expect(warnings.some((w) => w.includes("API_KEY_PEPPER is not set"))).toBe(
      true,
    );
  });

  test("no pepper warning when API_KEY_PEPPER is configured", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({ apiKeyPepper: "s3cret-pepper" }),
    );
    expect(warnings.some((w) => w.includes("API_KEY_PEPPER is not set"))).toBe(
      false,
    );
  });

  test("no pepper warning outside production", () => {
    const { warnings } = checkProductionReadiness(
      baseConfig({ appEnv: "development" }),
    );
    expect(warnings.some((w) => w.includes("API_KEY_PEPPER is not set"))).toBe(
      false,
    );
  });

  test("HS256 transaction tokens are fatal in production since 0.38 (ADR 0063)", () => {
    const { fatal, warnings } = checkProductionReadiness(
      productionConfig(),
      undefined,
      { AGENT_TRANSACTION_SECRET: "0".repeat(32) },
    );
    const message = fatal.find((f) => f.includes("HS256")) ?? "";
    expect(fatal.some((f) => f.includes("not supported in production"))).toBe(
      true,
    );
    // The message must name exactly what to set and where the runbook is.
    expect(message).toContain("TRANSACTION_SIGNING_ALG=EdDSA");
    expect(message).toContain("TRANSACTION_SIGNING_KEY");
    expect(message).toContain("TRANSACTION_SIGNING_KEY_FILE");
    expect(message).toContain("docs/runbooks/transaction-token-rotation.md");
    expect(warnings.some((w) => w.includes("signed with HS256"))).toBe(false);
  });

  test("HS256 transaction tokens only warn outside production (ADR 0063)", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({ appEnv: "staging" }),
      undefined,
      { AGENT_TRANSACTION_SECRET: "0".repeat(32) },
    );
    expect(fatal).toEqual([]);
    const warning = warnings.find((w) => w.includes("signed with HS256")) ?? "";
    expect(warning).toContain("deprecated outside production");
    expect(warning).toContain("removed in 1.0.0");
  });

  test("no HS256 warning for asymmetric transaction signing (Req 7.11)", () => {
    const { fatal, warnings } = checkProductionReadiness(
      productionConfig(),
      undefined,
      {
        TRANSACTION_SIGNING_ALG: "ES256",
        // Synthetic PEM, assembled so the public-tree scanner does not flag it.
        TRANSACTION_SIGNING_KEY: [
          "-----BEGIN",
          "PRIVATE KEY-----\nabc\n-----END",
          "PRIVATE KEY-----",
        ].join(" "),
      },
    );
    expect(fatal.some((f) => f.includes("HS256"))).toBe(false);
    expect(warnings.some((w) => w.includes("signed with HS256"))).toBe(false);
  });

  test("no HS256 warning when transaction signing is unconfigured", () => {
    const { fatal, warnings } = checkProductionReadiness(
      productionConfig(),
      undefined,
      {},
    );
    expect(fatal.some((f) => f.includes("HS256"))).toBe(false);
    expect(warnings.some((w) => w.includes("signed with HS256"))).toBe(false);
  });

  // Sender constraint (ADR 0070 (c)): `none` in production with
  // tenant isolation warns; every other combination stays quiet.
  const asymmetricEnv = {
    TRANSACTION_SIGNING_ALG: "ES256",
    // Synthetic PEM, assembled so the public-tree scanner does not flag it.
    TRANSACTION_SIGNING_KEY: [
      "-----BEGIN",
      "PRIVATE KEY-----\nabc\n-----END",
      "PRIVATE KEY-----",
    ].join(" "),
  };
  test("TRANSACTION_TOKEN_BINDING=none warns in production with tenant isolation", () => {
    const { fatal, warnings } = checkProductionReadiness(
      productionConfig(),
      undefined,
      { ...asymmetricEnv, TRANSACTION_TOKEN_BINDING: "none" },
    );
    expect(fatal).toEqual([]);
    const warning =
      warnings.find((w) => w.includes("TRANSACTION_TOKEN_BINDING=none")) ?? "";
    expect(warning).toContain("no sender constraint");
    expect(warning).toContain("TRANSACTION_TOKEN_BINDING=mtls");
    expect(warning).toContain("docs/adr/0070");
  });
  test("no binding warning when the mode is implicit or explicit dpop", () => {
    for (const binding of [undefined, "dpop", "mtls"]) {
      const { warnings } = checkProductionReadiness(
        productionConfig(),
        undefined,
        {
          ...asymmetricEnv,
          ...(binding !== undefined ? { TRANSACTION_TOKEN_BINDING: binding } : {}),
          ...(binding === "mtls" ? { TLS_CLIENT_CERT_FILE: "/run/secrets/svid.pem" } : {}),
        },
      );
      expect(
        warnings.some((w) => w.includes("TRANSACTION_TOKEN_BINDING=none")),
      ).toBe(false);
    }
  });
  test("no binding warning without tenant isolation or outside production", () => {
    const noIsolation = checkProductionReadiness(
      productionConfig({ tenantIsolationEnabled: false }),
      undefined,
      { ...asymmetricEnv, TRANSACTION_TOKEN_BINDING: "none" },
    );
    expect(
      noIsolation.warnings.some((w) =>
        w.includes("TRANSACTION_TOKEN_BINDING=none"),
      ),
    ).toBe(false);
    const staging = checkProductionReadiness(
      baseConfig({ appEnv: "staging" }),
      undefined,
      { ...asymmetricEnv, TRANSACTION_TOKEN_BINDING: "none" },
    );
    expect(
      staging.warnings.some((w) =>
        w.includes("TRANSACTION_TOKEN_BINDING=none"),
      ),
    ).toBe(false);
  });
  test("an invalid TRANSACTION_TOKEN_BINDING is fatal (fail loudly)", () => {
    const { fatal } = checkProductionReadiness(productionConfig(), undefined, {
      ...asymmetricEnv,
      TRANSACTION_TOKEN_BINDING: "tls",
    });
    expect(
      fatal.some((f) => f.includes("TRANSACTION_TOKEN_BINDING")),
    ).toBe(true);
  });

  test("ES256 without TRANSACTION_SIGNING_KEY is fatal in production (Req 7.11)", () => {
    const { fatal } = checkProductionReadiness(productionConfig(), undefined, {
      TRANSACTION_SIGNING_ALG: "ES256",
    });
    expect(
      fatal.some((f) => f.includes("Transaction signing configuration")),
    ).toBe(true);
  });

  test("rejects anonymous authentication with active tenant isolation", () => {
    const report = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        authnMode: "disabled",
        tenantIsolationEnabled: true,
      }),
    );
    expect(
      report.fatal.some((finding) =>
        finding.includes("AUTHN_MODE=disabled cannot be used"),
      ),
    ).toBe(true);
  });

  // Req 7.4: the legacy mode (AUTHN_MODE unset) is a development-only
  // convenience — production startup must be blocked.
  test("legacy mode (AUTHN_MODE unset) is fatal in production", () => {
    const report = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
    );
    expect(
      report.fatal.some((finding) =>
        finding.includes("Production requires AUTHN_MODE=oidc"),
      ),
    ).toBe(true);
    expect(
      report.warnings.some((w) => w.includes("AUTHN_MODE is not set")),
    ).toBe(true);
  });

  test("legacy mode stays allowed in development", () => {
    const report = checkProductionReadiness(
      baseConfig({ appEnv: "development" }),
    );
    expect(report.fatal.some((finding) => finding.includes("AUTHN_MODE"))).toBe(
      false,
    );
  });

  test("wildcard CORS is fatal in production, warning in development", () => {
    const prod = checkProductionReadiness(
      baseConfig({ appEnv: "production", corsOrigins: ["*"] }),
    );
    expect(prod.fatal.some((f) => f.includes("CORS"))).toBe(true);

    const dev = checkProductionReadiness(
      baseConfig({ appEnv: "development", corsOrigins: ["*"] }),
    );
    expect(dev.fatal).toEqual([]);
    expect(dev.warnings.some((w) => w.includes("CORS"))).toBe(true);
  });

  test("public monitoring is fatal in production", () => {
    const prod = checkProductionReadiness(
      baseConfig({ appEnv: "production", monitoringAuthRequired: false }),
    );
    expect(prod.fatal.some((f) => f.includes("MONITORING_AUTH"))).toBe(true);
  });

  test("format-only JWT is fatal in production", () => {
    const prod = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        jwtSecret: undefined,
        jwtJwksUrl: undefined,
      }),
    );
    expect(prod.fatal.some((f) => f.includes("JWT"))).toBe(true);
  });

  test("raw token capture is fatal in production, warning in development", () => {
    const prod = checkProductionReadiness(
      baseConfig({ appEnv: "production", debugCaptureRequestTokens: true }),
    );
    expect(
      prod.fatal.some((f) => f.includes("DEBUG_CAPTURE_REQUEST_TOKENS")),
    ).toBe(true);

    const dev = checkProductionReadiness(
      baseConfig({ appEnv: "development", debugCaptureRequestTokens: true }),
    );
    expect(dev.fatal).toEqual([]);
    expect(
      dev.warnings.some((w) => w.includes("DEBUG_CAPTURE_REQUEST_TOKENS")),
    ).toBe(true);
  });

  test("development never produces fatal issues (with explicit unverified-JWT opt-in)", () => {
    const dev = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        corsOrigins: ["*"],
        monitoringAuthRequired: false,
        jwtSecret: undefined,
        jwtJwksUrl: undefined,
        allowUnverifiedJwt: true,
      }),
    );
    expect(dev.fatal).toEqual([]);
    expect(dev.warnings.length).toBeGreaterThan(0);
  });

  test("format-only JWT is fatal in development unless JWT_ALLOW_UNVERIFIED is set", () => {
    // Secure default: no verifier + no opt-in → fatal even in development.
    const strict = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        jwtSecret: undefined,
        jwtJwksUrl: undefined,
      }),
    );
    expect(strict.fatal.some((f) => f.includes("JWT"))).toBe(true);

    // Explicit opt-in downgrades it to a warning in development.
    const optedIn = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        jwtSecret: undefined,
        jwtJwksUrl: undefined,
        allowUnverifiedJwt: true,
      }),
    );
    expect(optedIn.fatal).toEqual([]);
    expect(
      optedIn.warnings.some((w) => w.includes("JWT_ALLOW_UNVERIFIED")),
    ).toBe(true);
  });

  test("JWT_ALLOW_UNVERIFIED=true is still fatal in production", () => {
    const prod = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        jwtSecret: undefined,
        jwtJwksUrl: undefined,
        allowUnverifiedJwt: true,
      }),
    );
    expect(prod.fatal.some((f) => f.includes("JWT_ALLOW_UNVERIFIED"))).toBe(
      true,
    );
  });

  test("tool-authz fail-open emits a production warning; fail-closed clears it", () => {
    const open = checkProductionReadiness(baseConfig({ appEnv: "production" }));
    expect(
      open.warnings.some((w) => w.includes("TOOL_AUTHZ_FAIL_CLOSED")),
    ).toBe(true);

    const closed = checkProductionReadiness(
      baseConfig({ appEnv: "production", toolAuthzFailClosed: true }),
    );
    expect(
      closed.warnings.some((w) => w.includes("TOOL_AUTHZ_FAIL_CLOSED")),
    ).toBe(false);
  });

  test("JWT_REQUIRE_VERIFICATION=true without a verifier is fatal in any environment", () => {
    const dev = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        jwtSecret: undefined,
        jwtJwksUrl: undefined,
        oidcIssuer: undefined,
        requireJwtVerification: true,
      }),
    );
    expect(dev.fatal.some((f) => f.includes("JWT_REQUIRE_VERIFICATION"))).toBe(
      true,
    );

    const prod = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        jwtSecret: undefined,
        jwtJwksUrl: undefined,
        oidcIssuer: undefined,
        requireJwtVerification: true,
      }),
    );
    // Both the "format-only" fatal AND the "JWT_REQUIRE_VERIFICATION" fatal appear.
    expect(
      prod.fatal.filter((f) => f.includes("JWT")).length,
    ).toBeGreaterThanOrEqual(1);
  });

  test("JWT_REQUIRE_VERIFICATION=true with a configured verifier does not produce additional errors", () => {
    const result = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        jwtSecret: "my-secret",
        requireJwtVerification: true,
      }),
    );
    expect(
      result.fatal.some((f) => f.includes("JWT_REQUIRE_VERIFICATION")),
    ).toBe(false);
  });

  test("TENANT_RLS_ENABLED=true without DATABASE_OPERATOR_URL is fatal in production", () => {
    const prod = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        tenantRlsEnabled: true,
        databaseOperatorUrl: undefined,
      }),
    );
    expect(prod.fatal.some((f) => f.includes("DATABASE_OPERATOR_URL"))).toBe(
      true,
    );
  });

  test("TENANT_RLS_ENABLED=true without DATABASE_OPERATOR_URL is a warning in development", () => {
    const dev = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        tenantRlsEnabled: true,
        databaseOperatorUrl: undefined,
      }),
    );
    expect(dev.fatal.some((f) => f.includes("DATABASE_OPERATOR_URL"))).toBe(
      false,
    );
    expect(dev.warnings.some((w) => w.includes("DATABASE_OPERATOR_URL"))).toBe(
      true,
    );
  });

  test("TENANT_RLS_ENABLED=true with DATABASE_OPERATOR_URL set produces no RLS warning", () => {
    const result = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        tenantRlsEnabled: true,
        databaseOperatorUrl: "postgres://op_user:pw@localhost:5432/aiperator",
      }),
    );
    expect(result.fatal.some((f) => f.includes("DATABASE_OPERATOR_URL"))).toBe(
      false,
    );
  });
});

describe("checkProductionReadiness — RLS onboarding tenantCount hint", () => {
  test("fatal RLS message mentions the tenant count when provided and >1", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
      { storeBacking: "redis", rlsVerified: false, tenantCount: 7 },
    );
    const msg = result.fatal.find((f) => f.includes("RLS"));
    expect(msg).toBeDefined();
    expect(msg).toContain("7 tenants");
    expect(msg).toContain("rls-setup");
  });

  test("fatal RLS message omits the tenant hint when tenantCount is 1 or undefined", () => {
    const single = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
      { storeBacking: "redis", rlsVerified: false, tenantCount: 1 },
    );
    expect(single.fatal.find((f) => f.includes("RLS"))).not.toContain("tenants");

    const none = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
      { storeBacking: "redis", rlsVerified: false },
    );
    expect(none.fatal.find((f) => f.includes("RLS"))).not.toContain("tenants");
  });

  test("opt-out warning also mentions tenant count when multi-tenant", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production", tenantRlsRequired: false }),
      { storeBacking: "redis", rlsVerified: false, tenantCount: 3 },
    );
    const warn = result.warnings.find((w) => w.includes("TENANT_RLS opt-out"));
    expect(warn).toBeDefined();
    expect(warn).toContain("3 tenants");
  });
});

describe("checkProductionReadiness — autopilot governance", () => {
  test("AUTOPILOT_REQUIRE_APPROVAL=false in production with autopilot active is a warning", () => {
    const result = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        redTeamEnabled: true,
        optimizerEnabled: true,
        autopilotRequireApproval: false,
      }),
    );
    const warn = result.warnings.find((w) =>
      w.includes("AUTOPILOT_REQUIRE_APPROVAL"),
    );
    expect(warn).toBeDefined();
    expect(warn).toContain("automatically route canary traffic");
  });

  test("no warning when autopilot is not active (red-team or optimizer disabled)", () => {
    const result = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        redTeamEnabled: true,
        optimizerEnabled: false,
        autopilotRequireApproval: false,
      }),
    );
    expect(
      result.warnings.some((w) => w.includes("AUTOPILOT_REQUIRE_APPROVAL")),
    ).toBe(false);
  });

  test("no warning when autopilot is active but requireApproval is left at its safe default", () => {
    const result = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        redTeamEnabled: true,
        optimizerEnabled: true,
      }),
    );
    expect(
      result.warnings.some((w) => w.includes("AUTOPILOT_REQUIRE_APPROVAL")),
    ).toBe(false);
  });

  test("no warning in development even with autopilot active and auto-promote enabled", () => {
    const result = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        redTeamEnabled: true,
        optimizerEnabled: true,
        autopilotRequireApproval: false,
      }),
    );
    expect(
      result.warnings.some((w) => w.includes("AUTOPILOT_REQUIRE_APPROVAL")),
    ).toBe(false);
  });
});

describe("checkProductionReadiness — cluster-state & RLS (Req 2.2, 2.3, 3.1)", () => {
  test("in-memory backing is fatal in production", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
      {
        storeBacking: "memory",
        rlsVerified: true,
      },
    );
    expect(
      result.fatal.some((f) => f.includes("In-Memory store backing")),
    ).toBe(true);
  });

  test("in-memory backing is a warning (with state names + scaling risk) in development", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "development" }),
      {
        storeBacking: "memory",
        rlsVerified: true,
      },
    );
    expect(result.fatal.some((f) => f.includes("In-Memory"))).toBe(false);
    const warn = result.warnings.find((w) =>
      w.includes("In-Memory store backing"),
    );
    expect(warn).toBeDefined();
    // Must mention state names
    expect(warn).toContain("Rate-Limit");
    expect(warn).toContain("Semaphore");
    expect(warn).toContain("Approval-Log");
    expect(warn).toContain("Monitoring-History");
    expect(warn).toContain("Semantic-Cache");
    // Must mention scaling risk
    expect(warn).toContain("Scaling risk");
  });

  test("redis backing produces no in-memory warning or fatal", () => {
    const prod = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
      {
        storeBacking: "redis",
        rlsVerified: true,
      },
    );
    expect(prod.fatal.some((f) => f.includes("In-Memory"))).toBe(false);
    expect(prod.warnings.some((w) => w.includes("In-Memory"))).toBe(false);

    const dev = checkProductionReadiness(
      baseConfig({ appEnv: "development" }),
      {
        storeBacking: "redis",
        rlsVerified: true,
      },
    );
    expect(dev.fatal.some((f) => f.includes("In-Memory"))).toBe(false);
    expect(dev.warnings.some((w) => w.includes("In-Memory"))).toBe(false);
  });

  test("postgres backing produces no in-memory warning or fatal", () => {
    const prod = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
      {
        storeBacking: "postgres",
        rlsVerified: true,
      },
    );
    expect(prod.fatal.some((f) => f.includes("In-Memory"))).toBe(false);
  });

  test("RLS not verified is fatal in production", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
      {
        storeBacking: "redis",
        rlsVerified: false,
      },
    );
    expect(result.fatal.some((f) => f.includes("RLS"))).toBe(true);
  });

  test("RLS not verified emits NO warning in non-production when cluster store is correctly configured", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "development" }),
      {
        storeBacking: "redis",
        rlsVerified: false,
      },
    );
    expect(
      result.warnings.some(
        (w) => w.includes("RLS") && w.includes("not verified"),
      ),
    ).toBe(false);
  });

  test("RLS not verified emits a warning in non-production when backing is memory", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "development" }),
      {
        storeBacking: "memory",
        rlsVerified: false,
      },
    );
    expect(
      result.warnings.some(
        (w) => w.includes("RLS") && w.includes("not verified"),
      ),
    ).toBe(true);
  });

  test("RLS verified produces no RLS fatal or warning", () => {
    const prod = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
      {
        storeBacking: "redis",
        rlsVerified: true,
      },
    );
    expect(
      prod.fatal.some((f) => f.includes("RLS") && f.includes("not verified")),
    ).toBe(false);
    expect(
      prod.warnings.some(
        (w) => w.includes("RLS") && w.includes("not verified"),
      ),
    ).toBe(false);
  });

  test("omitting clusterState skips cluster/RLS checks (backward compatibility)", () => {
    const prod = checkProductionReadiness(baseConfig({ appEnv: "production" }));
    // No in-memory or RLS cluster-state fatal issues when context is omitted
    expect(prod.fatal.some((f) => f.includes("In-Memory store backing"))).toBe(
      false,
    );
    expect(
      prod.fatal.some((f) => f.includes("RLS") && f.includes("not verified")),
    ).toBe(false);
  });
});

describe("checkProductionReadiness — opt-out flags (Req 2.3, 3.5, 18.3)", () => {
  // ── CLUSTER_STATE_OPT_OUT ──────────────────────────────────────────────────
  test("CLUSTER_STATE_OPT_OUT=true downgrades in-memory fatal to warning in production", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production", clusterStateOptOut: true }),
      { storeBacking: "memory", rlsVerified: true },
    );
    // Should NOT be fatal anymore
    expect(
      result.fatal.some((f) => f.includes("In-Memory store backing")),
    ).toBe(false);
    // Should be a warning with opt-out notice
    const warn = result.warnings.find((w) =>
      w.includes("CLUSTER_STATE_OPT_OUT"),
    );
    expect(warn).toBeDefined();
    expect(warn).toContain("In-Memory store backing");
    expect(warn).toContain("opted out");
  });

  test("CLUSTER_STATE_OPT_OUT=false (default) keeps in-memory fatal in production", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production", clusterStateOptOut: false }),
      { storeBacking: "memory", rlsVerified: true },
    );
    expect(
      result.fatal.some((f) => f.includes("In-Memory store backing")),
    ).toBe(true);
  });

  test("CLUSTER_STATE_OPT_OUT has no effect in development (always warning)", () => {
    const withOpt = checkProductionReadiness(
      baseConfig({ appEnv: "development", clusterStateOptOut: true }),
      { storeBacking: "memory", rlsVerified: true },
    );
    const withoutOpt = checkProductionReadiness(
      baseConfig({ appEnv: "development", clusterStateOptOut: false }),
      { storeBacking: "memory", rlsVerified: true },
    );
    // Both should have zero fatals (development never fatal for this check)
    expect(withOpt.fatal.some((f) => f.includes("In-Memory"))).toBe(false);
    expect(withoutOpt.fatal.some((f) => f.includes("In-Memory"))).toBe(false);
    // Both should have the scaling-risk warning
    expect(withOpt.warnings.some((w) => w.includes("Scaling risk"))).toBe(true);
    expect(withoutOpt.warnings.some((w) => w.includes("Scaling risk"))).toBe(
      true,
    );
  });

  test("CLUSTER_STATE_OPT_OUT has no effect when backing is not memory", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production", clusterStateOptOut: true }),
      { storeBacking: "redis", rlsVerified: true },
    );
    expect(result.fatal.some((f) => f.includes("In-Memory"))).toBe(false);
    expect(
      result.warnings.some((w) => w.includes("CLUSTER_STATE_OPT_OUT")),
    ).toBe(false);
  });

  // ── TENANT_RLS_REQUIRED opt-out ────────────────────────────────────────────
  test("TENANT_RLS_REQUIRED=false downgrades RLS fatal to warning in production", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production", tenantRlsRequired: false }),
      { storeBacking: "redis", rlsVerified: false },
    );
    // Should NOT be fatal anymore
    expect(
      result.fatal.some((f) => f.includes("RLS") && f.includes("not verified")),
    ).toBe(false);
    // Should be a warning with opt-out notice
    const warn = result.warnings.find((w) => w.includes("TENANT_RLS opt-out"));
    expect(warn).toBeDefined();
    expect(warn).toContain("not verified");
    expect(warn).toContain("opted out");
  });

  test("TENANT_RLS_ENABLED=false also triggers RLS opt-out in production", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production", tenantRlsEnabled: false }),
      { storeBacking: "redis", rlsVerified: false },
    );
    // Should NOT be fatal
    expect(
      result.fatal.some((f) => f.includes("RLS") && f.includes("not verified")),
    ).toBe(false);
    // Should be a warning
    const warn = result.warnings.find((w) => w.includes("TENANT_RLS opt-out"));
    expect(warn).toBeDefined();
  });

  test("TENANT_RLS_REQUIRED=true (default) keeps RLS fatal in production", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production", tenantRlsRequired: true }),
      { storeBacking: "redis", rlsVerified: false },
    );
    expect(
      result.fatal.some((f) => f.includes("RLS") && f.includes("not verified")),
    ).toBe(true);
  });

  test("RLS opt-out has no effect when RLS is verified", () => {
    const result = checkProductionReadiness(
      baseConfig({ appEnv: "production", tenantRlsRequired: false }),
      { storeBacking: "redis", rlsVerified: true },
    );
    expect(result.fatal.some((f) => f.includes("RLS"))).toBe(false);
    expect(result.warnings.some((w) => w.includes("TENANT_RLS opt-out"))).toBe(
      false,
    );
  });

  test("RLS opt-out has no effect in development (already non-fatal)", () => {
    const withOpt = checkProductionReadiness(
      baseConfig({ appEnv: "development", tenantRlsRequired: false }),
      { storeBacking: "memory", rlsVerified: false },
    );
    const withoutOpt = checkProductionReadiness(
      baseConfig({ appEnv: "development", tenantRlsRequired: true }),
      { storeBacking: "memory", rlsVerified: false },
    );
    // Both should have zero fatals for RLS in development
    expect(
      withOpt.fatal.some(
        (f) => f.includes("RLS") && f.includes("not verified"),
      ),
    ).toBe(false);
    expect(
      withoutOpt.fatal.some(
        (f) => f.includes("RLS") && f.includes("not verified"),
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// JWT verifier detection — the gate must recognise EVERY verifying config
// ---------------------------------------------------------------------------

describe("checkProductionReadiness — JWT verifier detection", () => {
  /**
   * A gate that fails a deployment which *does* verify tokens is not merely
   * annoying: the error message tells the operator to set
   * `JWT_ALLOW_UNVERIFIED=true`, so a false negative here actively talks someone
   * into disabling verification. Each config below establishes verification on
   * its own and must be accepted.
   */
  const verifyingConfigs: [string, Partial<AppConfig>][] = [
    ["JWT_SECRET", { jwtSecret: "shhh" }],
    [
      "JWT_JWKS_URL + bindings",
      {
        jwtJwksUrl: "https://idp.example.com/jwks.json",
        jwtIssuer: "https://idp.example.com",
        jwtAudience: "aiperator",
      },
    ],
    ["OIDC_ISSUER", { oidcIssuer: "https://idp.example.com" }],
    [
      "JWT_ADDITIONAL_ISSUERS",
      {
        inferenceExtraOidcIssuers: [{ issuer: "https://idp2.example.com" }],
      },
    ],
    ["OIDC_SESSION_SECRET", { oidcSessionSecret: "a".repeat(32) }],
  ];

  for (const [name, overrides] of verifyingConfigs) {
    test(`${name} alone satisfies the verifier requirement`, () => {
      const { fatal } = checkProductionReadiness(
        baseConfig({
          appEnv: "production",
          jwtSecret: undefined,
          ...overrides,
        }),
      );
      expect(fatal.filter((f) => f.includes("JWT signature"))).toEqual([]);
    });
  }

  test("no verifier at all is still fatal in production", () => {
    const { fatal } = checkProductionReadiness(
      baseConfig({ appEnv: "production", jwtSecret: undefined }),
    );
    expect(fatal.some((f) => f.includes("JWT signature"))).toBe(true);
  });

  test("an EMPTY additional-issuers list does not count as a verifier", () => {
    const { fatal } = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        jwtSecret: undefined,
        inferenceExtraOidcIssuers: [],
      }),
    );
    expect(fatal.some((f) => f.includes("JWT signature"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// BYOK / PII vault must not silently degrade to plaintext-in-memory storage
// ---------------------------------------------------------------------------

describe("checkProductionReadiness — BYOK encryption key required", () => {
  test("BYOK_MODE=required cannot remain disabled at readiness", () => {
    const { fatal } = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        byokMode: "required",
        byokEnabled: false,
        byokEncryptionKey: "a".repeat(44),
      }),
    );
    expect(fatal.some((f) => f.includes("BYOK_MODE=required"))).toBe(true);
  });

  test("BYOK_ENABLED without BYOK_ENCRYPTION_KEY is fatal in production", () => {
    const { fatal } = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        byokEnabled: true,
        byokEncryptionKey: undefined,
      }),
    );
    expect(fatal.some((f) => f.includes("BYOK_ENCRYPTION_KEY"))).toBe(true);
  });

  test("BYOK_ENABLED without BYOK_ENCRYPTION_KEY is a warning in development", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        byokEnabled: true,
        byokEncryptionKey: undefined,
      }),
    );
    expect(fatal.some((f) => f.includes("BYOK_ENCRYPTION_KEY"))).toBe(false);
    expect(warnings.some((w) => w.includes("BYOK_ENCRYPTION_KEY"))).toBe(true);
  });

  test("a blank BYOK_ENCRYPTION_KEY (whitespace only) is treated as absent", () => {
    const { fatal } = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        byokEnabled: true,
        byokEncryptionKey: "   ",
      }),
    );
    expect(fatal.some((f) => f.includes("BYOK_ENCRYPTION_KEY"))).toBe(true);
  });

  test("BYOK_ENABLED with a key set produces no BYOK fatal or warning", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        byokEnabled: true,
        byokEncryptionKey: "a".repeat(44),
      }),
    );
    expect(fatal.some((f) => f.includes("BYOK"))).toBe(false);
    expect(warnings.some((w) => w.includes("BYOK"))).toBe(false);
  });

  test("BYOK disabled produces no BYOK check at all, key or no key", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        byokEnabled: false,
        byokEncryptionKey: undefined,
      }),
    );
    expect(fatal.some((f) => f.includes("BYOK"))).toBe(false);
    expect(warnings.some((w) => w.includes("BYOK"))).toBe(false);
  });
});

describe("checkProductionReadiness — PII vault encryption key required", () => {
  test("PII_VAULT_ENABLED without PII_VAULT_ENCRYPTION_KEY is fatal in production", () => {
    const { fatal } = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        piiVaultEnabled: true,
        piiVaultEncryptionKey: undefined,
      }),
    );
    expect(fatal.some((f) => f.includes("PII_VAULT_ENCRYPTION_KEY"))).toBe(
      true,
    );
  });

  test("PII_VAULT_ENABLED without PII_VAULT_ENCRYPTION_KEY is a warning in development", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        piiVaultEnabled: true,
        piiVaultEncryptionKey: undefined,
      }),
    );
    expect(fatal.some((f) => f.includes("PII_VAULT_ENCRYPTION_KEY"))).toBe(
      false,
    );
    expect(
      warnings.some((w) => w.includes("PII_VAULT_ENCRYPTION_KEY")),
    ).toBe(true);
  });

  test("PII_VAULT_ENABLED with a key set produces no PII vault fatal or warning", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "production",
        piiVaultEnabled: true,
        piiVaultEncryptionKey: "b".repeat(44),
        piiDetectors: ["regex", "ner"],
      }),
    );
    expect(fatal.some((f) => f.includes("PII_VAULT"))).toBe(false);
    expect(warnings.some((w) => w.includes("PII_VAULT"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Trusted identity headers
// ---------------------------------------------------------------------------

describe("checkProductionReadiness — TRUSTED_IDENTITY_HEADERS", () => {
  test("enabling it warns, because it re-opens a client-controlled role/tenant", () => {
    const { warnings, fatal } = checkProductionReadiness(
      productionConfig({ trustedIdentityHeaders: true }),
    );
    expect(warnings.some((w) => w.includes("TRUSTED_IDENTITY_HEADERS"))).toBe(
      true,
    );
    // A warning, not fatal: it is a legitimate deployment behind a stripping proxy.
    expect(fatal).toEqual([]);
  });

  test("the secure default produces no such warning", () => {
    const { warnings } = checkProductionReadiness(
      baseConfig({ appEnv: "production" }),
    );
    expect(warnings.some((w) => w.includes("TRUSTED_IDENTITY_HEADERS"))).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// OIDC-only mode invariants (Req 13.7 coverage completion)
// ---------------------------------------------------------------------------

describe("checkProductionReadiness — OIDC-only mode invariants", () => {
  test("oidc mode without audience is fatal in production", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({ oidcAudience: undefined }),
    );
    expect(
      fatal.some((f) => f.includes("requires both OIDC_ISSUER and OIDC_AUDIENCE")),
    ).toBe(true);
  });

  test("oidc mode without audience is a warning in development", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        authnMode: "oidc",
        oidcIssuer: "https://idp.example.com",
        oidcAudience: undefined,
        jwtSecret: undefined,
      }),
    );
    expect(
      fatal.some((f) => f.includes("requires both OIDC_ISSUER and OIDC_AUDIENCE")),
    ).toBe(false);
    expect(
      warnings.some((w) =>
        w.includes("requires both OIDC_ISSUER and OIDC_AUDIENCE"),
      ),
    ).toBe(true);
  });

  test("raw OPERATOR_TOKENS in oidc production are fatal", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({
        operatorTokens: [{ token: "tok", role: "admin" }],
      }),
    );
    expect(fatal.some((f) => f.includes("must not configure OPERATOR_TOKENS"))).toBe(
      true,
    );
  });

  test("JWT_SECRET alongside oidc is fatal in production", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({ jwtSecret: "shhh" }),
    );
    expect(fatal.some((f) => f.includes("ignores JWT_SECRET"))).toBe(true);
  });

  test("JWT_JWKS_URL alongside oidc is a warning in development", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        authnMode: "oidc",
        oidcIssuer: "https://idp.example.com",
        oidcAudience: "aiperator",
        jwtSecret: undefined,
        jwtJwksUrl: "https://idp.example.com/.well-known/jwks.json",
        jwtIssuer: "https://idp.example.com",
        jwtAudience: "aiperator",
      }),
    );
    expect(fatal.some((f) => f.includes("ignores JWT_SECRET"))).toBe(false);
    expect(warnings.some((w) => w.includes("ignores JWT_SECRET"))).toBe(true);
  });

  test("additional issuer without audience is fatal in oidc production", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({
        inferenceExtraOidcIssuers: [{ issuer: "https://other.example.com" }],
      }),
    );
    expect(
      fatal.some((f) => f.includes("JWT_ADDITIONAL_ISSUERS[0] must configure audience")),
    ).toBe(true);
  });

  test("additional issuer without audience is a warning in oidc development", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        authnMode: "oidc",
        oidcIssuer: "https://idp.example.com",
        oidcAudience: "aiperator",
        jwtSecret: undefined,
        inferenceExtraOidcIssuers: [{ issuer: "https://other.example.com" }],
      }),
    );
    expect(
      fatal.some((f) => f.includes("must configure audience")),
    ).toBe(false);
    expect(
      warnings.some((w) => w.includes("must configure audience")),
    ).toBe(true);
  });

  test("unbound JWT_JWKS_URL is fatal in production", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({ jwtJwksUrl: "https://idp.example.com/jwks.json" }),
    );
    expect(
      fatal.some((f) => f.includes("must be bound to both JWT_ISSUER and JWT_AUDIENCE")),
    ).toBe(true);
  });

  test("unbound JWT_JWKS_URL is a warning in development", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        jwtSecret: undefined,
        jwtJwksUrl: "https://idp.example.com/jwks.json",
      }),
    );
    expect(
      fatal.some((f) => f.includes("must be bound to both JWT_ISSUER and JWT_AUDIENCE")),
    ).toBe(false);
    expect(
      warnings.some((w) =>
        w.includes("must be bound to both JWT_ISSUER and JWT_AUDIENCE"),
      ),
    ).toBe(true);
  });

  test("tenant-isolated production without RLS is fatal", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({
        tenantRlsEnabled: undefined,
        tenantRlsRequired: undefined,
      }),
    );
    expect(
      fatal.some((f) => f.includes("requires TENANT_RLS_ENABLED=true")),
    ).toBe(true);
  });

  test("public /metrics is fatal in production", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({ metricsAuthRequired: false }),
    );
    expect(fatal.some((f) => f.includes("METRICS_AUTH is disabled"))).toBe(true);
  });

  test("public /metrics is a warning in development", () => {
    const { fatal, warnings } = checkProductionReadiness(
      baseConfig({ appEnv: "development", metricsAuthRequired: false }),
    );
    expect(fatal.some((f) => f.includes("METRICS_AUTH is disabled"))).toBe(false);
    expect(warnings.some((w) => w.includes("METRICS_AUTH is disabled"))).toBe(
      true,
    );
  });

  test("monitoring auth without ticket secret is fatal in production", () => {
    const { fatal } = checkProductionReadiness(
      productionConfig({ monitoringTicketSecret: undefined }),
    );
    expect(
      fatal.some((f) => f.includes("MONITORING_TICKET_SECRET is not set")),
    ).toBe(true);
  });

  test("production database without RLS warns when not opted out", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        databaseUrl: "postgres://app@example.com/db",
        tenantRlsEnabled: undefined,
        tenantRlsRequired: undefined,
      }),
    );
    expect(
      warnings.some((w) => w.includes("TENANT_RLS_ENABLED is not set")),
    ).toBe(true);
  });

  test("explicit RLS opt-out silences the database warning", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        tenantIsolationEnabled: false,
        databaseUrl: "postgres://app@example.com/db",
        tenantRlsEnabled: undefined,
        tenantRlsRequired: false,
      }),
    );
    expect(
      warnings.some((w) => w.includes("TENANT_RLS_ENABLED is not set")),
    ).toBe(false);
  });

  test("PLUGINS_DIR warns in production and development", () => {
    const prod = checkProductionReadiness(
      productionConfig({ pluginsDir: "./plugins" }),
    );
    expect(prod.warnings.some((w) => w.includes("PLUGINS_DIR is set"))).toBe(
      true,
    );
    const dev = checkProductionReadiness(
      baseConfig({ appEnv: "development", pluginsDir: "./plugins" }),
    );
    expect(dev.warnings.some((w) => w.includes("PLUGINS_DIR is set"))).toBe(
      true,
    );
  });
});

describe("checkProductionReadiness — REPLICAS / shared state (Phase 9)", () => {
  test("flags replicas > 1 without REDIS_URL", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({ replicas: 3, redisUrl: undefined }),
    );
    expect(
      warnings.some(
        (w) => w.includes("REPLICAS is 3") && w.includes("REDIS_URL is unset"),
      ),
    ).toBe(true);
  });

  test("stays quiet about REPLICAS when REDIS_URL is set", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({ replicas: 3, redisUrl: "redis://redis:6379" }),
    );
    expect(warnings.some((w) => w.includes("REPLICAS is 3"))).toBe(false);
  });

  test("stays quiet at the default replica count", () => {
    const { warnings } = checkProductionReadiness(productionConfig());
    expect(warnings.some((w) => w.includes("REPLICAS"))).toBe(false);
  });

  test("flags a red-team schedule on more than one replica", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        replicas: 2,
        redisUrl: "redis://redis:6379",
        redTeamScheduleFlows: ["fds.yaml"],
      }),
    );
    expect(
      warnings.some(
        (w) =>
          w.includes("REPLICAS is 2") && w.includes("RED_TEAM_SCHEDULE_FLOWS"),
      ),
    ).toBe(true);
  });

  test("does not flag an empty red-team schedule list", () => {
    const { warnings } = checkProductionReadiness(
      productionConfig({
        replicas: 2,
        redisUrl: "redis://redis:6379",
        redTeamScheduleFlows: [],
      }),
    );
    expect(warnings.some((w) => w.includes("RED_TEAM_SCHEDULE_FLOWS"))).toBe(
      false,
    );
  });
});

describe("checkProductionReadiness · downgraded production variable", () => {
  test("warns when ATF_PROFILE overrides APP_ENV=production", () => {
    const { warnings } = checkProductionReadiness(
      baseConfig({ appEnv: "staging" }),
      undefined,
      { ATF_PROFILE: "staging", APP_ENV: "production" },
    );
    expect(warnings).toContain(
      "APP_ENV=production is overridden by ATF_PROFILE=staging; production checks are not enforced.",
    );
  });

  test("is silent when nothing is downgraded", () => {
    const { warnings } = checkProductionReadiness(
      baseConfig({ appEnv: "staging" }),
      undefined,
      { ATF_PROFILE: "staging" },
    );
    expect(warnings.some((w) => w.includes("is overridden by"))).toBe(false);
  });
});

describe("tool-authz.json and PII detectors in the readiness gate", () => {
  test("a missing tool policy is fatal in production and a warning elsewhere", () => {
    expect(checkToolAuthzPolicyRequirement({ appEnv: "production" }, false).fatal).toHaveLength(1);
    const staging = checkToolAuthzPolicyRequirement({ appEnv: "staging" }, false);
    expect(staging.fatal).toEqual([]);
    expect(staging.warnings).toHaveLength(1);
    expect(checkToolAuthzPolicyRequirement({ appEnv: "production" }, true)).toEqual({ fatal: [], warnings: [] });
  });

  test("a vault with pattern detectors only is reported, never fatal", () => {
    const run = (over: Partial<AppConfig>) => checkProductionReadiness(productionConfig(over));
    const reported = (over: Partial<AppConfig>) =>
      run(over).warnings.some((w) => w.includes("PII_DETECTORS has neither"));
    expect(reported({ piiVaultEnabled: true })).toBe(true);
    expect(reported({ piiVaultEnabled: true, piiDetectors: ["regex"] })).toBe(true);
    expect(reported({ piiVaultEnabled: true, piiDetectors: ["regex", "ner"] })).toBe(false);
    expect(reported({ piiVaultEnabled: true, piiDetectors: ["remote"] })).toBe(false);
    expect(reported({ piiVaultEnabled: false })).toBe(false);
    expect(run({ piiVaultEnabled: true }).fatal.some((f) => f.includes("PII_DETECTORS"))).toBe(false);
  });
});

describe("COMPLIANCE_POLICY_REQUIRED in the readiness gate", () => {
  test("a missing policy is fatal in production and a warning elsewhere", () => {
    const prod = checkProductionReadiness(
      productionConfig({ compliancePolicyRequired: true }),
      { storeBacking: "postgres", rlsVerified: true, compliancePolicyLoaded: false },
    );
    expect(prod.fatal.some((f) => f.includes("COMPLIANCE_POLICY_REQUIRED"))).toBe(true);
    const staging = checkProductionReadiness(
      baseConfig({ appEnv: "staging", compliancePolicyRequired: true }),
      { storeBacking: "postgres", rlsVerified: true, compliancePolicyLoaded: false },
    );
    expect(staging.fatal.some((f) => f.includes("COMPLIANCE_POLICY_REQUIRED"))).toBe(false);
    expect(staging.warnings.some((w) => w.includes("COMPLIANCE_POLICY_REQUIRED"))).toBe(true);
  });

  test("a loaded policy, an unknown state or a policy that is not required report nothing", () => {
    const has = (r: { fatal: string[]; warnings: string[] }) =>
      [...r.fatal, ...r.warnings].some((m) => m.includes("COMPLIANCE_POLICY_REQUIRED"));
    const ctx = { storeBacking: "postgres" as const, rlsVerified: true };
    expect(has(checkProductionReadiness(productionConfig({ compliancePolicyRequired: true }), { ...ctx, compliancePolicyLoaded: true }))).toBe(false);
    expect(has(checkProductionReadiness(productionConfig({ compliancePolicyRequired: true }), ctx))).toBe(false);
    expect(has(checkProductionReadiness(productionConfig({ compliancePolicyRequired: false }), { ...ctx, compliancePolicyLoaded: false }))).toBe(false);
  });

  test("checkCompliancePolicyRequirement alone", () => {
    expect(checkCompliancePolicyRequirement({ appEnv: "production", compliancePolicyRequired: true }, false).fatal).toHaveLength(1);
    expect(checkCompliancePolicyRequirement({ appEnv: "development", compliancePolicyRequired: true }, false).warnings).toHaveLength(1);
    expect(checkCompliancePolicyRequirement({ appEnv: "production", compliancePolicyRequired: true }, true)).toEqual({ fatal: [], warnings: [] });
  });

  test("checkApprovalRuleFindings splits fatal from warnings", () => {
    expect(checkApprovalRuleFindings([])).toEqual({ fatal: [], warnings: [] });
    const r = checkApprovalRuleFindings([
      { message: "load error", fatal: true },
      { message: "soft finding", fatal: false },
      { message: "another load error", fatal: true },
    ]);
    expect(r.fatal).toEqual(["load error", "another load error"]);
    expect(r.warnings).toEqual(["soft finding"]);
  });
});

describe("sandbox egress in the readiness gate (ADR 0064)", () => {
  test("production with network on and no allowlist is fatal", () => {
    const r = checkProductionReadiness(
      productionConfig({ sandboxEnabled: true, sandboxNetworkEnabled: true }),
    );
    expect(
      r.fatal.some((f) => f.includes("SANDBOX_NETWORK_ALLOWLIST")),
    ).toBe(true);
  });

  test("production with an allowlist is a warning, not fatal", () => {
    const r = checkProductionReadiness(
      productionConfig({
        sandboxEnabled: true,
        sandboxNetworkEnabled: true,
        sandboxNetworkAllowlist: "api.example.com",
      }),
    );
    expect(r.fatal.some((f) => f.includes("SANDBOX_NETWORK_ALLOWLIST"))).toBe(
      false,
    );
    expect(
      r.warnings.some((w) => w.includes("SANDBOX_NETWORK_ALLOWLIST")),
    ).toBe(true);
  });

  test("a blank allowlist does not count as configured", () => {
    const r = checkProductionReadiness(
      productionConfig({
        sandboxEnabled: true,
        sandboxNetworkEnabled: true,
        sandboxNetworkAllowlist: "   ",
      }),
    );
    expect(
      r.fatal.some((f) => f.includes("SANDBOX_NETWORK_ALLOWLIST")),
    ).toBe(true);
  });

  test("outside production the same configuration is a warning", () => {
    const r = checkProductionReadiness(
      baseConfig({
        appEnv: "development",
        sandboxEnabled: true,
        sandboxNetworkEnabled: true,
      }),
    );
    expect(r.fatal.some((f) => f.includes("SANDBOX_NETWORK_ALLOWLIST"))).toBe(
      false,
    );
    expect(
      r.warnings.some((w) => w.includes("SANDBOX_NETWORK_ALLOWLIST")),
    ).toBe(true);
  });

  test("network off reports nothing", () => {
    const r = checkProductionReadiness(
      productionConfig({ sandboxEnabled: true, sandboxNetworkEnabled: false }),
    );
    expect(
      [...r.fatal, ...r.warnings].some((m) =>
        m.includes("SANDBOX_NETWORK_ALLOWLIST"),
      ),
    ).toBe(false);
  });
});

describe("sandbox execution path in the readiness gate (ADR 0064)", () => {
  test("production with the sandbox on and direct mode is fatal", () => {
    // ADR 0064: the Runtime must never hold the container daemon in production.
    const r = checkProductionReadiness(
      productionConfig({
        sandboxEnabled: true,
        sandboxMode: "direct",
        sandboxRunnerToken: "tok",
      }),
    );
    expect(r.fatal.some((f) => f.includes("SANDBOX_MODE=direct"))).toBe(true);
  });

  test("production runner mode with a token is clean", () => {
    const r = checkProductionReadiness(
      productionConfig({
        sandboxEnabled: true,
        sandboxMode: "runner",
        sandboxRunnerToken: "tok",
      }),
    );
    expect(
      [...r.fatal, ...r.warnings].some((m) => m.includes("SANDBOX_MODE")),
    ).toBe(false);
    expect(
      [...r.fatal, ...r.warnings].some((m) =>
        m.includes("SANDBOX_RUNNER_TOKEN"),
      ),
    ).toBe(false);
  });

  test("production runner mode without a token is fatal", () => {
    // On a shared socket volume the file mode is not a boundary; the token is
    // the only authentication the runner protocol has.
    const r = checkProductionReadiness(
      productionConfig({ sandboxEnabled: true, sandboxMode: "runner" }),
    );
    expect(r.fatal.some((f) => f.includes("SANDBOX_RUNNER_TOKEN"))).toBe(true);
  });

  test("a blank runner token does not count as configured", () => {
    const r = checkProductionReadiness(
      productionConfig({
        sandboxEnabled: true,
        sandboxMode: "runner",
        sandboxRunnerToken: "   ",
      }),
    );
    expect(r.fatal.some((f) => f.includes("SANDBOX_RUNNER_TOKEN"))).toBe(true);
  });

  test("the sandbox being off reports nothing about the mode", () => {
    const r = checkProductionReadiness(
      productionConfig({ sandboxEnabled: false, sandboxMode: "direct" }),
    );
    expect(
      [...r.fatal, ...r.warnings].some((m) => m.includes("SANDBOX_MODE")),
    ).toBe(false);
  });

  test("outside production direct mode is not fatal", () => {
    const r = checkProductionReadiness(
      baseConfig({ appEnv: "development", sandboxEnabled: true, sandboxMode: "direct" }),
    );
    expect(r.fatal.some((f) => f.includes("SANDBOX_MODE=direct"))).toBe(false);
  });
});
