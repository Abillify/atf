// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the governance posture report (`src/compliance/posture.ts`).
 */

import { describe, it, expect } from "bun:test";
import {
  buildPostureReport,
  computePostureScore,
  formatPostureReportAsTable,
  formatPostureStartupLine,
  postureCriticalFailures,
  postureMinScoreViolation,
  type PostureContext,
} from "../posture.js";
import type { AppConfig } from "../../config/schema.js";

function config(over: Partial<AppConfig> = {}): AppConfig {
  return {
    // Fields the production gate reads unconditionally (as in a loaded config).
    port: 3000,
    flowsDir: "./flows",
    monitoringTransport: "sse",
    mcpServers: [],
    corsOrigins: ["https://app.example.com"],
    appEnv: "production",
    evidenceSigningKey: "dGVzdC1lZDI1NTE5LXNlZWQtZm9yLXBvc3R1cmUtdGVzdHM=",
    auditAnchorFile: "/var/lib/atf/anchors.jsonl",
    egressAllowedHosts: ["api.openai.com"],
    taintWriteToolsRequireApproval: true,
    aiDisclosure: "field",
    decisionReceiptsEnabled: true,
    receiptSigningKey: "receipt-secret",
    redisUrl: "redis://127.0.0.1:6379",
    auditPseudonymPepper: "synthetic-pepper-for-posture-tests-0000",
    piiVaultEnabled: true,
    piiDetectors: ["regex", "ner"],
    approvalGateEnabled: true,
    authnMode: "token",
    replicas: 1,
    tls: {
      certFile: "/etc/atf/tls/svid.pem",
      keyFile: "/etc/atf/tls/svid_key.pem",
      clientCaFile: "/etc/atf/tls/bundle.pem",
    },
    clientTls: {
      clientCertFile: "/etc/atf/tls/svid.pem",
      clientKeyFile: "/etc/atf/tls/svid_key.pem",
    },
    ...over,
  } as AppConfig;
}

const ctx = (over: Partial<PostureContext> = {}): PostureContext => ({
  compliancePolicyLoaded: true,
  flowLoadFailures: 0,
  now: new Date("2026-02-01T12:00:00.000Z"),
  env: {},
  ...over,
});

function check(report: ReturnType<typeof buildPostureReport>, id: string) {
  const c = report.checks.find((x) => x.id === id);
  if (!c) throw new Error(`missing check ${id}`);
  return c;
}

describe("buildPostureReport", () => {
  it("reports ok for every control when all are active", () => {
    const report = buildPostureReport(config(), ctx());
    expect(report.status).toBe("ok");
    expect(report.summary).toEqual({ ok: 21, warn: 0, fail: 0 });
    for (const c of report.checks) expect(c.status).toBe("ok");
    expect(report.generatedAt).toBe("2026-02-01T12:00:00.000Z");
  });

  it("uses the current time when no now is given", () => {
    const before = Date.now();
    const report = buildPostureReport(config(), {
      compliancePolicyLoaded: true,
      flowLoadFailures: 0,
    });
    const parsed = Date.parse(report.generatedAt);
    expect(Number.isNaN(parsed)).toBe(false);
    expect(parsed).toBeGreaterThanOrEqual(before - 1000);
  });

  describe("evidence_key", () => {
    it("ok with the Ed25519 evidence key", () => {
      expect(check(buildPostureReport(config(), ctx()), "evidence_key").status).toBe("ok");
    });
    it("warn when only a legacy HMAC secret signs the chain", () => {
      const report = buildPostureReport(
        config({ evidenceSigningKey: undefined, auditAnchorSecret: "hmac" }),
        ctx(),
      );
      expect(check(report, "evidence_key").status).toBe("warn");
    });
    it("fail when nothing signs the evidence chain", () => {
      const report = buildPostureReport(
        config({ evidenceSigningKey: undefined }),
        ctx(),
      );
      expect(check(report, "evidence_key").status).toBe("fail");
    });
    // WS27-T10 (ADR 0080): the posture reports whether post-quantum signing
    // is active — information only, never a warn and never a score deduction.
    it("reports hybrid PQ signing as active information (ADR 0080)", () => {
      const report = buildPostureReport(
        config({ evidencePqSigningKey: "cHFzZWVkZm9ycG9zdHVyZXRlc3RzMDAwMDA=" }),
        ctx(),
      );
      const c = check(report, "evidence_key");
      expect(c.status).toBe("ok");
      expect(c.message).toContain("ML-DSA-65");
      expect(c.message).toContain("hybrid post-quantum signatures");
    });
    it("names PQ as not enabled, without warning or deduction", () => {
      const withPq = buildPostureReport(
        config({ evidencePqSigningKey: "cHFzZWVkZm9ycG9zdHVyZXRlc3RzMDAwMDA=" }),
        ctx(),
      );
      const withoutPq = buildPostureReport(config(), ctx());
      const c = check(withoutPq, "evidence_key");
      expect(c.status).toBe("ok");
      expect(c.message).toContain("not enabled");
      // Informational: identical score and check count with and without PQ.
      expect(withoutPq.score).toBe(withPq.score);
      expect(withoutPq.summary).toEqual(withPq.summary);
    });
    it("notes that a PQ key without Ed25519 has no effect", () => {
      const report = buildPostureReport(
        config({
          evidenceSigningKey: undefined,
          auditAnchorSecret: "hmac",
          evidencePqSigningKey: "cHFzZWVkZm9ycG9zdHVyZXRlc3RzMDAwMDA=",
        }),
        ctx(),
      );
      const c = check(report, "evidence_key");
      expect(c.status).toBe("warn");
      expect(c.message).toContain("has no effect without EVIDENCE_SIGNING_KEY");
    });
  });

  describe("anchors", () => {
    it("ok with a durable anchor file", () => {
      expect(check(buildPostureReport(config(), ctx()), "anchors").status).toBe("ok");
    });
    it("warn when anchors are memory-only", () => {
      const report = buildPostureReport(config({ auditAnchorFile: undefined }), ctx());
      expect(check(report, "anchors").status).toBe("warn");
    });
  });

  describe("egress", () => {
    it("ok with an allow-list", () => {
      expect(check(buildPostureReport(config(), ctx()), "egress").status).toBe("ok");
    });
    it("warn when every public host is reachable", () => {
      const report = buildPostureReport(config({ egressAllowedHosts: [] }), ctx());
      expect(check(report, "egress").status).toBe("warn");
    });
  });

  describe("taint", () => {
    it("ok when write tools require approval", () => {
      expect(check(buildPostureReport(config(), ctx()), "taint").status).toBe("ok");
    });
    it("fail when the approval requirement is disabled", () => {
      const report = buildPostureReport(
        config({ taintWriteToolsRequireApproval: false }),
        ctx(),
      );
      expect(check(report, "taint").status).toBe("fail");
    });
  });

  describe("disclosure", () => {
    it("ok for header disclosure", () => {
      const report = buildPostureReport(config({ aiDisclosure: "header" }), ctx());
      expect(check(report, "disclosure").status).toBe("ok");
    });
    it("warn when disclosure is off", () => {
      const report = buildPostureReport(config({ aiDisclosure: "off" }), ctx());
      expect(check(report, "disclosure").status).toBe("warn");
    });
  });

  describe("policy", () => {
    it("ok when the policy is loaded", () => {
      expect(check(buildPostureReport(config(), ctx()), "policy").status).toBe("ok");
    });
    it("fail when the policy is required but missing", () => {
      const report = buildPostureReport(
        config({ compliancePolicyRequired: true }),
        ctx({ compliancePolicyLoaded: false }),
      );
      expect(check(report, "policy").status).toBe("fail");
    });
    it("warn when no policy is loaded and none is required", () => {
      const report = buildPostureReport(
        config({ compliancePolicyRequired: false }),
        ctx({ compliancePolicyLoaded: false }),
      );
      expect(check(report, "policy").status).toBe("warn");
    });
  });

  describe("receipts", () => {
    it("ok when receipts are enabled with a signing key", () => {
      expect(check(buildPostureReport(config(), ctx()), "receipts").status).toBe("ok");
    });
    it("fail when receipts are enabled without a signing key", () => {
      const report = buildPostureReport(
        config({ receiptSigningKey: undefined }),
        ctx(),
      );
      expect(check(report, "receipts").status).toBe("fail");
    });
    it("warn when receipts are disabled", () => {
      const report = buildPostureReport(
        config({ decisionReceiptsEnabled: false }),
        ctx(),
      );
      expect(check(report, "receipts").status).toBe("warn");
    });
  });

  describe("shared_state", () => {
    it("ok with Redis", () => {
      expect(check(buildPostureReport(config(), ctx()), "shared_state").status).toBe("ok");
    });
    it("ok with a Postgres URL only", () => {
      const report = buildPostureReport(
        config({ redisUrl: undefined, databaseUrl: "postgres://localhost/atf" }),
        ctx(),
      );
      expect(check(report, "shared_state").status).toBe("ok");
    });
    it("warn when state is per-replica only", () => {
      const report = buildPostureReport(
        config({ redisUrl: undefined, databaseUrl: undefined }),
        ctx(),
      );
      expect(check(report, "shared_state").status).toBe("warn");
    });
  });

  describe("flow_load", () => {
    it("ok when every flow loaded", () => {
      expect(check(buildPostureReport(config(), ctx()), "flow_load").status).toBe("ok");
    });
    it("fail when flows failed to load", () => {
      const report = buildPostureReport(config(), ctx({ flowLoadFailures: 2 }));
      expect(check(report, "flow_load").status).toBe("fail");
      expect(check(report, "flow_load").message).toContain("2 flow file(s)");
    });
  });

  describe("report fields", () => {
    it("names the operational profile, the preset and the production gate", () => {
      const report = buildPostureReport(config({ profile: "regulated" }), ctx());
      expect(report.operationalProfile).toBe("production");
      expect(report.preset).toBe("regulated");
      expect(Array.isArray(report.productionGate.fatal)).toBe(true);
      expect(Array.isArray(report.productionGate.warnings)).toBe(true);
    });
    it("defaults to development without a preset", () => {
      const report = buildPostureReport(config({ appEnv: undefined, profile: undefined }), ctx());
      expect(report.operationalProfile).toBe("development");
      expect(report.preset).toBeNull();
    });
    it("the production gate reports fatals of an unauthenticated production config", () => {
      const report = buildPostureReport(config({ authnMode: "disabled" }), ctx());
      expect(report.productionGate.fatal.length).toBeGreaterThan(0);
    });
    it("every check names its area", () => {
      const report = buildPostureReport(config(), ctx());
      for (const c of report.checks) expect(c.area).not.toBe("");
      expect(check(report, "evidence_key").area).toBe("evidence");
      expect(check(report, "audit_pseudonym_pepper").area).toBe("privacy");
      expect(check(report, "replicas").area).toBe("replicas");
    });
  });

  describe("audit_pseudonym_pepper", () => {
    it("ok with a pepper", () => {
      expect(check(buildPostureReport(config(), ctx()), "audit_pseudonym_pepper").status).toBe("ok");
    });
    it("warn without a pepper", () => {
      const report = buildPostureReport(config({ auditPseudonymPepper: undefined }), ctx());
      expect(check(report, "audit_pseudonym_pepper").status).toBe("warn");
    });
  });

  describe("pii_vault", () => {
    it("ok when active", () => {
      expect(check(buildPostureReport(config(), ctx()), "pii_vault").status).toBe("ok");
    });
    it("warn when off", () => {
      const report = buildPostureReport(config({ piiVaultEnabled: false }), ctx());
      expect(check(report, "pii_vault").status).toBe("warn");
    });
  });

  describe("approval_gate", () => {
    it("ok when enabled", () => {
      expect(check(buildPostureReport(config(), ctx()), "approval_gate").status).toBe("ok");
    });
    it("warn when off", () => {
      const report = buildPostureReport(config({ approvalGateEnabled: undefined }), ctx());
      expect(check(report, "approval_gate").status).toBe("warn");
    });
  });

  describe("auth_mode", () => {
    it("ok with authentication", () => {
      expect(check(buildPostureReport(config(), ctx()), "auth_mode").status).toBe("ok");
    });
    it("fail when disabled in production", () => {
      const report = buildPostureReport(config({ authnMode: "disabled" }), ctx());
      expect(check(report, "auth_mode").status).toBe("fail");
    });
    it("warn when disabled outside production", () => {
      const report = buildPostureReport(
        config({ authnMode: "disabled", appEnv: "staging" }),
        ctx(),
      );
      expect(check(report, "auth_mode").status).toBe("warn");
    });
  });

  describe("replicas", () => {
    it("ok with one replica", () => {
      expect(check(buildPostureReport(config(), ctx()), "replicas").status).toBe("ok");
    });
    it("warn with several replicas and Redis, naming the per-process stores", () => {
      const report = buildPostureReport(config({ replicas: 3 }), ctx());
      expect(check(report, "replicas").status).toBe("warn");
      expect(check(report, "replicas").message).toContain("transparency log");
    });
    it("fail with several replicas without Redis", () => {
      const report = buildPostureReport(config({ replicas: 3, redisUrl: undefined }), ctx());
      expect(check(report, "replicas").status).toBe("fail");
    });
  });

  describe("transport", () => {
    it("ok with server TLS and a sender-bound token (mTLS)", () => {
      const report = buildPostureReport(config(), ctx());
      expect(check(report, "transport").status).toBe("ok");
      expect(check(report, "transport").message).toContain("x5t#S256");
    });
    it("ok names DPoP when the switch selects it", () => {
      const report = buildPostureReport(config(), ctx({ env: { TRANSACTION_TOKEN_BINDING: "dpop", TRANSACTION_SIGNING_KEY: "pem" } }));
      expect(check(report, "transport").status).toBe("ok");
      expect(check(report, "transport").message).toContain("DPoP `jkt`");
    });
    it("warn when tokens are bound but the listener is plain HTTP", () => {
      const report = buildPostureReport(config({ tls: null }), ctx());
      expect(check(report, "transport").status).toBe("warn");
      expect(check(report, "transport").message).toContain("plain HTTP");
    });
    it("warn when the listener has TLS but binding is disabled", () => {
      const report = buildPostureReport(
        config({ clientTls: null }),
        ctx({ env: { TRANSACTION_TOKEN_BINDING: "none", AGENT_TRANSACTION_SECRET: "s" } }),
      );
      expect(check(report, "transport").status).toBe("warn");
      expect(check(report, "transport").message).toContain("no sender constraint");
    });
    it("ok with server TLS and no transaction tokens to bind", () => {
      const report = buildPostureReport(
        config({ clientTls: null }),
        ctx({ env: { TRANSACTION_TOKEN_BINDING: "none" } }),
      );
      expect(check(report, "transport").status).toBe("ok");
      expect(check(report, "transport").message).toContain("nothing to sender-bind");
    });
    it("warn (never fail) when neither TLS nor binding is active, even in production", () => {
      const report = buildPostureReport(
        config({ tls: null, clientTls: null }),
        ctx({ env: { TRANSACTION_TOKEN_BINDING: "none" } }),
      );
      expect(check(report, "transport").status).toBe("warn");
    });
    it("treats an invalid binding value as unbound without throwing", () => {
      const report = buildPostureReport(
        config({ tls: null, clientTls: null }),
        ctx({ env: { TRANSACTION_TOKEN_BINDING: "bogus" } }),
      );
      expect(check(report, "transport").status).toBe("warn");
    });
  });

  describe("shared_state message", () => {
    it("does not claim that every store is cluster-wide", () => {
      const message = check(buildPostureReport(config(), ctx()), "shared_state").message;
      expect(message).not.toContain("cluster-wide");
      expect(message).toContain("stay per process");
    });
  });

  describe("timestamps (ADR 0068)", () => {
    it("is informational without a TSA and never warns or fails", () => {
      const c = check(buildPostureReport(config(), ctx()), "timestamps");
      expect(c.status).toBe("ok");
      expect(c.area).toBe("evidence");
      expect(c.message).toContain("TSA_URLS");
    });
    it("reports the configured TSAs when a trust-anchor file is set", () => {
      const c = check(
        buildPostureReport(
          config({
            tsaUrls: ["https://tsa-a.example.invalid/tsa", "https://tsa-b.example.invalid/tsa"],
            tsaTrustAnchorsFile: "/etc/atf/tsa-anchors.pem",
          }),
          ctx(),
        ),
        "timestamps",
      );
      expect(c.status).toBe("ok");
      expect(c.message).toContain("2 RFC 3161 TSA(s)");
      expect(c.message).toContain("/etc/atf/tsa-anchors.pem");
    });
    it("names the fail-closed skip when TSAs are set without trust anchors", () => {
      const c = check(
        buildPostureReport(config({ tsaUrls: ["https://tsa.example.invalid/tsa"] }), ctx()),
        "timestamps",
      );
      expect(c.status).toBe("ok");
      expect(c.message).toContain("TSA_TRUST_ANCHORS_FILE is unset");
    });
  });

  describe("independent_witness", () => {
    it("is ok on a witness signature within three anchor intervals", () => {
      const c = check(
        buildPostureReport(config(), ctx({
          witnessSignatures: [{ kid: "witness-abc", signedAt: "2026-02-01T10:00:00.000Z" }],
        })),
        "independent_witness",
      );
      expect(c.status).toBe("ok");
      expect(c.message).toContain("witness signature(s)");
    });
    it("does not count a signature older than the freshness window", () => {
      // Default interval 6 h → window 18 h; this signature is 24 h old.
      const c = check(
        buildPostureReport(config(), ctx({
          witnessSignatures: [{ kid: "witness-abc", signedAt: "2026-01-31T12:00:00.000Z" }],
        })),
        "independent_witness",
      );
      expect(c.status).toBe("ok");
      expect(c.message).toContain("No witness signature");
    });
    it("honours a custom anchor interval for the window", () => {
      // 2 h old with a 4 h interval → window 12 h → fresh.
      const c = check(
        buildPostureReport(config(), ctx({
          anchorIntervalMs: 4 * 60 * 60_000,
          witnessSignatures: [{ kid: "witness-abc", signedAt: "2026-02-01T10:00:00.000Z" }],
        })),
        "independent_witness",
      );
      expect(c.message).toContain("witness signature(s)");
    });
    it("accepts a foreign-trust-anchor timestamp as the equivalent path", () => {
      const c = check(
        buildPostureReport(config(), ctx({ independentTimestamp: true })),
        "independent_witness",
      );
      expect(c.status).toBe("ok");
      expect(c.message).toContain("does not operate");
    });
    it("stays informational when neither path is visible (info-only, Spur G)", () => {
      const c = check(buildPostureReport(config(), ctx()), "independent_witness");
      expect(c.status).toBe("ok");
      expect(c.message).toContain("informational");
    });
  });

  describe("maximal posture without a TSA", () => {
    it("a deployment without TSA but with a witness reaches the maximal score", () => {
      const report = buildPostureReport(config(), ctx({
        witnessSignatures: [{ kid: "witness-abc", signedAt: "2026-02-01T10:00:00.000Z" }],
      }));
      expect(report.status).toBe("ok");
      expect(report.summary.warn).toBe(0);
      expect(report.summary.fail).toBe(0);
    });
    it("even without witness or TSA nothing degrades below the pre-TSA status", () => {
      // ADR 0068: the two new checks are info-only, so the overall status of a
      // deployment that never heard of ADR 0068 is unchanged.
      const report = buildPostureReport(config(), ctx());
      expect(report.status).toBe("ok");
      expect(report.summary.fail).toBe(0);
      expect(report.summary.warn).toBe(0);
    });
  });

  describe("summary", () => {
    it("counts each status and takes the worst", () => {
      const report = buildPostureReport(
        config({
          evidenceSigningKey: undefined,
          auditAnchorFile: undefined,
          aiDisclosure: "off",
        }),
        ctx({ compliancePolicyLoaded: false }),
      );
      expect(report.summary.ok + report.summary.warn + report.summary.fail).toBe(
        report.checks.length,
      );
      expect(report.summary.fail).toBe(1);
      expect(report.summary.warn).toBe(3);
      expect(report.summary.ok).toBe(17);
      expect(report.status).toBe("fail");
    });
    it("is warn when nothing fails but something warns", () => {
      const report = buildPostureReport(config({ auditAnchorFile: undefined }), ctx());
      expect(report.summary).toEqual({ ok: 20, warn: 1, fail: 0 });
      expect(report.status).toBe("warn");
    });
  });
});

describe("posture score", () => {
  it("is 100 for an all-ok report and carries the weight per check", () => {
    const report = buildPostureReport(config(), ctx());
    expect(report.score).toBe(100);
    // Weights follow POSTURE_CHECK_WEIGHTS: critical=3, high=2, medium=1,
    // info=0 (timestamps/independent_witness never move the score, ADR 0068).
    expect(check(report, "evidence_key").weight).toBe(3);
    expect(check(report, "anchors").weight).toBe(2);
    expect(check(report, "egress").weight).toBe(1);
    expect(check(report, "timestamps").weight).toBe(0);
    expect(check(report, "independent_witness").weight).toBe(0);
  });

  it("stays 100 without TSA and witness (ADR 0068: info checks are unweighted)", () => {
    const report = buildPostureReport(config(), ctx());
    expect(report.score).toBe(100);
    // Adding a fresh witness or a TSA changes the messages, never the score.
    const withWitness = buildPostureReport(config(), ctx({
      witnessSignatures: [{ kid: "w-1", signedAt: "2026-02-01T11:00:00.000Z" }],
    }));
    expect(withWitness.score).toBe(report.score);
  });

  it("warn halves a check's contribution, fail removes it", () => {
    // One medium check (weight 1) out of the total: warn costs 0.5 weight
    // points, fail costs 1 — the delta between warn and fail is visible.
    const base = buildPostureReport(config(), ctx());
    const warn = buildPostureReport(config({ auditAnchorFile: undefined }), ctx());
    expect(warn.score).toBeLessThan(base.score);
    // evidence_key is critical (3): its failure moves the score three times
    // as far as a medium warn of the same status distance.
    const fail = buildPostureReport(
      config({ evidenceSigningKey: undefined, auditAnchorSecret: undefined, evidenceBundleSecret: undefined }),
      ctx(),
    );
    expect(fail.score).toBeLessThan(warn.score);
  });

  it("manifest overrides lower the score and name each key (ADR 0065 §5)", () => {
    const clean = buildPostureReport(config(), ctx());
    expect(check(clean, "manifest_overrides").status).toBe("ok");
    const overridden = buildPostureReport(
      config(),
      ctx({ env: { ATF_MANIFEST_OVERRIDES: "runtime.RETRIEVAL_CACHE_TTL_MS,gate.MCPGATE_LOG_JSON" } }),
    );
    const c = check(overridden, "manifest_overrides");
    expect(c.status).toBe("warn");
    expect(c.message).toContain("2 override(s)");
    expect(c.message).toContain("runtime.RETRIEVAL_CACHE_TTL_MS");
    expect(c.message).toContain("gate.MCPGATE_LOG_JSON");
    expect(overridden.score).toBeLessThan(clean.score);
  });

  describe("rls", () => {
    it("ok with RLS enabled and required (the defaults)", () => {
      expect(check(buildPostureReport(config(), ctx()), "rls").status).toBe("ok");
    });
    it("fail when RLS is off while tenant isolation is on", () => {
      const report = buildPostureReport(
        config({ tenantRlsEnabled: false, tenantIsolationEnabled: true }),
        ctx(),
      );
      expect(check(report, "rls").status).toBe("fail");
      expect(check(report, "rls").weight).toBe(3);
    });
    it("warn when RLS is off without isolation (single-tenant choice)", () => {
      const report = buildPostureReport(config({ tenantRlsEnabled: false }), ctx());
      expect(check(report, "rls").status).toBe("warn");
    });
    it("warn when RLS is enabled but not required", () => {
      const report = buildPostureReport(config({ tenantRlsRequired: false }), ctx());
      expect(check(report, "rls").status).toBe("warn");
    });
  });

  describe("tool_authz", () => {
    it("absent when nobody looked", () => {
      const report = buildPostureReport(config(), ctx());
      expect(report.checks.find((c) => c.id === "tool_authz")).toBeUndefined();
    });
    it("reports what the policy amounts to", () => {
      const status = (toolAuthz: PostureContext["toolAuthz"], over: Partial<AppConfig> = {}) =>
        check(buildPostureReport(config(over), ctx({ toolAuthz })), "tool_authz").status;
      expect(status("enforced")).toBe("ok");
      expect(status("allow_all")).toBe("warn");
      expect(status("observe")).toBe("warn");
      expect(status("stale")).toBe("warn");
      expect(status("missing")).toBe("fail");
      expect(status("missing", { appEnv: "development" })).toBe("warn");
    });
  });

  it("pii_vault warns while only patterns are detected", () => {
    const report = buildPostureReport(config({ piiDetectors: undefined }), ctx());
    expect(check(report, "pii_vault").status).toBe("warn");
    expect(check(report, "pii_vault").message).toContain("PII_DETECTORS");
  });

  describe("approver_rules", () => {
    it("absent when no scan ran", () => {
      const report = buildPostureReport(config(), ctx());
      expect(report.checks.find((c) => c.id === "approver_rules")).toBeUndefined();
    });
    it("ok for a clean scan", () => {
      const report = buildPostureReport(
        config(),
        ctx({ approverRules: { fatalCount: 0, warningCount: 0, details: [] } }),
      );
      expect(check(report, "approver_rules").status).toBe("ok");
    });
    it("warn for reviewable findings, fail for fatal ones", () => {
      const warn = buildPostureReport(
        config(),
        ctx({ approverRules: { fatalCount: 0, warningCount: 2, details: ["a", "b"] } }),
      );
      expect(check(warn, "approver_rules").status).toBe("warn");
      expect(check(warn, "approver_rules").message).toContain("a");
      const fail = buildPostureReport(
        config(),
        ctx({ approverRules: { fatalCount: 1, warningCount: 0, details: ["broken"] } }),
      );
      expect(check(fail, "approver_rules").status).toBe("fail");
      expect(check(fail, "approver_rules").weight).toBe(2);
    });
  });

  describe("information_flow (ADR 0077)", () => {
    it("absent when no IFC facts are wired", () => {
      const report = buildPostureReport(config(), ctx());
      expect(
        report.checks.find((c) => c.id === "information_flow"),
      ).toBeUndefined();
    });
    it("ok for enforce with no refusals", () => {
      const report = buildPostureReport(
        config(),
        ctx({ informationFlow: { mode: "enforce", refusalCount: 0 } }),
      );
      const c = check(report, "information_flow");
      expect(c.status).toBe("ok");
      expect(c.area).toBe("compliance");
      // Weight stays small (medium=1): under enforce a violating flow already
      // fails the critical flow_load check — a higher weight double-counts.
      expect(c.weight).toBe(1);
    });
    it("warn when enforcement is off", () => {
      const report = buildPostureReport(
        config(),
        ctx({ informationFlow: { mode: "off", refusalCount: 0 } }),
      );
      expect(check(report, "information_flow").status).toBe("warn");
      expect(check(report, "information_flow").message).toContain("off");
    });
    it("warn when enforcement is warn-mode", () => {
      const report = buildPostureReport(
        config(),
        ctx({ informationFlow: { mode: "warn", refusalCount: 0 } }),
      );
      expect(check(report, "information_flow").status).toBe("warn");
    });
    it("warn when enforce refuses flows", () => {
      const report = buildPostureReport(
        config(),
        ctx({ informationFlow: { mode: "enforce", refusalCount: 2 } }),
      );
      expect(check(report, "information_flow").status).toBe("warn");
      expect(check(report, "information_flow").message).toContain("2 flow(s)");
    });
  });

  describe("sandbox", () => {
    it("ok when disabled — no execution surface at all", () => {
      expect(check(buildPostureReport(config(), ctx()), "sandbox").status).toBe("ok");
    });
    it("ok with the runner sidecar", () => {
      const report = buildPostureReport(config({ sandboxEnabled: true, sandboxMode: "runner" }), ctx());
      expect(check(report, "sandbox").status).toBe("ok");
    });
    it("warn for the direct daemon mount", () => {
      const report = buildPostureReport(config({ sandboxEnabled: true, sandboxMode: "direct" }), ctx());
      expect(check(report, "sandbox").status).toBe("warn");
    });
    it("warn for an unbounded sandbox network", () => {
      const report = buildPostureReport(
        config({ sandboxEnabled: true, sandboxMode: "runner", sandboxNetworkEnabled: true }),
        ctx(),
      );
      expect(check(report, "sandbox").status).toBe("warn");
      expect(check(report, "sandbox").message).toContain("SANDBOX_NETWORK_ALLOWLIST");
    });
  });

  describe("token_algorithm", () => {
    it("ok when no transaction tokens are issued", () => {
      expect(check(buildPostureReport(config(), ctx()), "token_algorithm").status).toBe("ok");
    });
    it("ok for EdDSA via a configured PKCS8 key (ADR 0063 default)", () => {
      const report = buildPostureReport(config(), ctx({ env: { TRANSACTION_SIGNING_KEY: "pem" } }));
      expect(check(report, "token_algorithm").status).toBe("ok");
      expect(check(report, "token_algorithm").message).toContain("EdDSA");
    });
    it("warn for the legacy HS256 shared secret", () => {
      const report = buildPostureReport(config(), ctx({ env: { AGENT_TRANSACTION_SECRET: "s3cret" } }));
      expect(check(report, "token_algorithm").status).toBe("warn");
      expect(check(report, "token_algorithm").weight).toBe(2);
    });
    it("fail for an asymmetric algorithm without its key", () => {
      // Tokens ARE issued (secret present) but the explicit alg needs a PKCS8
      // key that is missing — issuance would fail at runtime (ADR 0063).
      const report = buildPostureReport(
        config(),
        ctx({ env: { AGENT_TRANSACTION_SECRET: "s3cret", TRANSACTION_SIGNING_ALG: "ES256" } }),
      );
      expect(check(report, "token_algorithm").status).toBe("fail");
    });
    it("fail for an unknown algorithm", () => {
      const report = buildPostureReport(
        config(),
        ctx({ env: { AGENT_TRANSACTION_SECRET: "s", TRANSACTION_SIGNING_ALG: "none" } }),
      );
      expect(check(report, "token_algorithm").status).toBe("fail");
    });
  });

  it("computePostureScore is the documented weighted mean", () => {
    // Two critical (3) and one medium (1): total 7.
    expect(
      computePostureScore([
        { id: "evidence_key", status: "ok" },
        { id: "auth_mode", status: "warn" },
        { id: "egress", status: "fail" },
      ]),
    ).toBe(Math.round((100 * (3 + 1.5 + 0)) / 7));
    // Info checks are excluded entirely.
    expect(
      computePostureScore([
        { id: "timestamps", status: "fail" },
        { id: "independent_witness", status: "fail" },
      ]),
    ).toBe(100);
    // Unknown ids score as medium.
    expect(computePostureScore([{ id: "brand_new", status: "warn" }])).toBe(50);
  });
});

describe("formatPostureReportAsTable", () => {
  it("renders STATUS, ID and MESSAGE columns plus the tally", () => {
    const report = buildPostureReport(config(), ctx());
    const table = formatPostureReportAsTable(report);
    const lines = table.split("\n");
    expect(lines[0]).toStartWith("OK    evidence_key  ");
    expect(lines[0]).toContain("EVIDENCE_SIGNING_KEY");
    expect(lines[lines.length - 1]).toBe("21 ok, 0 warn, 0 fail (overall: OK)");
    expect(table).toContain("score 100/100");
  });

  it("marks failing rows FAIL", () => {
    const report = buildPostureReport(config(), ctx({ flowLoadFailures: 1 }));
    const table = formatPostureReportAsTable(report);
    expect(table).toContain("FAIL  flow_load");
    expect(table).toContain("20 ok, 0 warn, 1 fail (overall: FAIL)");
  });
});

describe("postureCriticalFailures / formatPostureStartupLine", () => {
  it("lists nothing for a clean report and renders the startup line", () => {
    const report = buildPostureReport(config(), ctx());
    expect(postureCriticalFailures(report)).toEqual([]);
    expect(formatPostureStartupLine(report)).toBe(
      "posture score=100 critical_failures=[]",
    );
  });

  it("names failing critical checks only", () => {
    // flow_load and auth_mode are critical; transport (tls null) only warns.
    const report = buildPostureReport(
      config({ authnMode: "disabled", tls: null }),
      ctx({ flowLoadFailures: 2 }),
    );
    const critical = postureCriticalFailures(report);
    expect(critical).toContain("flow_load");
    expect(critical).toContain("auth_mode");
    expect(critical).not.toContain("transport");
    const line = formatPostureStartupLine(report);
    expect(line).toMatch(/^posture score=\d+ critical_failures=\[[^\]]*\]$/);
    expect(line).toContain("flow_load");
    expect(line).toContain("auth_mode");
    expect(line).not.toContain("transport");
  });

  it("keeps warn-only findings out of critical_failures", () => {
    const report = buildPostureReport(config({ tls: null }), ctx());
    expect(report.status).toBe("warn");
    expect(postureCriticalFailures(report)).toEqual([]);
    expect(formatPostureStartupLine(report)).toBe(
      `posture score=${report.score} critical_failures=[]`,
    );
  });
});

describe("postureMinScoreViolation", () => {
  it("passes when the threshold is unset (empty default)", () => {
    const report = buildPostureReport(
      config({ authnMode: "disabled", tls: null }),
      ctx({ flowLoadFailures: 2 }),
    );
    expect(postureMinScoreViolation(report, undefined)).toBeNull();
  });

  it("passes at exactly the threshold", () => {
    const report = buildPostureReport(config(), ctx());
    expect(report.score).toBe(100);
    expect(postureMinScoreViolation(report, 100)).toBeNull();
  });

  it("reports the shortfall below the threshold", () => {
    const report = buildPostureReport(
      config({ authnMode: "disabled", tls: null }),
      ctx({ flowLoadFailures: 2 }),
    );
    expect(report.score).toBeLessThan(100);
    const violation = postureMinScoreViolation(report, 100);
    expect(violation).toBeString();
    expect(violation).toContain(`posture score ${report.score}`);
    expect(violation).toContain("POSTURE_MIN_SCORE 100");
  });

  it("threshold 0 never blocks", () => {
    const report = buildPostureReport(
      config({ authnMode: "disabled", tls: null }),
      ctx({ flowLoadFailures: 2 }),
    );
    expect(postureMinScoreViolation(report, 0)).toBeNull();
  });
});
