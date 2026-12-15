// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Gate health probes. An instance whose `auth.mode` is `disabled` answers every
 * request anonymously; both probes say so (`auth: "disabled"`), so it cannot be
 * mistaken for a protected one.
 */
import { afterEach, describe, expect, it } from "bun:test";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { installHealthRoutes } from "../../src/server/health-routes.ts";
import { SERVICE_CONTRACTS, SERVICE_VERSION } from "../../src/service-info.ts";

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

async function serve(
  authDisabled: boolean | undefined,
  posture?: {
    token: () => string | null | undefined;
    checks: () => readonly { id: string; status: "ok" | "warn" | "fail"; message?: string }[];
  },
): Promise<string> {
  const app = express();
  installHealthRoutes(app, {
    db: { names: () => [], healthcheck: async () => undefined },
    toolCount: () => 3,
    transactionLedger: { backing: "memory" },
    ...(authDisabled !== undefined ? { authDisabled } : {}),
    ...(posture !== undefined ? { posture } : {}),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server?.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("Gate health probes · auth signal", () => {
  it("both probes carry auth: disabled while authentication is off", async () => {
    const base = await serve(true);
    expect(((await (await fetch(`${base}/healthz`)).json()) as { auth?: string }).auth).toBe("disabled");
    expect(((await (await fetch(`${base}/readyz`)).json()) as { auth?: string }).auth).toBe("disabled");
  });

  it("adds nothing when authentication is on (or the flag is absent)", async () => {
    for (const flag of [false, undefined]) {
      const base = await serve(flag);
      const healthz = (await (await fetch(`${base}/healthz`)).json()) as Record<string, unknown>;
      expect(healthz.status).toBe("ok");
      expect(healthz).not.toHaveProperty("auth");
      expect(await (await fetch(`${base}/readyz`)).json()).not.toHaveProperty("auth");
      server?.close();
    }
  });
});

describe("Gate health probes · version identity (ADR 0066)", () => {
  it("/healthz carries the product version and the contract wire versions", async () => {
    const base = await serve(undefined);
    const body = (await (await fetch(`${base}/healthz`)).json()) as {
      version: string;
      contracts: { name: string; version: string; accepted?: string[] }[];
    };
    expect(body.version).toBe(SERVICE_VERSION);
    expect(body.contracts).toEqual(SERVICE_CONTRACTS);
    // Version identifiers only — the unauthenticated probe must not carry
    // anything beyond name/version (and the accept list where declared).
    for (const contract of body.contracts) {
      expect(Object.keys(contract).sort()).toEqual(
        contract.accepted === undefined
          ? ["name", "version"]
          : ["accepted", "name", "version"],
      );
    }
  });
});

describe("Gate peer posture endpoint (WS10-T04)", () => {
  const checks = [
    { id: "auth_mode", status: "ok", message: "auth.mode=static" },
    { id: "transport", status: "warn", message: "listener serves plain HTTP" },
  ] as const;

  it("is not installed at all without a posture dep", async () => {
    const base = await serve(undefined);
    const res = await fetch(`${base}/health/posture`);
    expect(res.status).toBe(404);
  });

  it("answers 404 while no token is configured — no details leak", async () => {
    const base = await serve(undefined, {
      token: () => null,
      checks: () => checks,
    });
    const res = await fetch(`${base}/health/posture`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("auth_mode");
  });

  it("answers 401 without or with a wrong bearer token", async () => {
    const base = await serve(undefined, {
      token: () => "gate-posture-token-123",
      checks: () => checks,
    });
    const anonymous = await fetch(`${base}/health/posture`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.text()).not.toContain("auth_mode");
    const wrong = await fetch(`${base}/health/posture`, {
      headers: { authorization: "Bearer wrong-token-0000" },
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).not.toContain("auth_mode");
  });

  it("returns the full report for a valid token", async () => {
    const base = await serve(undefined, {
      token: () => "gate-posture-token-123",
      checks: () => checks,
    });
    const res = await fetch(`${base}/health/posture`, {
      headers: { authorization: "Bearer gate-posture-token-123" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      service: string;
      status: string;
      checkedAt: string;
      checks: { id: string }[];
    };
    expect(body.service).toBe("gate");
    expect(body.status).toBe("warn");
    expect(typeof body.checkedAt).toBe("string");
    expect(body.checks.map((c) => c.id)).toEqual(["auth_mode", "transport"]);
  });
});
