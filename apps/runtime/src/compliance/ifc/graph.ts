// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Static information-flow graph (`src/compliance/ifc/graph.ts`).
 *
 * Part of WS-23 / ADR 0077: prove BEFORE deploy that forbidden data classes
 * (D-17) cannot reach a sink without an effective approval. This module is the
 * first, purely structural step: it turns a loaded `FlowDefinition` (sub-flows
 * already merged by the flow parser) into a normalised data-flow graph —
 * nodes, edges, sources and sinks — that `analyze.ts` (WS23-T05) runs the
 * fixpoint over.
 *
 * It is deliberately PURE: no I/O, no policy, no tool inventory, no clock. The
 * same definition always yields a byte-identical graph (arrays are sorted and
 * de-duplicated), which is what lets the proof be digest-bound and the
 * determinism test in WS23-T06 pass.
 *
 * What counts as a source / sink per node lives in `node-facts.ts`. In short:
 *
 *   - Provider sinks: every node that can call a model — `llm`, `classifier`,
 *     `plan`, the `agent-harness` planner and narrator, the RAG compression of
 *     `parallel`, and unknown (plugin) types — with every model it can fall
 *     back to, the deployment's default and fallback models included.
 *   - Tool sinks: the tools a node lists, plus the calls the runtime makes for
 *     it outside the approval gate (`toolContext`, asset fetches).
 *   - Sources: `retrieval`, `parallel` RAG profiles, and collections read
 *     through search tools; `memory` and `assistant-context` recall memory.
 *   - `assistant-learn` is a MEMORY SINK (durable preference/turn writes).
 *   - `trigger` is inbound (webhook/scheduler); no outbound field exists.
 *
 * Sink kinds `external-agent` and `callback` are declared for forward
 * compatibility but are never produced: A2A is server-only
 * (`a2a/a2a-protocol.ts`) and flows have no `callbackUrl` (verified WS23-T02).
 *
 * Router conditions are NOT evaluated (ADR 0077): edges are followed
 * unconditionally, so the graph over-approximates flow — false positives are
 * possible, false negatives are not.
 */

import type { DataClass, FlowDefinition, FlowNode } from "../../types/flow.js";
import { parallelChildId } from "../../types/flow.js";
import {
  type IfcDeploymentModels,
  nodeCollectionReads,
  nodeProviders,
  nodeTools,
} from "./node-facts.js";

/** The synthetic node id that represents the user request entering the flow. */
export const IFC_INPUT_NODE = "input";

/** Kinds of sink a forbidden class can reach (ADR 0077 §4). */
export type IfcSinkKind =
  | "tool"
  | "provider"
  | "memory"
  | "external-agent"
  | "callback";

/** A concrete sink: a tool ref, a provider id, or the memory store. */
export interface IfcSink {
  kind: IfcSinkKind;
  /** Tool ref (`server/tool`), provider id, or a stable memory ref. */
  ref: string;
}

/** How data enters the graph (ADR 0077 §2). */
export interface IfcSource {
  nodeId: string;
  kind: "input" | "retrieval" | "memory-read";
  /**
   * Collection name for retrieval sources. Absent on a retrieval source =
   * chosen at run time, so it may be any collection.
   */
  collection?: string;
}

/** A sink attached to the node that can write to it. */
export interface IfcGraphSink {
  nodeId: string;
  sink: IfcSink;
  /** Called by the runtime outside the approval gate: no approval releases it. */
  ungated?: true;
  /** A memory write the runtime binds to the user the flow runs for. */
  userScoped?: true;
}

/** A node in the normalised graph (analysis only needs id + type). */
export interface IfcNode {
  id: string;
  type: string;
}

/** A directed edge in the normalised, expanded graph. */
export interface IfcEdge {
  from: string;
  to: string;
}

/** The normalised data-flow graph consumed by `analyze.ts`. */
export interface IfcGraph {
  flowId: string;
  /** Declared flow data classes — the seed carried by the INPUT source. */
  flowDataClasses: DataClass[];
  /** All nodes, including the synthetic INPUT node. Sorted by id. */
  nodes: IfcNode[];
  /** Expanded, de-duplicated, sorted edges. */
  edges: IfcEdge[];
  /** Sources, sorted by (nodeId, kind, collection). */
  sources: IfcSource[];
  /** Sinks, sorted by (nodeId, kind, ref). */
  sinks: IfcGraphSink[];
  /** Nodes that can run on the deployment's default or fallback models. */
  deploymentModelNodes: string[];
}

/** Collect unique, trimmed, sorted strings from any number of optional lists. */
function collectStrings(lists: Array<readonly unknown[] | undefined>): string[] {
  const out = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        out.add(entry.trim());
      }
    }
  }
  return [...out].sort();
}

/** Child node ids of a `parallel` node. */
function parallelChildren(node: FlowNode): string[] {
  return (node.parallelNodes ?? []).map((entry) => parallelChildId(entry));
}

/**
 * Nodes an `agent-harness` can run: its `config.allowlist` and the reviewer in
 * `config.verification.target`, which is not on the allowlist.
 */
function harnessTargets(node: FlowNode): string[] {
  const raw = node.config?.["allowlist"];
  const verification = node.config?.["verification"] as
    | { target?: unknown }
    | null
    | undefined;
  return collectStrings([Array.isArray(raw) ? raw : [], [verification?.target]]);
}

/**
 * Build the normalised data-flow graph for a loaded flow definition.
 *
 * Expansion rules (they only ever ADD flow, never remove it, so the
 * may-analysis stays sound; they are applied until nothing changes, so the
 * order of nodes in the file does not matter):
 *
 *   - `parallel` P with children C: whatever reaches P reaches each child, and
 *     each child reaches P's successors. P keeps its own edges because its RAG
 *     results flow to the successors too. The children do NOT get P's RAG
 *     results: the handler runs both side by side on the same input state.
 *   - `agent-harness` H with targets T: H→t and t→H. Every finding goes back
 *     into the harness state, so it reaches the planner, every later target
 *     and H's successors.
 *   - `config.fallbackNodeId` F of node N: F runs in N's place, so N→F and
 *     F reaches N's successors.
 *   - The synthetic INPUT node points at every entry. A cycle without a free
 *     entry, or any other node the walk does not reach, gets an INPUT edge of
 *     its own: a node that runs sees the user request.
 */
export function buildIfcGraph(
  flow: FlowDefinition,
  models?: IfcDeploymentModels,
): IfcGraph {
  const nodeById = new Map<string, FlowNode>();
  for (const node of flow.nodes) {
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  }

  // Seed edges from the definition, dropping any endpoint that is unknown
  // (the parser rejects these, but the graph must not invent nodes).
  const successors = new Map<string, Set<string>>([[IFC_INPUT_NODE, new Set()]]);
  for (const id of nodeById.keys()) successors.set(id, new Set());
  const addEdge = (from: string, to: string): boolean => {
    const targets = successors.get(from);
    if (from === to || targets === undefined || !nodeById.has(to) || targets.has(to)) {
      return false;
    }
    targets.add(to);
    return true;
  };
  for (const edge of flow.edges) addEdge(edge.source, edge.target);

  // Nodes another node runs. They are not entries of their own.
  const children = new Map<string, string[]>();
  const targets = new Map<string, string[]>();
  const fallbacks = new Map<string, string>();
  const inline = new Set<string>();
  for (const node of nodeById.values()) {
    if (node.type === "parallel") children.set(node.id, parallelChildren(node));
    if (node.type === "agent-harness") targets.set(node.id, harnessTargets(node));
    const fallback = node.config?.["fallbackNodeId"];
    if (typeof fallback === "string") fallbacks.set(node.id, fallback);
    for (const id of [
      ...(children.get(node.id) ?? []),
      ...(targets.get(node.id) ?? []),
      ...(typeof fallback === "string" ? [fallback] : []),
    ]) {
      if (id !== node.id) inline.add(id);
    }
  }
  const hasIncoming = new Set([...successors.values()].flatMap((s) => [...s]));
  for (const id of nodeById.keys()) {
    if (!hasIncoming.has(id) && !inline.has(id)) addEdge(IFC_INPUT_NODE, id);
  }

  const expand = (): void => {
    let changed = true;
    while (changed) {
      changed = false;
      const add = (from: string, to: string): void => {
        if (addEdge(from, to)) changed = true;
      };
      for (const [owner, ids] of children) {
        for (const child of ids) {
          for (const [from, outs] of successors) if (outs.has(owner)) add(from, child);
          for (const to of successors.get(owner) ?? []) add(child, to);
        }
      }
      for (const [owner, ids] of targets) {
        for (const target of ids) {
          add(owner, target);
          add(target, owner);
        }
      }
      for (const [owner, fallback] of fallbacks) {
        add(owner, fallback);
        for (const to of successors.get(owner) ?? []) add(fallback, to);
      }
    }
  };
  expand();

  const reached = (): Set<string> => {
    const seen = new Set([IFC_INPUT_NODE]);
    for (const id of seen) for (const to of successors.get(id) ?? []) seen.add(to);
    return seen;
  };
  let seen = reached();
  for (const id of nodeById.keys()) {
    if (seen.has(id)) continue;
    addEdge(IFC_INPUT_NODE, id);
    expand();
    seen = reached();
  }

  // Nodes: real nodes + the synthetic INPUT node.
  const nodes: IfcNode[] = [
    { id: IFC_INPUT_NODE, type: "input" },
    ...[...nodeById.values()].map((n) => ({ id: n.id, type: n.type })),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const edges: IfcEdge[] = [...successors]
    .flatMap(([from, outs]) => [...outs].map((to) => ({ from, to })))
    .sort((a, b) =>
      a.from === b.from
        ? a.to < b.to
          ? -1
          : a.to > b.to
            ? 1
            : 0
        : a.from < b.from
          ? -1
          : 1,
    );

  // Sources.
  const sources: IfcSource[] = [
    { nodeId: IFC_INPUT_NODE, kind: "input" as const },
  ];
  for (const node of nodeById.values()) {
    if (node.type === "memory" || node.type === "assistant-context") {
      sources.push({ nodeId: node.id, kind: "memory-read" });
    }
    for (const read of nodeCollectionReads(node)) {
      sources.push({ nodeId: node.id, kind: "retrieval", ...read });
    }
  }
  sources.sort(
    (a, b) =>
      cmp(a.nodeId, b.nodeId) ||
      cmp(a.kind, b.kind) ||
      cmp(a.collection ?? "", b.collection ?? ""),
  );

  // Sinks.
  const sinks: IfcGraphSink[] = [];
  const deploymentModelNodes: string[] = [];
  for (const node of nodeById.values()) {
    const { providers, usesDeploymentModels } = nodeProviders(node, models);
    if (usesDeploymentModels) deploymentModelNodes.push(node.id);
    for (const ref of providers) {
      sinks.push({ nodeId: node.id, sink: { kind: "provider", ref } });
    }
    for (const { ref, ungated } of nodeTools(node)) {
      sinks.push({
        nodeId: node.id,
        sink: { kind: "tool", ref },
        ...(ungated === true ? { ungated } : {}),
      });
    }
    if (node.type === "assistant-learn") {
      // The handler writes nothing without a resolved (tenant, user, assistant).
      sinks.push({
        nodeId: node.id,
        sink: { kind: "memory", ref: node.id },
        userScoped: true,
      });
    }
  }
  sinks.sort(
    (a, b) =>
      cmp(a.nodeId, b.nodeId) ||
      cmp(a.sink.kind, b.sink.kind) ||
      cmp(a.sink.ref, b.sink.ref),
  );

  return {
    flowId: flow.id,
    flowDataClasses: [...new Set(flow.dataClasses ?? [])].sort() as DataClass[],
    nodes,
    edges,
    sources,
    sinks,
    deploymentModelNodes: deploymentModelNodes.sort(),
  };
}

/** Build an adjacency map (nodeId → sorted successors) from a graph. */
export function buildAdjacency(graph: IfcGraph): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const node of graph.nodes) adj.set(node.id, []);
  for (const edge of graph.edges) {
    const list = adj.get(edge.from);
    if (list) list.push(edge.to);
  }
  for (const list of adj.values()) list.sort();
  return adj;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
