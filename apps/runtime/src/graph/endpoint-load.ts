// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Endpoint load tracking for busy-aware model pools (`src/graph/endpoint-load.ts`)
 *
 * Small self-hosted inference servers often run ONE slot (llama.cpp with
 * `--parallel 1`): a second request does not fail, it queues behind the first.
 * A model pool that rotates or sticks without knowing this sends a request to a
 * server that is busy while another pool member sits idle.
 *
 * A provider instance opts in with `maxConcurrent` in `PROVIDERS`. Its load is
 * then the sum of
 *   - requests this process has in flight to it (counted at the HTTP transport,
 *     from request start until the response body is consumed, errors or is
 *     cancelled),
 *   - pending claims: a pool selected it as primary but its request has not
 *     started yet (bounded by {@link CLAIM_TTL_MS}), and
 *   - with `loadProbe: "llama-slots"`: the live slot state from the server's
 *     `GET /slots`, which also sees requests from OTHER clients. The probe is
 *     cached for {@link PROBE_CACHE_MS}; requests and claims started after a
 *     probe (or shortly before it, {@link PROBE_LAG_MS}) are added on top
 *     because the probe could not see them yet. A failed probe falls back to the
 *     process-local count.
 *
 * The endpoint is BUSY when its load reaches its capacity (`maxConcurrent`,
 * capped by the probed slot count). Instances without `maxConcurrent` are never
 * busy. All state is process-local and only steers selection — losing it on a
 * restart is harmless; the server still queues what it gets.
 *
 * With `loadSharing: "redis"` on a provider (and a backend configured via
 * {@link configureEndpointLoadShared} from `REDIS_URL`), the in-flight entries
 * and claims are additionally mirrored to Redis sorted sets so every Runtime
 * replica sees the CLUSTER-wide load, not just its own requests. Writes are
 * fire-and-forget; the counts are synced (and this replica's entries
 * heartbeated) during {@link refreshEndpointLoad}, cached for
 * {@link PROBE_CACHE_MS}. A crashed replica's entries expire via their TTL.
 * ANY Redis error falls back to the process-local state (fail-open), and
 * without the configuration call — or without a provider carrying the field —
 * the module behaves exactly as without the feature. When a `loadProbe` is
 * configured as well, either signal can mark the endpoint busy: the probe
 * reflects the server's own view (it already sees every client), the shared
 * counters additionally cover other replicas' short-lived pool claims.
 *
 * With `overloadQueue: { enabled: true }` on a provider (T14.1) the fetch
 * wrapper below additionally routes every request through the priority queue
 * of `overload-queue.ts`, which holds requests back while the endpoint is
 * congested (HTTP 429/503) and releases them by priority after recovery
 * probes. This module only supplies the Redis mirror of the congested flag
 * (`loadSharing: "redis"`, {@link congestionStore}) and demotes congested
 * pool members like busy ones. Without the field none of that runs.
 *
 * No `any` at module boundaries.
 */

import crypto from "node:crypto";
import { getProviderInstance } from "../config/providers.js";
import { egressFetch } from "../security/egress.js";
import type { Logger } from "../observability/logger.js";
import {
  createRedisClient,
  type RedisClientLike,
} from "../util/redis-client.js";
import {
  admitThroughOverloadQueue,
  isEndpointCongested,
  noteCongestedElsewhere,
  overloadQueueSettings,
  resetOverloadQueues,
  type CongestionStore,
} from "./overload-queue.js";
import { currentLlmPriority } from "./execution-priority.js";
import {
  hasCooldownProvider,
  isMemberCoolingDown,
} from "./provider-cooldown.js";

/** How long a `/slots` probe result is reused. */
export const PROBE_CACHE_MS = 500;
/** Timeout of one `/slots` probe. */
export const PROBE_TIMEOUT_MS = 400;
/**
 * A request or claim that started at most this long before a probe counts on
 * top of the probe result: it may not have reached the server yet.
 */
export const PROBE_LAG_MS = 300;
/** A pool claim without a following request expires after this long. */
export const CLAIM_TTL_MS = 3_000;
/** An in-flight entry is forgotten after this long (leak guard). */
export const IN_FLIGHT_MAX_AGE_MS = 15 * 60 * 1000;
/**
 * A shared (Redis) entry whose owning replica stopped heartbeating it
 * (crash, or a replica idle longer than this while holding a request)
 * expires after this long. Best-effort: shared counts steer selection only.
 */
export const SHARED_TTL_MS = 30_000;

/**
 * TTL of the mirrored congested flag. Refreshed by every overload report;
 * expires when the reporting replica dies, so a crash never congests an
 * endpoint cluster-wide forever.
 */
export const SHARED_CONGESTED_TTL_MS = 60_000;

interface ProbeResult {
  /** Slots that are processing a request. */
  processing: number;
  /** Total slots. */
  total: number;
  /** When the probe was sent (ms epoch). */
  probedAt: number;
}

/** provider -> entry id -> start time (ms epoch). */
const inFlight = new Map<string, Map<number, number>>();

interface ClaimRecord {
  /** Member id of the mirrored Redis entry (unused without sharing). */
  id: string;
  /** Claim start time (ms epoch). */
  at: number;
}

/** provider -> claims, oldest first. */
const claims = new Map<string, ClaimRecord[]>();
/** provider -> last probe (undefined result = probe failed). */
const probes = new Map<string, { at: number; result: ProbeResult | undefined }>();
/** provider -> in-progress probe, so concurrent refreshes share one request. */
const pendingProbes = new Map<string, Promise<void>>();
let nextEntryId = 0;

/**
 * Cluster-wide mirror of the in-flight and claim sets (T7.1). Undefined unless
 * {@link configureEndpointLoadShared} ran with a Redis URL — without it every
 * code path below behaves exactly as before the feature existed.
 */
interface SharedBackend {
  client: RedisClientLike;
  /** Unique per process; prefixes this replica's member ids in Redis. */
  processId: string;
}
let shared: SharedBackend | undefined;

/** provider -> last synced REMOTE counts (excluding this process). */
const sharedCounts = new Map<
  string,
  { at: number; inflight: number | undefined; claims: number | undefined }
>();
/** provider -> in-progress sync, so concurrent refreshes share one round-trip. */
const pendingSyncs = new Map<string, Promise<void>>();

export interface EndpointLoadSharedOptions {
  /** Redis connection URL (`REDIS_URL`); no URL keeps the state local. */
  redisUrl?: string;
  logger?: Logger;
  /**
   * Pre-built client; takes precedence over `redisUrl`. Test seam for the
   * shared accounting — production wiring passes only `redisUrl`.
   */
  client?: RedisClientLike;
}

/**
 * Enables the cluster-wide mirror for providers with `loadSharing: "redis"`.
 * Called once from the engine bootstrap with `REDIS_URL`. Construction is
 * fail-open: without a URL or without a usable client the state stays
 * process-local. Per-provider activation still requires the provider field.
 */
export function configureEndpointLoadShared(
  options: EndpointLoadSharedOptions,
): void {
  if (options.client !== undefined) {
    shared = { client: options.client, processId: crypto.randomUUID() };
    return;
  }
  if (options.redisUrl === undefined) {
    shared = undefined;
    return;
  }
  const client = createRedisClient<RedisClientLike>(
    options.redisUrl,
    "Shared endpoint load",
    options.logger,
  );
  shared =
    client === undefined
      ? undefined
      : { client, processId: crypto.randomUUID() };
}

/** True when `provider`'s counters are mirrored to Redis. */
function sharesLoadViaRedis(provider: string): boolean {
  return (
    shared !== undefined &&
    endpointCapacity(provider) !== undefined &&
    getProviderInstance(provider)?.loadSharing === "redis"
  );
}

function inflightKey(provider: string): string {
  return `aiperator:endpoint-load:${provider}:inflight`;
}

function claimsKey(provider: string): string {
  return `aiperator:endpoint-load:${provider}:claims`;
}

/**
 * Fire-and-forget Redis write for a shared provider. Never throws and never
 * blocks a selection: a failed write only costs other replicas this update
 * until the next sync (fail-open, process-local state stays authoritative
 * for this replica).
 */
function sharedSend(
  provider: string,
  command: string,
  args: string[],
): void {
  const backend = shared;
  if (backend === undefined || !sharesLoadViaRedis(provider)) return;
  try {
    void backend.client.send(command, args).catch(() => {});
  } catch {
    // Fail-open: a client that rejects synchronously only costs other
    // replicas this update; the next sync reconciles.
  }
}

/**
 * Atomic reconcile of one mirrored set against this replica's local entries:
 * drop entries whose owner stopped heartbeating them (TTL), (re-)add and
 * refresh every local entry we pass in to score `now`, drop THIS replica's
 * members that are no longer in that list, and report the total size.
 * Returns `{ total, own }`; the remote contribution is `total - own`.
 * Evaluated server-side so concurrent replicas never interleave a prune, and
 * a write that raced ahead of the local snapshot is healed by the next sync.
 */
const SYNC_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local prefix = ARGV[3]
redis.call('ZREMRANGEBYSCORE', key, '0', tostring(now - ttlMs))
local keep = {}
for i = 4, #ARGV do
  keep[ARGV[i]] = true
  redis.call('ZADD', key, now, ARGV[i])
end
local members = redis.call('ZRANGE', key, 0, -1)
local own = 0
local plen = string.len(prefix)
for i = 1, #members do
  local m = members[i]
  if string.sub(m, 1, plen) == prefix then
    if keep[m] == nil then
      redis.call('ZREM', key, m)
    else
      own = own + 1
    end
  end
end
return { redis.call('ZCARD', key), own }`;

async function syncSharedSet(
  key: string,
  ownMembers: readonly string[],
  now: number,
): Promise<number> {
  const backend = shared;
  if (backend === undefined) return 0;
  const result = await backend.client.send("EVAL", [
    SYNC_LUA,
    "1",
    key,
    String(now),
    String(SHARED_TTL_MS),
    `${backend.processId}:`,
    ...ownMembers,
  ]);
  if (!Array.isArray(result) || result.length < 2) {
    throw new Error("unexpected shared load sync result");
  }
  const total = Number(result[0]);
  const own = Number(result[1]);
  if (!Number.isFinite(total) || !Number.isFinite(own)) {
    throw new Error("unexpected shared load sync result");
  }
  return Math.max(0, total - own);
}

/**
 * Refresh this replica's mirrored sets for one provider and cache the remote
 * counts. Errors clear the cached remote counts immediately (fail-open: the
 * process-local state decides until Redis answers again).
 */
async function syncSharedProvider(provider: string, now: number): Promise<void> {
  const backend = shared;
  if (backend === undefined) return;
  // Drop locally expired entries first so they do not keep their remote rows
  // alive through the heartbeat.
  pruneInFlight(provider, now);
  pruneClaims(provider, now);
  const inflightMembers = [...(inFlight.get(provider)?.keys() ?? [])].map(
    (id) => `${backend.processId}:${id}`,
  );
  const claimMembers = (claims.get(provider) ?? []).map((claim) => claim.id);
  try {
    const [remoteInflight, remoteClaims] = await Promise.all([
      syncSharedSet(inflightKey(provider), inflightMembers, now),
      syncSharedSet(claimsKey(provider), claimMembers, now),
    ]);
    sharedCounts.set(provider, {
      at: now,
      inflight: remoteInflight,
      claims: remoteClaims,
    });
  } catch {
    sharedCounts.set(provider, { at: now, inflight: undefined, claims: undefined });
  }
}

/**
 * Cached REMOTE (other-replica) counts for `provider`, or 0 while no fresh
 * sync exists. Shared counts older than ten cache periods are not trusted,
 * mirroring the probe staleness rule.
 */
function remoteCounts(
  provider: string,
  now: number,
): { inflight: number; claims: number } {
  const cached = sharedCounts.get(provider);
  if (cached === undefined || now - cached.at >= PROBE_CACHE_MS * 10) {
    return { inflight: 0, claims: 0 };
  }
  return { inflight: cached.inflight ?? 0, claims: cached.claims ?? 0 };
}

function congestedKey(provider: string): string {
  return `aiperator:endpoint-load:${provider}:congested`;
}

/** provider -> last read of the shared congested flag. */
const congestedReads = new Map<string, { at: number; value: boolean }>();

function sharesCongestionViaRedis(provider: string): boolean {
  return (
    shared !== undefined &&
    getProviderInstance(provider)?.loadSharing === "redis"
  );
}

/**
 * Redis mirror of the overload queue's congested flag (T14.1). Every method is
 * fail-open: without `loadSharing: "redis"`, without a client or on any Redis
 * error the queue simply stays process-local.
 */
const congestionStore: CongestionStore = {
  async isCongestedElsewhere(provider) {
    const backend = shared;
    if (backend === undefined || !sharesCongestionViaRedis(provider)) {
      return false;
    }
    const now = Date.now();
    const cached = congestedReads.get(provider);
    if (cached !== undefined && now - cached.at < PROBE_CACHE_MS) {
      return cached.value;
    }
    let value = false;
    try {
      const reply = await backend.client.send("GET", [congestedKey(provider)]);
      value = reply !== null && reply !== undefined;
    } catch {
      value = false;
    }
    congestedReads.set(provider, { at: now, value });
    return value;
  },
  announce(provider) {
    const backend = shared;
    if (backend === undefined || !sharesCongestionViaRedis(provider)) return;
    try {
      void backend.client
        .send("SET", [
          congestedKey(provider),
          "1",
          "PX",
          String(SHARED_CONGESTED_TTL_MS),
        ])
        .catch(() => {});
    } catch {
      // Fail-open: only the other replicas miss this announcement.
    }
  },
  withdraw(provider) {
    congestedReads.delete(provider);
    const backend = shared;
    if (backend === undefined || !sharesCongestionViaRedis(provider)) return;
    try {
      void backend.client.send("DEL", [congestedKey(provider)]).catch(() => {});
    } catch {
      // Fail-open.
    }
  },
};

/** True when at least one of `providers` has the overload queue enabled. */
export function hasOverloadQueueProvider(
  providers: Iterable<string>,
): boolean {
  for (const provider of providers) {
    if (overloadQueueSettings(provider) !== undefined) return true;
  }
  return false;
}

/** Capacity of a provider, or `undefined` when it has no limit. */
export function endpointCapacity(provider: string): number | undefined {
  const value = getProviderInstance(provider)?.maxConcurrent;
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

/** True when at least one of `providers` has a concurrency limit. */
export function hasLoadLimitedProvider(providers: Iterable<string>): boolean {
  for (const provider of providers) {
    if (endpointCapacity(provider) !== undefined) return true;
  }
  return false;
}

/**
 * `GET /slots` URL of a llama.cpp provider: the instance URL without a trailing
 * `/v1`, plus `/slots`. `undefined` when the provider has no slots probe.
 */
export function slotsProbeUrl(provider: string): string | undefined {
  const instance = getProviderInstance(provider);
  if (instance?.loadProbe !== "llama-slots" || instance.url === undefined) {
    return undefined;
  }
  const base = instance.url.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${base}/slots`;
}

function pruneClaims(provider: string, now: number): ClaimRecord[] {
  const list = (claims.get(provider) ?? []).filter(
    (claim) => now - claim.at < CLAIM_TTL_MS,
  );
  if (list.length > 0) claims.set(provider, list);
  else claims.delete(provider);
  return list;
}

function pruneInFlight(provider: string, now: number): Map<number, number> {
  const entries = inFlight.get(provider) ?? new Map<number, number>();
  for (const [id, startedAt] of entries) {
    if (now - startedAt > IN_FLIGHT_MAX_AGE_MS) entries.delete(id);
  }
  return entries;
}

/**
 * Records that a pool picked `provider` as primary. The claim counts as load
 * until the request starts ({@link acquireEndpointSlot} consumes it) or it
 * expires, so two executions selecting at the same moment do not both pick
 * the same idle single-slot server. No-op for providers without a limit.
 */
export function claimEndpoint(provider: string, now: number = Date.now()): void {
  if (endpointCapacity(provider) === undefined) return;
  const list = pruneClaims(provider, now);
  const id = `${shared?.processId ?? "local"}:${nextEntryId++}`;
  list.push({ id, at: now });
  claims.set(provider, list);
  if (sharesLoadViaRedis(provider)) {
    sharedSend(provider, "ZADD", [claimsKey(provider), String(now), id]);
  }
}

/**
 * Marks one request to `provider` as in flight and returns its idempotent
 * release function. Consumes the oldest pending claim of the provider. Cheap
 * no-op (release does nothing) for providers without a limit.
 */
export function acquireEndpointSlot(
  provider: string,
  now: number = Date.now(),
): () => void {
  if (endpointCapacity(provider) === undefined) return () => {};
  const pending = pruneClaims(provider, now);
  const consumed = pending.shift();
  if (pending.length === 0) claims.delete(provider);
  if (consumed !== undefined) {
    sharedSend(provider, "ZREM", [claimsKey(provider), consumed.id]);
  }
  const entries = pruneInFlight(provider, now);
  const id = nextEntryId++;
  entries.set(id, now);
  inFlight.set(provider, entries);
  const member = `${shared?.processId ?? "local"}:${id}`;
  if (sharesLoadViaRedis(provider)) {
    sharedSend(provider, "ZADD", [inflightKey(provider), String(now), member]);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = inFlight.get(provider);
    current?.delete(id);
    if (current !== undefined && current.size === 0) inFlight.delete(provider);
    sharedSend(provider, "ZREM", [inflightKey(provider), member]);
  };
}

/** Current load figures of a provider (diagnostics and tests). */
export function endpointLoad(
  provider: string,
  now: number = Date.now(),
): {
  inFlight: number;
  claims: number;
  probe: ProbeResult | undefined;
  /** Last synced counts of the OTHER replicas (0 without shared load). */
  remote: { inflight: number; claims: number };
} {
  const probe = probes.get(provider);
  return {
    inFlight: pruneInFlight(provider, now).size,
    claims: pruneClaims(provider, now).length,
    probe:
      probe !== undefined && now - probe.at < PROBE_CACHE_MS * 10
        ? probe.result
        : undefined,
    remote: sharesLoadViaRedis(provider)
      ? remoteCounts(provider, now)
      : { inflight: 0, claims: 0 },
  };
}

/**
 * Whether `provider` is at capacity. Providers without `maxConcurrent` are
 * never busy. Uses the cached probe (see {@link refreshEndpointLoad}); a stale
 * or failed probe falls back to the process-local count.
 */
export function isEndpointBusy(provider: string, now: number = Date.now()): boolean {
  const capacity = endpointCapacity(provider);
  if (capacity === undefined) return false;
  const entries = [...pruneInFlight(provider, now).values()];
  const pending = pruneClaims(provider, now);
  const cached = probes.get(provider);
  // A probe older than ten cache periods (refresh skipped or failing) is not
  // trusted any more; the local count decides.
  const probe =
    cached !== undefined && now - cached.at < PROBE_CACHE_MS * 10
      ? cached.result
      : undefined;
  if (probe !== undefined) {
    const threshold = probe.probedAt - PROBE_LAG_MS;
    const unseen =
      entries.filter((startedAt) => startedAt > threshold).length +
      pending.filter((claim) => claim.at > threshold).length;
    // The probe already sees other replicas' requests that reached the server,
    // but not their pool claims — those are added from the shared counts.
    const remote = sharesLoadViaRedis(provider)
      ? remoteCounts(provider, now).claims
      : 0;
    return probe.processing + unseen + remote >= Math.min(probe.total, capacity);
  }
  const remote = sharesLoadViaRedis(provider)
    ? remoteCounts(provider, now)
    : { inflight: 0, claims: 0 };
  return (
    entries.length + pending.length + remote.inflight + remote.claims >= capacity
  );
}

async function probeSlots(
  provider: string,
  url: string,
  fetchImpl: typeof fetch,
): Promise<void> {
  const probedAt = Date.now();
  let result: ProbeResult | undefined;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.ok) {
      const slots: unknown = await response.json();
      if (Array.isArray(slots) && slots.length > 0) {
        const processing = slots.filter(
          (slot) =>
            slot !== null &&
            typeof slot === "object" &&
            (slot as { is_processing?: unknown }).is_processing === true,
        ).length;
        result = { processing, total: slots.length, probedAt };
      }
    } else {
      await response.body?.cancel();
    }
  } catch {
    // Unreachable, timed out or not a llama.cpp server: local count decides.
    result = undefined;
  }
  probes.set(provider, { at: probedAt, result });
}

/**
 * Refreshes the `/slots` probes of the given providers whose cached result is
 * older than {@link PROBE_CACHE_MS}. Providers without a limit or without a
 * probe are skipped; concurrent callers share one in-progress probe. Never
 * throws.
 */
export async function refreshEndpointLoad(
  providers: Iterable<string>,
  fetchImpl: typeof fetch = egressFetch,
  /** Test seam: the sync clock. Defaults to wall time. */
  now: number = Date.now(),
): Promise<void> {
  const waits: Promise<void>[] = [];
  for (const provider of new Set(providers)) {
    if (endpointCapacity(provider) === undefined) continue;
    const url = slotsProbeUrl(provider);
    if (url !== undefined) {
      const pending = pendingProbes.get(provider);
      if (pending !== undefined) {
        waits.push(pending);
      } else {
        const cached = probes.get(provider);
        if (cached === undefined || now - cached.at >= PROBE_CACHE_MS) {
          const probe = probeSlots(provider, url, fetchImpl).finally(() => {
            pendingProbes.delete(provider);
          });
          pendingProbes.set(provider, probe);
          waits.push(probe);
        }
      }
    }
    if (sharesLoadViaRedis(provider)) {
      const pendingSync = pendingSyncs.get(provider);
      if (pendingSync !== undefined) {
        waits.push(pendingSync);
        continue;
      }
      const synced = sharedCounts.get(provider);
      if (synced === undefined || now - synced.at >= PROBE_CACHE_MS) {
        const sync = syncSharedProvider(provider, now).finally(() => {
          pendingSyncs.delete(provider);
        });
        pendingSyncs.set(provider, sync);
        waits.push(sync);
      }
    }
  }
  await Promise.all(waits);
}

/**
 * Wraps a fetch so every request is counted as in flight for `provider` until
 * its response body is fully read, errors or is cancelled (or the request
 * itself fails). Returns `baseFetch` unchanged for providers without a limit.
 */
export function trackEndpointLoad(
  provider: string,
  baseFetch: typeof fetch,
): typeof fetch {
  const limited = endpointCapacity(provider) !== undefined;
  const queued = overloadQueueSettings(provider) !== undefined;
  if (!limited && !queued) return baseFetch;
  const tracked = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    // Overload queue (opt-in): wait while the endpoint is congested. Outside
    // the in-flight accounting, so a queued request does not count as load.
    const admission = queued
      ? await admitThroughOverloadQueue(provider, {
          priority: currentLlmPriority(),
          ...(init?.signal !== undefined && init.signal !== null
            ? { signal: init.signal }
            : {}),
          store: congestionStore,
        })
      : undefined;
    const release = acquireEndpointSlot(provider);
    let response: Response;
    try {
      response = await baseFetch(input, init);
    } catch (error) {
      release();
      admission?.settle("error");
      throw error;
    }
    admission?.settle(response.status);
    // A provider that only has the queue (no `maxConcurrent`) needs no
    // in-flight accounting: hand the response through untouched.
    if (!limited) return response;
    const body = response.body;
    if (body === null) {
      release();
      return response;
    }
    const reader = body.getReader();
    const counted = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            release();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          release();
          controller.error(error);
        }
      },
      async cancel(reason) {
        release();
        await reader.cancel(reason);
      },
    });
    return new Response(counted, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  return tracked as unknown as typeof fetch;
}

/**
 * Releases the shared Redis client (shutdown). Idempotent; the module stays
 * usable with process-local state afterwards.
 */
export function closeEndpointLoadShared(): void {
  const backend = shared;
  shared = undefined;
  sharedCounts.clear();
  congestedReads.clear();
  try {
    backend?.client.close?.();
  } catch {
    // Shutdown best-effort.
  }
}

/** Clears all load state including the shared backend. For tests. */
export function resetEndpointLoad(): void {
  inFlight.clear();
  claims.clear();
  probes.clear();
  pendingProbes.clear();
  sharedCounts.clear();
  pendingSyncs.clear();
  shared = undefined;
  nextEntryId = 0;
  resetOverloadQueues();
  congestedReads.clear();
}

/**
 * Load options for `buildPoolCandidateChain`: refreshes the probes of the
 * pool's load-limited leaves, then returns the `isBusy` check. `undefined`
 * when no leaf has a limit, so pools without limits pay nothing.
 */
export async function poolLoadOptions(
  leafProviders: readonly string[],
  fetchImpl: typeof fetch = egressFetch,
): Promise<
  | { isBusy: (candidate: { provider: string; model?: string }) => boolean }
  | undefined
> {
  const queued = hasOverloadQueueProvider(leafProviders);
  const cooling = hasCooldownProvider(leafProviders);
  if (!hasLoadLimitedProvider(leafProviders) && !queued && !cooling) {
    return undefined;
  }
  await refreshEndpointLoad(leafProviders, fetchImpl);
  if (queued) {
    // Import congestion announced by other replicas so the pool already
    // routes around the member before a request has to wait for it.
    for (const provider of new Set(leafProviders)) {
      if (overloadQueueSettings(provider) === undefined) continue;
      if (await congestionStore.isCongestedElsewhere(provider)) {
        noteCongestedElsewhere(provider);
      }
    }
  }
  const now = Date.now();
  // A congested or cooling member is demoted like a busy one
  // (`demoteBusyLeaves`): other members are tried first, but it stays
  // reachable when it is the only one.
  return {
    isBusy: (candidate) =>
      isEndpointBusy(candidate.provider, now) ||
      isEndpointCongested(candidate.provider) ||
      (candidate.model !== undefined &&
        isMemberCoolingDown(candidate.provider, candidate.model, now)),
  };
}
