// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Search posture facts for the peer posture endpoint (WS10-T04).
 * Pure config → checks mapping; the endpoint semantics themselves are
 * covered by the security-kit handler tests.
 */

import { describe, expect, it } from "vitest";
import {
  searchPostureChecks,
  type SearchPostureConfig,
} from "../src/handlers/posture-checks.js";

function cfg(over: Partial<SearchPostureConfig> = {}): SearchPostureConfig {
  return {
    authnMode: "token",
    tenantRlsEnabled: true,
    tenantRlsRequired: true,
    tenantIsolationEnabled: true,
    tls: null,
    ...over,
  };
}

function check(config: SearchPostureConfig, id: string) {
  return searchPostureChecks(config).find((c) => c.id === id);
}

describe("searchPostureChecks (WS10-T04)", () => {
  it("fails auth_mode when authentication is disabled", () => {
    const c = check(cfg({ authnMode: "disabled" }), "auth_mode");
    expect(c?.status).toBe("fail");
    expect(c?.message).toContain("AUTHN_MODE=disabled");
  });

  it("accepts any enabled authn mode", () => {
    for (const authnMode of ["token", "oidc", "token_or_oidc"] as const) {
      expect(check(cfg({ authnMode }), "auth_mode")?.status).toBe("ok");
    }
  });

  it("warns on a plain-HTTP listener, ok with TLS", () => {
    expect(check(cfg({ tls: null }), "transport")?.status).toBe("warn");
    expect(
      check(
        cfg({ tls: { certFile: "/a", keyFile: "/b" } }),
        "transport",
      )?.status,
    ).toBe("ok");
  });

  it("grades RLS: ok when required, warn when optional, fail when off under isolation", () => {
    expect(check(cfg(), "rls")?.status).toBe("ok");
    expect(
      check(cfg({ tenantRlsRequired: false }), "rls")?.status,
    ).toBe("warn");
    const off = check(cfg({ tenantRlsEnabled: false }), "rls");
    expect(off?.status).toBe("fail");
    expect(off?.message).toContain("tenant isolation");
    expect(
      check(
        cfg({ tenantRlsEnabled: false, tenantIsolationEnabled: false }),
        "rls",
      )?.status,
    ).toBe("warn");
  });
});
