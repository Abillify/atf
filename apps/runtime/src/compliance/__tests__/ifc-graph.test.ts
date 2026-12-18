// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";

import type { FlowDefinition, FlowNode } from "../../types/flow.js";
import {
  buildAdjacency,
  buildIfcGraph,
  IFC_INPUT_NODE,
} from "../ifc/graph.js";

function flow(
  id: string,
  nodes: FlowNode[],
  edges: FlowDefinition["edges"],
  extra: Partial<FlowDefinition> = {},
): FlowDefinition {
  return { id, name: id, nodes, edges, ...extra } as FlowDefinition;
}

function edge(source: string, target: string): FlowDefinition["edges"][number] {
  return { source, target };
}

function edgePairs(graph: ReturnType<typeof buildIfcGraph>): string[] {
  return graph.edges.map((e) => `${e.from}->${e.to}`);
}

describe("buildIfcGraph", () => {
  test("linear flow: input points at the entry, sinks and sources found", () => {
    const g = buildIfcGraph(
      flow(
        "linear",
        [
          { id: "retrieve", type: "retrieval", config: { collection: "docs" } },
          {
            id: "answer",
            type: "llm",
            llm: { provider: "openai", model: "gpt" },
            tools: ["crm/update"],
          },
        ],
        [edge("retrieve", "answer")],
        { dataClasses: ["personal", "confidential"] },
      ),
    );
    expect(g.flowDataClasses).toEqual(["confidential", "personal"]);
    // input -> retrieve -> answer, no other edges
    expect(edgePairs(g)).toContain(`${IFC_INPUT_NODE}->retrieve`);
    expect(edgePairs(g)).toContain("retrieve->answer");
    expect(g.edges).toHaveLength(2);
    expect(g.sources).toEqual([
      { nodeId: IFC_INPUT_NODE, kind: "input" },
      { nodeId: "retrieve", kind: "retrieval", collection: "docs" },
    ]);
    expect(g.sinks).toEqual([
      { nodeId: "answer", sink: { kind: "provider", ref: "openai" } },
      { nodeId: "answer", sink: { kind: "tool", ref: "crm/update" } },
    ]);
  });

  test("router with two targets: edges kept unconditionally (no eval)", () => {
    const g = buildIfcGraph(
      flow(
        "router",
        [
          { id: "gate", type: "router" },
          { id: "a", type: "llm", llm: { provider: "p", model: "m" } },
          { id: "b", type: "llm", llm: { provider: "p", model: "m" } },
        ],
        [
          edge("gate", "a"),
          { ...edge("gate", "b"), conditions: "classification.x == 'y'" },
        ],
      ),
    );
    // Both router edges survive — conditions are NOT evaluated.
    expect(edgePairs(g)).toContain("gate->a");
    expect(edgePairs(g)).toContain("gate->b");
    expect(edgePairs(g)).toContain(`${IFC_INPUT_NODE}->gate`);
  });

  test("parallel: incoming rerouted to children, children reach successors", () => {
    const g = buildIfcGraph(
      flow(
        "par",
        [
          {
            id: "fan",
            type: "parallel",
            parallelNodes: ["left", { node: "right", condition: "x" }],
          },
          { id: "left", type: "llm", llm: { provider: "p", model: "m" } },
          { id: "right", type: "tool", tools: ["srv/tool"] },
          { id: "merge", type: "llm", llm: { provider: "p", model: "m" } },
        ],
        [edge("fan", "merge")],
      ),
    );
    const pairs = edgePairs(g);
    // fan's outgoing edge to merge is reachable from each child...
    expect(pairs).toContain("left->merge");
    expect(pairs).toContain("right->merge");
    // ...and the fan node itself is no longer on the main path.
    expect(pairs).not.toContain("fan->merge");
    // children have no incoming besides expansion -> they are entries.
    expect(pairs).toContain(`${IFC_INPUT_NODE}->left`);
    expect(pairs).toContain(`${IFC_INPUT_NODE}->right`);
  });

  test("parallel ragProfiles collections become retrieval sources", () => {
    const g = buildIfcGraph(
      flow(
        "rag",
        [
          {
            id: "fan",
            type: "parallel",
            config: {
              ragProfiles: {
                profiles: {
                  a: [{ collection: "docs-a" }],
                  b: [{ collection: "docs-b" }, { collection: "docs-a" }],
                },
                shared: [{ collection: "common" }],
              },
            },
          },
        ],
        [],
      ),
    );
    const cols = g.sources
      .filter((s) => s.kind === "retrieval")
      .map((s) => s.collection);
    expect(cols).toEqual(["common", "docs-a", "docs-b"]);
  });

  test("agent-harness: allowlist delegation edges added, targets reach successors", () => {
    const g = buildIfcGraph(
      flow(
        "harness",
        [
          {
            id: "h",
            type: "agent-harness",
            config: { allowlist: ["worker"] },
          },
          { id: "worker", type: "tool", tools: ["srv/write"] },
          { id: "after", type: "llm", llm: { provider: "p", model: "m" } },
        ],
        [edge("h", "after")],
      ),
    );
    const pairs = edgePairs(g);
    expect(pairs).toContain("h->worker");
    expect(pairs).toContain("worker->after");
    expect(pairs).toContain("h->after");
  });

  test("cycle: terminates, edges preserved", () => {
    const g = buildIfcGraph(
      flow(
        "cycle",
        [
          { id: "a", type: "llm", llm: { provider: "p", model: "m" } },
          { id: "b", type: "llm", llm: { provider: "p", model: "m" } },
        ],
        [edge("a", "b"), edge("b", "a")],
      ),
    );
    expect(edgePairs(g)).toContain("a->b");
    expect(edgePairs(g)).toContain("b->a");
    // Neither node has a free incoming (both are in the cycle), so input has
    // no entry edge — the graph still builds (no infinite loop).
    expect(edgePairs(g).some((p) => p.startsWith(`${IFC_INPUT_NODE}->`))).toBe(
      false,
    );
  });

  test("sub-flow merged as ordinary nodes: sinks inside are discovered", () => {
    // The parser merges sub-flows into flat nodes before this module runs, so
    // a merged sub-flow node with a tool is just a tool node here.
    const g = buildIfcGraph(
      flow(
        "with-subflow",
        [
          { id: "main", type: "llm", llm: { provider: "p", model: "m" } },
          { id: "sub-tool", type: "tool", tools: ["sub/egress"] },
        ],
        [edge("main", "sub-tool")],
      ),
    );
    expect(g.sinks).toContainEqual({
      nodeId: "sub-tool",
      sink: { kind: "tool", ref: "sub/egress" },
    });
  });

  test("llm node: overrides tools and providers, codeMode tools collected", () => {
    const g = buildIfcGraph(
      flow(
        "llm-refs",
        [
          {
            id: "n",
            type: "llm",
            llm: { provider: "openai", model: "gpt" },
            tools: ["base/tool"],
            overrides: [
              { whenClass: "A", tools: ["ovr/tool"] },
              { whenClass: "B", llm: { provider: "bedrock", model: "m" } },
            ],
            config: { codeMode: { enabled: true, tools: ["code/tool"] } },
          },
        ],
        [],
      ),
    );
    const toolRefs = g.sinks
      .filter((s) => s.sink.kind === "tool")
      .map((s) => s.sink.ref);
    expect(toolRefs).toEqual(["base/tool", "code/tool", "ovr/tool"]);
    const providers = g.sinks
      .filter((s) => s.sink.kind === "provider")
      .map((s) => s.sink.ref);
    expect(providers).toEqual(["bedrock", "openai"]);
  });

  test("codeMode disabled: its tools are NOT sinks", () => {
    const g = buildIfcGraph(
      flow(
        "codemode-off",
        [
          {
            id: "n",
            type: "llm",
            llm: { provider: "p", model: "m" },
            config: { codeMode: { enabled: false, tools: ["code/tool"] } },
          },
        ],
        [],
      ),
    );
    expect(g.sinks.some((s) => s.sink.ref === "code/tool")).toBe(false);
  });

  test("memory node is a source; assistant-learn is a memory sink", () => {
    const g = buildIfcGraph(
      flow(
        "mem",
        [
          { id: "recall", type: "memory" },
          { id: "learn", type: "assistant-learn" },
        ],
        [edge("recall", "learn")],
      ),
    );
    expect(g.sources).toContainEqual({
      nodeId: "recall",
      kind: "memory-read",
    });
    expect(g.sinks).toContainEqual({
      nodeId: "learn",
      sink: { kind: "memory", ref: "learn" },
    });
  });

  test("trigger node is inbound: no sink, entry from input", () => {
    const g = buildIfcGraph(
      flow(
        "trig",
        [
          { id: "t", type: "trigger" },
          { id: "answer", type: "llm", llm: { provider: "p", model: "m" } },
        ],
        [edge("t", "answer")],
      ),
    );
    expect(g.sinks.some((s) => s.nodeId === "t")).toBe(false);
    expect(edgePairs(g)).toContain(`${IFC_INPUT_NODE}->t`);
  });

  test("determinism: same definition twice yields identical graphs", () => {
    const make = (): FlowDefinition =>
      flow(
        "det",
        [
          { id: "b", type: "tool", tools: ["z/tool", "a/tool"] },
          {
            id: "a",
            type: "llm",
            llm: { provider: "p", model: "m" },
            tools: ["m/tool", "a/tool"],
          },
        ],
        [edge("a", "b")],
        { dataClasses: ["personal", "personal", "financial"] },
      );
    expect(buildIfcGraph(make())).toEqual(buildIfcGraph(make()));
    // And the JSON serialisation is byte-identical.
    expect(JSON.stringify(buildIfcGraph(make()))).toBe(
      JSON.stringify(buildIfcGraph(make())),
    );
  });

  test("buildAdjacency: successors sorted, all nodes present", () => {
    const g = buildIfcGraph(
      flow(
        "adj",
        [
          { id: "a", type: "llm", llm: { provider: "p", model: "m" } },
          { id: "b", type: "llm", llm: { provider: "p", model: "m" } },
        ],
        [edge("a", "b")],
      ),
    );
    const adj = buildAdjacency(g);
    expect(adj.get("a")).toEqual(["b"]);
    expect(adj.get("b")).toEqual([]);
    expect(adj.has(IFC_INPUT_NODE)).toBe(true);
  });
});
