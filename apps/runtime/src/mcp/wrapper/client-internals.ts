// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * mcp/wrapper/client-internals.ts
 *
 * Small helpers, defaults and shapes shared by `client.ts` and the modules split
 * out of it, so none of them has to import the class.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { sha256 } from "./client-support.js";

export function normaliseIssuerUrl(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "");
}

/**
 * Identity hash for a per-caller MCP session: the caller's bearer token plus,
 * for a `urlTemplate` server, the endpoint URL resolved for this request.
 * Two peers behind one template config (e.g. one per deployment) therefore
 * never share a session, schema scope, or capability-cache entry — the same
 * caller hitting deployment A must not reuse deployment B's session.
 * For static-URL servers this equals the historical `sha256(token)`.
 */
export function sessionIdentityHash(
  token: string,
  resolvedUrl: string | undefined,
): string {
  return sha256(resolvedUrl === undefined ? token : `${token}\u0000${resolvedUrl}`);
}

export const DEFAULT_PREPARED_EVIDENCE_CALL_TTL_MS = 300_000;
export const MAX_PREPARED_EVIDENCE_CALL_TTL_MS = 2_147_483_647;
export const DEFAULT_MAX_PREPARED_EVIDENCE_CALLS = 1_000;
export const DEFAULT_MAX_PREPARED_EVIDENCE_CALLS_PER_CALLER = 32;

export interface TokenClientEntry {
  client: Client;
  lastUsed: number;
  leases: number;
  retireWhenIdle: boolean;
}

export interface ClientLease {
  client: Client;
  release: () => void;
}
