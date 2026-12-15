// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Extract posture facts for the peer posture endpoint (WS10-T04).
 * Pure config → checks mapping; the endpoint semantics themselves are
 * covered by the security-kit handler tests.
 */

import { describe, expect, it } from "vitest";
import {
  extractPostureChecks,
  type ExtractPostureConfig,
} from "../src/handlers/posture-checks.js";

function cfg(over: Partial<ExtractPostureConfig> = {}): ExtractPostureConfig {
  return { authnMode: "token", tls: null, ...over };
}

function check(config: ExtractPostureConfig, id: string) {
  return extractPostureChecks(config).find((c) => c.id === id);
}

describe("extractPostureChecks (WS10-T04)", () => {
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
      check(cfg({ tls: { certFile: "/a", keyFile: "/b" } }), "transport")
        ?.status,
    ).toBe("ok");
  });
});
