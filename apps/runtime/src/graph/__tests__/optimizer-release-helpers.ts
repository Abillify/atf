// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Shared by the optimizer tests: the release step of `autoPromote` runs. */

import type {
  CandidateReleaseRequest,
  FlowOptimizer,
  OptimizationRun,
} from "../flow-optimizer.js";
import type { FlowStore } from "../flow-store.js";
import type { FlowDefinition } from "../../types/flow.js";

/** Accepts every candidate; returns the requests it was asked to release. */
export function acceptCandidates(optimizer: FlowOptimizer): CandidateReleaseRequest[] {
  const requests: CandidateReleaseRequest[] = [];
  optimizer.setCandidateRelease(async (request) => {
    requests.push(request);
    return { ok: true, receiptId: "receipt-1" };
  });
  return requests;
}

/** The staged candidate of a run. Throws when the run published anything. */
export async function stagedCandidate(
  store: FlowStore,
  run: OptimizationRun,
): Promise<FlowDefinition> {
  if (run.promotedVersion !== undefined) throw new Error("the run published a version");
  const staged = (await store.listVersions(run.flowId)).find(
    (v) => v.version === run.candidateVersion,
  );
  if (staged === undefined) throw new Error("the run staged no candidate");
  if ((await store.get(run.flowId))?.version === staged.version) {
    throw new Error("the candidate is the published version");
  }
  return staged.definition;
}
