// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Search posture facts for the peer posture endpoint.
 *
 * The Runtime polls `GET /health/posture` so its posture score rates the
 * deployment, not only its own process. These checks translate Search's own
 * configuration into the shared `PeerPostureCheck` shape — the security
 * properties the Runtime scores for itself (`auth_mode`, `transport`, `rls`),
 * seen from the peer side. Derived from config only: no probes, no I/O, safe
 * to call per request.
 */

import type { PeerPostureCheck, ServerTlsConfig } from "@atf/security-kit";

/** The posture-relevant slice of the Search configuration. */
export interface SearchPostureConfig {
  authnMode: "disabled" | "token" | "oidc" | "token_or_oidc";
  tenantRlsEnabled: boolean;
  tenantRlsRequired: boolean;
  tenantIsolationEnabled: boolean;
  /**
   * POSTGRES_OPERATOR_URL (ADR 0061, operator-role separation). Optional so
   * callers that predate it score as the legacy single-role mode.
   */
  postgresOperatorUrl?: string | null;
  tls: ServerTlsConfig | null;
}

/** Derive Search's posture checks from its configuration. */
export function searchPostureChecks(
  config: SearchPostureConfig,
): PeerPostureCheck[] {
  const checks: PeerPostureCheck[] = [];

  // auth_mode: an anonymous index service is the worst finding, mirroring the
  // Runtime's own critical auth_mode check.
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
    config.tls !== null && config.tls !== undefined
      ? { id: "transport", status: "ok", message: "listener serves TLS" }
      : {
          id: "transport",
          status: "warn",
          message:
            "listener serves plain HTTP (TLS_CERT_FILE/TLS_KEY_FILE unset)",
        },
  );

  // rls: per-tenant row-level security in the index database.
  checks.push(
    config.tenantRlsEnabled
      ? config.tenantRlsRequired
        ? config.postgresOperatorUrl
          ? {
              id: "rls",
              status: "ok",
              message:
                "tenant RLS enabled and required; maintenance bound to a separate operator role",
            }
          : {
              id: "rls",
              status: "warn",
              message:
                "tenant RLS enabled and required, but without POSTGRES_OPERATOR_URL the operator scope is a GUC the application role can set itself (no protection against SQL injection)",
            }
        : {
            id: "rls",
            status: "warn",
            message:
              "TENANT_RLS_REQUIRED=false — a missing policy does not fail queries",
          }
      : config.tenantIsolationEnabled
        ? {
            id: "rls",
            status: "fail",
            message:
              "TENANT_RLS_ENABLED=false while tenant isolation is on — tenant data is unseparated in the index",
          }
        : {
            id: "rls",
            status: "warn",
            message: "TENANT_RLS_ENABLED=false",
          },
  );

  return checks;
}
