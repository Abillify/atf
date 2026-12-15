// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Peer posture probe (WS-10, WS10-T04).
 *
 * The posture score should describe the *deployment*, not only the Runtime
 * process. This checker polls the `GET /health/posture` endpoint of every
 * operator-configured peer (`POSTURE_PEER_URLS`, same `{service, url,
 * tokenEnv}` shape as `ERASURE_TARGETS` — the token itself lives in the named
 * environment variable, never in the URL list) and folds the answers into the
 * posture report via the `peer_posture` check.
 *
 * Requests carry `Authorization: Bearer <token>`; the peer verifies it in
 * constant time (`@atf/security-kit` `verifyBearerToken`) and only then
 * returns details. A peer without a token configured on either side shows up
 * as `warn` with the reason — never as ok, and never as `fail`: a peer that is
 * down or not wired for posture must not pull the Runtime's score to zero, the
 * same reasoning as the ADR 0066 peer version check.
 *
 * Probes go through the Egress_Guard (Req 7.1/7.2 — peer hosts must be listed
 * in `EGRESS_ALLOWED_HOSTS` when an allow-list is active), are bounded by a
 * timeout, and the interval timer is unref'd. Logging is
 * warn-once-per-peer-and-state-change, never per poll.
 *
 * No `any` at module boundaries.
 */

import {
  parsePeerPostureReport,
  type PeerPostureReport,
} from "@atf/security-kit";
import { egressFetch } from "../security/egress.js";
import type { Logger } from "./logger.js";

/** Default per-probe timeout (ms). */
export const DEFAULT_POSTURE_PEER_TIMEOUT_MS = 2_000;
/** Default interval between probe rounds (ms). */
export const DEFAULT_POSTURE_PEER_INTERVAL_MS = 300_000;

/** One configured peer (`POSTURE_PEER_URLS` entry). */
export interface PeerPostureTarget {
  /** Peer name used in reports, e.g. `"search"`. */
  readonly service: string;
  /** Base URL of the peer, e.g. `http://search:8080`. */
  readonly url: string;
  /** Name of the environment variable holding the service token. */
  readonly tokenEnv: string;
}

/** Outcome of probing one peer once. */
export interface PeerPostureObservation {
  /** Configured peer name. */
  readonly service: string;
  /** The configured posture URL of this peer. */
  readonly url: string;
  /** False when the probe failed, answered non-2xx, or sent an invalid report. */
  readonly reachable: boolean;
  /** Peer aggregate status — only when a valid report arrived. */
  readonly status?: "ok" | "warn" | "fail";
  /** Peer check details — only when a valid report arrived. */
  readonly checks?: PeerPostureReport["checks"];
  /** Failure reason for logs and the posture detail line — only when not reachable. */
  readonly reason?: string;
  /** ISO-8601 timestamp of the probe. */
  readonly checkedAt: string;
  /** Round-trip latency in ms of the probe attempt. */
  readonly latencyMs: number;
}

export type PeerPostureStatus = "ok" | "warn" | "fail";

/** Aggregated peer posture state the posture report reads. */
export interface PeerPostureReportSummary {
  /** Worst per-peer status (`fail` > `warn` > `ok`); `warn` while the first probe is pending. */
  readonly status: PeerPostureStatus;
  /** True once the first probe round completed. */
  readonly checked: boolean;
  /** Latest observation per configured peer. */
  readonly peers: readonly PeerPostureObservation[];
  /** One human-readable line per non-ok peer (empty when all are ok). */
  readonly details: readonly string[];
}

export interface PeerPostureCheckerOptions {
  /** Configured peers (`POSTURE_PEER_URLS`). */
  targets: readonly PeerPostureTarget[];
  /**
   * Resolve the bearer token for a `tokenEnv` name. Defaults to reading
   * `process.env` at probe time (so secrets applied after startup are picked
   * up on the next round); tests inject a map.
   */
  resolveToken?: (tokenEnv: string) => string | undefined;
  /**
   * Outbound fetch seam. Defaults to the Egress_Guard (`egressFetch`) —
   * tests inject a stub; production call sites must not override it.
   */
  fetchFn?: typeof fetch;
  /** Per-probe timeout in ms. Default {@link DEFAULT_POSTURE_PEER_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Interval between probe rounds in ms. Default {@link DEFAULT_POSTURE_PEER_INTERVAL_MS}. */
  intervalMs?: number;
  /** Logger for the warn-once-per-state-change lines. */
  logger?: Logger;
  /** Timestamp injection for observations (tests). */
  now?: () => Date;
}

export interface PeerPostureChecker {
  /** Probes every peer once and updates the report. Never throws. */
  refresh(): Promise<void>;
  /** Latest state — what the posture report reads. */
  report(): PeerPostureReportSummary;
  /** Starts the periodic probe (unref'd timer). No-op without configured peers. */
  start(): void;
  /** Stops the periodic probe. Idempotent. */
  stop(): void;
}

/** Join a configured base URL and the posture endpoint path. */
export function postureUrlOf(target: PeerPostureTarget): string {
  return `${target.url.replace(/\/+$/, "")}/health/posture`;
}

/** Per-peer status derived from one observation. Unreachable is `warn`, never `fail`. */
function observationStatus(obs: PeerPostureObservation): PeerPostureStatus {
  if (!obs.reachable) return "warn";
  if (obs.status === "fail") return "fail";
  if (obs.status === "warn") return "warn";
  return "ok";
}

/** One human-readable line describing a non-ok peer. */
function describeObservation(obs: PeerPostureObservation): string {
  if (!obs.reachable) {
    return `${obs.service} (${obs.url}): ${obs.reason ?? "unreachable"}`;
  }
  const failing = (obs.checks ?? [])
    .filter((c) => c.status !== "ok")
    .map((c) => `${c.id}=${c.status}${c.message !== undefined ? ` (${c.message})` : ""}`);
  return `${obs.service}: ${failing.join(", ") || obs.status}`;
}

/** State key for warn-once-per-peer-and-state-change logging. */
function stateKey(obs: PeerPostureObservation): string {
  return [
    obs.reachable ? "reachable" : "unreachable",
    obs.status ?? "-",
    (obs.checks ?? []).map((c) => `${c.id}:${c.status}`).join(","),
  ].join("|");
}

/** Creates the peer posture checker. Pure construction — probes only on refresh/start. */
export function createPeerPostureChecker(
  options: PeerPostureCheckerOptions,
): PeerPostureChecker {
  const fetchFn = options.fetchFn ?? egressFetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_POSTURE_PEER_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_POSTURE_PEER_INTERVAL_MS;
  const logger = options.logger;
  const now = options.now ?? (() => new Date());
  const resolveToken =
    options.resolveToken ??
    ((tokenEnv: string): string | undefined => process.env[tokenEnv]);
  const targets = [
    ...new Map(
      options.targets
        .filter((t) => t.url.trim().length > 0 && t.service.trim().length > 0)
        .map((t) => [`${t.service}|${t.url.trim()}`, t]),
    ).values(),
  ];

  let observations: PeerPostureObservation[] = [];
  let checked = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const lastState = new Map<string, string>();

  async function probeOne(target: PeerPostureTarget): Promise<PeerPostureObservation> {
    const url = postureUrlOf(target);
    const t0 = Date.now();
    const checkedAt = now().toISOString();
    const token = resolveToken(target.tokenEnv);
    if (token === undefined || token.length === 0) {
      return {
        service: target.service,
        url,
        reachable: false,
        reason: `no token configured in ${target.tokenEnv}`,
        checkedAt,
        latencyMs: Date.now() - t0,
      };
    }
    try {
      const response = await fetchFn(url, {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 || response.status === 403) {
        return {
          service: target.service,
          url,
          reachable: false,
          reason: `peer rejected the service token (HTTP ${response.status})`,
          checkedAt,
          latencyMs: Date.now() - t0,
        };
      }
      if (response.status === 404) {
        return {
          service: target.service,
          url,
          reachable: false,
          reason: "peer does not serve /health/posture",
          checkedAt,
          latencyMs: Date.now() - t0,
        };
      }
      if (!response.ok) {
        return {
          service: target.service,
          url,
          reachable: false,
          reason: `HTTP ${response.status}`,
          checkedAt,
          latencyMs: Date.now() - t0,
        };
      }
      const parsed = parsePeerPostureReport(await response.json());
      if (parsed === undefined) {
        return {
          service: target.service,
          url,
          reachable: false,
          reason: "response is not a peer posture report",
          checkedAt,
          latencyMs: Date.now() - t0,
        };
      }
      return {
        service: target.service,
        url,
        reachable: true,
        status: parsed.status,
        checks: parsed.checks,
        checkedAt,
        latencyMs: Date.now() - t0,
      };
    } catch (err) {
      return {
        service: target.service,
        url,
        reachable: false,
        reason: err instanceof Error ? err.message : String(err),
        checkedAt,
        latencyMs: Date.now() - t0,
      };
    }
  }

  /** Warn once per peer and state change; info once when a peer recovers to ok. */
  function logStateChange(obs: PeerPostureObservation): void {
    const key = stateKey(obs);
    const previous = lastState.get(obs.url);
    lastState.set(obs.url, key);
    if (previous === key) return;
    const status = observationStatus(obs);
    if (status === "ok") {
      if (previous !== undefined) {
        logger?.info("Peer posture check: peer is ok again", {
          peer: obs.service,
          url: obs.url,
        });
      }
      return;
    }
    logger?.warn("Peer posture check (WS-10)", {
      peer: obs.service,
      url: obs.url,
      status,
      detail: describeObservation(obs),
    });
  }

  function buildReport(): PeerPostureReportSummary {
    if (targets.length === 0) {
      return { status: "ok", checked: true, peers: [], details: [] };
    }
    if (!checked) {
      return {
        status: "warn",
        checked: false,
        peers: [],
        details: [`first posture probe of ${targets.length} peer(s) still pending`],
      };
    }
    const details = observations
      .filter((obs) => observationStatus(obs) !== "ok")
      .map(describeObservation);
    let status: PeerPostureStatus = "ok";
    for (const obs of observations) {
      const s = observationStatus(obs);
      if (s === "fail") status = "fail";
      else if (s === "warn" && status !== "fail") status = "warn";
    }
    return { status, checked: true, peers: observations, details };
  }

  return {
    async refresh(): Promise<void> {
      if (targets.length === 0) {
        checked = true;
        return;
      }
      const results = await Promise.all(targets.map(probeOne));
      observations = results;
      checked = true;
      for (const obs of results) logStateChange(obs);
    },
    report(): PeerPostureReportSummary {
      return buildReport();
    },
    start(): void {
      if (targets.length === 0 || timer !== undefined) return;
      timer = setInterval(() => {
        void this.refresh();
      }, intervalMs);
      (timer as { unref?: () => void }).unref?.();
    },
    stop(): void {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
