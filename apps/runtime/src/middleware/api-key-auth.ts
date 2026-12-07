// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * API-key auth adapter (`src/middleware/api-key-auth.ts`)
 *
 * Allows the `/v1/*` inference plane to authenticate with an aiperator API key
 * (`aip-...`) in place of a JWT.  If the header/body token looks like a managed
 * API key (starts with "aip-"), the adapter looks it up in the {@link TenantStore},
 * resolves the tenant identity, and rewrites the request context so downstream
 * middleware (budget check, rate-limit, flow dispatch, monitoring) sees the same
 * client/plan attributes they would from a decoded JWT — without needing to
 * issue full JWTs to machine clients.
 *
 * The adapter wraps the JWT flow: if the token is NOT an API key (i.e. it is a
 * regular JWT-format token), it is passed through unchanged. This means the
 * middleware stack is unchanged for existing JWT callers.
 *
 * No `any` at module boundaries.
 */

import type { TenantStore } from "../graph/tenant-manager.js";
import type { Logger } from "../observability/logger.js";
import type { ContentLoggingMode } from "../types/content-logging.js";

export const API_KEY_PREFIX = "aip-";

export interface ResolvedApiKeyIdentity {
  tenantId: string;
  tenantName: string;
  plan: string;
  /**
   * Id of the API key that authenticated the request (T14.6). Present when the
   * store supports {@link TenantStore.lookupApiKeyAttribution}; used to
   * attribute cost and enforce per-key budgets / rate limits.
   */
  keyId?: string | undefined;
  /**
   * Effective content-logging mode for requests with this key (T14.12): the
   * key's own attribute when set, otherwise the tenant's. `undefined` ≡
   * `"full"` — the unchanged default. Enforcement happens at each store's
   * ingest point via `AgentExecutionContext.contentLogging`.
   */
  contentLogging?: ContentLoggingMode | undefined;
}

/**
 * Looks up an API key and returns the associated tenant identity. Returns
 * `undefined` when the key does not match a live active key.
 */
export async function resolveApiKey(
  rawKey: string,
  store: TenantStore,
  logger?: Logger,
): Promise<ResolvedApiKeyIdentity | undefined> {
  if (!rawKey.startsWith(API_KEY_PREFIX)) return undefined;
  try {
    // Prefer the attribution-aware lookup so downstream budgets can attribute
    // to the key; fall back to the plain tenant lookup for stores without it.
    if (store.lookupApiKeyAttribution !== undefined) {
      const hit = await store.lookupApiKeyAttribution(rawKey);
      if (hit === undefined) return undefined;
      const mode = hit.keyContentLogging ?? hit.tenant.contentLogging;
      return {
        tenantId: hit.tenant.id,
        tenantName: hit.tenant.name,
        plan: hit.tenant.plan,
        keyId: hit.keyId,
        ...(mode !== undefined ? { contentLogging: mode } : {}),
      };
    }
    const tenant = await store.lookupByApiKey(rawKey);
    if (tenant === undefined) return undefined;
    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      plan: tenant.plan,
      ...(tenant.contentLogging !== undefined
        ? { contentLogging: tenant.contentLogging }
        : {}),
    };
  } catch (err) {
    logger?.warn("API key lookup failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
