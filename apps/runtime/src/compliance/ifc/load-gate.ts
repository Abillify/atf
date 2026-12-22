// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Load-time IFC enforcement gate (WS23-T12, ADR 0077 §8).
 *
 * The pre-deploy proof (`flows prove-flow`, WS23-T08) shows violations on the
 * developer machine; this module makes the same analysis guard the RUNNING
 * deployment: when the compliance policy sets `informationFlow.enforcement`,
 * every flow file is analysed as it loads. `warn` logs violating flows,
 * `enforce` refuses to register them (fail closed, surfaced through the
 * flow-load failure ledger like any other load error).
 *
 * The gate reuses `proveFlow` unchanged, so the load-time verdict and the
 * pre-deploy proof cannot drift apart. It also checks the proof's runtime
 * preconditions against the live deployment:
 *   - "approval gate is active": verified here against the real gate state —
 *     a proof that releases classes through approval rules is only sound while
 *     the gate actually pauses those calls;
 *   - "live tool inventory matches toolInventoryDigest": holds by construction,
 *     the gate analyses against the inventory loaded at startup
 *     (`bootstrap/mcp.ts`) and re-runs on every policy reload;
 *   - "per-node tool allowlist is enforced": a runtime invariant (the LLM
 *     handler only offers the tools a node declares), not a deployment input.
 *
 * Fail-open on availability, fail-closed on security: while the tool
 * inventory has not been loaded yet (the parser starts before MCP connects),
 * analysis is SKIPPED — treating an unknown inventory as empty would block
 * every tool-using flow at first start even though the inventory arrives
 * seconds later; the deferred initial pass in `index.ts` runs the gate as
 * soon as the inventory exists. An EMPTY inventory (no MCP servers at all) is
 * a real inventory and stays fail-safe: every tool counts as egress.
 *
 * Pure: no I/O, no env, no clock. The caller supplies policy, inventory and
 * gate state; the loader decides what to do with the verdict.
 */

import { computeFlowDigest } from "../../graph/flow-revision.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { CompliancePolicy } from "../policy-schema.js";
import type { IfcPiiVaultConfig, IfcProof, IfcToolInfo } from "./analyze.js";
import type { IfcDeploymentModels } from "./node-facts.js";
import { proveFlow } from "./prove-flow.js";
import { ifcProofContentDigest } from "./sign.js";
import type { InformationFlowAssertion } from "@atf/transaction-contract";

export type IfcEnforcementMode = "off" | "warn" | "enforce";

/**
 * Prefix of every flow-load-failure ledger reason this gate writes
 * (`validate.ts` ledger). Readers (posture check, startup summary) count
 * IFC refusals by this prefix instead of repeating the literal.
 */
export const IFC_LOAD_FAILURE_PREFIX = "IFC (ADR 0077)";

/** Live deployment facts the gate checks proofs against. */
export interface IfcLoadGateContext {
  /** Resolved compliance policy; absent = no policy → enforcement off. */
  policy?: CompliancePolicy;
  /**
   * Live tool inventory (`bootstrap/mcp.ts`). `undefined` = not loaded yet →
   * analysis is skipped (see module doc); an empty array = empty inventory
   * (fail safe: every tool is egress).
   */
  tools?: readonly IfcToolInfo[];
  /**
   * True when the deployment's approval gate actually gates calls —
   * `approvalGate !== undefined` in the bootstrap, i.e.
   * `APPROVAL_GATE_ENABLED` or a non-empty `APPROVAL_REQUIRE_TOOLS`.
   */
  approvalGateActive?: boolean;
  /** Patterns from `APPROVAL_REQUIRE_TOOLS` (same source as the gate). */
  globalApprovalPatterns?: readonly string[];
  piiVault?: IfcPiiVaultConfig;
  /** Providers whose data never leaves the deployment. Default `ollama`. */
  localProviders?: ReadonlySet<string>;
  /** Provider → configured region, for residency checks. */
  providerRegions?: Record<string, string>;
  /** `DEFAULT_LLM`, `FALLBACK_LLM` and `FALLBACK_CHAIN` of the deployment. */
  deploymentModels?: IfcDeploymentModels;
}

/** A violated sink, reduced to what a log line or load error needs. */
export interface IfcLoadViolation {
  nodeId: string;
  kind: string;
  ref: string;
  reachingClasses: readonly string[];
  witness?: readonly string[];
}

export interface IfcLoadGateResult {
  mode: IfcEnforcementMode;
  /** True when the flow must NOT be registered (mode `enforce` + findings). */
  blocked: boolean;
  /**
   * True when the inventory was absent and analysis was skipped — the caller
   * must re-run the gate once the inventory exists (deferred initial pass).
   */
  skipped: boolean;
  /** Sink violations; empty when the proof holds. */
  violations: IfcLoadViolation[];
  /** Runtime preconditions the live deployment does not meet. */
  preconditionFailures: string[];
  /** One-line summary for the load-failure ledger / warn log. */
  reason?: string;
  /** The full unsigned proof — kept for callers that want to log or store it. */
  proof?: IfcProof;
}

export interface IfcLoadGate {
  mode: IfcEnforcementMode;
  check(flow: FlowDefinition): IfcLoadGateResult;
}

/** The enforcement mode a policy selects (`off` when absent). */
export function ifcEnforcementMode(
  policy: CompliancePolicy | undefined,
): IfcEnforcementMode {
  return policy?.informationFlow?.enforcement ?? "off";
}

/**
 * Run the proof for one flow against the live deployment facts — the exact
 * `proveFlow` mapping the load gate uses, exposed for the admin proof route
 * (`GET /admin/flows/:id/ifc-proof`, WS23-T14) so the served proof and the
 * load-time verdict are computed identically and cannot drift. Mode
 * independent: the proof is useful under `off` too (pre-deploy check).
 * Requires a loaded inventory (`context.tools`).
 */
export function proveFlowFromContext(
  context: IfcLoadGateContext,
  flow: FlowDefinition,
): IfcProof {
  return proveFlow({
    flow,
    flowDigest: computeFlowDigest(flow),
    ...(context.policy !== undefined ? { policy: context.policy } : {}),
    tools: context.tools ?? [],
    globalApprovalPatterns: context.globalApprovalPatterns ?? [],
    ...(context.piiVault !== undefined ? { piiVault: context.piiVault } : {}),
    ...(context.localProviders !== undefined
      ? { localProviders: context.localProviders }
      : {}),
    ...(context.providerRegions !== undefined
      ? { providerRegions: context.providerRegions }
      : {}),
    ...(context.deploymentModels !== undefined
      ? { deploymentModels: context.deploymentModels }
      : {}),
  });
}

/**
 * Runtime preconditions of a proof the live deployment does not meet.
 *
 * The analyzer emits the approval-gate precondition only when the proof
 * actually relies on approval-based declassification. That release is sound
 * only while the gate pauses the calls — check it for real. The
 * inventory-digest and PII-vault preconditions hold by construction (the
 * analysis uses the live inventory and the live vault config); the
 * tool-allowlist precondition is a runtime invariant.
 */
function unmetPreconditions(
  proof: IfcProof,
  context: IfcLoadGateContext,
): string[] {
  const reliesOnApproval = proof.runtimePreconditions.some((p) =>
    p.startsWith("the approval gate is active"),
  );
  return reliesOnApproval && context.approvalGateActive !== true
    ? [
        "runtime precondition not met: the proof relies on approval-based " +
          "declassification but the approval gate is inactive " +
          "(APPROVAL_GATE_ENABLED / APPROVAL_REQUIRE_TOOLS not set)",
      ]
    : [];
}

/**
 * The verdict on one flow as an action proof states it (ADR 0082). A proof
 * whose preconditions the deployment does not meet does not hold here. Without
 * a loaded inventory there is no analysis, hence no statement.
 */
export function assertInformationFlow(
  context: IfcLoadGateContext,
  flow: FlowDefinition,
): InformationFlowAssertion | undefined {
  if (context.tools === undefined) return undefined;
  const proof = proveFlowFromContext(context, flow);
  return {
    flowId: proof.flowId,
    flowDigest: proof.flowDigest,
    proofDigest: ifcProofContentDigest(proof),
    policyDigest: proof.policyDigest,
    toolInventoryDigest: proof.toolInventoryDigest,
    verdict:
      proof.verdict === "holds" && unmetPreconditions(proof, context).length === 0
        ? "holds"
        : "violated",
  };
}

/**
 * Build a gate from the live deployment facts. The mode is read from the
 * policy on every `check`, so a policy hot-reload takes effect without
 * rebuilding the gate — the caller only needs fresh context values.
 */
export function createIfcLoadGate(
  context: IfcLoadGateContext,
): IfcLoadGate {
  return {
    mode: ifcEnforcementMode(context.policy),
    check(flow: FlowDefinition): IfcLoadGateResult {
      const mode = ifcEnforcementMode(context.policy);
      if (mode === "off") {
        return { mode, blocked: false, skipped: false, violations: [], preconditionFailures: [] };
      }
      if (context.tools === undefined) {
        return {
          mode,
          blocked: false,
          skipped: true,
          violations: [],
          preconditionFailures: [],
          reason:
            "IFC load gate skipped: tool inventory not loaded yet " +
            "(analysis runs once the MCP inventory is available)",
        };
      }
      const proof = proveFlowFromContext(context, flow);

      const violations: IfcLoadViolation[] = proof.sinks
        .filter((s) => s.status === "violated")
        .map((s) => ({
          nodeId: s.nodeId,
          kind: s.sink.kind,
          ref: s.sink.ref,
          reachingClasses: s.reachingClasses,
          ...(s.witness !== undefined ? { witness: s.witness } : {}),
        }));

      const preconditionFailures = unmetPreconditions(proof, context);

      if (violations.length === 0 && preconditionFailures.length === 0) {
        return { mode, blocked: false, skipped: false, violations: [], preconditionFailures, proof };
      }
      const parts: string[] = [];
      if (violations.length > 0) {
        const first = violations[0];
        parts.push(
          `${violations.length} information-flow violation(s): ` +
            `${first.nodeId} → ${first.kind}:${first.ref} carries ` +
            `${first.reachingClasses.join("+")}` +
            (violations.length > 1 ? ` (of ${violations.length} sinks)` : ""),
        );
      }
      parts.push(...preconditionFailures);
      const reason = `${IFC_LOAD_FAILURE_PREFIX}: flow '${flow.id}' — ${parts.join("; ")}`;
      return {
        mode,
        blocked: mode === "enforce",
        skipped: false,
        violations,
        preconditionFailures,
        reason,
        proof,
      };
    },
  };
}
