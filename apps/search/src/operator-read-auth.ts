// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Operator-read authentication for the knowledge read endpoints (ADR 0037).
 *
 * The Runtime reads knowledge-base metadata on behalf of a signed-in operator
 * with a transaction token carrying `purpose: "operator-read"` and the
 * operator's verified tenant. This middleware sits in place of the regular
 * auth middleware on the listed GET routes only: an operator-read bearer is
 * verified and becomes the request principal (tenant and user from the
 * token); every other request goes to the regular auth middleware unchanged,
 * which refuses an operator-read bearer on every other route.
 */
import type { RequestHandler } from "express";
import {
  OperatorReadError,
  peekOperatorReadToken,
  verifyOperatorReadToken,
  type OperatorReadVerifyOptions,
} from "@atf/security-kit";
import { setPrincipal } from "./request-principal.js";
import { transactionEnvelopeSchema } from "./transaction-context.js";

export interface OperatorReadAuthOptions {
  /** OPERATOR_READ_ENABLED. When false, operator-read bearers reach `authMiddleware` (which refuses them). */
  enabled: boolean;
  /** Verification settings; required when `enabled` is true. */
  verifyOptions?: OperatorReadVerifyOptions;
  /** The regular auth middleware for every other request. */
  authMiddleware: RequestHandler;
  tenantIsolationEnabled: boolean;
  defaultTenantId: string;
}

/** Scopes of an operator-read principal: the read and admin operations of the listed routes. */
export const OPERATOR_READ_SCOPES = ["vectorsearch.read", "vectorsearch.admin"] as const;

function bearerOf(header: string | undefined): string | null {
  return header?.startsWith("Bearer ") ? header.slice(7) : null;
}

export function createOperatorReadAuth(options: OperatorReadAuthOptions): RequestHandler {
  const { enabled, verifyOptions, authMiddleware } = options;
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
    verifyOperatorReadToken(bearer, verifyOptions).then(
      (verified) => {
        const parsed = transactionEnvelopeSchema.safeParse(verified.payload);
        if (!parsed.success) {
          res.status(400).json({ error: "Invalid transaction envelope", code: "TRANSACTION_ENVELOPE_INVALID" });
          return;
        }
        setPrincipal(req, {
          userId: parsed.data.userId,
          userGroups: undefined,
          tenantId: options.tenantIsolationEnabled ? verified.tenantId : defaultTenantId,
          scopes: [...OPERATOR_READ_SCOPES],
          issuer: parsed.data.iss,
          audience: parsed.data.aud,
          credentialId: parsed.data.jti,
          source: "operator-read",
        });
        next();
      },
      (err: unknown) => {
        if (err instanceof OperatorReadError) {
          res.status(err.status).json({ error: "Operator-read token refused", code: err.code });
          return;
        }
        next(err);
      },
    );
  };
}
