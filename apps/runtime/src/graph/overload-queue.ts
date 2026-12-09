// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Priority queue in front of a CONGESTED model endpoint (provider field
 * `overloadQueue`, opt-in per provider instance).
 *
 * While an endpoint is healthy every request is admitted immediately — the
 * queue costs one map lookup. The endpoint turns congested when a response
 * reports overload (HTTP 429 or 503) or when another replica announced it
 * (`loadSharing: "redis"`). While congested, new requests wait here, ordered
 * by the execution's priority (higher first, FIFO within equal priorities —
 * the order the execution semaphore uses, see `semaphore.ts`), so an
 * interactive request overtakes background research. After `probeBackoffMs`
 * ONE waiter is admitted as a recovery probe; after `probeSuccesses`
 * successful probes the endpoint reopens and every waiter is released in
 * order. A probe that fails restarts the backoff.
 *
 * A waiter whose wait exceeds `maxWaitMs` is released and sends its request
 * anyway: it then runs into the existing retry / pool-failover / error path
 * of the caller, so the queue never invents a new error type. A waiter whose
 * request is aborted while queued rejects with the abort reason.
 *
 * Fail modes: Redis problems only lose the cross-replica announcement (the
 * local queue keeps working, fail-open). A probe that never answers is
 * forgotten after {@link OVERLOAD_PROBE_WATCHDOG_MS} so the queue cannot
 * wedge. Without the provider field no code in this module runs.
 *
 * The module has no dependency on `endpoint-load.ts`; the Redis mirror is
 * injected as a {@link CongestionStore}.
 */

import { getProviderInstance } from "../config/providers.js";
import { emitAlert } from "../alerting/alert-dispatcher.js";

/** Default ceiling on one request's wait in the queue. */
export const OVERLOAD_QUEUE_DEFAULT_MAX_WAIT_MS = 30_000;
/** Default probe successes needed to reopen a congested endpoint. */
export const OVERLOAD_QUEUE_DEFAULT_PROBE_SUCCESSES = 1;
/** Default wait before the next recovery probe. */
export const OVERLOAD_QUEUE_DEFAULT_PROBE_BACKOFF_MS = 2_000;
/**
 * A probe whose response headers never arrive (hung socket, killed process) is
 * forgotten after this long so the queue is not blocked by it. The request
 * itself stays bounded by the execution deadline.
 */
export const OVERLOAD_PROBE_WATCHDOG_MS = 30_000;
/** Test seam: the watchdog duration in effect (defaults to the constant). */
export const overloadQueueTuning: { probeWatchdogMs: number } = {
  probeWatchdogMs: OVERLOAD_PROBE_WATCHDOG_MS,
};
/** HTTP statuses that mean "the endpoint is overloaded". */
export const OVERLOAD_STATUSES: ReadonlySet<number> = new Set([429, 503]);

export interface OverloadQueueSettings {
  maxWaitMs: number;
  probeSuccesses: number;
  probeBackoffMs: number;
}

/**
 * Cross-replica mirror of the congested flag. Implementations must never
 * throw; errors mean "not congested elsewhere" (fail-open).
 */
export interface CongestionStore {
  /** Whether another replica announced `provider` as congested. */
  isCongestedElsewhere(provider: string): Promise<boolean>;
  /** Fire-and-forget: tell the other replicas `provider` is congested. */
  announce(provider: string): void;
  /** Fire-and-forget: tell the other replicas `provider` recovered. */
  withdraw(provider: string): void;
}

/** What the caller reports back once the response headers are known. */
export interface OverloadAdmission {
  /**
   * `status` is the HTTP status of the response; `"error"` means the request
   * failed before any response (network error). Idempotent.
   */
  settle(status: number | "error"): void;
}

const NOOP_ADMISSION: OverloadAdmission = { settle: () => {} };

/** Effective queue settings of a provider, or `undefined` when not enabled. */
export function overloadQueueSettings(
  provider: string,
): OverloadQueueSettings | undefined {
  const config = getProviderInstance(provider)?.overloadQueue;
  if (config === undefined || !config.enabled) return undefined;
  return {
    maxWaitMs: config.maxWaitMs ?? OVERLOAD_QUEUE_DEFAULT_MAX_WAIT_MS,
    probeSuccesses:
      config.probeSuccesses ?? OVERLOAD_QUEUE_DEFAULT_PROBE_SUCCESSES,
    probeBackoffMs:
      config.probeBackoffMs ?? OVERLOAD_QUEUE_DEFAULT_PROBE_BACKOFF_MS,
  };
}

type Release = "go" | "probe" | "timeout";

interface Waiter {
  sequence: number;
  priority: number;
  release: (kind: Release) => void;
  fail: (reason: unknown) => void;
  /** Detaches the timer and the abort listener. */
  detach: () => void;
}

interface QueueState {
  congested: boolean;
  /** Token of the probe in flight; undefined = none. */
  probeToken: number | undefined;
  probeWatchdog: ReturnType<typeof setTimeout> | undefined;
  /** Consecutive probe successes since the endpoint last turned congested. */
  successes: number;
  /** Earliest time (ms epoch) the next probe may start. */
  nextProbeAt: number;
  /** Highest priority first, FIFO within equal priorities. */
  waiters: Waiter[];
  pumpTimer: ReturnType<typeof setTimeout> | undefined;
}

const states = new Map<string, QueueState>();
let nextSequence = 0;
let nextProbeToken = 0;

function stateFor(provider: string): QueueState {
  let state = states.get(provider);
  if (state === undefined) {
    state = {
      congested: false,
      probeToken: undefined,
      probeWatchdog: undefined,
      successes: 0,
      nextProbeAt: 0,
      waiters: [],
      pumpTimer: undefined,
    };
    states.set(provider, state);
  }
  return state;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  // A pending queue timer must never keep the process alive.
  (timer as { unref?: () => void }).unref?.();
}

/** True while `provider` is congested on this replica. */
export function isEndpointCongested(provider: string): boolean {
  return states.get(provider)?.congested === true;
}

/** Queue figures of a provider (diagnostics and tests). */
export function overloadQueueSnapshot(provider: string): {
  congested: boolean;
  waiting: number;
  probing: boolean;
  successes: number;
} {
  const state = states.get(provider);
  return {
    congested: state?.congested === true,
    waiting: state?.waiters.length ?? 0,
    probing: state?.probeToken !== undefined,
    successes: state?.successes ?? 0,
  };
}

/**
 * Marks `provider` congested because another replica announced it. No-op when
 * the queue is not enabled for the provider or it is congested already.
 */
export function noteCongestedElsewhere(
  provider: string,
  now: number = Date.now(),
): void {
  const settings = overloadQueueSettings(provider);
  if (settings === undefined) return;
  const state = stateFor(provider);
  if (state.congested) return;
  state.congested = true;
  state.successes = 0;
  state.nextProbeAt = now + settings.probeBackoffMs;
}

function reportOverload(
  provider: string,
  state: QueueState,
  settings: OverloadQueueSettings,
  store: CongestionStore | undefined,
): void {
  if (!state.congested) {
    emitAlert({
      type: "queue_congested",
      severity: "warning",
      key: provider,
      summary: `Endpoint ${provider} is overloaded; new requests wait in the queue.`,
      fields: { provider, max_wait_ms: settings.maxWaitMs },
    });
  }
  state.congested = true;
  state.successes = 0;
  state.nextProbeAt = Date.now() + settings.probeBackoffMs;
  store?.announce(provider);
  pump(provider, state, settings, store);
}

function reopen(
  provider: string,
  state: QueueState,
  store: CongestionStore | undefined,
): void {
  state.congested = false;
  state.successes = 0;
  state.nextProbeAt = 0;
  if (state.pumpTimer !== undefined) {
    clearTimeout(state.pumpTimer);
    state.pumpTimer = undefined;
  }
  store?.withdraw(provider);
  // Release everyone in queue order. Copy first: release() detaches waiters.
  const released = state.waiters;
  state.waiters = [];
  for (const waiter of released) {
    waiter.detach();
    waiter.release("go");
  }
}

/**
 * Starts the next recovery probe when the endpoint is congested, no probe is
 * running and the backoff has elapsed; otherwise arms a timer for the backoff.
 */
function pump(
  provider: string,
  state: QueueState,
  settings: OverloadQueueSettings,
  store: CongestionStore | undefined,
): void {
  if (
    !state.congested ||
    state.probeToken !== undefined ||
    state.waiters.length === 0
  ) {
    return;
  }
  const wait = state.nextProbeAt - Date.now();
  if (wait > 0) {
    if (state.pumpTimer === undefined) {
      state.pumpTimer = setTimeout(() => {
        state.pumpTimer = undefined;
        pump(provider, state, settings, store);
      }, wait);
      unrefTimer(state.pumpTimer);
    }
    return;
  }
  const waiter = state.waiters.shift();
  if (waiter === undefined) return;
  waiter.detach();
  const token = ++nextProbeToken;
  state.probeToken = token;
  // Settling the probe clears this timer, so when it fires the probe it was
  // armed for is still the one in flight.
  state.probeWatchdog = setTimeout(() => {
    state.probeToken = undefined;
    state.probeWatchdog = undefined;
    state.nextProbeAt = Date.now() + settings.probeBackoffMs;
    pump(provider, state, settings, store);
  }, overloadQueueTuning.probeWatchdogMs);
  unrefTimer(state.probeWatchdog);
  probeTokens.set(waiter, token);
  waiter.release("probe");
}

/** waiter -> probe token, read by the admission the waiter resolves into. */
const probeTokens = new WeakMap<Waiter, number>();

function plainAdmission(
  provider: string,
  state: QueueState,
  settings: OverloadQueueSettings,
  store: CongestionStore | undefined,
): OverloadAdmission {
  let settled = false;
  return {
    settle(status) {
      if (settled) return;
      settled = true;
      if (status !== "error" && OVERLOAD_STATUSES.has(status)) {
        reportOverload(provider, state, settings, store);
      }
    },
  };
}

function probeAdmission(
  provider: string,
  state: QueueState,
  settings: OverloadQueueSettings,
  store: CongestionStore | undefined,
  token: number,
): OverloadAdmission {
  let settled = false;
  return {
    settle(status) {
      if (settled) return;
      settled = true;
      if (state.probeToken !== token) {
        // The watchdog already gave up on this probe: only an overload report
        // still matters.
        if (status !== "error" && OVERLOAD_STATUSES.has(status)) {
          reportOverload(provider, state, settings, store);
        }
        return;
      }
      if (state.probeWatchdog !== undefined) clearTimeout(state.probeWatchdog);
      state.probeWatchdog = undefined;
      state.probeToken = undefined;
      if (status === "error") {
        // No verdict about the endpoint: wait and probe again.
        state.nextProbeAt = Date.now() + settings.probeBackoffMs;
        pump(provider, state, settings, store);
        return;
      }
      if (OVERLOAD_STATUSES.has(status)) {
        reportOverload(provider, state, settings, store);
        return;
      }
      state.successes += 1;
      if (state.successes >= settings.probeSuccesses) {
        reopen(provider, state, store);
        return;
      }
      state.nextProbeAt = 0;
      pump(provider, state, settings, store);
    },
  };
}

export interface AdmitOptions {
  /** Execution priority; higher is served first. */
  priority: number;
  /** Aborts the wait; the returned promise rejects with the reason. */
  signal?: AbortSignal;
  store?: CongestionStore;
}

/**
 * Waits until a request to `provider` may be sent. Resolves immediately while
 * the endpoint is healthy and resolves with a no-op admission when the queue
 * is not enabled for the provider.
 */
export async function admitThroughOverloadQueue(
  provider: string,
  options: AdmitOptions,
): Promise<OverloadAdmission> {
  const settings = overloadQueueSettings(provider);
  if (settings === undefined) return NOOP_ADMISSION;
  const { signal, store } = options;
  if (signal?.aborted === true) throw abortReason(signal);
  const state = stateFor(provider);
  if (!state.congested && store !== undefined) {
    if (await store.isCongestedElsewhere(provider)) {
      noteCongestedElsewhere(provider);
    }
    // Re-read: the signal may have fired while the Redis lookup was pending.
    if (signal !== undefined && isAborted(signal)) throw abortReason(signal);
  }
  if (!state.congested) {
    return plainAdmission(provider, state, settings, store);
  }
  const priority = Number.isFinite(options.priority) ? options.priority : 0;
  return await new Promise<OverloadAdmission>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const waiter: Waiter = {
      sequence: nextSequence++,
      priority,
      detach: () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
        onAbort = undefined;
      },
      release: (kind) => {
        if (kind === "probe") {
          const token = probeTokens.get(waiter);
          resolve(
            token === undefined
              ? plainAdmission(provider, state, settings, store)
              : probeAdmission(provider, state, settings, store, token),
          );
        } else {
          // "go" (endpoint reopened) and "timeout" (waited too long): both
          // send the request; a timed-out request can still report overload.
          resolve(plainAdmission(provider, state, settings, store));
        }
      },
      fail: reject,
    };
    const insertAt = state.waiters.findIndex(
      (candidate) =>
        candidate.priority < waiter.priority ||
        (candidate.priority === waiter.priority &&
          candidate.sequence > waiter.sequence),
    );
    if (insertAt < 0) state.waiters.push(waiter);
    else state.waiters.splice(insertAt, 0, waiter);

    timer = setTimeout(() => {
      const index = state.waiters.indexOf(waiter);
      if (index < 0) return;
      state.waiters.splice(index, 1);
      waiter.detach();
      waiter.release("timeout");
    }, settings.maxWaitMs);
    unrefTimer(timer);
    if (signal !== undefined) {
      onAbort = () => {
        const index = state.waiters.indexOf(waiter);
        if (index < 0) return;
        state.waiters.splice(index, 1);
        waiter.detach();
        waiter.fail(abortReason(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pump(provider, state, settings, store);
  });
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** Drops all queue state and cancels every timer. For tests and shutdown. */
export function resetOverloadQueues(): void {
  for (const state of states.values()) {
    if (state.pumpTimer !== undefined) clearTimeout(state.pumpTimer);
    if (state.probeWatchdog !== undefined) clearTimeout(state.probeWatchdog);
    for (const waiter of state.waiters) waiter.detach();
  }
  states.clear();
  overloadQueueTuning.probeWatchdogMs = OVERLOAD_PROBE_WATCHDOG_MS;
}
