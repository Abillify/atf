// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  currentDpopRequest,
  currentPeerCertificateThumbprintS256,
  type DpopReplayCache,
  OPERATOR_READ_PURPOSE,
  thumbprintsMatch,
  verifyDpopProof,
} from "@atf/security-kit";
import { TransactionEnvelopeConsumerV1Schema } from "@atf/transaction-contract";
import { decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from "jose";
import * as z from "zod";
import type { RequestPrincipal } from "./request-principal.js";

export type TransactionEnforcement = "off" | "optional" | "required";

/**
 * The shared consumer schema is the validation baseline, so an additive claim
 * from the issuer never breaks Search on its own: unknown claims are stripped,
 * not rejected. The two Search-specific rules ride on top: the contract hash
 * fields accept either casing (the shared regex is lowercase-only; Search
 * canonicalizes to lowercase below) and must agree with each other.
 */
export const transactionEnvelopeSchema = TransactionEnvelopeConsumerV1Schema.extend({
  /** Preferred v1 binding supplied by an orchestrator for the input action contract. */
  actionContractHash: z.string().optional(),
  /** Compatibility alias for actionContractHash; never denotes a response evidence pack. */
  evidenceContractHash: z.string().optional(),
}).superRefine((value, context) => {
  for (const field of ["actionContractHash", "evidenceContractHash"] as const) {
    const hash = value[field];
    if (hash !== undefined && !/^[a-f0-9]{64}$/i.test(hash)) {
      context.addIssue({ code: "custom", path: [field], message: "must be a 64-character hex SHA-256" });
    }
  }
  if (value.actionContractHash && value.evidenceContractHash &&
      value.actionContractHash.toLowerCase() !== value.evidenceContractHash.toLowerCase()) {
    context.addIssue({
      code: "custom",
      path: ["evidenceContractHash"],
      message: "actionContractHash and evidenceContractHash alias must match",
    });
  }
});

export type TransactionEnvelope = z.infer<typeof transactionEnvelopeSchema>;
export interface TransactionContext { envelope: TransactionEnvelope | null; legacy: boolean; }
/**
 * Signing algorithms a transaction token may carry. HS256 verifies against the
 * shared `TRANSACTION_HS256_SECRET`; ES256/EdDSA verify against the issuer's
 * public JWKS (`TRANSACTION_JWKS_URI`, e.g. the runtime's
 * `/.well-known/atf-transaction-jwks.json`), so a verifier cannot mint tokens.
 */
export type TransactionAlgorithm = "HS256" | "ES256" | "EdDSA";
export const TRANSACTION_ALGORITHMS: readonly TransactionAlgorithm[] = ["HS256", "ES256", "EdDSA"];

export interface TransactionConfig {
  enforcement: TransactionEnforcement; secret: string | null; issuer: string;
  audience: string; clockToleranceSeconds: number; maxTtlSeconds: number;
  /**
   * Algorithms accepted at the same time (a rolling migration accepts HS256
   * and EdDSA until the last issuer has switched). Absent = HS256 only, the
   * behaviour before asymmetric tokens.
   */
  algorithms?: readonly TransactionAlgorithm[];
  /** Key resolver for the asymmetric algorithms (a remote JWKS); required when one of them is accepted. */
  jwks?: JWTVerifyGetKey;  /**
   * Replay store for DPoP proof identifiers (RFC 9449 §11.1).
   * Required as soon as a token carries `cnf.jkt` — without a store the
   * proof cannot be checked for replay, so verification fails closed.
   */
  dpopReplayCache?: DpopReplayCache;
  /**
   * `TRANSACTION_REQUIRE_BINDING` (ADR 0070 (c)): when true, every
   * token must carry a sender constraint — the mTLS `cnf.x5t#S256` or the
   * DPoP `cnf.jkt` confirmation. Plain bearer envelopes are refused.
   */
  requireBinding?: boolean;}
export interface FabricErrorBody {
  code: string; category: "authentication" | "authorization" | "budget" | "deadline" | "validation" | "conflict" | "internal" | "unavailable";
  retryable: boolean; outcome: "denied" | "failed" | "outcome_unknown"; invocationId?: string; traceId?: string;
}
const transactionErrorBrand = Symbol.for("@atf/search/TransactionError");

export class TransactionError extends Error {
  readonly [transactionErrorBrand] = true;

  constructor(public readonly status: number, public readonly body: FabricErrorBody, message: string) {
    super(message);
    this.name = "TransactionError";
  }
}

/** Recognize transaction errors across duplicate ESM module instances. */
export function isTransactionError(value: unknown): value is TransactionError {
  return typeof value === "object" && value !== null &&
    (value as Record<PropertyKey, unknown>)[transactionErrorBrand] === true;
}

const storage = new AsyncLocalStorage<TransactionContext>();
export const runWithTransaction = <T>(context: TransactionContext, fn: () => T): T => storage.run(context, fn);
export const getTransactionContext = (): TransactionContext | undefined => storage.getStore();
export const requireTransactionContext = (): TransactionContext => {
  const value = storage.getStore();
  if (!value) throw new TransactionError(500, { code: "TRANSACTION_CONTEXT_MISSING", category: "internal", retryable: false, outcome: "failed" }, "Transaction context missing");
  return value;
};

function error(code: string, category: FabricErrorBody["category"], status: number, envelope?: Partial<TransactionEnvelope>): TransactionError {
  // A 503 means the request could not be assessed at all (an unreachable key
  // source), so the client may retry the very same token.
  const retryable = status === 503;
  return new TransactionError(status, { code, category, retryable, outcome: retryable ? "failed" : "denied", ...(envelope?.invocationId ? { invocationId: envelope.invocationId } : {}), ...(envelope?.trace?.traceId ? { traceId: envelope.trace.traceId } : {}) }, code);
}

/**
 * Accepted JWT `typ` header values for transaction tokens: `at+jwt` and
 * `txn+jwt`, case-insensitive and tolerant of the optional `application/`
 * prefix. A missing or different `typ` is rejected — the Runtime issuer always
 * sets `at+jwt`.
 */
export function isAcceptedTransactionTyp(typ: unknown): boolean {
  if (typeof typ !== "string") return false;
  const normalized = typ.toLowerCase().replace(/^application\//, "");
  return normalized === "at+jwt" || normalized === "txn+jwt";
}
function deadlineMs(value: string | number): number { return typeof value === "number" ? (value < 10_000_000_000 ? value * 1000 : value) : Date.parse(value); }

/** Canonical set semantics prevent ordering/duplicate differences across fabric participants. */
function canonicalClaims(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

function canonicalEnvelope(envelope: TransactionEnvelope): TransactionEnvelope {
  return {
    ...envelope,
    ...(envelope.tenantId ? { tenantId: envelope.tenantId.trim() } : {}),
    ...(envelope.actionContractHash ? { actionContractHash: envelope.actionContractHash.toLowerCase() } : {}),
    ...(envelope.evidenceContractHash ? { evidenceContractHash: envelope.evidenceContractHash.toLowerCase() } : {}),
    scopes: canonicalClaims(envelope.scopes),
    groups: canonicalClaims(envelope.groups),
  };
}

export function canonicalActionContractHash(envelope: Pick<TransactionEnvelope, "actionContractHash" | "evidenceContractHash">): string | undefined {
  const preferred = envelope.actionContractHash?.toLowerCase();
  const alias = envelope.evidenceContractHash?.toLowerCase();
  // Schema validation rejects disagreement. Keep this guard for callers that
  // construct a TransactionEnvelope outside verifyTransactionToken.
  if (preferred && alias && preferred !== alias) {
    throw error("ACTION_CONTRACT_HASH_MISMATCH", "validation", 400, envelope);
  }
  return preferred ?? alias;
}

export async function verifyTransactionToken(token: string | undefined, config: TransactionConfig, principal: RequestPrincipal, now = Date.now()): Promise<TransactionContext> {
  if (config.enforcement === "off") return { envelope: null, legacy: true };
  if (!token) {
    if (config.enforcement === "required") throw error("TRANSACTION_TOKEN_REQUIRED", "authentication", 401);
    return { envelope: null, legacy: true };
  }
  const accepted = config.algorithms ?? ["HS256"];
  // The algorithm comes from the (unverified) header ONLY to pick the key
  // source, and only from the configured allow-list: `none`, an algorithm the
  // deployment does not accept and a symmetric/asymmetric mix-up all end here.
  let alg: string | undefined;
  let typ: unknown;
  try {
    const header = decodeProtectedHeader(token);
    alg = header.alg;
    typ = header.typ;
  } catch { throw error("TRANSACTION_TOKEN_INVALID", "authentication", 401); }
  if (alg === undefined || !(accepted as readonly string[]).includes(alg)) throw error("TRANSACTION_TOKEN_INVALID", "authentication", 401);
  if (!isAcceptedTransactionTyp(typ)) throw error("TRANSACTION_TOKEN_INVALID", "authentication", 401);
  const verifyOptions = { issuer: config.issuer, audience: config.audience, clockTolerance: config.clockToleranceSeconds };
  let payload: unknown;
  if (alg === "HS256") {
    if (!config.secret) throw error("TRANSACTION_CONFIG_INVALID", "internal", 500);
    try {
      ({ payload } = await jwtVerify(token, new TextEncoder().encode(config.secret), { ...verifyOptions, algorithms: ["HS256"] }));
    } catch { throw error("TRANSACTION_TOKEN_INVALID", "authentication", 401); }
  } else {
    if (!config.jwks) throw error("TRANSACTION_CONFIG_INVALID", "internal", 500);
    try {
      ({ payload } = await jwtVerify(token, config.jwks, { ...verifyOptions, algorithms: [alg] }));
    } catch (err) {
      // An unreachable key source is not the token's fault: report it as a
      // retryable 503 instead of pretending the token is invalid. A key that
      // simply does not match (`ERR_JWKS_NO_MATCHING_KEY`) stays a 401.
      const code = (err as { code?: string }).code;
      const keysUnreachable =
        code === "ERR_JWKS_TIMEOUT" ||
        err instanceof TypeError ||
        (code === "ERR_JOSE_GENERIC" && /fetch|network|ECONN|ENOTFOUND/i.test(String((err as Error).message)));
      if (keysUnreachable) throw error("TRANSACTION_KEYS_UNAVAILABLE", "unavailable", 503);
      throw error("TRANSACTION_TOKEN_INVALID", "authentication", 401);
    }
  }
  const parsed = transactionEnvelopeSchema.safeParse(payload);
  if (!parsed.success) throw error("TRANSACTION_ENVELOPE_INVALID", "validation", 400);
  const envelope = canonicalEnvelope(parsed.data);
  // ADR 0037: an operator-read token is a Bearer credential for the knowledge
  // read endpoints only; it never authorizes a transaction (MCP, X-Transaction-Token).
  if (envelope.purpose === OPERATOR_READ_PURPOSE) throw error("TRANSACTION_PURPOSE_DENIED", "authorization", 403, envelope);
  if (envelope.exp - envelope.iat > config.maxTtlSeconds) throw error("TRANSACTION_TTL_EXCEEDED", "authentication", 401, envelope);
  if (principal.tenantId !== undefined && envelope.tenantId !== principal.tenantId) throw error("TENANT_MISMATCH", "authorization", 403, envelope);
  if (principal.tenantId === undefined && envelope.tenantId !== undefined) throw error("TENANT_MISMATCH", "authorization", 403, envelope);
  if (principal.userId && envelope.userId !== principal.userId) throw error("TRANSACTION_IDENTITY_MISMATCH", "authorization", 403, envelope);
  if (envelope.groups.some((group) => !principal.userGroups?.includes(group))) throw error("TRANSACTION_IDENTITY_MISMATCH", "authorization", 403, envelope);
  // Sender constraint (ADR 0070 (c)): a token bound to an mTLS client
  // certificate is only valid on the connection presenting that certificate.
  // The thumbprint comes from this request's TLS handshake (the peer-certificate
  // middleware); forwarded certificate headers are never trusted (RFC 8705 §6.5).
  const binding = envelope.cnf?.["x5t#S256"];
  if (binding !== undefined) {
    const peerThumbprint = currentPeerCertificateThumbprintS256();
    if (!thumbprintsMatch(binding, peerThumbprint)) throw error("TRANSACTION_BINDING_MISMATCH", "authentication", 401, envelope);
  }
  // DPoP sender constraint (ADR 0070 (c)): a token bound with
  // `cnf.jkt` must ride a valid DPoP proof on this very request (RFC 9449
  // §4.3). Proof, method and URI come from the request scope (the DPoP
  // middleware in index.ts); the thumbprint of the proof's embedded key must
  // equal the binding (§4.3 no. 12).
  const jktBinding = envelope.cnf?.jkt;
  // REQUIRE_BINDING (ADR 0070 (c)): with the switch on, a token
  // without ANY sender constraint is a plain bearer token — replayable from
  // anywhere — and is refused like a mismatching binding.
  if (
    config.requireBinding === true &&
    binding === undefined &&
    jktBinding === undefined
  ) {
    throw error("TRANSACTION_BINDING_MISMATCH", "authentication", 401, envelope);
  }
  if (jktBinding !== undefined) {
    const request = currentDpopRequest();
    if (request?.method === undefined || request.url === undefined) throw error("TRANSACTION_BINDING_MISMATCH", "authentication", 401, envelope);
    try {
      const verified = await verifyDpopProof(request.header, {
        htm: request.method,
        htu: request.url,
        accessToken: token,
        replayCache: config.dpopReplayCache,
      });
      if (!thumbprintsMatch(jktBinding, verified.jkt)) throw error("TRANSACTION_BINDING_MISMATCH", "authentication", 401, envelope);
    } catch (err) {
      if (isTransactionError(err)) throw err;
      throw error("TRANSACTION_BINDING_MISMATCH", "authentication", 401, envelope);
    }
  }
  const deadlines = [envelope.trace.deadlineAt === undefined ? undefined : deadlineMs(envelope.trace.deadlineAt), envelope.budget.maxDurationMs === undefined ? undefined : envelope.iat * 1000 + envelope.budget.maxDurationMs].filter((v): v is number => v !== undefined);
  if (deadlines.some((deadline) => now >= deadline)) throw error("TRANSACTION_DEADLINE_EXCEEDED", "deadline", 408, envelope);
  return { envelope, legacy: false };
}

export function enforceRetrievalBudget(requested: number): number {
  const envelope = requireTransactionContext().envelope;
  const maximum = envelope?.budget.maxRetrievalDocuments;
  if (maximum !== undefined && requested > maximum) throw error("RETRIEVAL_BUDGET_EXCEEDED", "budget", 403, envelope ?? undefined);
  return requested;
}
export function transactionCorrelation(): Record<string, string> {
  const e = storage.getStore()?.envelope;
  return e ? { executionId: e.executionId, invocationId: e.invocationId, ...(e.tenantId ? { tenantId: e.tenantId } : {}), ...(e.agentId ? { agentId: e.agentId } : {}), ...(e.trace.traceId ? { traceId: e.trace.traceId } : {}) } : {};
}
export function stableHash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
/**
 * Extract a transaction token from a JSON-RPC tool call.
 *
 * `transaction/token` is the product-neutral v1 key. The former
 * `aiperator/transactionToken` key remains a compatibility alias so existing
 * clients can migrate without a flag day. HTTP handlers may additionally pass
 * an `X-Transaction-Token` header as `headerToken`; this is useful for clients
 * that cannot attach MCP request metadata.
 */
export function extractTransactionToken(
  body: unknown,
  headerToken?: string,
): string | undefined {
  if (typeof headerToken === "string" && headerToken.trim().length > 0) {
    return headerToken.trim();
  }
  if (!body || typeof body !== "object") return undefined;
  const params = (body as Record<string, unknown>)["params"];
  if (!params || typeof params !== "object") return undefined;
  const meta = (params as Record<string, unknown>)["_meta"];
  if (!meta || typeof meta !== "object") return undefined;
  const values = meta as Record<string, unknown>;
  const token = values["transaction/token"] ?? values["aiperator/transactionToken"];
  return typeof token === "string" && token.length > 0 ? token : undefined;
}

export const READ_TOOL_SCOPES = ["retrieve", "search", "read"] as const;
export const WRITE_TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = {
  ingest: ["write", "ingest"],
  delete_document: ["write", "delete"],
};

export function enforceToolScope(tool: string): void {
  const context = requireTransactionContext();
  if (context.legacy || !context.envelope) return;
  const accepted = WRITE_TOOL_SCOPES[tool] ?? READ_TOOL_SCOPES;
  if (context.envelope.scopes.includes(`tool:${tool}`) || accepted.some((scope) => context.envelope!.scopes.includes(scope))) return;
  throw error("TOOL_SCOPE_DENIED", "authorization", 403, context.envelope);
}
