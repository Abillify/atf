// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-key / per-provider request rate limits (T14.6).
 *
 * Complements the window budgets of `token-limits.ts` with REQUEST-RATE caps:
 * RPM (requests per minute) and TPM (tokens per minute) on the `apiKey` and
 * `provider` limit scopes. The window budgets answer "has this scope spent its
 * day/week/month budget"; this module answers "is this scope calling too fast
 * right now".
 *
 * Two halves:
 *
 *  - {@link RequestRateLimitEnforcer} — admission-side: before a run starts,
 *    count the request against the RPM bucket of its API key and each candidate
 *    provider; deny (HTTP 429) when a bucket is over its cap. TPM is NOT
 *    estimated here — it is metered from ACTUAL usage after each LLM call (see
 *    {@link RequestRateLimitEnforcer.consume}), which keeps the accounting
 *    honest without a tokenizer guess.
 *  - {@link ProviderBudgetFilter} — pool-side: an over-budget provider
 *    (window budget OR TPM bucket exhausted) is skipped while other pool
 *    members remain available, mirroring the budget-limiter behaviour of common LLM gateways of
 *    filtering deployments instead of failing calls.
 *
 * Counting uses fixed 60-second buckets so every replica agrees on the
 * boundaries. With `REDIS_URL` configured the buckets are shared cluster-wide
 * (`INCR`/`INCRBY` + `EXPIRE`); without it they are per-replica and the factory
 * logs a warning when `REPLICAS > 1` (the limits then apply per replica, not
 * per cluster).
 *
 * Availability: every store error fails OPEN — a Redis blip degrades to "no
 * rate limiting", never to blocked traffic. The list of configured limits is
 * cached for {@link LIMITS_CACHE_MS} so the hot path does not read the limit
 * store per call; with no limits configured (the default) the enforcer is a
 * cheap no-op.
 *
 * No `any` at module boundaries.
 */

import { createRedisClient } from "../util/redis-client.js";
import type { Logger } from "./logger.js";
import type { TokenLimit, TokenLimitService } from "./token-limits.js";

/** Rate-limit window: one minute, fixed buckets. */
export const RATE_WINDOW_MS = 60_000;
/** How long the fetched limit list is reused on the hot path. */
export const LIMITS_CACHE_MS = 5_000;

/** Redis command subset the counter needs. */
interface RedisCounterClient {
  incr(key: string): Promise<number>;
  incrby(key: string, delta: number): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  close?(): void;
}

/** Adds a delta to a fixed-window counter and returns the new total. */
export interface WindowCounter {
  add(key: string, delta: number, windowMs: number): Promise<number>;
  close?(): Promise<void>;
}

/** In-memory fixed-window counter (single replica). */
export function createInMemoryWindowCounter(): WindowCounter {
  const buckets = new Map<string, { windowStart: number; total: number }>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (bucket.windowStart + RATE_WINDOW_MS <= now) buckets.delete(key);
    }
  }, RATE_WINDOW_MS);
  (sweep as unknown as { unref?: () => void }).unref?.();
  return {
    async add(
      key: string,
      delta: number,
      windowMs: number,
    ): Promise<number> {
      const now = Date.now();
      const windowStart = Math.floor(now / windowMs) * windowMs;
      const bucketKey = `${key}:${windowStart}`;
      const bucket = buckets.get(bucketKey);
      if (bucket === undefined || bucket.windowStart !== windowStart) {
        buckets.set(bucketKey, { windowStart, total: delta });
        return delta;
      }
      bucket.total += delta;
      return bucket.total;
    },
  };
}

/**
 * Redis-backed fixed-window counter shared by all replicas, or undefined when
 * Redis is unavailable (caller falls back to the in-memory counter).
 */
export function createRedisWindowCounter(
  redisUrl: string,
  logger?: Logger,
): WindowCounter | undefined {
  const client = createRedisClient<RedisCounterClient>(
    redisUrl,
    "Redis request rate limiting",
    logger,
  );
  if (client === undefined) return undefined;
  return {
    async add(
      key: string,
      delta: number,
      windowMs: number,
    ): Promise<number> {
      const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
      const bucketKey = `aiperator:reqrate:${key}:${windowStart}`;
      const total =
        delta === 1
          ? await client.incr(bucketKey)
          : await client.incrby(bucketKey, delta);
      if (total === delta) {
        // First writer of this bucket sets the TTL (self-cleaning buckets).
        try {
          await client.expire(bucketKey, Math.ceil(windowMs / 1000) + 1);
        } catch {
          /* TTL best-effort; a missed EXPIRE only leaks one stale key */
        }
      }
      return total;
    },
    async close(): Promise<void> {
      client.close?.();
    },
  };
}

/** Identity of the request being rate-checked. */
export interface RateCheckEntry {
  /** API key id of the request (`aip-…` requests only). */
  apiKeyId?: string | undefined;
  /** Candidate providers the request may route to. */
  providers?: readonly string[] | undefined;
}

/** Outcome of a rate check. */
export interface RateDecision {
  allowed: boolean;
  /** Which dimension fired. */
  reason?: "rpm" | "tpm" | undefined;
  /** Human-readable scope description for the error message. */
  scope?: string | undefined;
  /** Seconds until the current bucket rolls over. */
  retryAfterSeconds?: number | undefined;
}

/** Source of the configured limit rules (usually the limit store's list()). */
export type RateLimitSource = () => Promise<readonly TokenLimit[]>;

/** Options for {@link RequestRateLimitEnforcer}. */
export interface RequestRateLimitEnforcerOptions {
  /** Redis URL for cluster-wide buckets; omit for per-replica counting. */
  redisUrl?: string | undefined;
  /** Replica count — >1 without Redis logs a one-time warning. */
  replicas?: number | undefined;
  /** Override the counter (tests). Takes precedence over `redisUrl`. */
  counter?: WindowCounter | undefined;
  /** Override the limits cache TTL (tests). */
  limitsCacheMs?: number | undefined;
  logger?: Logger | undefined;
}

/**
 * Admission-side RPM enforcement + post-call TPM metering for `apiKey` and
 * `provider` scoped limits. Fail-open on every error; no-op when no rate limit
 * is configured.
 */
export class RequestRateLimitEnforcer {
  private readonly counter: WindowCounter;
  private readonly limitsCacheMs: number;
  private cachedLimits: readonly TokenLimit[] | undefined;
  private cachedAt = 0;
  private warnedReplicas = false;

  private readonly logger: Logger | undefined;

  constructor(
    private readonly limits: RateLimitSource,
    options: RequestRateLimitEnforcerOptions = {},
  ) {
    this.logger = options.logger;
    this.counter =
      options.counter ??
      (options.redisUrl !== undefined
        ? (createRedisWindowCounter(options.redisUrl, options.logger) ??
          createInMemoryWindowCounter())
        : createInMemoryWindowCounter());
    this.limitsCacheMs = options.limitsCacheMs ?? LIMITS_CACHE_MS;
    if (
      options.redisUrl === undefined &&
      (options.replicas ?? 1) > 1 &&
      options.counter === undefined
    ) {
      options.logger?.warn(
        "Request rate limits are per-replica: REDIS_URL is not set while REPLICAS > 1, so RPM/TPM caps apply per replica instead of cluster-wide.",
      );
      this.warnedReplicas = true;
    }
  }

  /** Whether the startup replica warning fired (tests/ops introspection). */
  get warnedAboutReplicas(): boolean {
    return this.warnedReplicas;
  }

  /** Cached limit list — the hot path must not read the store per request. */
  private async getLimits(): Promise<readonly TokenLimit[]> {
    const now = Date.now();
    if (
      this.cachedLimits !== undefined &&
      now - this.cachedAt < this.limitsCacheMs
    ) {
      return this.cachedLimits;
    }
    const limits = await this.limits();
    this.cachedLimits = limits;
    this.cachedAt = now;
    return limits;
  }

  /** Drop the cached limit list (after an operator change). */
  invalidateLimits(): void {
    this.cachedLimits = undefined;
    this.cachedAt = 0;
  }

  /**
   * Rate check for the request. Counts ONE request against the RPM bucket of
   * the API key and of every candidate provider, and READS (never increments)
   * the TPM buckets those scopes already accumulated from actual usage. The
   * first bucket over its cap denies. Requests without an API key are only
   * checked against provider buckets.
   */
  async check(entry: RateCheckEntry): Promise<RateDecision> {
    try {
      const limits = await this.getLimits();
      const providers = entry.providers ?? [];
      const matching = limits.filter(
        (limit) =>
          (limit.limitRpm > 0 || limit.limitTpm > 0) &&
          ((limit.scopeType === "apiKey" &&
            entry.apiKeyId !== undefined &&
            limit.scopeId === entry.apiKeyId) ||
            (limit.scopeType === "provider" &&
              limit.scopeId !== null &&
              providers.includes(limit.scopeId))),
      );
      if (matching.length === 0) return { allowed: true };
      const retryAfterSeconds = (): number =>
        Math.max(
          1,
          Math.ceil((RATE_WINDOW_MS - (Date.now() % RATE_WINDOW_MS)) / 1000),
        );
      for (const limit of matching) {
        if (limit.limitRpm <= 0) continue;
        const key = `${limit.scopeType}:${limit.scopeId ?? ""}:rpm`;
        const total = await this.counter.add(key, 1, RATE_WINDOW_MS);
        if (total > limit.limitRpm) {
          return {
            allowed: false,
            reason: "rpm",
            scope: `${limit.scopeType} '${limit.scopeId ?? ""}'`,
            retryAfterSeconds: retryAfterSeconds(),
          };
        }
      }
      // TPM buckets are metered from ACTUAL usage after each call, so the
      // admission check only reads them — a request already over the tokens-per
      // -minute cap is rejected until the bucket rolls over.
      for (const limit of matching) {
        if (limit.limitTpm <= 0) continue;
        const key = `${limit.scopeType}:${limit.scopeId ?? ""}:tpm`;
        const total = await this.counter.add(key, 0, RATE_WINDOW_MS);
        if (total > limit.limitTpm) {
          return {
            allowed: false,
            reason: "tpm",
            scope: `${limit.scopeType} '${limit.scopeId ?? ""}'`,
            retryAfterSeconds: retryAfterSeconds(),
          };
        }
      }
      return { allowed: true };
    } catch (err) {
      this.logError(err, "rate check");
      return { allowed: true };
    }
  }

  /**
   * Post-call TPM metering: adds the ACTUAL token usage of one LLM call to the
   * TPM buckets of its API key and provider. Never denies — the NEXT
   * {@link check} sees the exhausted bucket via
   * {@link ProviderBudgetFilter}/{@link isProviderOverBudget}.
   */
  async consume(entry: {
    apiKeyId?: string | undefined;
    provider?: string | undefined;
    tokens: number;
  }): Promise<void> {
    if (entry.tokens <= 0) return;
    try {
      const limits = await this.getLimits();
      if (!limits.some((limit) => limit.limitTpm > 0)) return;
      const jobs: Promise<unknown>[] = [];
      if (entry.apiKeyId !== undefined) {
        for (const limit of limits) {
          if (
            limit.scopeType === "apiKey" &&
            limit.limitTpm > 0 &&
            limit.scopeId === entry.apiKeyId
          ) {
            jobs.push(
              this.counter.add(
                `apiKey:${entry.apiKeyId}:tpm`,
                entry.tokens,
                RATE_WINDOW_MS,
              ),
            );
            break;
          }
        }
      }
      if (entry.provider !== undefined) {
        for (const limit of limits) {
          if (
            limit.scopeType === "provider" &&
            limit.limitTpm > 0 &&
            limit.scopeId === entry.provider
          ) {
            jobs.push(
              this.counter.add(
                `provider:${entry.provider}:tpm`,
                entry.tokens,
                RATE_WINDOW_MS,
              ),
            );
            break;
          }
        }
      }
      await Promise.all(jobs);
    } catch (err) {
      this.logError(err, "rate metering");
    }
  }

  /** Whether a provider's TPM bucket is currently over its cap. */
  async isProviderOverBudget(provider: string): Promise<boolean> {
    try {
      const limits = await this.getLimits();
      for (const limit of limits) {
        if (
          limit.scopeType === "provider" &&
          limit.limitTpm > 0 &&
          limit.scopeId === provider
        ) {
          const total = await this.counter.add(
            `provider:${provider}:tpm`,
            0,
            RATE_WINDOW_MS,
          );
          return total > limit.limitTpm;
        }
      }
      return false;
    } catch (err) {
      this.logError(err, "provider budget check");
      return false;
    }
  }

  private logError(err: unknown, what: string): void {
    this.logger?.warn(`Request rate ${what} failed; failing open`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Pool-side provider-budget filter: exposes a SYNCHRONOUS predicate (the pool's
 * `isAvailable` hook is sync) backed by an asynchronously refreshed set of
 * exhausted providers. A provider is exhausted when its `provider`-scope
 * window budget (tokens or cost) is reached or its TPM bucket is over cap.
 * Refresh happens at most every `ttlMs`, never concurrently, and errors keep
 * the previous state (fail-open).
 */
export class ProviderBudgetFilter {
  private exhausted = new Set<string>();
  private lastRefreshAt = 0;
  private refreshing: Promise<void> | undefined;
  private hasRules = false;

  constructor(
    private readonly service: TokenLimitService,
    private readonly rateEnforcer: RequestRateLimitEnforcer | undefined,
    private readonly ttlMs = LIMITS_CACHE_MS,
    private readonly logger?: Logger,
  ) {}

  /**
   * Whether a provider may currently receive pool traffic. Triggers a
   * background refresh; until the first refresh completes every provider is
   * considered within budget (fail-open, default behaviour unchanged).
   */
  isWithinBudget(provider: string): boolean {
    void this.maybeRefresh();
    return !this.exhausted.has(provider);
  }

  private async maybeRefresh(): Promise<void> {
    const now = Date.now();
    if (this.refreshing !== undefined || now - this.lastRefreshAt < this.ttlMs)
      return;
    this.refreshing = this.refresh()
      .catch((err: unknown) => {
        this.logger?.warn("Provider budget refresh failed; keeping last state", {
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.refreshing = undefined;
      });
    await this.refreshing;
  }

  private async refresh(): Promise<void> {
    const consumptions = await this.service.listWithConsumption();
    const next = new Set<string>();
    let hasRules = false;
    for (const c of consumptions) {
      if (c.scopeType !== "provider" || c.scopeId === null) continue;
      hasRules = true;
      const windowExhausted =
        (c.limitTokens > 0 && c.used.totalTokens >= c.limitTokens) ||
        (c.limitCost > 0 && c.used.cost >= c.limitCost);
      if (windowExhausted) {
        next.add(c.scopeId);
        continue;
      }
      if (c.limitTpm > 0 && this.rateEnforcer !== undefined) {
        if (await this.rateEnforcer.isProviderOverBudget(c.scopeId)) {
          next.add(c.scopeId);
        }
      }
    }
    this.exhausted = next;
    this.hasRules = hasRules;
    this.lastRefreshAt = Date.now();
  }

  /** Whether any provider-scope rule exists at all (tests/ops). */
  get configured(): boolean {
    return this.hasRules;
  }
}
