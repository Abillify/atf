// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Execution priority scope: carries the flow execution's queue priority down
 * to the provider fetch layer.
 *
 * `executeFlow` already computes one priority per execution (the flow's
 * `priority` field, raised by any node `priority` — the same value the
 * execution semaphore orders by, higher runs first). The overload queue of
 * `src/graph/endpoint-load.ts` (provider field `overloadQueue`) orders its
 * waiters with exactly that value, so interactive requests overtake
 * background work in front of a congested endpoint the same way they do in
 * front of the concurrency limiter.
 *
 * The value travels through an AsyncLocalStorage scope — the same pattern
 * {@link ./session-header.ts} uses for the conversation id — because the
 * fetch layer does not see the request context. Outside an execution (jobs,
 * simulations, direct calls) no scope exists and the default priority (50,
 * the flow default) applies.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** The flow-level default priority (see `Flow.priority`). */
export const DEFAULT_FLOW_PRIORITY = 50;

interface PriorityScope {
  priority: number;
}

const priorityScope = new AsyncLocalStorage<PriorityScope>();

/**
 * Run `fn` (and every provider request it triggers) with `priority` visible
 * to the overload queue.
 */
export function runInLlmPriorityScope<T>(priority: number, fn: () => T): T {
  return priorityScope.run({ priority }, fn);
}

/** The priority of the current execution; the flow default outside one. */
export function currentLlmPriority(): number {
  return priorityScope.getStore()?.priority ?? DEFAULT_FLOW_PRIORITY;
}
