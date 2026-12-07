// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-tenant / per-API-key content logging control
 * (`src/types/content-logging.ts`).
 *
 * Some customers (regulated tenants, legal-hold exclusions, data-minimisation
 * contracts) must not have prompt or response TEXT persisted anywhere in the
 * runtime's own stores. This module defines the two-mode switch and the
 * helpers that resolve and enforce it.
 *
 * Semantics:
 *   - `"full"` (the default, also represented by `undefined` everywhere):
 *     content is stored exactly as before — byte-identical behaviour.
 *   - `"metadata-only"`: the runtime persists ONLY metadata (ids, models,
 *     token counts, latencies, statuses, hashes). Prompt/response text, tool
 *     arguments/results and any other free content are never written to the
 *     debug trace, the replay store, the execution history, shadow
 *     comparisons or the response caches for such a request.
 *
 * Resolution happens ONCE per request (API key attribute wins over the tenant
 * attribute; the result is carried on `AgentExecutionContext.contentLogging`).
 * Enforcement happens at each store's single ingest point — never per
 * consumer. Receipts are unaffected: they only ever contained hashes.
 */

/** Allowed values for the `contentLogging` attribute. */
export type ContentLoggingMode = "full" | "metadata-only";

/**
 * Parse an untrusted (e.g. HTTP body or DB column) value into a
 * {@link ContentLoggingMode}. Returns `undefined` for anything that is not
 * exactly one of the two literals, so callers can treat `undefined` as
 * "not set / inherit / default full".
 */
export function parseContentLoggingMode(value: unknown): ContentLoggingMode | undefined {
  return value === "full" || value === "metadata-only" ? value : undefined;
}

/**
 * Effective mode for a request: `undefined` (attribute absent) behaves
 * exactly like `"full"`.
 */
export function isMetadataOnlyContentLogging(mode: ContentLoggingMode | undefined): boolean {
  return mode === "metadata-only";
}

/**
 * Minimal store surface needed to resolve a tenant's content-logging mode.
 * Keeps the resolver usable from middleware without importing the full
 * tenant-manager module (avoids an import cycle).
 */
export interface ContentLoggingTenantLookup {
  getTenant(id: string): Promise<{ contentLogging?: ContentLoggingMode } | undefined>;
}

/**
 * Create a small TTL-cached resolver mapping a tenant id to its effective
 * content-logging mode. Failures degrade to `undefined` (= full): content
 * logging must never break authentication.
 *
 * The cache exists because the middleware runs on every authenticated
 * request; tenant attributes change rarely, so a short TTL is safe and keeps
 * the database off the hot path.
 */
export function createContentLoggingResolver(
  store: ContentLoggingTenantLookup,
  opts?: { ttlMs?: number; now?: () => number },
): (tenantId: string) => Promise<ContentLoggingMode | undefined> {
  const ttlMs = opts?.ttlMs ?? 30_000;
  const now = opts?.now ?? Date.now;
  const cache = new Map<string, { mode: ContentLoggingMode | undefined; expiresAt: number }>();
  return async (tenantId: string) => {
    const hit = cache.get(tenantId);
    if (hit !== undefined && hit.expiresAt > now()) return hit.mode;
    let mode: ContentLoggingMode | undefined;
    try {
      const tenant = await store.getTenant(tenantId);
      mode = tenant?.contentLogging;
    } catch {
      mode = undefined;
    }
    cache.set(tenantId, { mode, expiresAt: now() + ttlMs });
    return mode;
  };
}
