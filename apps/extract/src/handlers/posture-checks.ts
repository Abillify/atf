// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Extract posture facts for the peer posture endpoint (WS10-T04).
 *
 * The Runtime polls `GET /health/posture` so its posture score rates the
 * deployment, not only its own process. These checks translate Extract's own
 * configuration into the shared `PeerPostureCheck` shape — the security
 * properties the Runtime scores for itself (`auth_mode`, `transport`), seen
 * from the peer side. Derived from config only: no probes, no I/O, safe to
 * call per request.
 */

import type { PeerPostureCheck, ServerTlsConfig } from "@atf/security-kit";

/** The posture-relevant slice of the Extract configuration. */
export interface ExtractPostureConfig {
  authnMode: "disabled" | "token" | "oidc" | "token_or_oidc";
  tls: ServerTlsConfig | null;
}

/** Derive Extract's posture checks from its configuration. */
export function extractPostureChecks(
  config: ExtractPostureConfig,
): PeerPostureCheck[] {
  const checks: PeerPostureCheck[] = [];

  // auth_mode: an anonymous converter accepts arbitrary files from anyone —
  // the worst finding, mirroring the Runtime's own critical auth_mode check.
  checks.push(
    config.authnMode === "disabled"
      ? {
          id: "auth_mode",
          status: "fail",
          message: "AUTHN_MODE=disabled — every request is anonymous",
        }
      : {
          id: "auth_mode",
          status: "ok",
          message: `AUTHN_MODE=${config.authnMode}`,
        },
  );

  // transport: plain HTTP unless TLS terminates at a trusted proxy.
  checks.push(
    config.tls !== null
      ? { id: "transport", status: "ok", message: "listener serves TLS" }
      : {
          id: "transport",
          status: "warn",
          message:
            "listener serves plain HTTP (TLS_CERT_FILE/TLS_KEY_FILE unset)",
        },
  );

  return checks;
}
