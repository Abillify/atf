// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Cooldown per pool member after a rate-limit or overload answer (provider
 * field `cooldown`, opt-in per provider instance).
 *
 * What the flow-local circuit breaker (`provider-circuit-breaker.ts`) does not
 * cover, and this module adds:
 *
 *  - It reacts to HTTP 429 (and any status the operator lists), which the
 *    breaker deliberately ignores: only transport failures, 408 and 5xx open
 *    it.
 *  - It honours what the provider asked for: `Retry-After-Ms`, then
 *    `Retry-After` (delta-seconds or HTTP date), clamped to `minMs`..`maxMs`.
 *    Without a hint the member cools for `minMs`.
 *  - It is keyed by pool MEMBER — provider plus model — not by provider, so a
 *    rate-limited model does not take its healthy siblings on the same
 *    endpoint with it.
 *  - It is process-wide, so every execution benefits from what one request
 *    learned (a rate limit is a property of the key, not of one flow).
 *
 * The state is process-local (not shared between replicas) and bounded. A
 * successful answer from the member ends its cooldown. The cooldown is a
 * preference, never a gate: a pool or fallback chain tries other members
 * first, but a cooling member that is the last one left is still tried, so no
 * request fails because of a cooldown alone and no new error appears.
 *
 * Without the provider field nothing is recorded and the fetch wrapper is not
 * even constructed, so the request path is unchanged. A 400 never starts a
 * cooldown (the schema rejects it): it is a request error, and an oversized
 * prompt has its own retry (`context-length-retry.ts`).
 */

import { getProviderInstance } from "../config/providers.js";
import { emitAlert } from "../alerting/alert-dispatcher.js";

/** Statuses that start a cooldown unless the operator lists others. */
export const COOLDOWN_DEFAULT_STATUSES: readonly number[] = [429, 503];
/** Floor, and the duration when the provider gave no hint. */
export const COOLDOWN_DEFAULT_MIN_MS = 5_000;
/** Ceiling for a provider-requested wait. */
export const COOLDOWN_DEFAULT_MAX_MS = 120_000;
/** Upper bound on tracked members (leak guard); the oldest expiry goes first. */
export const COOLDOWN_MAX_TRACKED = 1_024;

export interface CooldownSettings {
  statuses: ReadonlySet<number>;
  minMs: number;
  maxMs: number;
}

interface CoolingMember {
  /** When the cooldown ends (ms epoch). */
  until: number;
  /** The status that started (or last extended) it. */
  status: number;
}

const cooling = new Map<string, CoolingMember>();

function memberKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

/** Effective cooldown settings of a provider, or `undefined` without the field. */
export function cooldownSettings(provider: string): CooldownSettings | undefined {
  const config = getProviderInstance(provider)?.cooldown;
  if (config === undefined) return undefined;
  const minMs = config.minMs ?? COOLDOWN_DEFAULT_MIN_MS;
  return {
    statuses: new Set(config.onStatus ?? COOLDOWN_DEFAULT_STATUSES),
    minMs,
    // A configured floor above the default ceiling raises the ceiling.
    maxMs: Math.max(minMs, config.maxMs ?? COOLDOWN_DEFAULT_MAX_MS),
  };
}

/** True when at least one of `providers` has a cooldown configured. */
export function hasCooldownProvider(providers: Iterable<string>): boolean {
  for (const provider of providers) {
    if (cooldownSettings(provider) !== undefined) return true;
  }
  return false;
}

/**
 * How long the provider asked the caller to wait, in ms: `Retry-After-Ms`
 * first, then `Retry-After` as delta-seconds or an HTTP date. `undefined` when
 * there is no usable hint (absent, negative, unparsable).
 */
export function parseRetryAfterMs(
  headers: Headers,
  now: number = Date.now(),
): number | undefined {
  const exact = headers.get("retry-after-ms");
  if (exact !== null && /^\s*\d+(\.\d+)?\s*$/u.test(exact)) {
    return Math.round(Number(exact));
  }
  const value = headers.get("retry-after");
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/u.test(trimmed)) return Number(trimmed) * 1_000;
  // An HTTP date always names a weekday or month. Without a letter this is a
  // malformed number ("-5", "1.5"), which `Date.parse` would misread as a year.
  if (!/[a-z]/iu.test(trimmed)) return undefined;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function prune(now: number): void {
  for (const [key, member] of cooling) {
    if (member.until <= now) cooling.delete(key);
  }
  while (cooling.size > COOLDOWN_MAX_TRACKED) {
    const oldest = [...cooling.entries()].sort(
      (a, b) => a[1].until - b[1].until,
    )[0];
    if (oldest === undefined) break;
    cooling.delete(oldest[0]);
  }
}

/**
 * Feeds one HTTP answer of `provider`/`model` into the cooldown: a status in
 * the configured set starts or extends the member's cooldown, a 2xx ends it,
 * everything else is ignored. No-op without the provider field.
 */
export function recordProviderResponse(
  provider: string,
  model: string,
  status: number,
  headers: Headers,
  now: number = Date.now(),
): void {
  const settings = cooldownSettings(provider);
  if (settings === undefined) return;
  const key = memberKey(provider, model);
  if (status >= 200 && status < 300) {
    cooling.delete(key);
    return;
  }
  if (!settings.statuses.has(status)) return;
  const hint = parseRetryAfterMs(headers, now);
  const duration = Math.min(
    settings.maxMs,
    Math.max(settings.minMs, hint ?? settings.minMs),
  );
  const until = now + duration;
  const existing = cooling.get(key);
  // Never shorten an active cooldown: a later, less strict answer must not
  // reopen a member the provider asked us to leave alone.
  if (existing === undefined || existing.until < until) {
    cooling.set(key, { until, status });
  }
  if (existing === undefined || existing.until <= now) {
    emitAlert({
      type: "provider_unavailable",
      severity: "warning",
      key: `${provider}/${model}`,
      summary: `${provider}/${model} answered ${status} and is resting for ${Math.round(duration / 1000)} s.`,
      fields: { provider, model, status, cooldown_ms: duration, reason: "cooldown" },
    });
  }
  prune(now);
}

/** Milliseconds until `provider`/`model` may be used again; 0 when it is free. */
export function cooldownRemainingMs(
  provider: string,
  model: string,
  now: number = Date.now(),
): number {
  if (cooldownSettings(provider) === undefined) return 0;
  const key = memberKey(provider, model);
  const member = cooling.get(key);
  if (member === undefined) return 0;
  if (member.until <= now) {
    cooling.delete(key);
    return 0;
  }
  return member.until - now;
}

/** True while `provider`/`model` is cooling down. */
export function isMemberCoolingDown(
  provider: string,
  model: string,
  now: number = Date.now(),
): boolean {
  return cooldownRemainingMs(provider, model, now) > 0;
}

/**
 * The status that started the active cooldown of a member, for diagnostics.
 * `undefined` when it is not cooling.
 */
export function cooldownStatus(
  provider: string,
  model: string,
): number | undefined {
  return isMemberCoolingDown(provider, model)
    ? cooling.get(memberKey(provider, model))?.status
    : undefined;
}

/** Active cooldowns (monitoring and tests). */
export function cooldownSnapshot(
  now: number = Date.now(),
): Array<{ provider: string; model: string; remainingMs: number; status: number }> {
  prune(now);
  return [...cooling.entries()].map(([key, member]) => {
    const [provider = "", model = ""] = key.split("\u0000");
    return {
      provider,
      model,
      remainingMs: member.until - now,
      status: member.status,
    };
  });
}

/**
 * Wraps a fetch so every answer of `provider`/`model` feeds the cooldown. The
 * response is returned untouched (its body is never read). Returns `baseFetch`
 * unchanged for providers without the field.
 */
export function withProviderCooldown(
  provider: string,
  model: string,
  baseFetch: typeof fetch,
): typeof fetch {
  if (cooldownSettings(provider) === undefined) return baseFetch;
  const observed = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const response = await baseFetch(input, init);
    recordProviderResponse(provider, model, response.status, response.headers);
    return response;
  };
  return observed as unknown as typeof fetch;
}

/** Drops all cooldown state. For tests. */
export function resetProviderCooldowns(): void {
  cooling.clear();
}
