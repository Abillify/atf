// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Policy proofs for reviewers (T9.2, ADR 0051): do stated invariants hold over
 * the tools, flows and policies of a deployment?
 *
 * The Cedar WASM build has no SMT analysis, so this is a bounded checker: it
 * enumerates a finite universe, tools (inventory plus every tool a flow
 * references) x flows x nodes x roles, and evaluates the existing policy
 * machinery on each point. A counterexample is a concrete tool, flow, node and
 * role for which an invariant fails. "Holds" means: no point of the universe
 * below fails, under the assumptions the report lists. It is not a statement
 * about anything outside that universe.
 *
 * Tool-authorization decisions that depend on argument values, tenant, user or
 * client are abstracted soundly: such a rule may or may not apply, so both of
 * its outcomes are possible. A tool counts as denied only when every possible
 * outcome is a denial.
 *
 * Pure: no I/O. The CLI loads the files and signs the result.
 */

import { globMatches } from "../util/glob.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { buildRoPAEntry, DEFAULT_LOCAL_PROVIDERS } from "../compliance/data-flow-map.js";
import { policyRequiresToolApproval } from "../compliance/policy-evaluator.js";
import type { CompliancePolicy } from "../compliance/policy-schema.js";
import { nodeApprovalList, toolRequiresApproval } from "../graph/approval-gate.js";
import { toolMatches, type ToolAuthzPolicy } from "../graph/tool-authz.js";
import { canonicalizeForBundleHash } from "../observability/evidence-bundle.js";
import { signEvidenceBytes, type Ed25519EvidenceKey } from "../observability/evidence-key.js";
import { DATA_CLASSES, type FlowDefinition } from "../types/flow.js";

// ---------------------------------------------------------------------------
// Invariants
// ---------------------------------------------------------------------------

const ToolWhereSchema = z
  .object({
    destructiveHint: z.boolean().optional(),
    readOnlyHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
    /** Effective write: the tool does not declare `readOnlyHint: true` (as the taint tracker reads it). */
    mayWrite: z.boolean().optional(),
    /** Glob over the tool id `server/tool` (`*` matches any run of characters). */
    tool: z.string().min(1).optional(),
    server: z.string().min(1).optional(),
  })
  .strict();

const FlowWhereSchema = z
  .object({
    /** The flow declares at least one of these data classes. */
    dataClasses: z.array(z.enum(DATA_CLASSES)).min(1).optional(),
    /** Glob over the flow id. */
    flow: z.string().min(1).optional(),
  })
  .strict();

const ToolInvariantSchema = z
  .object({
    id: z.string().min(1).optional(),
    forall: z.literal("tool"),
    where: ToolWhereSchema.default({}),
    /**
     * `approval`: every call needs a human approval (or the tool is denied outright).
     * `deny`: no context can call the tool.
     */
    require: z.enum(["approval", "deny"]),
  })
  .strict();

const FlowInvariantSchema = z
  .object({
    id: z.string().min(1).optional(),
    forall: z.literal("flow"),
    where: FlowWhereSchema.default({}),
    /**
     * `model.local`: every model the flow can call runs locally.
     * `residency.compliant`: the compliance policy's data rules permit every provider.
     */
    require: z.enum(["model.local", "residency.compliant"]),
  })
  .strict();

export const InvariantSchema = z.discriminatedUnion("forall", [ToolInvariantSchema, FlowInvariantSchema]);
export type Invariant = z.infer<typeof InvariantSchema>;

/** The invariants file: a list, or an object that may also name the local providers. */
const InvariantFileSchema = z.union([
  z.array(InvariantSchema).min(1),
  z.object({ localProviders: z.array(z.string().min(1)).optional(), invariants: z.array(InvariantSchema).min(1) }).strict(),
]);

export function parseInvariantFile(raw: unknown): { invariants: Invariant[]; localProviders?: string[] } {
  const parsed = InvariantFileSchema.parse(raw);
  if (Array.isArray(parsed)) return { invariants: parsed };
  return { invariants: parsed.invariants, ...(parsed.localProviders !== undefined ? { localProviders: parsed.localProviders } : {}) };
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

export interface ToolAnnotationsInfo {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolInfo {
  /** `server/tool`. */
  id: string;
  annotations?: ToolAnnotationsInfo;
}

export interface ProofInputs {
  flows: readonly FlowDefinition[];
  toolAuthz?: ToolAuthzPolicy;
  compliance?: CompliancePolicy;
  /** Tool inventory, typically the `tools/list` results of the configured MCP servers. */
  tools: readonly ToolInfo[];
  /** Providers whose data never leaves the deployment. Default `ollama`. */
  localProviders?: ReadonlySet<string>;
  /** `APPROVAL_REQUIRE_TOOLS` of the runtime. */
  approvalRequireTools?: readonly string[];
}

const AnnotationSchema = z
  .object({
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .passthrough();
const FlatEntrySchema = z.object({ id: z.string().min(1), annotations: AnnotationSchema.optional() }).passthrough();
const ServerEntrySchema = z.object({ name: z.string().min(1), annotations: AnnotationSchema.optional() }).passthrough();
const InventorySchema = z.union([
  z.array(FlatEntrySchema),
  z.object({ tools: z.array(FlatEntrySchema) }),
  z.object({ servers: z.record(z.string(), z.array(ServerEntrySchema)) }),
]);

function annotationsOf(a: z.infer<typeof AnnotationSchema> | undefined): { annotations: ToolAnnotationsInfo } | Record<string, never> {
  if (a === undefined) return {};
  const out: ToolAnnotationsInfo = {};
  for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
    const v = a[k];
    if (typeof v === "boolean") out[k] = v;
  }
  return { annotations: out };
}

/**
 * Read a tool inventory: a flat list of `{ id, annotations }` (bare or under
 * `tools`), or `{ servers: { <server>: [ { name, annotations } ] } }` as the
 * `tools/list` results of the servers look.
 */
export function parseToolInventory(raw: unknown): ToolInfo[] {
  const parsed = InventorySchema.parse(raw);
  if (Array.isArray(parsed)) return parsed.map((t) => ({ id: t.id, ...annotationsOf(t.annotations) }));
  if ("servers" in parsed) {
    return Object.entries(parsed.servers).flatMap(([server, tools]) =>
      tools.map((t) => ({ id: `${server}/${t.name}`, ...annotationsOf(t.annotations) })),
    );
  }
  return parsed.tools.map((t) => ({ id: t.id, ...annotationsOf(t.annotations) }));
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export const POLICY_PROOF_TYPE = "atf.policy-proof";
export const POLICY_PROOF_VERSION = 1 as const;
export const POLICY_PROOF_ALG = "EdDSA";
export const MAX_COUNTEREXAMPLES = 50;

export interface InvariantResult {
  id: string;
  forall: "tool" | "flow";
  where: Record<string, unknown>;
  require: string;
  /** Points of the universe the invariant was evaluated on. */
  checked: number;
  status: "holds" | "violated";
  counterexamples: Array<Record<string, unknown>>;
  /** True when more counterexamples exist than are listed. */
  truncated: boolean;
}

export interface PolicyProofReport {
  type: typeof POLICY_PROOF_TYPE;
  version: typeof POLICY_PROOF_VERSION;
  engine: "bounded-enumeration";
  createdAt: string;
  inputs: {
    invariantsDigest: string;
    flowsDigest: string;
    toolAuthzDigest: string | null;
    complianceDigest: string | null;
    toolsDigest: string;
    localProviders: string[];
    approvalRequireTools: string[];
  };
  universe: { tools: number; flows: number; nodeToolPairs: number; roles: Array<string | null> };
  assumptions: string[];
  results: InvariantResult[];
  /** Flow files that could not be analysed; any makes the verdict `incomplete`. */
  skipped: Array<{ file: string; reason: string }>;
  verdict: "holds" | "violated" | "incomplete";
}

export interface SignedPolicyProof extends PolicyProofReport {
  signature: { alg: typeof POLICY_PROOF_ALG; kid: string; value: string };
}

export const PolicyProofSchema = z
  .object({
    type: z.literal(POLICY_PROOF_TYPE),
    version: z.literal(POLICY_PROOF_VERSION),
    engine: z.literal("bounded-enumeration"),
    createdAt: z.string().min(1),
    inputs: z
      .object({
        invariantsDigest: z.string().min(1),
        flowsDigest: z.string().min(1),
        toolAuthzDigest: z.string().min(1).nullable(),
        complianceDigest: z.string().min(1).nullable(),
        toolsDigest: z.string().min(1),
        localProviders: z.array(z.string()),
        approvalRequireTools: z.array(z.string()),
      })
      .strict(),
    universe: z
      .object({
        tools: z.number().int().nonnegative(),
        flows: z.number().int().nonnegative(),
        nodeToolPairs: z.number().int().nonnegative(),
        roles: z.array(z.string().nullable()),
      })
      .strict(),
    assumptions: z.array(z.string()),
    results: z.array(
      z
        .object({
          id: z.string().min(1),
          forall: z.enum(["tool", "flow"]),
          where: z.record(z.string(), z.unknown()),
          require: z.string().min(1),
          checked: z.number().int().nonnegative(),
          status: z.enum(["holds", "violated"]),
          counterexamples: z.array(z.record(z.string(), z.unknown())),
          truncated: z.boolean(),
        })
        .strict(),
    ),
    skipped: z.array(z.object({ file: z.string(), reason: z.string() }).strict()),
    verdict: z.enum(["holds", "violated", "incomplete"]),
    signature: z.object({ alg: z.literal(POLICY_PROOF_ALG), kid: z.string().min(1), value: z.string().min(1) }).strict(),
  })
  .strict();

/** Canonical bytes covered by the signature: the report without its `signature`. */
export function policyProofSigningBytes(report: PolicyProofReport | SignedPolicyProof): string {
  const { signature: _signature, ...unsigned } = report as SignedPolicyProof;
  return canonicalizeForBundleHash(unsigned);
}

export function signPolicyProof(report: PolicyProofReport, key: Ed25519EvidenceKey): SignedPolicyProof {
  return { ...report, signature: { alg: POLICY_PROOF_ALG, kid: key.kid, value: signEvidenceBytes(key, policyProofSigningBytes(report)) } };
}

export function digestOf(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalizeForBundleHash(value)).digest("hex")}`;
}

// ---------------------------------------------------------------------------
// Tool authorization, abstracted
// ---------------------------------------------------------------------------

export interface PossibleOutcomes {
  /** Outcomes some context could produce. */
  outcomes: ReadonlySet<"allow" | "deny">;
  /** Rule ids (or `default`) that can produce an allow. */
  allowedBy: string[];
}

/**
 * The outcomes the tool-authorization policy can produce for a tool and role.
 * A rule restricted by tenant, user, client or argument constraints may or may
 * not apply; one restricted only by tool and role applies for certain and ends
 * the scan, as first-match-wins does.
 */
export function possibleToolAuthzOutcomes(policy: ToolAuthzPolicy | undefined, toolId: string, role: string | null): PossibleOutcomes {
  if (policy === undefined || policy.rules.length === 0) {
    // No policy file or no rules: nothing is denied (the native engine's no-op).
    return { outcomes: new Set<"allow" | "deny">(["allow"]), allowedBy: ["no-policy"] };
  }
  const outcomes = new Set<"allow" | "deny">();
  const allowedBy: string[] = [];
  for (const rule of policy.rules) {
    if (!toolMatches(rule.tool, toolId)) continue;
    if (rule.match?.role !== undefined && rule.match.role !== role) continue;
    outcomes.add(rule.action);
    if (rule.action === "allow") allowedBy.push(rule.id);
    const conditional =
      rule.match?.tenantId !== undefined ||
      rule.match?.userId !== undefined ||
      rule.match?.clientId !== undefined ||
      Object.keys(rule.constraints ?? {}).length > 0;
    if (!conditional) return { outcomes, allowedBy };
  }
  outcomes.add(policy.defaultAction);
  if (policy.defaultAction === "allow") allowedBy.push("default");
  return { outcomes, allowedBy };
}

function unconditionallyDenied(o: PossibleOutcomes): boolean {
  return o.outcomes.size === 1 && o.outcomes.has("deny");
}

// ---------------------------------------------------------------------------
// Matching helpers
// ---------------------------------------------------------------------------

function toolMatchesWhere(tool: ToolInfo, where: z.infer<typeof ToolWhereSchema>): boolean {
  const a = tool.annotations;
  for (const key of ["destructiveHint", "readOnlyHint", "idempotentHint", "openWorldHint"] as const) {
    const want = where[key];
    if (want !== undefined && a?.[key] !== want) return false;
  }
  if (where.mayWrite !== undefined && (a?.readOnlyHint !== true) !== where.mayWrite) return false;
  if (where.tool !== undefined && !globMatches(where.tool, tool.id)) return false;
  if (where.server !== undefined && tool.id.split("/")[0] !== where.server) return false;
  return true;
}

interface ToolUse {
  flowId: string | null;
  nodeId: string | null;
  nodeConfig: Record<string, unknown> | undefined;
}

function toolUses(flows: readonly FlowDefinition[]): Map<string, ToolUse[]> {
  const uses = new Map<string, ToolUse[]>();
  const add = (ref: string, use: ToolUse): void => {
    const list = uses.get(ref) ?? [];
    list.push(use);
    uses.set(ref, list);
  };
  for (const flow of flows) {
    for (const node of flow.nodes) {
      const config = node.config as Record<string, unknown> | undefined;
      for (const ref of node.tools ?? []) add(ref, { flowId: flow.id, nodeId: node.id, nodeConfig: config });
      for (const o of node.overrides ?? []) for (const ref of o.tools ?? []) add(ref, { flowId: flow.id, nodeId: node.id, nodeConfig: config });
    }
  }
  return uses;
}

// ---------------------------------------------------------------------------
// The checker
// ---------------------------------------------------------------------------

const ASSUMPTIONS: string[] = [
  "Tools are the inventory plus every tool a flow node references; a tool in neither is not checked.",
  "Roles are those named in tool-authorization rules and in approvalRules exemptions, plus a caller without a role.",
  "A tool-authorization rule limited by tenant, user, client or argument values is treated as possibly applying, so both its outcomes count.",
  "Approval is counted as given where a node list, APPROVAL_REQUIRE_TOOLS or an approvalRules entry matches; that the approval gate is configured in the runtime is not checked.",
  "Policies are enforced for tools called by tool nodes, by the model in llm nodes and by tool programs, with AUTHZ_ENABLED on. Calls the platform makes on its own (retrieval nodes, configured tool context, figure reads) and tools an agent harness runs itself are not covered.",
  "A compliance policy with scopes is evaluated without a tenant, as the runtime evaluates a request whose tenant is unknown.",
  "Local providers are the listed set; whether a provider's endpoint really is local is not checked.",
];

function rolesOf(input: ProofInputs): Array<string | null> {
  const roles = new Set<string>();
  for (const r of input.toolAuthz?.rules ?? []) if (r.match?.role !== undefined) roles.add(r.match.role);
  for (const r of input.compliance?.approvalRules ?? []) for (const x of r.exemptRoles ?? []) roles.add(x);
  return [null, ...[...roles].sort()];
}

/** Add a counterexample unless the list is full; returns true when it was full. */
function addCounterexample(list: Array<Record<string, unknown>>, ce: Record<string, unknown>): boolean {
  if (list.length >= MAX_COUNTEREXAMPLES) return true;
  list.push(ce);
  return false;
}

export function proveInvariants(
  given: ProofInputs,
  invariants: readonly Invariant[],
  meta: {
    createdAt: string;
    skipped?: ReadonlyArray<{ file: string; reason: string }>;
    digests: { invariants: unknown; flows: unknown; tools: unknown };
  },
): PolicyProofReport {
  // A policy in observe mode refuses nothing, so it proves nothing.
  const { toolAuthz: stated, ...rest } = given;
  const input: ProofInputs =
    stated === undefined || stated.mode === "observe" ? rest : given;
  const roles = rolesOf(input);
  const local = input.localProviders ?? DEFAULT_LOCAL_PROVIDERS;
  const uses = toolUses(input.flows);

  const byId = new Map<string, ToolInfo>();
  for (const t of input.tools) byId.set(t.id, t);
  for (const ref of uses.keys()) if (!byId.has(ref)) byId.set(ref, { id: ref });
  const tools = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const flowsById = new Map(input.flows.map((f) => [f.id, f]));

  const results: InvariantResult[] = invariants.map((inv, index) => {
    const id = inv.id ?? `invariant-${index + 1}`;
    const counterexamples: Array<Record<string, unknown>> = [];
    let truncated = false;
    let checked = 0;

    if (inv.forall === "tool") {
      for (const tool of tools.filter((t) => toolMatchesWhere(t, inv.where))) {
        if (inv.require === "deny") {
          for (const role of roles) {
            checked++;
            const o = possibleToolAuthzOutcomes(input.toolAuthz, tool.id, role);
            if (!unconditionallyDenied(o)) {
              truncated = addCounterexample(counterexamples, { tool: tool.id, role, reason: "a call can be allowed", allowedBy: o.allowedBy }) || truncated;
            }
          }
          continue;
        }
        // A tool no flow references is checked once, outside any flow.
        const sites: ToolUse[] = uses.get(tool.id) ?? [{ flowId: null, nodeId: null, nodeConfig: undefined }];
        for (const site of sites) {
          const flow = site.flowId !== null ? flowsById.get(site.flowId) : undefined;
          const flowCtx = flow !== undefined ? { flowId: flow.id } : {};
          for (const role of roles) {
            checked++;
            const nodeList = site.nodeConfig !== undefined ? nodeApprovalList(site.nodeConfig) : undefined;
            const byGate = toolRequiresApproval(tool.id, nodeList, input.approvalRequireTools);
            const byPolicy = policyRequiresToolApproval(input.compliance, tool.id, { ...(role !== null ? { role } : {}), ...flowCtx }).required;
            const denied = unconditionallyDenied(possibleToolAuthzOutcomes(input.toolAuthz, tool.id, role));
            if (byGate || byPolicy || denied) continue;
            const exempt = role !== null && policyRequiresToolApproval(input.compliance, tool.id, flowCtx).required;
            truncated =
              addCounterexample(counterexamples, {
                tool: tool.id,
                flow: site.flowId,
                node: site.nodeId,
                role,
                reason: exempt ? `role "${role}" is exempt from the approval rule` : "no approval rule matches and the call is not denied",
              }) || truncated;
          }
        }
      }
    } else {
      const flows = input.flows.filter(
        (f) =>
          (inv.where.dataClasses === undefined || (f.dataClasses ?? []).some((d) => inv.where.dataClasses?.includes(d))) &&
          (inv.where.flow === undefined || globMatches(inv.where.flow, f.id)),
      );
      for (const flow of flows) {
        checked++;
        const entry = buildRoPAEntry(flow, input.compliance, { localProviders: local });
        if (inv.require === "model.local") {
          const nonLocal = entry.processors.filter((p) => !p.local);
          if (nonLocal.length > 0) {
            truncated =
              addCounterexample(counterexamples, {
                flow: flow.id,
                reason: "a model that is not local can process the flow",
                processors: nonLocal.map((p) => ({ provider: p.provider, models: p.models, nodes: p.nodeIds })),
              }) || truncated;
          }
        } else if (entry.status !== "compliant") {
          truncated = addCounterexample(counterexamples, { flow: flow.id, status: entry.status, warnings: entry.warnings }) || truncated;
        }
      }
    }
    return {
      id,
      forall: inv.forall,
      where: inv.where as Record<string, unknown>,
      require: inv.require,
      checked,
      status: counterexamples.length > 0 ? "violated" : "holds",
      counterexamples,
      truncated,
    };
  });

  const skipped = [...(meta.skipped ?? [])];
  const verdict = skipped.length > 0 ? "incomplete" : results.some((r) => r.status === "violated") ? "violated" : "holds";
  return {
    type: POLICY_PROOF_TYPE,
    version: POLICY_PROOF_VERSION,
    engine: "bounded-enumeration",
    createdAt: meta.createdAt,
    inputs: {
      invariantsDigest: digestOf(meta.digests.invariants),
      flowsDigest: digestOf(meta.digests.flows),
      toolAuthzDigest: input.toolAuthz === undefined ? null : digestOf(input.toolAuthz),
      complianceDigest: input.compliance === undefined ? null : digestOf(input.compliance),
      toolsDigest: digestOf(meta.digests.tools),
      localProviders: [...local].sort(),
      approvalRequireTools: [...(input.approvalRequireTools ?? [])].sort(),
    },
    universe: {
      tools: tools.length,
      flows: input.flows.length,
      nodeToolPairs: [...uses.values()].reduce((n, l) => n + l.length, 0),
      roles,
    },
    assumptions: ASSUMPTIONS,
    results,
    skipped,
    verdict,
  };
}
