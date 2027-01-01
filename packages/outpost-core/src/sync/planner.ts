// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Change Planner (requirements 7.3, 7.4, 7.5, 8.2, 8.5, 8.11).
 *
 * Pure two-stage decision: `planItem` compares the change marker against the
 * Sync_State (skip without download when unchanged and synced); `planAfterHash`
 * compares the freshly computed SHA-256 (update-marker only when the content
 * is identical) and picks the upload path — `direct` (`POST /v1/ingest`) at or
 * below `resumableThresholdBytes`, `resumable` (`/v2/uploads` + `POST /v2/jobs`)
 * above it. Anything larger than `maxUploadBytes` is rejected before any
 * transfer. A previous `failed` state never skips: the item is re-processed in
 * the next run (8.11).
 */

import type { ItemState } from "../state/schema.js";
import type { SourceItem } from "../sources/types.js";

/** First-stage decision: is a download/hash needed at all? */
export type PreAction =
  /** Marker matches a `synced` state — no download, no upload (7.3). */
  | { kind: "skip" }
  /** New, changed, or previously failed — compute the SHA-256 (7.4, 8.11). */
  | { kind: "hash" };

/**
 * Did the adapter-supplied title, tags, metadata, version or link change since
 * the last completed upload? An unknown stored digest is no change.
 */
export function attributesChanged(
  prev: ItemState | undefined,
  attributesDigest: string | undefined,
): boolean {
  return prev?.attributesDigest !== undefined && prev.attributesDigest !== attributesDigest;
}

/**
 * Skip exactly when a `synced` state exists whose marker equals the current
 * marker; every other case (including `failed`) hashes (7.3, 8.11). When the
 * effective ACL digest is supplied, a marker match whose stored digest
 * differs still hashes — an ACL change re-uploads even unchanged content. A
 * state without a stored digest (written before ACL tracking existed) counts
 * as "unknown" and never forces a re-upload by itself; the digest lands with
 * the next real change. The digest of the adapter's attributes works the same.
 */
export function planItem(
  item: SourceItem,
  prev: ItemState | undefined,
  aclDigest?: string,
  attributesDigest?: string,
): PreAction {
  if (prev !== undefined && prev.status === "synced" && prev.marker === item.marker) {
    const aclChanged =
      prev.aclDigest !== undefined && prev.aclDigest !== aclDigest;
    if (!aclChanged && !attributesChanged(prev, attributesDigest)) return { kind: "skip" };
  }
  return { kind: "hash" };
}

/** Size limits consulted after hashing (from config and `whoami`). */
export interface UploadLimits {
  /** Above this size the resumable path is used (8.5). */
  resumableThresholdBytes: number;
  /** Above this size the item is rejected without transfer. */
  maxUploadBytes: number;
}

/** Second-stage decision after the SHA-256 is known. */
export type PostHashAction =
  /** Content unchanged (same sha256) — only the marker moves (7.5). */
  | { kind: "update-marker" }
  /** New content; `isNewVersion` when the reference is already known (8.2). */
  | { kind: "upload"; mode: "direct" | "resumable"; isNewVersion: boolean }
  /** Larger than `maxUploadBytes` — fail without transferring. */
  | { kind: "reject-too-large" };

/**
 * Decide what to do once the content hash is known: identical content under a
 * `synced` state only refreshes the marker (7.5); oversized items are rejected;
 * otherwise upload — resumable above the threshold (8.5), and as a new version
 * whenever a state entry for the item already exists (8.2). When the effective
 * ACL digest is supplied and differs from a stored one, identical content
 * still uploads so the new access list reaches Extract; a state without a
 * stored digest counts as "unknown" and does not force an upload. The digest
 * of the adapter's attributes works the same.
 */
export function planAfterHash(
  item: SourceItem,
  prev: ItemState | undefined,
  sha256: string,
  limits: UploadLimits,
  aclDigest?: string,
  attributesDigest?: string,
): PostHashAction {
  if (prev !== undefined && prev.status === "synced" && prev.sha256 === sha256) {
    const aclChanged =
      prev.aclDigest !== undefined && prev.aclDigest !== aclDigest;
    if (!aclChanged && !attributesChanged(prev, attributesDigest)) return { kind: "update-marker" };
  }
  if (item.size > limits.maxUploadBytes) {
    return { kind: "reject-too-large" };
  }
  return {
    kind: "upload",
    mode: item.size > limits.resumableThresholdBytes ? "resumable" : "direct",
    isNewVersion: prev !== undefined,
  };
}
