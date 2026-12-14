// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * RFC 3161 timestamping for audit-chain anchors (ADR 0068, WS13-T06/T06a).
 *
 * The stamper sends the anchor's chain-tip hash to EVERY configured TSA and
 * keeps each token that verifies against the configured trust anchors — one
 * valid stamp is enough, more is redundancy (free public services without an
 * SLA are meant to be used in parallel). Requests go through the injected
 * fetch seam; the runtime passes the Egress-Guard fetch
 * (`createEgressTsaFetch`), never the global one.
 *
 * Failure policy (D-03): a TSA failure NEVER throws and NEVER blocks the
 * anchor cadence. Failures are reported through `onFailure` (metrics) and a
 * warning log; the anchor is then written without a stamp and the restamp job
 * (T06b) retries later. Without `TSA_URLS` the stamper is disabled and every
 * artefact stays byte-identical to an untimestamped deployment.
 *
 * Tokens are only kept after fail-closed verification (`verifyTsaToken`):
 * imprint, nonce, genTime plausibility, timeStamping EKU, chain to a trust
 * anchor, policy OID. Without `TSA_TRUST_ANCHORS_FILE` no token can verify,
 * so stamping is skipped honestly (fail closed) instead of trusting blindly.
 */

import { readFile } from "node:fs/promises";
import {
  timestampHash,
  TsaError,
  type TimestampToken,
  type TsaFetch,
  verifyTsaToken,
} from "@atf/security-kit";
import { createEgressTsaFetch } from "../security/tsa-egress.js";
import type { AnchorTimestamp } from "./audit-log.js";
import type { Logger } from "./logger.js";

/** Metric counter for TSA failures, labelled by machine-readable reason. */
export const TSA_FAILURE_METRIC = "aiperator_tsa_failures_total";

export interface TsaStamperOptions {
  /** TSA endpoints (`TSA_URLS`); empty = stamper disabled. */
  urls: readonly string[];
  /** PEM bundle of trusted TSA certificates (`TSA_TRUST_ANCHORS_FILE`). */
  trustAnchorsFile?: string;
  /** Required token policy OID (`TSA_POLICY_OID`). */
  policyOid?: string;
  /** Per-request timeout (`TSA_TIMEOUT_MS`, default 10 s in the client). */
  timeoutMs?: number;
  /** Fetch seam; defaults to the process-wide Egress-Guard fetch. */
  fetchFn?: TsaFetch;
  logger?: Logger;
  /** Failure sink (metrics); called once per failed TSA attempt. */
  onFailure?: (reason: string) => void;
  /**
   * Request/parse seam, defaults to the security-kit `timestampHash`.
   * Injectable so unit tests can replay checked-in fixtures (a fixture
   * token's nonce cannot match a freshly generated one).
   */
  timestampFn?: (
    url: string,
    hash: Uint8Array,
    options: {
      fetchFn?: TsaFetch;
      timeoutMs?: number;
      policyOid?: string;
    },
  ) => Promise<{ token: TimestampToken; nonce: ArrayBuffer }>;
}

export interface TsaStamper {
  /** True when at least one TSA URL is configured. */
  readonly enabled: boolean;
  /**
   * Stamps `hash` (32 bytes) at every configured TSA and returns the tokens
   * that verified — possibly empty, never throws.
   */
  stamp(hash: Uint8Array): Promise<AnchorTimestamp[]>;
}

class TsaStamperImpl implements TsaStamper {
  readonly enabled: boolean;
  private readonly urls: readonly string[];
  private readonly options: TsaStamperOptions;
  /** Trust anchors, lazily read once. `null` = file unreadable (fail closed). */
  private anchors: readonly string[] | null | undefined;
  private warnedNoAnchors = false;

  constructor(options: TsaStamperOptions) {
    this.options = options;
    this.urls = options.urls.filter((u) => u.trim().length > 0);
    this.enabled = this.urls.length > 0;
  }

  private async loadAnchors(): Promise<readonly string[] | null> {
    if (this.anchors !== undefined) return this.anchors;
    const file = this.options.trustAnchorsFile;
    if (file === undefined || file.trim().length === 0) {
      this.anchors = null;
      return null;
    }
    try {
      const pem = await readFile(file, "utf-8");
      this.anchors = pem.includes("-----BEGIN CERTIFICATE-----") ? [pem] : null;
      return this.anchors;
    } catch (err) {
      this.options.logger?.warn("TSA trust anchor file unreadable", {
        error: err instanceof Error ? err.message : String(err),
      });
      this.anchors = null;
      return null;
    }
  }

  async stamp(hash: Uint8Array): Promise<AnchorTimestamp[]> {
    if (!this.enabled) return [];
    const anchors = await this.loadAnchors();
    if (anchors === null) {
      if (!this.warnedNoAnchors) {
        this.warnedNoAnchors = true;
        this.options.logger?.warn(
          "TSA stamping skipped: no usable trust anchors configured " +
            "(set TSA_TRUST_ANCHORS_FILE to a PEM bundle of trusted TSA certificates)",
        );
      }
      this.options.onFailure?.("no_trust_anchors");
      return [];
    }
    const results = await Promise.all(
      this.urls.map((url) => this.stampOne(url, hash, anchors)),
    );
    return results.filter((r): r is AnchorTimestamp => r !== undefined);
  }

  private async stampOne(
    url: string,
    hash: Uint8Array,
    anchors: readonly string[],
  ): Promise<AnchorTimestamp | undefined> {
    const timestampFn = this.options.timestampFn ?? timestampHash;
    let token: TimestampToken;
    let nonce: ArrayBuffer;
    try {
      const res = await timestampFn(url, hash, {
        ...(this.options.fetchFn !== undefined
          ? { fetchFn: this.options.fetchFn }
          : {}),
        ...(this.options.timeoutMs !== undefined
          ? { timeoutMs: this.options.timeoutMs }
          : {}),
        ...(this.options.policyOid !== undefined
          ? { policyOid: this.options.policyOid }
          : {}),
      });
      token = res.token;
      nonce = res.nonce;
    } catch (err) {
      const reason = err instanceof TsaError ? err.reason : "network";
      this.fail(url, reason, err);
      return undefined;
    }
    const verified = await verifyTsaToken(token, {
      expectedHash: hash,
      expectedNonce: nonce,
      trustAnchors: anchors,
      ...(this.options.policyOid !== undefined
        ? { policyOid: this.options.policyOid }
        : {}),
    });
    if (!verified.valid) {
      this.fail(url, verified.reason ?? "token_malformed");
      return undefined;
    }
    return {
      token: Buffer.from(token.der).toString("base64"),
      tsaUrl: redactUrl(url),
      stampedAt: token.tstInfo.genTime.toISOString(),
    };
  }

  private fail(url: string, reason: string, err?: unknown): void {
    this.options.onFailure?.(reason);
    this.options.logger?.warn("TSA stamping failed (anchor stays unstamped)", {
      tsaUrl: redactUrl(url),
      reason,
      ...(err !== undefined
        ? { error: err instanceof Error ? err.message : String(err) }
        : {}),
    });
  }
}

/** Builds a stamper; disabled (no-op) when `urls` is empty. */
export function createTsaStamper(options: TsaStamperOptions): TsaStamper {
  return new TsaStamperImpl({
    ...options,
    ...(options.fetchFn !== undefined
      ? { fetchFn: options.fetchFn }
      : { fetchFn: createEgressTsaFetch() }),
  });
}

/** Keeps credentials or query noise out of logs and stored anchors. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}
