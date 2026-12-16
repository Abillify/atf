// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { TRANSACTION_PROTOCOL_VERSION } from "./types.js";
import type { CapabilityDocument, EnforcementMode } from "./types.js";
import {
  isTransactionSigningAlg,
  type TransactionSigningAlg,
} from "./token.js";

/**
 * Resolve the algorithm the Runtime signs transaction tokens with for this
 * environment. Mirrors `transactionTokenConfigFromEnv` / `algOf` (ADR 0063):
 * `TRANSACTION_SIGNING_ALG` wins, a configured PKCS8 key selects EdDSA, and
 * HS256 remains the legacy secret-only default.
 */
export function resolvedTransactionSigningAlg(
  env: Record<string, string | undefined>,
): TransactionSigningAlg {
  const hasSigningKey =
    env.TRANSACTION_SIGNING_KEY !== undefined &&
    env.TRANSACTION_SIGNING_KEY !== "";
  const alg = env.TRANSACTION_SIGNING_ALG ?? (hasSigningKey ? "EdDSA" : "HS256");
  // Same contract as transactionTokenConfigFromEnv: a typo in the algorithm
  // switch fails loudly instead of silently negotiating the wrong one.
  if (!isTransactionSigningAlg(alg)) {
    throw new Error(
      "Invalid TRANSACTION_SIGNING_ALG (must be HS256, ES256, or EdDSA)",
    );
  }
  return alg;
}

export function createCapabilityDocument(input: {
  issuer: string;
  audience: string;
  enforcement?: EnforcementMode;
  maxTokenTtlSeconds?: number;
  /**
   * Algorithms this document advertises; defaults to the algorithm the
   * Runtime signs with for `signingEnv` (HS256 when neither is configured).
   */
  signingAlgorithms?: readonly TransactionSigningAlg[];
  signingEnv?: Record<string, string | undefined>;
}): CapabilityDocument {
  return {
    protocol: TRANSACTION_PROTOCOL_VERSION,
    issuer: input.issuer,
    audiences: [input.audience],
    enforcement: input.enforcement ?? "optional",
    signingAlgorithms:
      input.signingAlgorithms ??
      [resolvedTransactionSigningAlg(input.signingEnv ?? {})],
    features: {
      idempotency: true,
      budgets: true,
      compensation: true,
      evidenceLineage: true,
    },
    maxTokenTtlSeconds: input.maxTokenTtlSeconds ?? 300,
  };
}

export interface CapabilityProvider {
  getTransactionCapabilities?(
    serverName: string,
    opts?: { authToken?: string; requestParams?: Record<string, unknown> },
  ): Promise<CapabilityDocument | undefined>;
}

/**
 * Identity the discovery call must run under. For a peer that authenticates the
 * MCP transport per caller, negotiating on a different session can misreport a
 * v1-capable peer as legacy — so the caller bearer is threaded through.
 */
export interface CapabilityNegotiationOptions {
  authToken?: string;
  /**
   * Request metadata used to resolve a `urlTemplate` peer. Without it a
   * templated server cannot be probed, which surfaces as "not advertised"
   * (legacy call in optional mode, fail-closed in required mode).
   */
  requestParams?: Record<string, unknown>;
}

export async function negotiateCapabilities(
  provider: CapabilityProvider,
  serverName: string,
  fallback: CapabilityDocument,
  opts: CapabilityNegotiationOptions = {},
  signingAlg: TransactionSigningAlg = "HS256",
): Promise<{ capabilities: CapabilityDocument; negotiated: boolean }> {
  try {
    const discoveryOpts =
      opts.authToken !== undefined || opts.requestParams !== undefined
        ? {
            ...(opts.authToken !== undefined
              ? { authToken: opts.authToken }
              : {}),
            ...(opts.requestParams !== undefined
              ? { requestParams: opts.requestParams }
              : {}),
          }
        : undefined;
    const capabilities = await provider.getTransactionCapabilities?.(
      serverName,
      discoveryOpts,
    );
    // v1 is negotiated on the algorithm the Runtime actually signs with
    // (ADR 0063): a peer that only verifies EdDSA is compatible with an EdDSA
    // issuer, and a peer that dropped HS256 must not be treated as a v1 peer
    // of an HS256 issuer — its verification would reject every envelope.
    if (
      capabilities?.protocol === TRANSACTION_PROTOCOL_VERSION &&
      capabilities.signingAlgorithms.includes(signingAlg)
    ) {
      return { capabilities, negotiated: true };
    }
  } catch {
    // Legacy peers may not implement discovery.
  }
  return { capabilities: fallback, negotiated: false };
}

/**
 * True when `serverName` participates in the transaction mesh, i.e. is listed in
 * `AGENT_TRANSACTION_AUDIENCES`.
 *
 * `required` enforcement can only ever be satisfied by a peer that implements
 * the transaction protocol. Demanding an envelope from a peer that never
 * advertised — and cannot read — one does not add integrity, it only disables
 * that server's tools. The audience map is the deployment's authoritative list
 * of transaction-capable servers, so it also defines where failing closed is
 * meaningful.
 *
 * Deliberately permissive in the other direction: when the map is unset, blank
 * or unparsable, every server is treated as a peer and `required` keeps its
 * original fail-closed behaviour. A malformed audience list must never become a
 * way to opt out of enforcement. `audiencesFromEnv()` in `orchestrator.ts` is
 * the strict counterpart used when actually minting a token.
 */
export function isTransactionMeshPeer(
  env: Record<string, string | undefined>,
  serverName: string,
): boolean {
  const raw = env.AGENT_TRANSACTION_AUDIENCES;
  if (raw === undefined || raw.trim() === "") return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return true;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return true;
  }
  return Object.hasOwn(parsed, serverName);
}

/**
 * Decides whether a dispatch may carry a v1 transaction envelope.
 * Discovery never consumes an invocation ID. Optional mode deliberately falls
 * back to a legacy call; required mode fails closed before the tool executes —
 * for mesh peers only, see `isTransactionMeshPeer`.
 */
export async function shouldIssueTransaction(
  provider: CapabilityProvider,
  serverName: string,
  env: Record<string, string | undefined> = process.env,
  opts: CapabilityNegotiationOptions = {},
): Promise<boolean> {
  const enforcement = env.AGENT_TRANSACTION_ENFORCEMENT ?? "optional";
  if (enforcement === "off") return false;
  if (
    enforcement !== "optional" &&
    enforcement !== "required"
  ) {
    throw new Error("Invalid AGENT_TRANSACTION_ENFORCEMENT");
  }

  // The algorithm minting would use (ADR 0063) decides both the fallback
  // document and what the peer must advertise to negotiate.
  const signingAlg = resolvedTransactionSigningAlg(env);
  const fallback = createCapabilityDocument({
    issuer: env.AGENT_TRANSACTION_ISSUER ?? "aiperator",
    audience: serverName,
    enforcement: "optional",
    signingAlgorithms: [signingAlg],
  });
  const negotiation = await negotiateCapabilities(
    provider,
    serverName,
    fallback,
    opts,
    signingAlg,
  );
  const hasSigningKey =
    env.TRANSACTION_SIGNING_KEY !== undefined &&
    env.TRANSACTION_SIGNING_KEY !== "";
  // Mirrors transactionTokenConfigFromEnv: HS256 needs the shared secret,
  // every asymmetric algorithm needs the PKCS8 signing key.
  const hasSecret =
    signingAlg === "HS256"
      ? env.AGENT_TRANSACTION_SECRET !== undefined &&
        env.AGENT_TRANSACTION_SECRET !== ""
      : hasSigningKey;

  if (!negotiation.negotiated) {
    if (
      enforcement === "required" &&
      isTransactionMeshPeer(env, serverName)
    ) {
      throw new Error(
        `Transaction protocol v1 is required but server "${serverName}" did not advertise it`,
      );
    }
    return false;
  }
  if (!hasSecret) {
    if (
      enforcement === "required" ||
      negotiation.capabilities.enforcement === "required"
    ) {
      throw new Error(
        `Transaction protocol v1 is required for server "${serverName}" but signing is not configured`,
      );
    }
    return false;
  }
  return true;
}
