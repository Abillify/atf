// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * One-call proof builder for a single flow (WS23-T08, ADR 0077 §7): wires
 * `graph.ts` and `analyze.ts` together and derives the approval-based
 * declassification rules from the deployment's gating declarations, so the
 * CLI (`scripts/cli.ts flows prove-flow`) only loads files and calls this.
 *
 * Declassification sources mirror the runtime gate exactly
 * (`graph/handlers/tool.ts`): a tool call goes to a human when the node's
 * `config.requiresApproval` or the global list (`APPROVAL_REQUIRE_TOOLS`)
 * matches it, or when the compliance policy's `approvalRules` match it
 * (ADR-0009). A tool-authz `approval` field only says WHO approves an
 * already-gated call and the service default applies to every call gated or
 * not — neither gates a tool, so neither releases a data class here (a
 * release the runtime never asks for would be unsound).
 *
 * Fail safe: a policy approval rule that exempts roles, or a policy scoped
 * to tenants/flows, cannot be confirmed to gate without a request context —
 * such rules are NOT counted as releases and the reason is recorded in
 * `assumptions`.
 *
 * Pure: no I/O, no env, no clock beyond the injected `createdAt`.
 */

import { policyFlowId } from "../../graph/versioned-flow-id.js";
import {
  nodeEntryPatterns,
  normalizeNodeApprovalEntries,
} from "../../graph/approver-rule.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { CompliancePolicy } from "../policy-schema.js";
import {
  analyzeIfc,
  type IfcApprovalRule,
  type IfcPiiVaultConfig,
  type IfcProof,
  type IfcToolInfo,
} from "./analyze.js";
import { buildIfcGraph } from "./graph.js";
import type { IfcDeploymentModels } from "./node-facts.js";

export interface ProveFlowInput {
  /** The resolved flow definition (what the runtime would register). */
  flow: FlowDefinition;
  /** `computeFlowDigest(flow)` — the caller holds the definition. */
  flowDigest: string;
  /** Resolved compliance policy (chain already flattened by the caller). */
  policy?: CompliancePolicy;
  /** Tool inventory snapshot; empty = every tool counts as egress (fail safe). */
  tools?: readonly IfcToolInfo[];
  /** Patterns from the global gating list (`APPROVAL_REQUIRE_TOOLS`). */
  globalApprovalPatterns?: readonly string[];
  piiVault?: IfcPiiVaultConfig;
  /** Providers whose data never leaves the deployment. Default `ollama`. */
  localProviders?: ReadonlySet<string>;
  /** Provider → configured region, for residency checks. */
  providerRegions?: Record<string, string>;
  /**
   * The deployment's default and fallback models. Absent = not known: a node
   * without a model of its own is then an unresolved provider (fail safe).
   */
  deploymentModels?: IfcDeploymentModels;
  /** Injectable clock for deterministic tests. */
  createdAt?: string;
}

/**
 * Approval rules that genuinely gate a call, one per declaration. The
 * references name the declaration site so a violated/declassified entry can
 * be traced back to the file or env var that released the class.
 */
export function collectApprovalRules(
  flow: FlowDefinition,
  policy: CompliancePolicy | undefined,
  globalApprovalPatterns: readonly string[],
): { rules: IfcApprovalRule[]; assumptions: string[] } {
  const rules: IfcApprovalRule[] = [];
  const assumptions: string[] = [];
  const seen = new Set<string>();
  const add = (rule: IfcApprovalRule): void => {
    const key = `${rule.toolPattern}\u0000${rule.nodeId ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    rules.push(rule);
  };

  // Node declarations: `config.requiresApproval` (bare pattern or
  // `{ tool, approval }` — both gate identically).
  for (const node of flow.nodes) {
    const entries = normalizeNodeApprovalEntries(
      node.config?.["requiresApproval"],
    );
    if (entries === undefined) continue;
    for (const pattern of nodeEntryPatterns(entries)) {
      add({
        toolPattern: pattern,
        nodeId: node.id,
        ref: `approval-rule:node:${flow.id}/${node.id}:${pattern}`,
      });
    }
  }

  // Global gating list.
  for (const pattern of globalApprovalPatterns) {
    add({ toolPattern: pattern, ref: `approval-rule:global:${pattern}` });
  }

  // Compliance policy `approvalRules` (ADR-0009). Flow-scoped rules only
  // apply when they name this flow; role exemptions and policy scopes cannot
  // be confirmed without a request context, so they do not release anything
  // here (fail safe) — the reason goes to `assumptions`.
  if (policy?.approvalRules !== undefined) {
    const scoped = policy.scopes !== undefined && policy.scopes.length > 0;
    if (scoped) {
      assumptions.push(
        "compliance policy is scoped (scopes): its approvalRules are not counted as releases without a request context (fail safe)",
      );
    }
    if (!scoped) {
      policy.approvalRules.forEach((rule, index) => {
        if (rule.flows !== undefined && rule.flows.length > 0) {
          if (!rule.flows.includes(policyFlowId(flow.id))) return;
        }
        if (rule.exemptRoles !== undefined && rule.exemptRoles.length > 0) {
          assumptions.push(
            `compliance policy approvalRules[${String(index)}] exempts roles ${[...rule.exemptRoles].sort().join(", ")}: not counted as a release (fail safe)`,
          );
          return;
        }
        for (const pattern of rule.toolPatterns) {
          add({
            toolPattern: pattern,
            ref: `approval-rule:policy:${String(index)}:${pattern}`,
          });
        }
      });
    }
  }

  return { rules, assumptions };
}

/**
 * Build the unsigned `atf.ifc-proof/1` for one flow. The extra assumptions
 * from the approval-rule derivation are merged into the analysis output
 * (sorted, de-duplicated) before any digest or signature is taken.
 */
export function proveFlow(input: ProveFlowInput): IfcProof {
  const { rules, assumptions } = collectApprovalRules(
    input.flow,
    input.policy,
    input.globalApprovalPatterns ?? [],
  );
  const proof = analyzeIfc({
    graph: buildIfcGraph(input.flow, input.deploymentModels),
    flowDigest: input.flowDigest,
    ...(input.policy !== undefined ? { policy: input.policy } : {}),
    tools: input.tools ?? [],
    approvalRules: rules,
    ...(input.piiVault !== undefined ? { piiVault: input.piiVault } : {}),
    ...(input.localProviders !== undefined
      ? { localProviders: input.localProviders }
      : {}),
    ...(input.providerRegions !== undefined
      ? { providerRegions: input.providerRegions }
      : {}),
    ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
  });
  if (assumptions.length === 0) return proof;
  return {
    ...proof,
    assumptions: [...new Set([...proof.assumptions, ...assumptions])].sort(),
  };
}
