// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the peer posture probe (`src/observability/peer-posture.ts`)
 * and its posture wiring (WS10-T04).
 */

import { describe, it, expect } from "bun:test";
import {
  createPeerPostureChecker,
  postureUrlOf,
  type PeerPostureChecker,
  type PeerPostureTarget,
} from "../peer-posture.js";
import { buildPostureReport, type PostureContext } from "../../compliance/posture.js";
import type { AppConfig } from "../../config/schema.js";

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
    egressAllowedHosts: ["api.openai.com"],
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

function target(
  service = "search",
  url = "http://search.test:8080",
  tokenEnv = "POSTURE_SEARCH_TOKEN",
): PeerPostureTarget {
  return { service, url, tokenEnv };
}

function postureBody(over: Record<string, unknown> = {}): unknown {
  return {
    service: "search",
    status: "ok",
    checkedAt: "2026-02-01T12:00:00.000Z",
    checks: [{ id: "auth_mode", status: "ok", message: "AUTHN_MODE=token" }],
    ...over,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init)) as unknown as typeof fetch;
}

function fixedClock(): () => Date {
  let ms = Date.parse("2026-02-01T12:00:00.000Z");
  return () => {
    ms += 1_000;
    return new Date(ms);
  };
}

/** Minimal Logger fake — only the levels the peer posture checker uses. */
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
  targets: readonly PeerPostureTarget[],
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
  opts: {
    tokens?: Record<string, string>;
    warn?: (msg: string, fields?: Record<string, unknown>) => void;
  } = {},
): PeerPostureChecker {
  return createPeerPostureChecker({
    targets,
    resolveToken: (env) => opts.tokens?.[env],
    fetchFn: stubFetch(handler),
    now: fixedClock(),
    ...(opts.warn !== undefined
      ? { logger: fakeLogger({ warn: opts.warn }) }
      : {}),
  });
}

describe("postureUrlOf", () => {
  it("appends /health/posture and strips trailing slashes", () => {
    expect(postureUrlOf(target("s", "http://h:1"))).toBe(
      "http://h:1/health/posture",
    );
    expect(postureUrlOf(target("s", "http://h:1///"))).toBe(
      "http://h:1/health/posture",
    );
  });
});

describe("createPeerPostureChecker", () => {
  it("warns before the first probe completed", () => {
    const checker = makeChecker([target()], () => jsonResponse(postureBody()));
    const report = checker.report();
    expect(report.status).toBe("warn");
    expect(report.checked).toBe(false);
    expect(report.details[0]).toContain("still pending");
  });

  it("reports ok for a clean peer and sends the bearer token", async () => {
    const seen: { url: string; auth?: string | null }[] = [];
    const checker = makeChecker(
      [target()],
      (url, init) => {
        seen.push({
          url,
          auth: new Headers(init?.headers).get("authorization"),
        });
        return jsonResponse(postureBody());
      },
      { tokens: { POSTURE_SEARCH_TOKEN: "tok-123" } },
    );
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("ok");
    expect(report.checked).toBe(true);
    expect(report.details).toEqual([]);
    expect(report.peers[0]?.status).toBe("ok");
    expect(seen[0]?.url).toBe("http://search.test:8080/health/posture");
    expect(seen[0]?.auth).toBe("Bearer tok-123");
  });

  it("warns (never fails) for an unreachable peer", async () => {
    const checker = makeChecker(
      [target()],
      () => {
        throw new Error("connect ECONNREFUSED");
      },
      { tokens: { POSTURE_SEARCH_TOKEN: "tok-123" } },
    );
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("warn");
    expect(report.peers[0]?.reachable).toBe(false);
    expect(report.details[0]).toContain("ECONNREFUSED");
  });

  it("fails when a peer reports a failing check", async () => {
    const checker = makeChecker(
      [target()],
      () =>
        jsonResponse(
          postureBody({
            status: "fail",
            checks: [
              {
                id: "auth_mode",
                status: "fail",
                message: "AUTHN_MODE=disabled — every request is anonymous",
              },
            ],
          }),
        ),
      { tokens: { POSTURE_SEARCH_TOKEN: "tok-123" } },
    );
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("fail");
    expect(report.details[0]).toContain("auth_mode=fail");
  });

  it("warns when no token is configured for a target", async () => {
    const checker = makeChecker([target()], () => jsonResponse(postureBody()));
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("warn");
    expect(report.peers[0]?.reason).toBe(
      "no token configured in POSTURE_SEARCH_TOKEN",
    );
  });

  it("classifies 401, 404 and invalid bodies with distinct reasons", async () => {
    const cases: [Response, string][] = [
      [jsonResponse({ error: "invalid_token" }, 401), "rejected the service token (HTTP 401)"],
      [jsonResponse({ error: "posture_endpoint_disabled" }, 404), "does not serve /health/posture"],
      [jsonResponse({ nope: true }), "not a peer posture report"],
      [jsonResponse({}, 500), "HTTP 500"],
    ];
    for (const [response, expected] of cases) {
      const checker = makeChecker([target()], () => response, {
        tokens: { POSTURE_SEARCH_TOKEN: "tok-123" },
      });
      await checker.refresh();
      expect(checker.report().peers[0]?.reason).toContain(expected);
      expect(checker.report().status).toBe("warn");
    }
  });

  it("aggregates the worst status across peers", async () => {
    const checker = makeChecker(
      [
        target("search", "http://search:1"),
        target("extract", "http://extract:2", "POSTURE_EXTRACT_TOKEN"),
      ],
      (url) =>
        url.includes("extract")
          ? jsonResponse(
              postureBody({
                service: "extract",
                status: "warn",
                checks: [{ id: "transport", status: "warn" }],
              }),
            )
          : jsonResponse(postureBody()),
      {
        tokens: {
          POSTURE_SEARCH_TOKEN: "a",
          POSTURE_EXTRACT_TOKEN: "b",
        },
      },
    );
    await checker.refresh();
    expect(checker.report().status).toBe("warn");
    expect(checker.report().peers).toHaveLength(2);
    expect(checker.report().details).toHaveLength(1);
  });

  it("warns once per peer and state change, not per poll", async () => {
    const warnings: string[] = [];
    const checker = makeChecker(
      [target()],
      () => {
        throw new Error("down");
      },
      { warn: (msg) => warnings.push(msg) },
    );
    await checker.refresh();
    await checker.refresh();
    await checker.refresh();
    expect(warnings).toHaveLength(1);
  });

  it("deduplicates targets by service and url", async () => {
    let probes = 0;
    const checker = makeChecker(
      [target("search", "http://s:1"), target("search", "http://s:1")],
      () => {
        probes += 1;
        return jsonResponse(postureBody());
      },
      { tokens: { POSTURE_SEARCH_TOKEN: "t" } },
    );
    await checker.refresh();
    expect(probes).toBe(1);
    expect(checker.report().peers).toHaveLength(1);
  });

  it("is ok with an empty target list", async () => {
    const checker = makeChecker([], () => jsonResponse(postureBody()));
    await checker.refresh();
    const report = checker.report();
    expect(report.status).toBe("ok");
    expect(report.checked).toBe(true);
    expect(report.peers).toEqual([]);
  });
});

describe("posture report · peer_posture check (WS10-T04)", () => {
  function ctxWith(
    peerPosture: PostureContext["peerPosture"],
  ): PostureContext {
    return {
      compliancePolicyLoaded: true,
      flowLoadFailures: 0,
      now: new Date("2026-02-01T12:00:00.000Z"),
      env: {},
      ...(peerPosture !== undefined ? { peerPosture } : {}),
    };
  }

  it("is absent when no peer posture is wired", () => {
    const report = buildPostureReport(config(), ctxWith(undefined));
    expect(report.checks.some((c) => c.id === "peer_posture")).toBe(false);
  });

  it("is ok when all peers are clean", () => {
    const report = buildPostureReport(
      config(),
      ctxWith({ status: "ok", details: [] }),
    );
    const check = report.checks.find((c) => c.id === "peer_posture");
    expect(check?.status).toBe("ok");
  });

  it("warns with the peer details and fails on a failing peer", () => {
    const warn = buildPostureReport(
      config(),
      ctxWith({ status: "warn", details: ["search (http://s/health/posture): down"] }),
    );
    const warnCheck = warn.checks.find((c) => c.id === "peer_posture");
    expect(warnCheck?.status).toBe("warn");
    expect(warnCheck?.message).toContain("search");
    expect(warnCheck?.message).toContain("verify the peers");

    const fail = buildPostureReport(
      config(),
      ctxWith({ status: "fail", details: ["extract: auth_mode=fail"] }),
    );
    expect(fail.checks.find((c) => c.id === "peer_posture")?.status).toBe(
      "fail",
    );
  });

  it("lowers the score when a peer fails", () => {
    const clean = buildPostureReport(config(), ctxWith({ status: "ok", details: [] }));
    const broken = buildPostureReport(
      config(),
      ctxWith({ status: "fail", details: ["extract: auth_mode=fail"] }),
    );
    expect(broken.score).toBeLessThan(clean.score);
  });
});
