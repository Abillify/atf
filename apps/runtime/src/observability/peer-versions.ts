// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Peer version check (ADR 0066 decision 4).
 *
 * The Runtime is the only service that talks to all the others, so it is the
 * one place where the whole version picture exists. This module probes each
 * operator-configured peer health endpoint (`PEER_HEALTH_URLS`) at startup and
 * on an interval, classifies every answer with the pure rules from
 * `@atf/contract-adapter` (`classifyPeer` — the same rules the compatibility
 * matrix is generated from), and exposes the result for two consumers:
 *
 * - `GET /health/ready` — a peer whose contract wire version this instance
 *   cannot speak makes the replica `not_ready` (the only readiness flip; a
 *   peer that is merely down must not pull the Runtime out of rotation too);
 * - the posture report — outside the product window or unreachable is `warn`.
 *
 * Logging is warn-once-per-peer-and-state-change, never per poll. Probes go
 * through the Egress_Guard (like every outbound call, Req 7.1/7.2 — with an
 * `EGRESS_ALLOWED_HOSTS` allow-list active, the peer hosts must be listed
 * there), are bounded by a timeout, and the interval timer is unref'd so it
 * never holds the process open.
 *
 * No `any` at module boundaries.
 */

import {
  classifyPeer,
  type ContractWireReport,
  type PeerClassification,
  type ServiceVersionReport,
} from "@atf/contract-adapter";
import { egressFetch } from "../security/egress.js";
import type { Logger } from "./logger.js";

/** Default per-probe timeout (ms) — well under a K8s probe cycle. */
export const DEFAULT_PEER_PROBE_TIMEOUT_MS = 2_000;
/** Default interval between probe rounds (ms). */
export const DEFAULT_PEER_CHECK_INTERVAL_MS = 300_000;

/** Outcome of probing one peer once. */
export interface PeerObservation {
  /** The configured health URL of this peer. */
  readonly url: string;
  /** False when the probe failed, answered non-2xx, or sent an invalid report. */
  readonly reachable: boolean;
  /** Classification against this instance — only when a valid report arrived. */
  readonly classification?: PeerClassification;
  /** Peer product version as reported, when a valid report arrived. */
  readonly peerVersion?: string;
  /** Failure reason for logs and readiness detail — only when not reachable. */
  readonly reason?: string;
  /** ISO-8601 timestamp of the probe. */
  readonly checkedAt: string;
  /** Round-trip latency in ms of the probe attempt. */
  readonly latencyMs: number;
}

export type PeerVersionsStatus = "ok" | "warn" | "fail";

/** Aggregated peer version state for readiness and posture consumers. */
export interface PeerVersionsReport {
  /** Worst per-peer status (`fail` > `warn` > `ok`); `warn` while the first probe is pending. */
  readonly status: PeerVersionsStatus;
  /** True once the first probe round completed. */
  readonly checked: boolean;
  /** Latest observation per configured peer. */
  readonly peers: readonly PeerObservation[];
  /** One human-readable line per non-ok peer (empty when all are ok). */
  readonly details: readonly string[];
  /** Single-line summary for readiness reasons (empty when status is `ok`). */
  readonly summary: string;
}

export interface PeerVersionsCheckerOptions {
  /** This instance's `{ version, contracts }` report (from `service-info.ts`). */
  own: ServiceVersionReport;
  /** Configured peer health endpoints (`PEER_HEALTH_URLS`). */
  urls: readonly string[];
  /**
   * Outbound fetch seam. Defaults to the Egress_Guard (`egressFetch`) —
   * tests inject a stub; production call sites must not override it.
   */
  fetchFn?: typeof fetch;
  /** Per-probe timeout in ms. Default {@link DEFAULT_PEER_PROBE_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Interval between probe rounds in ms. Default {@link DEFAULT_PEER_CHECK_INTERVAL_MS}. */
  intervalMs?: number;
  /** Logger for the warn-once-per-state-change lines. */
  logger?: Logger;
  /** Timestamp injection for observations (tests). */
  now?: () => Date;
}

export interface PeerVersionsChecker {
  /** Probes every peer once and updates the report. Never throws. */
  refresh(): Promise<void>;
  /** Latest state — what `/health/ready` and the posture report read. */
  report(): PeerVersionsReport;
  /** True while any peer speaks a contract wire version this instance cannot. */
  contractIncompatible(): boolean;
  /** Starts the periodic probe (unref'd timer). No-op without configured peers. */
  start(): void;
  /** Stops the periodic probe. Idempotent. */
  stop(): void;
}

/**
 * Structural validation of a peer's `{ version, contracts }` health report
 * (ADR 0066 decision 3). Anything else — including a valid JSON body without
 * the shape — counts as an invalid report, never as a compatible peer.
 */
export function parseVersionReport(
  value: unknown,
): ServiceVersionReport | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.version !== "string") return undefined;
  if (!Array.isArray(record.contracts)) return undefined;
  const contracts: ContractWireReport[] = [];
  for (const entry of record.contracts) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const contract = entry as Record<string, unknown>;
    if (typeof contract.name !== "string") return undefined;
    if (typeof contract.version !== "string") return undefined;
    const accepted =
      Array.isArray(contract.accepted) &&
      contract.accepted.every((v) => typeof v === "string")
        ? (contract.accepted as string[])
        : undefined;
    contracts.push(
      accepted === undefined
        ? { name: contract.name, version: contract.version }
        : { name: contract.name, version: contract.version, accepted },
    );
  }
  return { version: record.version, contracts };
}

/** Per-peer status derived from one observation (ADR 0066 decision 4). */
function observationStatus(obs: PeerObservation): PeerVersionsStatus {
  if (!obs.reachable) return "warn";
  const c = obs.classification;
  if (c === undefined) return "warn";
  if (c.contracts === "incompatible") return "fail";
  if (c.contracts === "unknown") return "warn";
  if (c.productWindow !== "within") return "warn";
  return "ok";
}

/** One human-readable line describing a non-ok peer. */
function describeObservation(obs: PeerObservation): string {
  if (!obs.reachable) return `${obs.url}: unreachable (${obs.reason ?? "unknown reason"})`;
  const c = obs.classification;
  if (c === undefined) return `${obs.url}: invalid version report`;
  const parts: string[] = [];
  if (c.productWindow === "outside") {
    parts.push(`product version ${obs.peerVersion ?? "?"} outside the window`);
  } else if (c.productWindow === "unknown") {
    parts.push(
      `product version ${obs.peerVersion ?? "?"} not comparable to this build`,
    );
  }
  if (c.contracts === "incompatible") {
    parts.push(
      `incompatible contract wire version(s): ${c.incompatibleContracts.join(", ")}`,
    );
  } else if (c.contracts === "unknown") {
    parts.push("peer reports no contract versions");
  }
  return `${obs.url}: ${parts.join("; ")}`;
}

/**
 * State key for warn-once-per-peer-and-state-change logging (ADR 0066):
 * identical consecutive states never log again; any change logs once.
 */
function stateKey(obs: PeerObservation): string {
  const c = obs.classification;
  return [
    obs.reachable ? "reachable" : "unreachable",
    c?.productWindow ?? "-",
    c?.contracts ?? "-",
    (c?.incompatibleContracts ?? []).join(","),
  ].join("|");
}

/** Creates the peer version checker. Pure construction — probes only on refresh/start. */
export function createPeerVersionsChecker(
  options: PeerVersionsCheckerOptions,
): PeerVersionsChecker {
  const fetchFn = options.fetchFn ?? egressFetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PEER_PROBE_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_PEER_CHECK_INTERVAL_MS;
  const logger = options.logger;
  const now = options.now ?? (() => new Date());
  const urls = [...new Set(options.urls.map((u) => u.trim()).filter((u) => u.length > 0))];

  let observations: PeerObservation[] = [];
  let checked = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const lastState = new Map<string, string>();

  async function probeOne(url: string): Promise<PeerObservation> {
    const t0 = Date.now();
    const checkedAt = now().toISOString();
    try {
      const response = await fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        return {
          url,
          reachable: false,
          reason: `HTTP ${response.status}`,
          checkedAt,
          latencyMs: Date.now() - t0,
        };
      }
      const parsed = parseVersionReport(await response.json());
      if (parsed === undefined) {
        return {
          url,
          reachable: false,
          reason: "response is not a { version, contracts } health report",
          checkedAt,
          latencyMs: Date.now() - t0,
        };
      }
      return {
        url,
        reachable: true,
        classification: classifyPeer(options.own, parsed),
        peerVersion: parsed.version,
        checkedAt,
        latencyMs: Date.now() - t0,
      };
    } catch (err) {
      return {
        url,
        reachable: false,
        reason: err instanceof Error ? err.message : String(err),
        checkedAt,
        latencyMs: Date.now() - t0,
      };
    }
  }

  /** Warn once per peer and state change; info once when a peer recovers to ok. */
  function logStateChange(obs: PeerObservation): void {
    const key = stateKey(obs);
    const previous = lastState.get(obs.url);
    lastState.set(obs.url, key);
    if (previous === key) return;
    const status = observationStatus(obs);
    if (status === "ok") {
      if (previous !== undefined) {
        logger?.info("Peer version check: peer is compatible again", {
          peer: obs.url,
          peerVersion: obs.peerVersion,
        });
      }
      return;
    }
    logger?.warn("Peer version check (ADR 0066)", {
      peer: obs.url,
      status,
      detail: describeObservation(obs),
      ...(obs.classification !== undefined
        ? {
            productWindow: obs.classification.productWindow,
            contracts: obs.classification.contracts,
          }
        : {}),
    });
  }

  function buildReport(): PeerVersionsReport {
    if (urls.length === 0) {
      return {
        status: "ok",
        checked: true,
        peers: [],
        details: [],
        summary: "",
      };
    }
    if (!checked) {
      return {
        status: "warn",
        checked: false,
        peers: [],
        details: [`first probe of ${urls.length} peer(s) still pending`],
        summary: "peer version check pending",
      };
    }
    const details = observations
      .filter((obs) => observationStatus(obs) !== "ok")
      .map(describeObservation);
    let status: PeerVersionsStatus = "ok";
    for (const obs of observations) {
      const s = observationStatus(obs);
      if (s === "fail") status = "fail";
      else if (s === "warn" && status !== "fail") status = "warn";
    }
    return {
      status,
      checked: true,
      peers: observations,
      details,
      summary: status === "ok" ? "" : details.join("; "),
    };
  }

  return {
    async refresh(): Promise<void> {
      if (urls.length === 0) {
        checked = true;
        return;
      }
      const results = await Promise.all(urls.map(probeOne));
      observations = results;
      checked = true;
      for (const obs of results) logStateChange(obs);
    },
    report(): PeerVersionsReport {
      return buildReport();
    },
    contractIncompatible(): boolean {
      return observations.some(
        (obs) => obs.classification?.contracts === "incompatible",
      );
    },
    start(): void {
      if (urls.length === 0 || timer !== undefined) return;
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
