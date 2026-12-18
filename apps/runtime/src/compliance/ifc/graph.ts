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
 * What counts as a source / sink was verified in WS23-T02 against
 * `docs/FLOWS.md`, `graph/node-type-catalog.ts` and the node handlers:
 *
 *   - `llm`      — provider sink (`llm.provider`, plus `overrides[].llm`);
 *                  tool sinks for `tools`, `overrides[].tools` and
 *                  `config.codeMode.tools` (the sandbox RPC bridge, ADR 0048).
 *   - `tool`     — tool sinks for `tools` and `overrides[].tools`.
 *   - `retrieval`— a SOURCE (the collection's chunks enter the flow); the
 *                  platform vector store is not an egress sink.
 *   - `memory`   — a SOURCE (recall-only; `graph/handlers/memory.ts` never
 *                  writes). Durable writes happen in `assistant-learn`.
 *   - `assistant-learn` — a MEMORY SINK (durable preference/turn writes).
 *   - `parallel` — fan-out/merge: expanded into per-child edges (no sink of its
 *                  own; `ragProfiles` collections are recorded as sources).
 *   - `agent-harness` — delegation to `config.allowlist` nodes of the SAME flow
 *                  (internal, not an A2A sink); expanded conservatively.
 *   - `trigger`  — inbound (webhook/scheduler); no outbound field exists today.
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
  /** Collection name for retrieval sources; undefined otherwise. */
  collection?: string;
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
  sinks: Array<{ nodeId: string; sink: IfcSink }>;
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

/**
 * Every tool ref a node may invoke: its static `tools`, the `tools` of any
 * `overrides` entry, and — for `llm` nodes — `config.codeMode.tools` when code
 * mode is enabled (the sandbox calls these over the RPC bridge, ADR 0048).
 */
function nodeToolRefs(node: FlowNode): string[] {
  const overrideTools = (node.overrides ?? []).map((o) => o.tools);
  const codeModeTools = readCodeModeTools(node.config);
  return collectStrings([node.tools, ...overrideTools, codeModeTools]);
}

/** Read `config.codeMode.tools` when `enabled === true` (mirrors code-mode.ts). */
function readCodeModeTools(
  config: Record<string, unknown> | undefined,
): readonly unknown[] | undefined {
  const raw = config?.["codeMode"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record["enabled"] !== true) return undefined;
  return Array.isArray(record["tools"]) ? record["tools"] : undefined;
}

/** Every provider a node may call: `llm.provider` plus `overrides[].llm`. */
function nodeProviders(node: FlowNode): string[] {
  const providers: string[] = [];
  if (node.llm?.provider) providers.push(node.llm.provider);
  for (const o of node.overrides ?? []) {
    if (o.llm?.provider) providers.push(o.llm.provider);
  }
  return [...new Set(providers)].sort();
}

/** The collection a `retrieval` node reads (`config.collection`). */
function retrievalCollection(node: FlowNode): string | undefined {
  const c = node.config?.["collection"];
  return typeof c === "string" && c.trim().length > 0 ? c.trim() : undefined;
}

/**
 * Collections a `parallel` node's `config.ragProfiles` may retrieve from
 * (`profiles.*` and `shared`). Defensive: malformed shapes yield nothing.
 */
function ragProfileCollections(node: FlowNode): string[] {
  const profiles = node.config?.["ragProfiles"];
  if (typeof profiles !== "object" || profiles === null) return [];
  const record = profiles as Record<string, unknown>;
  const found = new Set<string>();
  const addSources = (sources: unknown): void => {
    if (!Array.isArray(sources)) return;
    for (const s of sources) {
      if (typeof s === "object" && s !== null) {
        const col = (s as Record<string, unknown>)["collection"];
        if (typeof col === "string" && col.trim().length > 0) {
          found.add(col.trim());
        }
      }
    }
  };
  const named = record["profiles"];
  if (typeof named === "object" && named !== null) {
    for (const list of Object.values(named as Record<string, unknown>)) {
      addSources(list);
    }
  }
  addSources(record["shared"]);
  return [...found].sort();
}

/** Child node ids of a `parallel` node. */
function parallelChildren(node: FlowNode): string[] {
  return (node.parallelNodes ?? []).map((entry) => parallelChildId(entry));
}

/** Delegation targets of an `agent-harness` node (`config.allowlist`). */
function harnessAllowlist(node: FlowNode): string[] {
  const raw = node.config?.["allowlist"];
  return Array.isArray(raw) ? collectStrings([raw]) : [];
}

/**
 * Build the normalised data-flow graph for a loaded flow definition.
 *
 * Expansion rules (all conservative — they only ever ADD flow, never remove
 * it, so the may-analysis stays sound):
 *
 *   - `parallel` P with children C: incoming edges to P are rerouted to each
 *     child, outgoing edges from P are reachable from each child (fan-out +
 *     merge). P itself leaves the main path (it has no sink).
 *   - `agent-harness` H with allowlist T: keep H's own edges, add H→t for each
 *     delegated target, and make each target reach H's successors (the
 *     delegated result flows downstream).
 *   - A synthetic INPUT node points at every node with no incoming edge.
 */
export function buildIfcGraph(flow: FlowDefinition): IfcGraph {
  const nodeById = new Map<string, FlowNode>();
  for (const node of flow.nodes) {
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  }

  // Seed edges from the definition, dropping any endpoint that is unknown
  // (the parser rejects these, but the graph must not invent nodes).
  const edgeSet = new Set<string>();
  const addEdge = (from: string, to: string): void => {
    if (from === to) return;
    if (!nodeById.has(from) || !nodeById.has(to)) return;
    edgeSet.add(`${from}\u0000${to}`);
  };
  for (const edge of flow.edges) {
    addEdge(edge.source, edge.target);
  }

  // Expand parallel and agent-harness nodes.
  const incoming = (id: string): string[] =>
    [...edgeSet]
      .map((e) => e.split("\u0000"))
      .filter(([, to]) => to === id)
      .map(([from]) => from);
  const outgoing = (id: string): string[] =>
    [...edgeSet]
      .map((e) => e.split("\u0000"))
      .filter(([from]) => from === id)
      .map(([, to]) => to);

  for (const node of nodeById.values()) {
    if (node.type === "parallel") {
      const children = parallelChildren(node).filter((c) => nodeById.has(c));
      if (children.length === 0) continue;
      const ins = incoming(node.id);
      const outs = outgoing(node.id);
      for (const e of [...edgeSet]) {
        const [from, to] = e.split("\u0000");
        if (to === node.id || from === node.id) edgeSet.delete(e);
      }
      for (const child of children) {
        for (const from of ins) addEdge(from, child);
        for (const to of outs) addEdge(child, to);
      }
    } else if (node.type === "agent-harness") {
      const targets = harnessAllowlist(node).filter((t) => nodeById.has(t));
      const outs = outgoing(node.id);
      for (const target of targets) {
        addEdge(node.id, target);
        for (const to of outs) addEdge(target, to);
      }
    }
  }

  // Entry nodes = no incoming edge (after expansion).
  const hasIncoming = new Set<string>(
    [...edgeSet].map((e) => e.split("\u0000")[1] as string),
  );
  const entries = [...nodeById.keys()].filter((id) => !hasIncoming.has(id));
  for (const entry of entries) {
    edgeSet.add(`${IFC_INPUT_NODE}\u0000${entry}`);
  }

  // Nodes: real nodes + the synthetic INPUT node.
  const nodes: IfcNode[] = [
    { id: IFC_INPUT_NODE, type: "input" },
    ...[...nodeById.values()].map((n) => ({ id: n.id, type: n.type })),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const edges: IfcEdge[] = [...edgeSet]
    .map((e) => {
      const [from, to] = e.split("\u0000");
      return { from: from as string, to: to as string };
    })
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
    if (node.type === "retrieval") {
      const collection = retrievalCollection(node);
      sources.push(
        collection
          ? { nodeId: node.id, kind: "retrieval", collection }
          : { nodeId: node.id, kind: "retrieval" },
      );
    } else if (node.type === "memory") {
      sources.push({ nodeId: node.id, kind: "memory-read" });
    } else if (node.type === "parallel") {
      for (const collection of ragProfileCollections(node)) {
        sources.push({ nodeId: node.id, kind: "retrieval", collection });
      }
    }
  }
  sources.sort(
    (a, b) =>
      cmp(a.nodeId, b.nodeId) ||
      cmp(a.kind, b.kind) ||
      cmp(a.collection ?? "", b.collection ?? ""),
  );

  // Sinks.
  const sinks: Array<{ nodeId: string; sink: IfcSink }> = [];
  for (const node of nodeById.values()) {
    if (node.type === "llm") {
      for (const provider of nodeProviders(node)) {
        sinks.push({ nodeId: node.id, sink: { kind: "provider", ref: provider } });
      }
      for (const tool of nodeToolRefs(node)) {
        sinks.push({ nodeId: node.id, sink: { kind: "tool", ref: tool } });
      }
    } else if (node.type === "tool") {
      for (const tool of nodeToolRefs(node)) {
        sinks.push({ nodeId: node.id, sink: { kind: "tool", ref: tool } });
      }
    } else if (node.type === "assistant-learn") {
      sinks.push({ nodeId: node.id, sink: { kind: "memory", ref: node.id } });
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
