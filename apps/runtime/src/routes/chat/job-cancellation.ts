// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * In-process cancellation registry for detached job attempts
 * (`src/routes/chat/job-cancellation.ts`).
 *
 * A background job (`background: true` on `/v1/chat/completions` or
 * `/v1/responses`, T14.13) runs detached from the HTTP request that
 * submitted it, so a later `POST /v1/responses/:id/cancel` cannot reach the
 * execution through the request itself. This module bridges exactly that
 * gap: {@link runJobAttempt} registers an {@link AbortController} per
 * running attempt, and a cancel on the same replica aborts it through
 * {@link abortJobAttempt} — the signal flows into `RequestContext.abortSignal`
 * and stops queue waits, provider streams and tool calls the same way a
 * client disconnect does (see `graph-engine/handler-factories.ts`).
 *
 * The registry is per-process by nature. A deployment where the cancel
 * request lands on a replica that does not run the job (Redis job store,
 * round-robin) cannot abort the attempt directly — there the job store is
 * the guarantee: `cancel` marks the record `cancelled` and the lifecycle
 * guards in `job-store.ts` make the remote attempt's late
 * `complete`/`fail`/`setProgress` writes no-ops, so the client-visible
 * outcome is still final.
 *
 * No `any` at module boundaries.
 */

const controllers = new Map<string, AbortController>();

/**
 * Registers the abort controller of a running job attempt. Returns the
 * unregister function; the caller MUST call it when the attempt settles so
 * the map cannot retain finished jobs (or their signal listeners).
 */
export function registerJobAbortController(
  jobId: string,
  controller: AbortController,
): () => void {
  controllers.set(jobId, controller);
  return (): void => {
    // Only remove our own registration — a retried attempt may already have
    // replaced it under the same id.
    if (controllers.get(jobId) === controller) controllers.delete(jobId);
  };
}

/**
 * Aborts the attempt of `jobId` running in THIS process. Returns `true` when
 * a local attempt was signalled, `false` when this replica does not run the
 * job (the store-level cancel still applies cluster-wide).
 */
export function abortJobAttempt(jobId: string): boolean {
  const controller = controllers.get(jobId);
  if (controller === undefined) return false;
  controller.abort(new Error("job_cancelled"));
  return true;
}

/** Test seam: whether a local attempt is currently registered. */
export function hasJobAbortController(jobId: string): boolean {
  return controllers.has(jobId);
}
