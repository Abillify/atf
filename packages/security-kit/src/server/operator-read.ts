// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Operator-read transaction tokens (ADR 0037).
 *
 * The Runtime reads knowledge-base metadata from Search and Extract on behalf
 * of a signed-in operator. It mints a transaction token (ADR 0035) for the
 * target service's audience with `purpose: "operator-read"` and the
 * operator's verified tenant. The receiving service accepts that token as the
 * Bearer credential on its listed read endpoints only and refuses it on every
 * other route.
 *
 * {@link peekOperatorReadToken} decodes without verifying and is only used to
 * route a request to the verifier or to refuse it. {@link verifyOperatorReadToken}
 * is the trust decision: asymmetric signature against the issuer's JWKS,
 * issuer, audience, protocol version, purpose, tenant, TTL and the sender
 * constraint (mTLS `cnf.x5t#S256` or DPoP `cnf.jkt`), exactly as Search's
 * transaction verification checks them.
 */
import {
  decodeJwt,
  decodeProtectedHeader,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import {
  currentDpopRequest,
  type DpopReplayCache,
  verifyDpopProof,
} from "./dpop-verifier.ts";
import {
  currentPeerCertificateThumbprintS256,
  thumbprintsMatch,
} from "./peer-certificate.ts";

/** The envelope `purpose` of a Runtime knowledge read (ADR 0037). */
export const OPERATOR_READ_PURPOSE = "operator-read";

const OPERATOR_READ_ALGORITHMS: readonly string[] = ["ES256", "EdDSA"];
const PROTOCOL_VERSION = "v1";

/** Machine-readable failure codes of {@link verifyOperatorReadToken}. */
export type OperatorReadErrorCode =
  | "TOKEN_INVALID"
  | "KEYS_UNAVAILABLE"
  | "BINDING_MISMATCH"
  | "TENANT_REQUIRED";

/** A refused operator-read token, with the HTTP status the service answers with. */
export class OperatorReadError extends Error {
  // Explicit fields so Node type-stripping works.
  readonly status: 401 | 403 | 503;
  readonly code: OperatorReadErrorCode;

  constructor(status: 401 | 403 | 503, code: OperatorReadErrorCode) {
    super(code);
    this.status = status;
    this.code = code;
    this.name = "OperatorReadError";
  }
}

export interface OperatorReadVerifyOptions {
  /** Key resolver for the issuer's public keys (a remote JWKS). */
  jwks: JWTVerifyGetKey;
  /** Expected `iss` (the Runtime's `AGENT_TRANSACTION_ISSUER`). */
  issuer: string;
  /** Expected `aud` (this service's transaction audience). */
  audience: string;
  clockToleranceSeconds: number;
  /** Longest accepted lifetime (`exp - iat`) in seconds. */
  maxTtlSeconds: number;
  /** Refuse tokens without any sender constraint (`TRANSACTION_REQUIRE_BINDING`). */
  requireBinding?: boolean;
  /** Replay store for DPoP proof identifiers; required for `cnf.jkt` tokens. */
  dpopReplayCache?: DpopReplayCache;
}

export interface VerifiedOperatorRead {
  tenantId: string;
  userId?: string;
  payload: JWTPayload;
}

/**
 * Accepted `typ` values: `at+jwt` and `txn+jwt`, case-insensitive, with the
 * optional `application/` prefix (the same rule as Search's transaction
 * verification).
 */
function isTransactionTyp(typ: unknown): boolean {
  if (typeof typ !== "string") return false;
  const normalized = typ.toLowerCase().replace(/^application\//, "");
  return normalized === "at+jwt" || normalized === "txn+jwt";
}

/**
 * True when `token` looks like an operator-read transaction token. The token
 * is NOT verified: use the answer only to send the request to
 * {@link verifyOperatorReadToken} or to refuse it.
 */
export function peekOperatorReadToken(token: string | undefined): boolean {
  if (typeof token !== "string" || token.length === 0) return false;
  try {
    if (!isTransactionTyp(decodeProtectedHeader(token).typ)) return false;
    return decodeJwt(token)["purpose"] === OPERATOR_READ_PURPOSE;
  } catch {
    return false;
  }
}

function keysUnreachable(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return (
    code === "ERR_JWKS_TIMEOUT" ||
    err instanceof TypeError ||
    (code === "ERR_JOSE_GENERIC" &&
      /fetch|network|ECONN|ENOTFOUND/i.test(String((err as Error).message)))
  );
}

function confirmation(payload: JWTPayload): Record<string, unknown> | undefined {
  const cnf = payload["cnf"];
  return cnf !== null && typeof cnf === "object" && !Array.isArray(cnf)
    ? (cnf as Record<string, unknown>)
    : undefined;
}

/**
 * Verify an operator-read token. Returns the token's tenant and user, or
 * throws {@link OperatorReadError}: 401 `TOKEN_INVALID` for a bad token,
 * 401 `BINDING_MISMATCH` for a failed sender constraint, 403
 * `TENANT_REQUIRED` for a token without tenant, 503 `KEYS_UNAVAILABLE` when
 * the key source cannot be reached.
 */
export async function verifyOperatorReadToken(
  token: string,
  options: OperatorReadVerifyOptions,
): Promise<VerifiedOperatorRead> {
  const invalid = () => new OperatorReadError(401, "TOKEN_INVALID");
  let alg: string | undefined;
  let typ: unknown;
  try {
    ({ alg, typ } = decodeProtectedHeader(token));
  } catch {
    throw invalid();
  }
  // The header algorithm only selects from the asymmetric allow-list; `none`
  // and every MAC algorithm end here.
  if (alg === undefined || !OPERATOR_READ_ALGORITHMS.includes(alg)) throw invalid();
  if (!isTransactionTyp(typ)) throw invalid();
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, options.jwks, {
      issuer: options.issuer,
      audience: options.audience,
      algorithms: [alg],
      clockTolerance: options.clockToleranceSeconds,
    }));
  } catch (err) {
    if (keysUnreachable(err)) throw new OperatorReadError(503, "KEYS_UNAVAILABLE");
    throw invalid();
  }
  if (payload["version"] !== PROTOCOL_VERSION) throw invalid();
  if (payload["purpose"] !== OPERATOR_READ_PURPOSE) throw invalid();
  const { iat, exp } = payload;
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) throw invalid();
  if ((exp as number) - (iat as number) > options.maxTtlSeconds) throw invalid();
  const rawTenant = payload["tenantId"];
  const tenantId = typeof rawTenant === "string" ? rawTenant.trim() : "";
  if (tenantId.length === 0) throw new OperatorReadError(403, "TENANT_REQUIRED");
  const rawUser = payload["userId"];
  if (rawUser !== undefined && typeof rawUser !== "string") throw invalid();

  // Sender constraint (ADR 0070 (c)): a certificate-bound token is valid only
  // on the connection presenting that certificate; a DPoP-bound token only
  // with a valid proof on this very request.
  const mismatch = () => new OperatorReadError(401, "BINDING_MISMATCH");
  const cnf = confirmation(payload);
  const x5t = cnf?.["x5t#S256"];
  const jkt = cnf?.["jkt"];
  if (x5t !== undefined) {
    if (typeof x5t !== "string") throw mismatch();
    if (!thumbprintsMatch(x5t, currentPeerCertificateThumbprintS256())) throw mismatch();
  }
  if (options.requireBinding === true && x5t === undefined && jkt === undefined) {
    throw mismatch();
  }
  if (jkt !== undefined) {
    if (typeof jkt !== "string") throw mismatch();
    const request = currentDpopRequest();
    if (request?.method === undefined || request.url === undefined) throw mismatch();
    let proofJkt: string;
    try {
      ({ jkt: proofJkt } = await verifyDpopProof(request.header, {
        htm: request.method,
        htu: request.url,
        accessToken: token,
        replayCache: options.dpopReplayCache,
      }));
    } catch {
      throw mismatch();
    }
    if (!thumbprintsMatch(jkt, proofJkt)) throw mismatch();
  }
  return {
    tenantId,
    ...(typeof rawUser === "string" && rawUser.length > 0 ? { userId: rawUser } : {}),
    payload,
  };
}
