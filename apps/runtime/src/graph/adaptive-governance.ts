// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Governance of adaptive routing: a learned, non-deterministic model choice is
 * not acceptable in the regulated profiles, where the model that answers must
 * follow from the flow definition alone. The check only fires when a loaded
 * flow actually uses an `adaptive` pool, so deployments without the strategy
 * are unaffected.
 */

import type { FlowDefinition, LlmConfig } from "../types/flow.js";
import { poolUsesAdaptive } from "./model-pool.js";

const REGULATED_PROFILES: ReadonlySet<string> = new Set([
  "regulated",
  "regulated-multitenant",
]);

/**
 * Every LLM config of a flow that could carry a pool. Not
 * `collectFlowLlmConfigs`: that one keys by provider/model, so a pool host
 * sharing its model with one of its members is replaced by the plain leaf.
 */
function flowLlmConfigs(flow: FlowDefinition): LlmConfig[] {
  const out: LlmConfig[] = [];
  const add = (llm: LlmConfig | undefined): void => {
    if (llm !== undefined) out.push(llm);
  };
  for (const node of flow.nodes) {
    add(node.llm);
    for (const override of node.overrides ?? []) add(override.llm);
    const config = node.config as
      | {
          mediaTools?: Array<{ llm?: LlmConfig }>;
          imageInspection?: { llm?: LlmConfig };
        }
      | undefined;
    for (const mediaTool of config?.mediaTools ?? []) add(mediaTool.llm);
    add(config?.imageInspection?.llm);
  }
  return out;
}

/** Ids of the flows with an `adaptive` pool at any nesting level. */
export function flowsUsingAdaptiveRouting(
  flows: readonly FlowDefinition[],
): string[] {
  return flows
    .filter((flow) => flowLlmConfigs(flow).some(poolUsesAdaptive))
    .map((flow) => flow.id);
}

/**
 * The startup error when `profile` is a regulated preset and a loaded flow uses
 * adaptive routing; `undefined` when startup may continue.
 */
export function adaptiveRoutingRefusal(
  profile: string | undefined,
  flows: readonly FlowDefinition[],
): string | undefined {
  if (profile === undefined || !REGULATED_PROFILES.has(profile)) return undefined;
  const offending = flowsUsingAdaptiveRouting(flows);
  if (offending.length === 0) return undefined;
  return (
    `Profile "${profile}" does not allow adaptive model routing, but flow(s) ` +
    `${offending.map((id) => `"${id}"`).join(", ")} use a model pool with strategy ` +
    `"adaptive". Use "fallback", "complexity" or another deterministic strategy, ` +
    `or run the flow under a non-regulated profile.`
  );
}
