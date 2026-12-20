// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Audit chain anchoring service (`src/observability/audit-anchor.ts`)
 *
 * The audit log (`audit-log.ts`) is a SHA-256 hash chain. On its own that
 * detects an isolated edit/delete/reorder, but an attacker with sustained
 * database write access can recompute the ENTIRE chain consistently and
 * {@link verifyAuditChain} would still report `valid: true`. The only defence
 * against that is an EXTERNAL, signed checkpoint of the chain tip kept OUTSIDE
 * the audit database — `signAuditAnchor`/`verifyAuditAnchor` were provided for
 * exactly this but were never wired to a scheduler (they only appeared in
 * tests). This service closes that gap:
 *
 *   - Periodically (and on demand) it signs the current chain tip with the
 *     shared Ed25519 evidence key (`EVIDENCE_SIGNING_KEY`, ADR 0030) so the
 *     anchor is verifiable offline by auditors via the published evidence
 *     JWKS — or, when no asymmetric key is configured, with the operator-held
 *     HMAC secret (`AUDIT_ANCHOR_SECRET`) that lives in the
 *     environment/secret store, NOT in the audit database (legacy form;
 *     anchors produced this way stay verifiable for existing deployments).
 *   - It keeps the latest anchor in memory and, when `AUDIT_ANCHOR_FILE` is
 *     set, appends each anchor to an append-only JSONL file (intended to sit on
 *     separate storage / a log shipper — the "outside the DB" requirement).
 *   - {@link verifyLatest} re-checks the stored anchor against the CURRENT
 *     chain, so a wholesale rebuild after the anchor was taken is detectable.
 *
 * The compliance dossier consumes {@link AuditAnchorService.status} so its
 * `tamperEvident` claim reflects whether external anchoring is actually active
 * and still verifies — instead of being a hard-coded literal.
 *
 * Key-gated: with neither `EVIDENCE_SIGNING_KEY` nor `AUDIT_ANCHOR_SECRET`
 * configured the service is not constructed and the dossier reports chain-only
 * integrity honestly.
 *
 * No `any` at module boundaries.
 */

import { appendFile } from "node:fs/promises";
import {
  signAuditAnchor,
  verifyAuditAnchor,
  type AuditChainAnchor,
  type AuditLog,
} from "./audit-log.js";
import type { Ed25519EvidenceKey } from "./evidence-key.js";
import type { MlDsaEvidenceKey } from "./evidence-key-pq.js";
import type { Logger } from "./logger.js";
import type { TsaStamper } from "./audit-timestamp.js";

export interface AuditAnchorStatus {
  /** Whether anchoring is configured/active at all. */
  active: boolean;
  /** The most recent anchor produced (in memory), if any. */
  latest?: AuditChainAnchor;
  /** Result of re-verifying {@link latest} against the current chain. */
  verified?: boolean;
  /** Why verification failed, when it did. */
  reason?: "record_not_found" | "hash_mismatch" | "signature_mismatch";
  /**
   * Anchors written without a TSA stamp that the restamp job still
   * retries. Only present while TSA stamping is enabled and something is
   * pending — absent (not zero) keeps status output byte-identical for
   * deployments without `TSA_URLS`.
   */
  pendingTimestamps?: number;
}

export interface AuditAnchorService {
  /** Signs the current chain tip and stores/persists the anchor. */
  anchorNow(): Promise<AuditChainAnchor | undefined>;
  /** Re-verifies the latest stored anchor against the current chain. */
  verifyLatest(): Promise<AuditAnchorStatus>;
  /** Latest anchor + verification snapshot (does not re-verify). */
  status(): AuditAnchorStatus;
  /**
   * Retries TSA stamping for anchors written without a stamp. A
   * successful restamp proves the LATER time — the token's `genTime`, not the
   * anchor time — and is appended to the anchor's `timestamps` list. No-op
   * when TSA stamping is disabled or nothing is pending. Returns the number
   * of anchors that gained a stamp.
   */
  restampPending(): Promise<number>;
  /**
   * Register a listener for every anchor this service writes (the
   * composition root logs anchors into the receipt transparency log, where
   * the witness and the sealed tree heads cover them — ADR 0068 (b)).
   * Listeners never run inside the anchoring transaction and a throwing
   * listener is logged, not propagated: anchoring must not depend on the
   * transparency log.
   */
  onAnchored(listener: (anchor: AuditChainAnchor) => void | Promise<void>): void;
  /** Starts the periodic anchoring timer (idempotent). */
  start(): void;
  /** Stops the periodic timer. */
  stop(): void;
}

export interface AuditAnchorServiceOptions {
  /**
   * Signing material: the shared Ed25519 evidence key (preferred, ADR 0030) or
   * the legacy HMAC secret. Exactly one of the two must be provided.
   */
  key: Ed25519EvidenceKey | string;
  /** Interval between automatic anchors (ms). Default 6h. */
  intervalMs?: number;
  /** Optional append-only JSONL file to persist anchors OUTSIDE the DB. */
  filePath?: string;
  logger?: Logger;
  /**
   * RFC 3161 stamper (ADR 0068). When enabled, every anchor is
   * stamped at every reachable TSA; failures never block the cadence.
   * Omitted = no timestamps, behaviour byte-identical to before.
   */
  stamper?: TsaStamper;
  /**
   * Fail-closed mode (`TSA_REQUIRED`). When true and the stamper produced no
   * valid token, the anchor is NOT written — the cadence pauses instead of
   * storing an unstamped anchor. Opt-in; no profile sets it (ADR 0068).
   */
  tsaRequired?: boolean;
  /** Restamp retry interval in ms. Default 15 min. */
  restampIntervalMs?: number;
  /**
   * Post-quantum companion key (ADR 0080). When set alongside an Ed25519
   * `key`, every anchor gains the additive `signatures[]` envelope; unset
   * leaves anchors byte-identical to before. Ignored for the HMAC secret.
   */
  pqKey?: MlDsaEvidenceKey;
}

class AuditAnchorServiceImpl implements AuditAnchorService {
  private readonly key: Ed25519EvidenceKey | string;
  private readonly pqKey: MlDsaEvidenceKey | undefined;
  private readonly intervalMs: number;
  private readonly filePath: string | undefined;
  private readonly logger: Logger | undefined;
  private readonly stamper: TsaStamper | undefined;
  private readonly tsaRequired: boolean;
  private timer: ReturnType<typeof setInterval> | undefined;
  private restampTimer: ReturnType<typeof setInterval> | undefined;
  private readonly restampIntervalMs: number;
  private latest: AuditChainAnchor | undefined;
  private lastVerified: boolean | undefined;
  private lastReason: AuditAnchorStatus["reason"];
  /**
   * Anchors written without a stamp, oldest first. Bounded so a TSA
   * outage over many intervals cannot grow memory without limit — the oldest
   * pending anchors are dropped first, the newest stay retryable.
   */
  private pending: AuditChainAnchor[] = [];
  private static readonly MAX_PENDING = 32;
  /** Listeners for written anchors (ADR 0068 transparency-log mirroring). */
  private readonly anchoredListeners: ((anchor: AuditChainAnchor) => void | Promise<void>)[] = [];

  constructor(
    private readonly auditLog: AuditLog,
    opts: AuditAnchorServiceOptions,
  ) {
    this.key = opts.key;
    this.pqKey = opts.pqKey;
    this.intervalMs = opts.intervalMs ?? 6 * 60 * 60_000;
    this.filePath = opts.filePath;
    this.logger = opts.logger;
    this.stamper = opts.stamper;
    this.tsaRequired = opts.tsaRequired ?? false;
    this.restampIntervalMs = opts.restampIntervalMs ?? 15 * 60_000;
  }

  /** Reads the current chain tip (newest record's id + hash). */
  private async tip(): Promise<{ id: number; hash: string } | undefined> {
    const rows = await this.auditLog.list({ limit: 1 });
    const top = rows[0];
    if (top === undefined) return undefined;
    return { id: top.id, hash: top.hash };
  }

  async anchorNow(): Promise<AuditChainAnchor | undefined> {
    try {
      const tip = await this.tip();
      if (tip === undefined) return undefined; // empty chain — nothing to anchor
      const anchor = signAuditAnchor(tip, this.key, this.pqKey);
      // RFC 3161 stamping (ADR 0068). Only ever runs with a configured
      // stamper; without TSA_URLS the anchor object is untouched, so anchors
      // stay byte-identical to an untimestamped deployment (ADR 0068).
      if (this.stamper?.enabled === true) {
        const timestamps = await this.stamper.stamp(
          Buffer.from(tip.hash, "hex"),
        );
        if (timestamps.length > 0) {
          anchor.timestamps = timestamps;
        } else if (this.tsaRequired) {
          // Fail-closed mode: no valid stamp → the anchor is NOT written and
          // the cadence pauses. Opt-in via TSA_REQUIRED; never set by a
          // profile (ADR 0068).
          this.logger?.warn(
            "Audit anchor skipped: TSA_REQUIRED is set but no TSA produced a valid stamp",
            { uptoId: tip.id },
          );
          return undefined;
        } else {
          this.enqueuePending(anchor);
        }
      }
      this.latest = anchor;
      this.lastVerified = true;
      this.lastReason = undefined;
      if (this.filePath !== undefined) {
        try {
          await appendFile(
            this.filePath,
            `${JSON.stringify(anchor)}\n`,
            "utf-8",
          );
        } catch (err) {
          this.logger?.warn(
            "Audit anchor file append failed (kept in memory)",
            {
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }
      this.logger?.info("Audit chain anchored", {
        uptoId: anchor.uptoId,
        anchoredAt: anchor.anchoredAt,
        ...(anchor.timestamps !== undefined
          ? { timestamps: anchor.timestamps.length }
          : {}),
      });
      // mirror the anchor into the transparency log (listener wired
      // by the composition root). Failures are logged, never propagated —
      // anchoring must not depend on the log, and the log is additive.
      for (const listener of this.anchoredListeners) {
        try {
          await listener(anchor);
        } catch (err) {
          this.logger?.warn("Audit anchor listener failed (anchor kept)", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return anchor;
    } catch (err) {
      this.logger?.warn("Audit anchoring failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /** Keeps an unstamped anchor for the restamp job (bounded, oldest dropped). */
  private enqueuePending(anchor: AuditChainAnchor): void {
    this.pending.push(anchor);
    if (this.pending.length > AuditAnchorServiceImpl.MAX_PENDING) {
      this.pending.shift();
    }
  }

  onAnchored(listener: (anchor: AuditChainAnchor) => void | Promise<void>): void {
    this.anchoredListeners.push(listener);
  }

  async restampPending(): Promise<number> {
    if (this.stamper?.enabled !== true || this.pending.length === 0) return 0;
    let stamped = 0;
    const stillPending: AuditChainAnchor[] = [];
    for (const anchor of this.pending) {
      const timestamps = await this.stamper.stamp(
        Buffer.from(anchor.tipHash, "hex"),
      );
      if (timestamps.length === 0) {
        stillPending.push(anchor);
        continue;
      }
      // Append, never replace: the stamp proves the LATER time (its genTime),
      // not the anchor time — verifiers report it as the stamp time.
      anchor.timestamps = [...(anchor.timestamps ?? []), ...timestamps];
      stamped += 1;
      if (this.latest === anchor) this.latest = anchor;
      if (this.filePath !== undefined) {
        try {
          await appendFile(
            this.filePath,
            `${JSON.stringify(anchor)}\n`,
            "utf-8",
          );
        } catch (err) {
          this.logger?.warn("Audit anchor restamp file append failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.logger?.info("Audit anchor restamped", {
        uptoId: anchor.uptoId,
        anchoredAt: anchor.anchoredAt,
        // The stamp time is deliberately reported separately from the anchor
        // time — a restamp proves the later moment (ADR 0068 (d)).
        stampedAt: timestamps[0]?.stampedAt,
      });
    }
    this.pending = stillPending;
    return stamped;
  }

  async verifyLatest(): Promise<AuditAnchorStatus> {
    if (this.latest === undefined) return { active: true };
    const anchor = this.latest;
    try {
      // Re-check the anchored record's hash + signature. Use a TARGETED lookup
      // by id (not a bounded newest-first page) so verification stays correct no
      // matter how many records accrued since the anchor — a windowed scan would
      // drop the anchored id after enough new events and produce a FALSE tamper
      // alarm in the dossier.
      const rec =
        this.auditLog.getById !== undefined
          ? await this.auditLog.getById(anchor.uptoId)
          : (await this.auditLog.list({ limit: 100_000 })).find(
              (r) => r.id === anchor.uptoId,
            );
      const result = verifyAuditAnchor(
        anchor,
        rec !== undefined ? { id: rec.id, hash: rec.hash } : undefined,
        this.key,
        this.pqKey !== undefined
          ? { pqPublicKey: this.pqKey.publicKeyRaw }
          : {},
      );
      this.lastVerified = result.valid;
      this.lastReason = result.reason;
      return {
        active: true,
        latest: anchor,
        verified: result.valid,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      };
    } catch (err) {
      this.logger?.warn("Audit anchor verification failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { active: true, latest: anchor, verified: false };
    }
  }

  status(): AuditAnchorStatus {
    return {
      active: true,
      ...(this.latest !== undefined ? { latest: this.latest } : {}),
      ...(this.lastVerified !== undefined
        ? { verified: this.lastVerified }
        : {}),
      ...(this.lastReason !== undefined ? { reason: this.lastReason } : {}),
      // Only surfaced while TSA stamping is on and something is pending, so
      // status output stays byte-identical without TSA_URLS (ADR 0068).
      ...(this.stamper?.enabled === true && this.pending.length > 0
        ? { pendingTimestamps: this.pending.length }
        : {}),
    };
  }

  start(): void {
    if (this.timer !== undefined) return;
    // Anchor once shortly after start, then on the interval.
    void this.anchorNow();
    this.timer = setInterval(() => void this.anchorNow(), this.intervalMs);
    if (typeof this.timer === "object" && "unref" in this.timer) {
      (this.timer as { unref(): void }).unref();
    }
    // Restamp job: retries unstamped anchors on a faster cadence than
    // anchoring, so a TSA that recovers between intervals stamps the pending
    // anchors without waiting for the next anchor. Only runs with a stamper.
    if (this.stamper?.enabled === true) {
      this.restampTimer = setInterval(
        () => void this.restampPending(),
        this.restampIntervalMs,
      );
      if (typeof this.restampTimer === "object" && "unref" in this.restampTimer) {
        (this.restampTimer as { unref(): void }).unref();
      }
    }
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.restampTimer !== undefined) {
      clearInterval(this.restampTimer);
      this.restampTimer = undefined;
    }
  }
}

/**
 * Builds an {@link AuditAnchorService}, or undefined when neither an Ed25519
 * evidence key nor an anchor secret is configured (chain-only integrity — the
 * dossier reports this honestly). The asymmetric key wins when both are
 * present: anchors are then independently verifiable without a shared secret.
 */
export function createAuditAnchorService(
  auditLog: AuditLog,
  opts: {
    key?: Ed25519EvidenceKey;
    secret?: string;
    intervalMs?: number;
    filePath?: string;
    logger?: Logger;
    stamper?: TsaStamper;
    tsaRequired?: boolean;
    restampIntervalMs?: number;
    pqKey?: MlDsaEvidenceKey;
  },
): AuditAnchorService | undefined {
  const key =
    opts.key ??
    (opts.secret !== undefined && opts.secret.trim().length > 0
      ? opts.secret
      : undefined);
  if (key === undefined) {
    return undefined;
  }
  return new AuditAnchorServiceImpl(auditLog, {
    key,
    ...(opts.pqKey !== undefined ? { pqKey: opts.pqKey } : {}),
    ...(opts.intervalMs !== undefined ? { intervalMs: opts.intervalMs } : {}),
    ...(opts.filePath !== undefined ? { filePath: opts.filePath } : {}),
    ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
    ...(opts.stamper !== undefined ? { stamper: opts.stamper } : {}),
    ...(opts.tsaRequired !== undefined
      ? { tsaRequired: opts.tsaRequired }
      : {}),
    ...(opts.restampIntervalMs !== undefined
      ? { restampIntervalMs: opts.restampIntervalMs }
      : {}),
  });
}
