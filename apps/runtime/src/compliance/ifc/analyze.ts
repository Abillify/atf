// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Static information-flow analysis for flows (WS-23, ADR 0077).
 *
 * Consumes the normalised graph from `graph.ts` plus the deployment inputs
 * (compliance policy, tool inventory, effective approver rules, PII-vault
 * configuration) and produces an unsigned `atf.ifc-proof/1` document
 * (signing and the content digest: `sign.ts`, WS23-T07). The analysis is a monotone may-analysis
 * over the powerset of `DataClass` (union as join): everything in a node's
 * context flows into its successors, router conditions are NOT evaluated, so
 * findings are sound over-approximations (no false negatives, false
 * positives possible — see ADR 0077 Consequences).
 *
 * Fail-safe defaults, each recorded in `assumptions`: a flow without
 * `dataClasses` carries all classes; an unannotated retrieval collection
 * falls back to the flow classes; a collection chosen at run time may be any
 * annotated one; a tool missing from the inventory or without annotations
 * counts as egress (D-17); a model that cannot be resolved is permitted for
 * no regulated class.
 *
 * Pure: no I/O, no clock beyond the optional injected `createdAt`.
 * Deterministic: identical inputs produce a byte-identical document apart
 * from `createdAt`.
 */

import { createHash } from "node:crypto";

import { canonicalizeForBundleHash } from "../../observability/evidence-bundle.js";
import { approvalPatternMatches } from "../../graph/approver-rule.js";
import {
  assessResidency,
  DEFAULT_LOCAL_PROVIDERS,
} from "../data-flow-map.js";
import type { CompliancePolicy } from "../policy-schema.js";
import { DATA_CLASSES, type DataClass } from "../../types/flow.js";
import type { IfcGraph, IfcSink } from "./graph.js";
import { IFC_UNRESOLVED_MODEL } from "./node-facts.js";
import {
  IFC_PROOF_SCHEMA_ID,
  type IfcProof,
  type IfcProofSinkEntry,
} from "./proof-schema.js";

export {
  IFC_PROOF_SCHEMA_ID,
  IfcProofSchema,
  type IfcProof,
  type IfcProofSinkEntry,
  type IfcSinkStatus,
} from "./proof-schema.js";

// ---------------------------------------------------------------------------
// Analysis inputs
// ---------------------------------------------------------------------------

/** Tool annotation subset used by the analysis (structurally compatible
 *  with `mcp/wrapper/schema.ts` and `policy/policy-prove.ts`). */
export interface IfcToolInfo {
  /** `server/tool`. */
  id: string;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
}

/**
 * An effective approver rule covering a tool call (WS23-T05 input). Callers
 * resolve these through `graph/approver-rule.ts` (`resolveEffectiveRule`)
 * once per tool pattern they declared, so the analysis itself stays free of
 * rule-precedence logic. A rule counts as the D-17 release for the tools its
 * pattern matches.
 */
export interface IfcApprovalRule {
  /** Tool id pattern with `approvalPatternMatches` semantics. */
  toolPattern: string;
  /** Restrict the rule to one node; absent = any node. */
  nodeId?: string;
  /** Evidence reference, e.g. `approval-rule:global:crm/*`. */
  ref: string;
}

/** PII-vault configuration as far as the proof cares about it (ADR 0077 §5). */
export interface IfcPiiVaultConfig {
  enabled: boolean;
  /** Tool patterns whose arguments are de-tokenized (`PII_VAULT_DETOKENIZE_TOOLS`). */
  detokenizeTools?: readonly string[];
  /** `PII_VAULT_SCOPE`. Absent = `messages`, the service default. */
  scope?: "messages" | "messages+context";
  /** `PII_DETECTOR_FAIL_MODE`. Absent = `open`, the service default. */
  failMode?: "open" | "closed";
}

export interface IfcAnalysisInput {
  graph: IfcGraph;
  /** `computeFlowDigest(flow)` — the caller holds the definition. */
  flowDigest: string;
  /** Compliance policy; absent = no dataRules, no collection annotations. */
  policy?: CompliancePolicy;
  /** Tool inventory snapshot (`tools/list`), order-insensitive. */
  tools: readonly IfcToolInfo[];
  approvalRules?: readonly IfcApprovalRule[];
  piiVault?: IfcPiiVaultConfig;
  /** Providers whose data never leaves the deployment. Default `ollama`. */
  localProviders?: ReadonlySet<string>;
  /** Provider → configured region, for residency region checks. */
  providerRegions?: Record<string, string>;
  /** Injectable clock for deterministic tests. */
  createdAt?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** D-17 default: every class except `public` and `internal`. */
export const DEFAULT_FORBIDDEN_CLASSES: readonly DataClass[] =
  DATA_CLASSES.filter(
    (c) => c !== "public" && c !== "internal",
  ) as readonly DataClass[];

function digestOf(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(canonicalizeForBundleHash(value))
    .digest("hex")}`;
}

function sortedUnion(sets: Iterable<ReadonlySet<DataClass>>): Set<DataClass> {
  const out = new Set<DataClass>();
  for (const s of sets) for (const c of s) out.add(c);
  return out;
}

function sortedClasses(set: ReadonlySet<DataClass>): DataClass[] {
  return [...set].sort();
}

/** Annotations that make a tool a harmless lookup per D-17. */
export function isLookupAnnotations(a: IfcToolInfo["annotations"]): boolean {
  return (
    a?.readOnlyHint === true &&
    a.openWorldHint !== true &&
    a.destructiveHint !== true
  );
}

/** `true` when the tool counts as egress per D-17 (fail safe). */
function isEgressTool(
  tool: IfcToolInfo | undefined,
  ref: string,
  assumptions: Set<string>,
): boolean {
  if (tool === undefined) {
    assumptions.add(
      `tool ${ref} is not in the tool inventory: treated as egress (fail safe)`,
    );
    return true;
  }
  const a = tool.annotations;
  if (
    a === undefined ||
    (a.readOnlyHint === undefined &&
      a.destructiveHint === undefined &&
      a.openWorldHint === undefined)
  ) {
    assumptions.add(`tool ${ref} has no annotations: treated as egress`);
    return true;
  }
  return !isLookupAnnotations(a);
}

// ---------------------------------------------------------------------------
// Fixpoint propagation
// ---------------------------------------------------------------------------

interface Propagation {
  /** Data classes present in each node's context. */
  classes: Map<string, Set<DataClass>>;
  /** Join over everything the flow can write to memory. */
  memoryClasses: Set<DataClass>;
}

function propagate(
  graph: IfcGraph,
  inputClasses: ReadonlySet<DataClass>,
  collectionClasses: (collection: string | undefined) => ReadonlySet<DataClass>,
): Propagation {
  const classes = new Map<string, Set<DataClass>>();
  for (const node of graph.nodes) classes.set(node.id, new Set());
  const memoryClasses = new Set<DataClass>();

  const addTo = (nodeId: string, add: ReadonlySet<DataClass>): boolean => {
    const target = classes.get(nodeId);
    if (target === undefined) return false;
    let changed = false;
    for (const c of add) {
      if (!target.has(c)) {
        target.add(c);
        changed = true;
      }
    }
    return changed;
  };

  // Kleene iteration: sources + forward edges + memory-write recomputation,
  // monotone over a lattice of finite height, so this reaches an exact
  // fixpoint (ADR 0077 §3, §8).
  let changed = true;
  while (changed) {
    changed = false;
    for (const src of graph.sources) {
      const add =
        src.kind === "input"
          ? inputClasses
          : src.kind === "retrieval"
            ? collectionClasses(src.collection)
            : memoryClasses; // memory-read: everything this flow can write
      if (addTo(src.nodeId, add)) changed = true;
    }
    for (const edge of graph.edges) {
      const from = classes.get(edge.from);
      if (from !== undefined && addTo(edge.to, from)) changed = true;
    }
    const writes = sortedUnion(
      graph.sinks
        .filter((s) => s.sink.kind === "memory")
        .map((s) => classes.get(s.nodeId) ?? new Set<DataClass>()),
    );
    for (const c of writes) {
      if (!memoryClasses.has(c)) {
        memoryClasses.add(c);
        changed = true;
      }
    }
  }
  return { classes, memoryClasses };
}

/** Node types whose tool results and retrieved text the vault can tokenize. */
const VAULT_CONTEXT_NODE_TYPES: ReadonlySet<string> = new Set([
  "llm",
  "tool",
  "retrieval",
]);

/**
 * Nodes whose context can hold text the PII vault never saw. The vault always
 * covers the request; tool results and retrieved text only with
 * `PII_VAULT_SCOPE=messages+context`, and only where the runtime applies that
 * scope (`getPiiContextScope`). Recalled memory and the runtime's own lookups
 * outside the tool loop are never covered.
 */
function nodesWithUntokenizedText(
  graph: IfcGraph,
  scope: IfcPiiVaultConfig["scope"],
): Set<string> {
  const typeOf = new Map(graph.nodes.map((n) => [n.id, n.type]));
  const covered = (nodeId: string): boolean =>
    scope === "messages+context" &&
    VAULT_CONTEXT_NODE_TYPES.has(typeOf.get(nodeId) ?? "");
  const raw = new Set<string>();
  /** Raw only for what comes after: a `tool` node calls before it has a result. */
  const rawOutput = new Set<string>();
  for (const src of graph.sources) {
    if (src.kind === "input") continue;
    if (src.kind === "retrieval" && covered(src.nodeId)) continue;
    if (typeOf.get(src.nodeId) === "tool") rawOutput.add(src.nodeId);
    else raw.add(src.nodeId);
  }
  for (const { nodeId, sink, ungated } of graph.sinks) {
    if (sink.kind !== "tool") continue;
    if (ungated === true) raw.add(nodeId);
    else if (covered(nodeId)) continue;
    else if (typeOf.get(nodeId) === "tool") rawOutput.add(nodeId);
    else raw.add(nodeId);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const { from, to } of graph.edges) {
      if ((raw.has(from) || rawOutput.has(from)) && !raw.has(to)) {
        raw.add(to);
        changed = true;
      }
    }
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Witness paths (shortest path, breadth-first, from a class-carrying source)
// ---------------------------------------------------------------------------

function witnessLabel(nodeId: string): string {
  return nodeId === "input" ? "input" : `node:${nodeId}`;
}

/**
 * Shortest path (in edges) from any source node carrying `cls` to
 * `sinkNodeId`, labelled per ADR 0077 §7. Deterministic: sources and
 * neighbours are visited in sorted order and the first parent wins.
 */
function findWitness(
  adjacency: Map<string, string[]>,
  sourceNodes: ReadonlySet<string>,
  sinkNodeId: string,
  sink: IfcSink,
): string[] | undefined {
  if (!adjacency.has(sinkNodeId)) return undefined;
  const parent = new Map<string, string>();
  const seen = new Set<string>();
  let frontier = [...sourceNodes].sort();
  for (const s of frontier) seen.add(s);
  let found = sourceNodes.has(sinkNodeId);
  while (!found && frontier.length > 0) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const to of adjacency.get(node) ?? []) {
        if (seen.has(to)) continue;
        seen.add(to);
        parent.set(to, node);
        if (to === sinkNodeId) {
          found = true;
          break;
        }
        next.push(to);
      }
      if (found) break;
    }
    if (found) break;
    frontier = next;
  }
  if (!found) return undefined;
  const path: string[] = [];
  let cur = sinkNodeId;
  while (parent.has(cur)) {
    path.push(cur);
    cur = parent.get(cur) as string;
  }
  path.push(cur);
  path.reverse();
  const labels: string[] = [witnessLabel(path[0] as string)];
  for (let i = 1; i < path.length; i++) {
    const from = path[i - 1] as string;
    const to = path[i] as string;
    if (from !== "input") labels.push(`edge:${from}->${to}`);
    labels.push(`node:${to}`);
  }
  labels.push(`${sink.kind}:${sink.ref}`);
  return labels;
}

// ---------------------------------------------------------------------------
// Main analysis
// ---------------------------------------------------------------------------

/** Analyse one flow graph and build the unsigned `atf.ifc-proof/1` document. */
export function analyzeIfc(input: IfcAnalysisInput): IfcProof {
  const { graph } = input;
  const assumptions = new Set<string>();
  const forbidden = new Set<DataClass>(
    input.policy?.informationFlow?.forbiddenClasses ??
      DEFAULT_FORBIDDEN_CLASSES,
  );

  // --- source class sets ---------------------------------------------------
  const flowClasses = new Set<DataClass>(graph.flowDataClasses);
  if (flowClasses.size === 0) {
    assumptions.add(
      "flow declares no dataClasses: user input treated as carrying all data classes (fail safe)",
    );
    for (const c of DATA_CLASSES) flowClasses.add(c);
  }
  const collections = input.policy?.informationFlow?.collections;
  const collectionClasses = (
    collection: string | undefined,
  ): ReadonlySet<DataClass> => {
    if (collection === undefined) {
      // Chosen at run time: any collection the policy annotates, or one it
      // does not (which carries the flow classes).
      const annotated = Object.values(collections ?? {});
      if (annotated.length === 0) return flowClasses;
      assumptions.add(
        "a retrieval without a fixed collection is treated as reading every collection annotated in informationFlow.collections (fail safe)",
      );
      return new Set([...flowClasses, ...annotated.flat()]);
    }
    if (collections !== undefined && Object.hasOwn(collections, collection)) {
      return new Set(collections[collection]);
    }
    assumptions.add(
      `collection ${collection} is not annotated in informationFlow.collections: retrieval sources the flow data classes (fail safe)`,
    );
    return flowClasses;
  };

  // --- fixpoint -------------------------------------------------------------
  const { classes, memoryClasses } = propagate(
    graph,
    flowClasses,
    collectionClasses,
  );

  // --- tool inventory (sorted snapshot for a stable digest) -----------------
  // A tool the runtime listed itself keeps its listed annotations; the policy
  // only fills in tools it could not list.
  const listed = new Set(input.tools.map((t) => t?.id));
  const declared: IfcToolInfo[] = Object.entries(
    input.policy?.informationFlow?.toolAnnotations ?? {},
  )
    .filter(([id]) => !listed.has(id))
    .map(([id, annotations]) => ({ id, annotations }));
  const declaredLookups = new Set(
    declared.filter((t) => isLookupAnnotations(t.annotations)).map((t) => t.id),
  );
  const toolsSorted = [...input.tools, ...declared]
    .filter((t) => typeof t?.id === "string" && t.id.trim().length > 0)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const toolById = new Map(toolsSorted.map((t) => [t.id, t]));

  // --- residency helpers -----------------------------------------------------
  const localProviders = input.localProviders ?? DEFAULT_LOCAL_PROVIDERS;
  const providerRegions = input.providerRegions ?? {};
  if (input.policy === undefined) {
    assumptions.add(
      "no compliance policy: provider residency is unregulated (per data-flow-map semantics)",
    );
  } else if (input.policy.dataRules === undefined) {
    assumptions.add(
      "compliance policy has no dataRules: provider residency is unregulated (per data-flow-map semantics)",
    );
  }

  // --- sink evaluation --------------------------------------------------------
  const adjacency = new Map<string, string[]>();
  for (const node of graph.nodes) adjacency.set(node.id, []);
  for (const edge of graph.edges) adjacency.get(edge.from)?.push(edge.to);
  for (const list of adjacency.values()) list.sort();

  const sourceNodesCarrying = (cls: DataClass): Set<string> => {
    const out = new Set<string>();
    for (const src of graph.sources) {
      const set =
        src.kind === "input"
          ? flowClasses
          : src.kind === "retrieval"
            ? collectionClasses(src.collection)
            : memoryClasses;
      if (set.has(cls)) out.add(src.nodeId);
    }
    return out;
  };

  const pickWitness = (
    nodeId: string,
    sink: IfcSink,
    reaching: DataClass[],
  ): string[] | undefined => {
    let best: string[] | undefined;
    for (const cls of reaching) {
      const w = findWitness(
        adjacency,
        sourceNodesCarrying(cls),
        nodeId,
        sink,
      );
      if (
        w !== undefined &&
        (best === undefined ||
          w.length < best.length ||
          (w.length === best.length && w.join("\u0000") < best.join("\u0000")))
      ) {
        best = w;
      }
    }
    return best;
  };

  const approvalDeclassification = (
    nodeId: string,
    ref: string,
  ): { kind: "approval"; ref: string } | undefined => {
    for (const rule of [...(input.approvalRules ?? [])].sort(
      (a, b) =>
        a.toolPattern.localeCompare(b.toolPattern) ||
        (a.nodeId ?? "").localeCompare(b.nodeId ?? "") ||
        a.ref.localeCompare(b.ref),
    )) {
      if (rule.nodeId !== undefined && rule.nodeId !== nodeId) continue;
      if (approvalPatternMatches(ref, rule.toolPattern)) {
        return { kind: "approval", ref: rule.ref };
      }
    }
    return undefined;
  };

  const externalApprovals = new Set(
    input.policy?.informationFlow?.externalApprovals ?? [],
  );
  const userMemory = new Set<DataClass>(
    input.policy?.informationFlow?.userMemory ?? [],
  );
  const usedExternalApprovals = new Set<string>();
  const usedDeclaredLookups = new Set<string>();

  const piiVault = input.piiVault;
  const untokenized = nodesWithUntokenizedText(graph, piiVault?.scope);
  const piiDeclassification = (
    nodeId: string,
    ref: string,
    reaching: DataClass[],
  ): { kind: "pii-vault"; ref: string } | undefined => {
    if (piiVault?.enabled !== true) return undefined;
    if (reaching.length === 0 || reaching.some((c) => c !== "personal")) {
      return undefined;
    }
    for (const pattern of piiVault.detokenizeTools ?? []) {
      if (approvalPatternMatches(ref, pattern)) return undefined;
    }
    if (piiVault.failMode !== "closed") {
      assumptions.add(
        "PII_DETECTOR_FAIL_MODE is not closed: a failed detector lets plaintext through, so the PII vault is not counted as a release (fail safe)",
      );
      return undefined;
    }
    if (untokenized.has(nodeId)) {
      assumptions.add(
        `node ${nodeId} can hold tool results, retrieved text or memory that PII_VAULT_SCOPE=${piiVault.scope ?? "messages"} does not tokenize there: the PII vault is not counted as a release (fail safe)`,
      );
      return undefined;
    }
    assumptions.add(
      "the PII vault replaces what its detectors find: a value they miss reaches the sink (measure it with `eval:pii-leaks`)",
    );
    return { kind: "pii-vault", ref: "pii-vault:tokenization" };
  };

  const sinkEntries: IfcProofSinkEntry[] = [];
  let approvalDeclassifiedCount = 0;
  let piiDeclassifiedCount = 0;

  for (const { nodeId, sink, ungated, userScoped } of graph.sinks) {
    if (sink.kind === "provider" && sink.ref === IFC_UNRESOLVED_MODEL) {
      assumptions.add(
        `node ${nodeId} can call a model whose provider is not known (no own model and no DEFAULT_LLM given): permitted for no regulated class (fail safe)`,
      );
    }
    const atNode = classes.get(nodeId) ?? new Set<DataClass>();
    const reaching = sortedClasses(atNode).filter((c) => forbidden.has(c));
    const entry: IfcProofSinkEntry = {
      nodeId,
      sink,
      reachingClasses: reaching,
      status: "allowed",
    };
    if (reaching.length > 0) {
      if (sink.kind === "tool") {
        if (isEgressTool(toolById.get(sink.ref), sink.ref, assumptions)) {
          // The runtime makes an ungated call itself: nobody is asked, and its
          // arguments are outside the PII vault boundary of the agent loop.
          const approval =
            ungated === true
              ? undefined
              : approvalDeclassification(nodeId, sink.ref);
          if (approval !== undefined) {
            entry.status = "declassified";
            entry.declassifiedBy = approval;
            approvalDeclassifiedCount += 1;
          } else if (ungated !== true && externalApprovals.has(sink.ref)) {
            entry.status = "declassified";
            entry.declassifiedBy = {
              kind: "approval",
              ref: `approval-rule:external:${sink.ref}`,
            };
            usedExternalApprovals.add(sink.ref);
          } else {
            const pii =
              ungated === true
                ? undefined
                : piiDeclassification(nodeId, sink.ref, reaching);
            if (pii !== undefined) {
              entry.status = "declassified";
              entry.declassifiedBy = pii;
              piiDeclassifiedCount += 1;
            } else {
              entry.status = "violated";
            }
          }
          if (entry.status === "violated") {
            entry.witness = pickWitness(nodeId, sink, reaching);
          }
        } else if (declaredLookups.has(sink.ref)) {
          usedDeclaredLookups.add(sink.ref);
        }
      } else if (sink.kind === "provider") {
        const notPermitted = reaching.filter((cls) => {
          const rule = input.policy?.dataRules?.find(
            (r) => r.dataClass === cls,
          );
          if (rule === undefined) return false; // unregulated (data-flow-map)
          return !assessResidency(
            cls,
            sink.ref,
            localProviders.has(sink.ref),
            input.policy,
            providerRegions,
          ).permitted;
        });
        if (notPermitted.length > 0) {
          entry.status = "violated";
          entry.witness = pickWitness(nodeId, sink, notPermitted);
        }
      } else if (
        sink.kind === "memory" &&
        userScoped === true &&
        reaching.every((c) => userMemory.has(c))
      ) {
        entry.status = "declassified";
        entry.declassifiedBy = {
          kind: "user-memory",
          ref: "policy:informationFlow.userMemory",
        };
        assumptions.add(
          "data written to a user's memory can be recalled by any flow that user runs: this proof covers this flow only",
        );
      } else {
        // Other memory / external-agent / callback: no declassification exists
        // (ADR 0077 §5) — any reaching forbidden class is a violation.
        entry.status = "violated";
        entry.witness = pickWitness(nodeId, sink, reaching);
      }
    }
    sinkEntries.push(entry);
  }

  // --- preconditions -----------------------------------------------------------
  const runtimePreconditions: string[] = [
    "the per-node tool allowlist is enforced at runtime",
    "the live tool inventory matches toolInventoryDigest of this proof",
  ];
  if (graph.deploymentModelNodes.length > 0) {
    runtimePreconditions.push(
      `DEFAULT_LLM, FALLBACK_LLM and FALLBACK_CHAIN are the ones this proof was computed with (used by ${graph.deploymentModelNodes.join(", ")})`,
    );
  }
  if (approvalDeclassifiedCount > 0) {
    runtimePreconditions.push(
      `the approval gate is active (proof relies on ${String(approvalDeclassifiedCount)} approval-based declassification(s))`,
    );
  }
  if (usedExternalApprovals.size > 0) {
    assumptions.add(
      `the operator vouches that these tools' own servers ask for approval (informationFlow.externalApprovals): ${[...usedExternalApprovals].sort().join(", ")}`,
    );
    runtimePreconditions.push(
      "the server of every tool in informationFlow.externalApprovals asks a human before the call takes effect",
    );
  }
  if (usedDeclaredLookups.size > 0) {
    assumptions.add(
      `read-only according to the policy, not listed by the server at startup (informationFlow.toolAnnotations): ${[...usedDeclaredLookups].sort().join(", ")}`,
    );
    runtimePreconditions.push(
      "the servers report the annotations informationFlow.toolAnnotations declares (checked on each call)",
    );
  }
  if (piiDeclassifiedCount > 0) {
    runtimePreconditions.push(
      "PII-vault tokenization is active for personal data at the declassified tool(s)",
      "the configured PII detectors recognise the personal data in question, and attachments carry none that PII_VAULT_MULTIMODAL_MODE lets through",
    );
  }

  return {
    schema: IFC_PROOF_SCHEMA_ID,
    flowId: graph.flowId,
    flowDigest: input.flowDigest,
    policyDigest: digestOf(input.policy ?? null),
    toolInventoryDigest: digestOf(toolsSorted),
    forbiddenClasses: sortedClasses(forbidden),
    verdict: sinkEntries.some((s) => s.status === "violated")
      ? "violated"
      : "holds",
    sinks: sinkEntries,
    assumptions: [...assumptions].sort(),
    runtimePreconditions,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}
