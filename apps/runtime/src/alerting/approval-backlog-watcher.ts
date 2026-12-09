// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Watches the approval queue and reports a backlog: too many pending
 * approvals, or one that has waited too long. Runs only while a central alert
 * dispatcher has sinks; the dispatcher's cooldown keeps it from repeating.
 */

import { alertingActive, emitAlert } from "./alert-dispatcher.js";

export const APPROVAL_BACKLOG_MAX_PENDING = 20;
export const APPROVAL_BACKLOG_MAX_AGE_MS = 30 * 60 * 1000;
const CHECK_INTERVAL_MS = 60_000;

export interface PendingLike {
  requestedAt: string;
}

export interface ApprovalBacklogOptions {
  listPending: () => PendingLike[] | Promise<PendingLike[]>;
  maxPending?: number;
  maxAgeMs?: number;
  intervalMs?: number;
  clock?: () => number;
}

/** One check; returns whether a backlog was reported. Never throws. */
export async function checkApprovalBacklog(options: ApprovalBacklogOptions): Promise<boolean> {
  if (!alertingActive()) return false;
  const maxPending = options.maxPending ?? APPROVAL_BACKLOG_MAX_PENDING;
  const maxAgeMs = options.maxAgeMs ?? APPROVAL_BACKLOG_MAX_AGE_MS;
  const now = (options.clock ?? Date.now)();
  let pending: PendingLike[];
  try {
    pending = await options.listPending();
  } catch {
    return false;
  }
  if (pending.length === 0) return false;
  const oldestMs = Math.max(
    0,
    ...pending.map((p) => {
      const at = Date.parse(p.requestedAt);
      return Number.isNaN(at) ? 0 : now - at;
    }),
  );
  if (pending.length < maxPending && oldestMs < maxAgeMs) return false;
  emitAlert({
    type: "approval_backlog",
    severity: "warning",
    key: "approvals",
    summary: `${pending.length} approvals are waiting; the oldest for ${Math.round(oldestMs / 60_000)} min.`,
    fields: { pending: pending.length, oldest_wait_minutes: Math.round(oldestMs / 60_000) },
  });
  return true;
}

/** Starts the periodic check; the returned function stops it. */
export function startApprovalBacklogWatcher(options: ApprovalBacklogOptions): () => void {
  const timer = setInterval(() => void checkApprovalBacklog(options), options.intervalMs ?? CHECK_INTERVAL_MS);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
