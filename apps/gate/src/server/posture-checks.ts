// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Gate posture facts for the peer posture endpoint (WS10-T04).
 *
 * The Runtime polls `GET /health/posture` so its posture score rates the
 * deployment, not only its own process. These checks translate the Gate's own
 * configuration into the shared `PeerPostureCheck` shape — the same security
 * properties the Runtime scores for itself (`auth_mode`, `transport`), seen
 * from the peer side. Derived from config only: no probes, no I/O, safe to
 * call per request.
 */

import type { PeerPostureCheck } from "@atf/security-kit";
import type { AppConfig } from "../config/schema.ts";

/** Derive the Gate's posture checks from its configuration. */
export function gatePostureChecks(
  config: Pick<AppConfig, "auth" | "server">,
): PeerPostureCheck[] {
  const tls = config.server.tls;
  const outbound = config.server.outbound;
  const metrics = config.server.metrics;
  const checks: PeerPostureCheck[] = [];

  // auth_mode: an anonymous gateway is the worst finding, mirroring the
  // Runtime's own critical auth_mode check.
  checks.push(
    config.auth.mode === "disabled"
      ? {
          id: "auth_mode",
          status: "fail",
          message: "auth.mode is disabled — every request is anonymous",
        }
      : {
          id: "auth_mode",
          status: "ok",
          message: `auth.mode=${config.auth.mode}`,
        },
  );

  // transport: plain HTTP unless TLS terminates at a trusted proxy.
  checks.push(
    tls !== undefined
      ? { id: "transport", status: "ok", message: "listener serves TLS" }
      : {
          id: "transport",
          status: "warn",
          message:
            "listener serves plain HTTP (TLS_CERT_FILE/TLS_KEY_FILE unset)",
        },
  );

  // egress: the tool-call SSRF allow-list (mirrors the Runtime egress check).
  checks.push(
    outbound.allowedHosts.length > 0
      ? {
          id: "egress",
          status: "ok",
          message: `outbound allow-list has ${outbound.allowedHosts.length} host(s)`,
        }
      : {
          id: "egress",
          status: "warn",
          message: "outbound.allowedHosts is empty — tools may call any host",
        },
  );

  // disclosure: the metrics exposition carries a usage profile.
  checks.push(
    !metrics.enabled
      ? { id: "disclosure", status: "ok", message: "metrics endpoint disabled" }
      : metrics.allowUnauthenticated
        ? {
            id: "disclosure",
            status: "warn",
            message:
              "metrics.allowUnauthenticated is true — exposition is open to everyone",
          }
        : {
            id: "disclosure",
            status: "ok",
            message: "metrics endpoint is token/loopback protected",
          },
  );

  return checks;
}
