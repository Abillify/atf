// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the peer version check (`src/observability/peer-versions.ts`)
 * and its readiness/posture wiring (ADR 0066 decision 4).
 */

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import {
  createPeerVersionsChecker,
  parseVersionReport,
  type PeerVersionsChecker,
} from "../peer-versions.js";
import { createHealthRouter, type ReadinessResponse } from "../../routes/health.js";
import {
  buildPostureReport,
  type PostureContext,
} from "../../compliance/posture.js";
import type { AppConfig } from "../../config/schema.js";
import type { ServiceVersionReport } from "@atf/contract-adapter";

const OWN: ServiceVersionReport = {
  version: "0.37.0",
  contracts: [
    { name: "atf-transaction", version: "1.0.0" },
    { name: "atf-identity-principal", version: "1.1.0", accepted: ["1.0.0"] },
  ],
};

function peerReport(over: Partial<ServiceVersionReport> = {}): ServiceVersionReport {
  return { version: "0.37.0", contracts: [{ name: "atf-transaction", version: "1.0.0" }], ...over };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(handler: (url: string) => Promise<Response> | Response): typeof fetch {
  return (async (input: RequestInfo | URL) =>
    handler(String(input))) as unknown as typeof fetch;
}

function fixedClock(): () => Date {
  let ms = Date.parse("2026-02-01T12:00:00.000Z");
  return () => {
    ms += 1_000;
    return new Date(ms);
  };
}

/** Minimal Logger fake — only the levels the peer checker uses. */
function fakeLogger(hooks: {
  warn?: (msg: string, fields?: Record<string, unknown>) => void;
  info?: (msg: string, fields?: Record<string, unknown>) => void;
}): import("../logger.js").Logger {
  const noop = () => {};
  return {
    debug: noop,
    info: (m, f) => hooks.info?.(m, f),
    warn: (m, f) => hooks.warn?.(m, f),
    error: noop,
    child: () => fakeLogger(hooks),
  };
}

function makeChecker(
  urls: readonly string[],
  handler: (url: string) => Promise<Response> | Response,
  loggerWarn?: (msg: string, fields?: Record<string, unknown>) => void,
): PeerVersionsChecker {
  return createPeerVersionsChecker({
    own: OWN,
    urls,
    fetchFn: stubFetch(handler),
    now: fixedClock(),
    ...(loggerWarn !== undefined
      ? { logger: fakeLogger({ warn: loggerWarn }) }
      : {}),
  });
}

describe("parseVersionReport", () => {
  it("accepts the { version, contracts } shape", () => {
    const parsed = parseVersionReport({
      version: "0.37.0",
      contracts: [{ name: "atf-transaction", version: "1.0.0", accepted: ["0.9.0"] }],
    });
    expect(parsed).toBeDefined();
    expect(parsed?.contracts[0]?.accepted).toEqual(["0.9.0"]);
  });

  it("rejects non-objects, missing fields, and malformed contracts", () => {
    expect(parseVersionReport(null)).toBeUndefined();
    expect(parseVersionReport("0.37.0")).toBeUndefined();
    expect(parseVersionReport({ version: "0.37.0" })).toBeUndefined();
    expect(parseVersionReport({ version: 1, contracts: [] })).toBeUndefined();
    expect(
      parseVersionReport({ version: "1.0.0", contracts: [{ name: "x" }] }),
    ).toBeUndefined();
    expect(
      parseVersionReport({ version: "1.0.0", contracts: ["atf-x"] }),
    ).toBeUndefined();
  });
});

describe("createPeerVersionsChecker", () => {
  it("reports ok for a peer within the window with compatible contracts", async () => {
    const checker = makeChecker(["http://search.test/health"], () =>
      jsonResponse(peerReport()),
    );
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("ok");
    expect(report.checked).toBe(true);
    expect(report.peers).toHaveLength(1);
    expect(report.peers[0]?.classification?.productWindow).toBe("within");
    expect(report.summary).toBe("");
  });

  it("warns (never fails) for a peer outside the product window", async () => {
    const warnings: Record<string, unknown>[] = [];
    const checker = makeChecker(
      ["http://gate.test/health"],
      () => jsonResponse(peerReport({ version: "0.35.0" })),
      (_msg, fields) => warnings.push(fields ?? {}),
    );
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("warn");
    expect(report.details[0]).toContain("outside the window");
    expect(checker.contractIncompatible()).toBe(false);
  });

  it("fails for a contract-incompatible peer and names the contract", async () => {
    const checker = makeChecker(["http://gate.test/health"], () =>
      jsonResponse(
        peerReport({ contracts: [{ name: "atf-transaction", version: "2.0.0" }] }),
      ),
    );
    await checker.refresh();
    expect(checker.report().status).toBe("fail");
    expect(checker.report().details[0]).toContain("atf-transaction");
    expect(checker.contractIncompatible()).toBe(true);
  });

  it("honours the accept list — an accepted older version is compatible", async () => {
    const checker = makeChecker(["http://gate.test/health"], () =>
      jsonResponse(
        peerReport({
          contracts: [
            { name: "atf-transaction", version: "1.0.0" },
            { name: "atf-identity-principal", version: "1.0.0" },
          ],
        }),
      ),
    );
    await checker.refresh();
    expect(checker.report().status).toBe("ok");
  });

  it("warns for an unreachable peer, never fails", async () => {
    const checker = makeChecker(["http://down.test/health"], async () => {
      throw new Error("ECONNREFUSED");
    });
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("warn");
    expect(report.details[0]).toContain("unreachable");
    expect(report.details[0]).toContain("ECONNREFUSED");
    expect(checker.contractIncompatible()).toBe(false);
  });

  it("treats a non-2xx answer and an invalid body as unreachable", async () => {
    const checker = makeChecker(
      ["http://a.test/health", "http://b.test/health"],
      (url) =>
        url.includes("a.test")
          ? jsonResponse({ error: "boom" }, 503)
          : jsonResponse({ status: "ok" }),
    );
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("warn");
    expect(report.peers.find((p) => p.url.includes("a.test"))?.reason).toBe("HTTP 503");
    expect(
      report.peers.find((p) => p.url.includes("b.test"))?.reason,
    ).toContain("health report");
  });

  it("warns when a peer reports none of the contracts this instance speaks", async () => {
    const checker = makeChecker(["http://old.test/health"], () =>
      jsonResponse({ version: "0.37.0", contracts: [] }),
    );
    await checker.refresh();
    expect(checker.report().status).toBe("warn");
    expect(checker.report().details[0]).toContain("no contract versions");
  });

  it("is pending (warn) before the first probe completes", () => {
    const checker = makeChecker(["http://search.test/health"], () => jsonResponse(peerReport()));
    const report = checker.report();
    expect(report.checked).toBe(false);
    expect(report.status).toBe("warn");
    expect(report.summary).toContain("pending");
  });

  it("logs warn once per peer and state change, not per poll", async () => {
    const warnings: unknown[] = [];
    const checker = makeChecker(
      ["http://gate.test/health"],
      () => jsonResponse(peerReport({ version: "0.35.0" })),
      (_msg, fields) => warnings.push(fields),
    );
    await checker.refresh();
    await checker.refresh();
    await checker.refresh();
    expect(warnings).toHaveLength(1);
  });

  it("logs once when a peer recovers to ok after a warn", async () => {
    let outside = true;
    const infos: unknown[] = [];
    const warnings: unknown[] = [];
    const checker = createPeerVersionsChecker({
      own: OWN,
      urls: ["http://gate.test/health"],
      fetchFn: stubFetch(() =>
        jsonResponse(peerReport({ version: outside ? "0.35.0" : "0.37.0" })),
      ),
      now: fixedClock(),
      logger: fakeLogger({
        warn: (_m, f) => warnings.push(f),
        info: (_m, f) => infos.push(f),
      }),
    });
    await checker.refresh();
    expect(warnings).toHaveLength(1);
    outside = false;
    await checker.refresh();
    expect(warnings).toHaveLength(1);
    expect(infos).toHaveLength(1);
  });

  it("is ok with no configured peers and never starts a timer", async () => {
    const checker = makeChecker([], () => jsonResponse(peerReport()));
    await checker.refresh();
    expect(checker.report().status).toBe("ok");
    expect(checker.report().checked).toBe(true);
    checker.start();
    checker.stop();
  });

  it("deduplicates and trims configured URLs", async () => {
    const seen: string[] = [];
    const checker = createPeerVersionsChecker({
      own: OWN,
      urls: [" http://a.test/health ", "http://a.test/health", ""],
      fetchFn: stubFetch((url) => {
        seen.push(url);
        return jsonResponse(peerReport());
      }),
      now: fixedClock(),
    });
    await checker.refresh();
    expect(seen).toEqual(["http://a.test/health"]);
    expect(checker.report().peers).toHaveLength(1);
  });

  it("stop() is idempotent and start() does not stack timers", () => {
    const checker = makeChecker(["http://a.test/health"], () => jsonResponse(peerReport()));
    checker.start();
    checker.start();
    checker.stop();
    checker.stop();
  });
});

// ---------------------------------------------------------------------------
// Readiness wiring (/health/ready)
// ---------------------------------------------------------------------------

async function ready(
  peerVersions?: () => { status: "ok" | "warn" | "fail"; summary: string },
): Promise<{ status: number; body: ReadinessResponse }> {
  const app = new Hono();
  app.route(
    "/",
    createHealthRouter(undefined, {
      database: { query: async () => [], close: async () => {} } as never,
      ...(peerVersions !== undefined ? { peerVersions } : {}),
    }),
  );
  const res = await app.request("/health/ready");
  return { status: res.status, body: (await res.json()) as ReadinessResponse };
}

describe("GET /health/ready peer_versions", () => {
  it("omits peer_versions when no checker is wired", async () => {
    const { status, body } = await ready();
    expect(status).toBe(200);
    expect(body.checks.peer_versions).toBeUndefined();
  });

  it("reports ok without affecting readiness", async () => {
    const { status, body } = await ready(() => ({ status: "ok", summary: "" }));
    expect(status).toBe(200);
    expect(body.checks.peer_versions?.status).toBe("ok");
  });

  it("degrades (200) for unreachable/outside-window peers", async () => {
    const { status, body } = await ready(() => ({
      status: "warn",
      summary: "http://gate.test/health: unreachable (ECONNREFUSED)",
    }));
    expect(status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.checks.peer_versions?.status).toBe("degraded");
    expect(body.checks.peer_versions?.reason).toContain("ECONNREFUSED");
  });

  it("is not_ready (503) when a peer speaks an incompatible contract", async () => {
    const { status, body } = await ready(() => ({
      status: "fail",
      summary: "http://gate.test/health: incompatible contract wire version(s): atf-transaction",
    }));
    expect(status).toBe(503);
    expect(body.status).toBe("not_ready");
    expect(body.checks.peer_versions?.status).toBe("unavailable");
    expect(body.checks.peer_versions?.reason).toContain("atf-transaction");
  });
});

// ---------------------------------------------------------------------------
// Posture wiring
// ---------------------------------------------------------------------------

function config(over: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    flowsDir: "./flows",
    monitoringTransport: "sse",
    mcpServers: [],
    corsOrigins: ["https://app.example.com"],
    appEnv: "production",
    evidenceSigningKey: "dGVzdC1lZDI1NTE5LXNlZWQtZm9yLXBvc3R1cmUtdGVzdHM=",
    auditAnchorFile: "/var/lib/atf/anchors.jsonl",
    egressAllowedHosts: ["api.example.com"],
    taintWriteToolsRequireApproval: true,
    aiDisclosure: "field",
    decisionReceiptsEnabled: true,
    receiptSigningKey: "receipt-secret",
    redisUrl: "redis://127.0.0.1:6379",
    auditPseudonymPepper: "synthetic-pepper-for-posture-tests-0000",
    piiVaultEnabled: true,
    approvalGateEnabled: true,
    authnMode: "token",
    replicas: 1,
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

describe("posture peer_versions", () => {
  it("is absent when no peer state is provided", () => {
    const report = buildPostureReport(config(), ctx());
    expect(report.checks.find((c) => c.id === "peer_versions")).toBeUndefined();
  });

  it("reports ok for compatible peers", () => {
    const report = buildPostureReport(
      config(),
      ctx({ peerVersions: { status: "ok", details: [] } }),
    );
    const c = report.checks.find((x) => x.id === "peer_versions");
    expect(c?.status).toBe("ok");
    expect(c?.area).toBe("compatibility");
  });

  it("carries warn details", () => {
    const report = buildPostureReport(
      config(),
      ctx({
        peerVersions: {
          status: "warn",
          details: ["http://gate.test/health: product version 0.35.0 outside the window"],
        },
      }),
    );
    const c = report.checks.find((x) => x.id === "peer_versions");
    expect(c?.status).toBe("warn");
    expect(c?.message).toContain("0.35.0");
  });

  it("fails the report for contract-incompatible peers", () => {
    const report = buildPostureReport(
      config(),
      ctx({
        peerVersions: {
          status: "fail",
          details: ["http://gate.test/health: incompatible contract wire version(s): atf-transaction"],
        },
      }),
    );
    expect(report.status).toBe("fail");
    const c = report.checks.find((x) => x.id === "peer_versions");
    expect(c?.status).toBe("fail");
    expect(c?.message).toContain("not ready");
  });
});
