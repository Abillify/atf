// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Makes canary candidates runnable (`src/graph/canary-candidates.ts`)
 *
 * A candidate the optimizer proposes is a stored but unpublished version, and
 * `canary.yaml` names it as `<flow>@<version>`. This cache resolves those ids
 * from the flow store, so the versioned registry can execute them. Versions
 * are immutable; the cache only changes when the canary policy does.
 *
 * A candidate that cannot be resolved stays out of the cache, and the canary
 * manager then serves the stable flow.
 *
 * No `any` at module boundaries.
 */

import type { Logger } from "../observability/logger.js";
import type { FlowDefinition } from "../types/flow.js";
import { loadCanaryPolicy } from "./canary.js";
import { parseVersionedFlowId } from "./versioned-flow-id.js";

export interface CanaryCandidates {
  /** The definition behind a versioned candidate id, or undefined. */
  get(id: string): FlowDefinition | undefined;
  /** Re-reads the canary policy and resolves the versions it names. */
  refresh(): Promise<void>;
}

export function createCanaryCandidates(
  flowsDir: string,
  resolveVersion: (flow: string, version: number) => Promise<FlowDefinition | undefined>,
  logger?: Logger,
  stateDir?: string,
): CanaryCandidates {
  let candidates = new Map<string, FlowDefinition>();
  let generation = 0;

  return {
    get: (id) => candidates.get(id),
    async refresh() {
      const current = ++generation;
      const next = new Map<string, FlowDefinition>();
      for (const { flow, candidate } of loadCanaryPolicy(
        flowsDir,
        logger,
        stateDir,
      ).deployments) {
        const parsed = parseVersionedFlowId(candidate);
        // Any other candidate is a flow of its own and resolves by itself.
        if (parsed === undefined) continue;
        try {
          const def = await resolveVersion(parsed.flow, parsed.version);
          if (def !== undefined) {
            next.set(candidate, { ...def, id: candidate });
            continue;
          }
          logger?.warn("Canary candidate does not exist in the flow store", { flow, candidate });
        } catch (err) {
          // The store is unreachable: keep what was resolved before.
          const known = candidates.get(candidate);
          if (known !== undefined) next.set(candidate, known);
          logger?.warn("Canary candidate could not be loaded", {
            flow,
            candidate,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // A refresh that started later has the newer policy.
      if (current === generation) candidates = next;
    },
  };
}
