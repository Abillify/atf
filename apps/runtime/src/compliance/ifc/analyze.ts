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
 * falls back to the flow classes; a tool missing from the inventory or
 * without annotations counts as egress (D-17).
 *
 * Pure: no I/O, no clock beyond the optional injected `createdAt`.
 * Deterministic: identical inputs produce a byte-identical document apart
 * from `createdAt`.
 */

import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalizeForBundleHash } from "../../observability/evidence-bundle.js";
import type { EvidenceSignature } from "../../observability/evidence-key-pq.js";
import { approvalPatternMatches } from "../../graph/approver-rule.js";
import {
  assessResidency,
  DEFAULT_LOCAL_PROVIDERS,
} from "../data-flow-map.js";
import type { CompliancePolicy } from "../policy-schema.js";
import { DATA_CLASSES, type DataClass } from "../../types/flow.js";
import type { IfcGraph, IfcSink } from "./graph.js";

// ---------------------------------------------------------------------------
// Proof document type (ADR 0077 §7) — signing added in WS23-T07
// ---------------------------------------------------------------------------

export const IFC_PROOF_SCHEMA_ID = "atf.ifc-proof/1";

export type IfcSinkStatus = "allowed" | "declassified" | "violated";

export interface IfcProofSinkEntry {
  nodeId: string;
  sink: IfcSink;
  /** Forbidden classes that may reach this sink (sorted). */
  reachingClasses: DataClass[];
  status: IfcSinkStatus;
  /** Set when `status === "declassified"`. */
  declassifiedBy?: { kind: "approval" | "pii-vault"; ref: string };
  /**
   * Shortest witness path from a source carrying a reaching class to this
   * sink, e.g. `["input", "node:retrieve", "edge:retrieve->answer",
   * "node:answer", "tool:crm/update"]`. Edges leaving the synthetic input
   * node are not labelled.
   */
  witness?: string[];
}

export interface IfcProof {
  schema: typeof IFC_PROOF_SCHEMA_ID;
  flowId: string;
  /** `computeFlowDigest` of the analysed flow definition. */
  flowDigest: string;
  /** `sha256:` over the canonical compliance policy (or `null`). */
  policyDigest: string;
  /** `sha256:` over the canonical tool-inventory snapshot. */
  toolInventoryDigest: string;
  forbiddenClasses: DataClass[];
  verdict: "holds" | "violated";
  sinks: IfcProofSinkEntry[];
  assumptions: string[];
  runtimePreconditions: string[];
  createdAt: string;
  signature?: { alg: "EdDSA"; kid: string; sig: string };
  /**
   * Hybrid envelope (ADR 0080, WS27-T08): present only when the proof was
   * signed with an ML-DSA-65 companion key. EdDSA entry first, ML-DSA-65
   * second, both over the same canonical bytes the `signature` member
   * covers. Never part of the signing bytes or the content digest.
   */
  signatures?: EvidenceSignature[];
}

/**
 * Runtime schema for `atf.ifc-proof/1` documents (WS23-T09): mirrors the
 * TypeScript type above so an offline verifier (`scripts/atf-verify.ts
 * --ifc-proof`) can reject a document that parses but is not a genuine
 * proof, same gate as `PolicyProofSchema` / `FlowAibomSchema`. Structural
 * only — the analysis invariants (verdict vs. sink statuses) are the
 * analyzer's job and are re-checked by the verifier separately.
 */
export const IfcProofSchema = z
  .object({
    schema: z.literal(IFC_PROOF_SCHEMA_ID),
    flowId: z.string().min(1),
    flowDigest: z.string().min(1),
    policyDigest: z.string().min(1),
    toolInventoryDigest: z.string().min(1),
    forbiddenClasses: z.array(z.enum(DATA_CLASSES)),
    verdict: z.enum(["holds", "violated"]),
    sinks: z.array(
      z
        .object({
          nodeId: z.string().min(1),
          sink: z
            .object({
              kind: z.enum([
                "tool",
                "provider",
                "memory",
                "external-agent",
                "callback",
              ]),
              ref: z.string().min(1),
            })
            .strict(),
          reachingClasses: z.array(z.enum(DATA_CLASSES)),
          status: z.enum(["allowed", "declassified", "violated"]),
          declassifiedBy: z
            .object({
              kind: z.enum(["approval", "pii-vault"]),
              ref: z.string().min(1),
            })
            .strict()
            .optional(),
          witness: z.array(z.string()).optional(),
        })
        .strict(),
    ),
    assumptions: z.array(z.string()),
    runtimePreconditions: z.array(z.string()),
    createdAt: z.string().min(1),
    signature: z
      .object({
        alg: z.literal("EdDSA"),
        kid: z.string().min(1),
        sig: z.string().min(1),
      })
      .strict()
      .optional(),
    // Hybrid envelope (ADR 0080): free alg strings so a future third
    // algorithm does not break this gate (verification rule 5).
    signatures: z
      .array(
        z
          .object({
            alg: z.string().min(1),
            kid: z.string().min(1),
            sig: z.string().min(1),
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict();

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
  if (a.readOnlyHint !== true) return true;
  if (a.openWorldHint === true) return true;
  if (a.destructiveHint === true) return true;
  return false;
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
    if (collection !== undefined && collections?.[collection] !== undefined) {
      return new Set(collections[collection]);
    }
    if (collection !== undefined) {
      assumptions.add(
        `collection ${collection} is not annotated in informationFlow.collections: retrieval sources the flow data classes (fail safe)`,
      );
    }
    return flowClasses;
  };

  // --- fixpoint -------------------------------------------------------------
  const { classes, memoryClasses } = propagate(
    graph,
    flowClasses,
    collectionClasses,
  );

  // --- tool inventory (sorted snapshot for a stable digest) -----------------
  const toolsSorted = [...input.tools]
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

  const piiVault = input.piiVault;
  const piiDeclassification = (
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
    return { kind: "pii-vault", ref: "pii-vault:tokenization" };
  };

  const sinkEntries: IfcProofSinkEntry[] = [];
  let approvalDeclassifiedCount = 0;
  let piiDeclassifiedCount = 0;

  for (const { nodeId, sink } of graph.sinks) {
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
          const approval = approvalDeclassification(nodeId, sink.ref);
          if (approval !== undefined) {
            entry.status = "declassified";
            entry.declassifiedBy = approval;
            approvalDeclassifiedCount += 1;
          } else {
            const pii = piiDeclassification(sink.ref, reaching);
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
      } else {
        // memory / external-agent / callback: no declassification exists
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
  if (approvalDeclassifiedCount > 0) {
    runtimePreconditions.push(
      `the approval gate is active (proof relies on ${String(approvalDeclassifiedCount)} approval-based declassification(s))`,
    );
  }
  if (piiDeclassifiedCount > 0) {
    runtimePreconditions.push(
      "PII-vault tokenization is active for personal data at the declassified tool(s)",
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
