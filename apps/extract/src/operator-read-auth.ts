// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Operator-read authentication for the job reads (ADR 0037).
 *
 * The Runtime reads Extract's job overview on behalf of a signed-in operator
 * with a transaction token carrying `purpose: "operator-read"` and the
 * operator's verified tenant. Mounted on `/v2/jobs` in front of the regular
 * auth middleware: an operator-read bearer is accepted on `GET /v2/jobs`,
 * `GET /v2/jobs/summary` and `GET /v2/jobs/{id}` only, becomes the request
 * principal (tenant and user from the token) and runs under that tenant's
 * database scope. Figures, the job document, the event stream and every
 * write are refused. Any other request goes to the regular auth middleware
 * unchanged, which refuses an operator-read bearer on every other route.
 */
import type { RequestHandler, Response } from "express";
import {
  OperatorReadError,
  peekOperatorReadToken,
  verifyOperatorReadToken,
  type OperatorReadVerifyOptions,
} from "@atf/security-kit";
import { setPrincipal } from "./request-principal.js";

export interface OperatorReadJobsAuthOptions {
  /** OPERATOR_READ_ENABLED. When false, operator-read bearers reach `authMiddleware` (which refuses them). */
  enabled: boolean;
  /** Verification settings; required when `enabled` is true. */
  verifyOptions?: OperatorReadVerifyOptions;
  /** The regular auth middleware (auth, identity check, request database scope). */
  authMiddleware: RequestHandler;
  /** Runs the rest of the chain under the principal's tenant database scope (RLS). */
  withRequestScope: RequestHandler;
  tenantIsolationEnabled: boolean;
  defaultTenantId: string;
}

/** Scope of an operator-read principal: the one `requireJobRead` checks. */
export const OPERATOR_READ_SCOPES = ["extract.admin"] as const;
/** Clock tolerance and longest lifetime of an operator-read token, in seconds. */
export const OPERATOR_READ_CLOCK_TOLERANCE_SECONDS = 30;
export const OPERATOR_READ_MAX_TTL_SECONDS = 300;

const JOB_READ_PATH =
  /^\/(?:summary|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\/?$/i;

function bearerOf(header: string | undefined): string | null {
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

function refuse(res: Response, status: number, code: string, error: string): void {
  res.status(status).json({ error, code, retryable: status === 503 });
}

export function createOperatorReadJobsAuth(options: OperatorReadJobsAuthOptions): RequestHandler {
  const { enabled, verifyOptions, authMiddleware, withRequestScope } = options;
  if (enabled && verifyOptions === undefined) {
    throw new Error("Operator-read authentication is enabled without verification options");
  }
  const defaultTenantId = options.defaultTenantId.trim() || "default";
  return (req, res, next) => {
    const bearer = bearerOf(req.headers["authorization"]);
    if (!enabled || verifyOptions === undefined || bearer === null || !peekOperatorReadToken(bearer)) {
      authMiddleware(req, res, next);
      return;
    }
    if (req.method !== "GET" || !JOB_READ_PATH.test(req.path)) {
      refuse(
        res,
        403,
        "OPERATOR_READ_NOT_ALLOWED",
        "Operator-read tokens are accepted only on the knowledge read endpoints",
      );
      return;
    }
    verifyOperatorReadToken(bearer, verifyOptions).then(
      (verified) => {
        setPrincipal(req, {
          userId: verified.userId,
          userGroups: undefined,
          tenantId: options.tenantIsolationEnabled ? verified.tenantId : defaultTenantId,
          scopes: [...OPERATOR_READ_SCOPES],
          source: "operator-read",
        });
        withRequestScope(req, res, next);
      },
      (err: unknown) => {
        if (err instanceof OperatorReadError) {
          refuse(res, err.status, err.code, "Operator-read token refused");
          return;
        }
        next(err);
      },
    );
  };
}
