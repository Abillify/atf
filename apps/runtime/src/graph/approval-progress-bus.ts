// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-execution fan-out for partial approval quorums (ADR 0060, WS05-T16).
 *
 * The approval gate has ONE process-wide progress listener, but an SSE
 * stream belongs to exactly one execution — and the vote that moves the
 * quorum arrives through a different request (control plane, `/mine`) than
 * the one holding the stream. This bus is the missing routing table:
 *
 * - the graph engine registers an emitter for its executionId while the
 *   execution runs and unregisters it in its `finally` block;
 * - the bootstrap wires the gate's progress listener to {@link emit} once;
 * - {@link emit} looks up the execution's emitters and notifies them, so
 *   the owning stream can send an `approval_progress` chunk ("1 of 2").
 *
 * Where no stream is open for the execution (batch trigger, another replica
 * admitted the vote, client disconnected), the lookup finds nothing and the
 * progress is dropped — the pending list and inboxes still show the counts,
 * only the live stream is best-effort.
 */

import type { PendingApproval } from "./approval-gate.js";

/** Notifies the owner of one execution about a partial-quorum change. */
export type ApprovalProgressEmitter = (
	pending: PendingApproval,
	summary: { received: number; needed: number },
) => void;

/** Routing table from executionId to the live streams of that execution. */
export interface ApprovalProgressBus {
	/**
	 * Registers `emit` for `executionId`; returns the unregister function
	 * (idempotent). Registrations beyond `maxPerExecution` are refused — one
	 * execution normally has exactly one stream, so a higher count would mean
	 * a leaked registration, not a legitimate second viewer.
	 */
	register(executionId: string, emit: ApprovalProgressEmitter): () => void;
	/**
	 * Routes a progress event to the execution's emitters. Unknown execution
	 * ids (no stream here) are a no-op; a throwing emitter never blocks the
	 * others or the vote that produced the event.
	 */
	emit(
		pending: PendingApproval,
		summary: { received: number; needed: number },
	): void;
}

/** Create an isolated bus; the process-wide default is {@link approvalProgressBus}. */
export function createApprovalProgressBus(
	maxPerExecution = 8,
): ApprovalProgressBus {
	const byExecution = new Map<string, Set<ApprovalProgressEmitter>>();
	return {
		register(executionId, emit) {
			let emitters = byExecution.get(executionId);
			if (emitters === undefined) {
				emitters = new Set();
				byExecution.set(executionId, emitters);
			}
			if (emitters.size >= maxPerExecution) {
				// Leak guard, not a feature limit: refuse instead of growing.
				return () => {};
			}
			emitters.add(emit);
			let done = false;
			return () => {
				if (done) return;
				done = true;
				const current = byExecution.get(executionId);
				if (current === undefined) return;
				current.delete(emit);
				if (current.size === 0) byExecution.delete(executionId);
			};
		},
		emit(pending, summary) {
			const emitters = byExecution.get(pending.executionId);
			if (emitters === undefined) return;
			for (const emit of [...emitters]) {
				try {
					emit(pending, summary);
				} catch {
					/* a dead stream must never fail the vote */
				}
			}
		},
	};
}

/**
 * The process-wide bus: the graph engine registers executions here, and the
 * bootstrap wires the approval gate's progress listener to it.
 */
export const approvalProgressBus: ApprovalProgressBus =
	createApprovalProgressBus();
