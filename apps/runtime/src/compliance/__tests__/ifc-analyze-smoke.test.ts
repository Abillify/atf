// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Smoke tests for the IFC analyzer (WS23-T05). The full case matrix is
 * WS23-T06 (`ifc-analyze.test.ts`); these here only prove the module wires
 * graph, policy and inventory into a well-formed proof document.
 */

import { describe, expect, it } from "bun:test";
import type { FlowDefinition } from "../../types/flow.js";
import { buildIfcGraph } from "../ifc/graph.js";
import { analyzeIfc, DEFAULT_FORBIDDEN_CLASSES } from "../ifc/analyze.js";

const FLOW: FlowDefinition = {
  id: "smoke-flow",
  version: 1,
  dataClasses: ["confidential"],
  nodes: [
    { id: "retrieve", type: "retrieval", config: { collection: "acme_docs" } },
    {
      id: "answer",
      type: "llm",
      llm: { provider: "openai", model: "gpt-test" },
      tools: ["crm/update"],
    },
  ],
  edges: [{ source: "retrieve", target: "answer" }],
} as unknown as FlowDefinition;

describe("analyzeIfc (smoke)", () => {
  it("produces a well-formed proof with a violation for the naive flow", () => {
    const proof = analyzeIfc({
      graph: buildIfcGraph(FLOW),
      flowDigest: "sha256:test",
      tools: [],
      createdAt: "2026-12-18T00:00:00.000Z",
    });
    expect(proof.schema).toBe("atf.ifc-proof/1");
    expect(proof.flowId).toBe("smoke-flow");
    expect(proof.verdict).toBe("violated");
    expect(proof.forbiddenClasses).toEqual([
      ...DEFAULT_FORBIDDEN_CLASSES,
    ].sort());
    const toolSink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(toolSink?.status).toBe("violated");
    expect(toolSink?.reachingClasses).toContain("confidential");
    // Shortest witness: the retrieval node is itself a source (unannotated
    // collection falls back to the flow classes), so the path starts there.
    expect(toolSink?.witness).toEqual([
      "node:retrieve",
      "edge:retrieve->answer",
      "node:answer",
      "tool:crm/update",
    ]);
    expect(proof.runtimePreconditions.length).toBeGreaterThanOrEqual(2);
    expect(proof.createdAt).toBe("2026-12-18T00:00:00.000Z");
  });

  it("holds when the only tool is read-only", () => {
    const proof = analyzeIfc({
      graph: buildIfcGraph(FLOW),
      flowDigest: "sha256:test",
      tools: [{ id: "crm/update", annotations: { readOnlyHint: true } }],
      createdAt: "2026-12-18T00:00:00.000Z",
    });
    const toolSink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(toolSink?.status).toBe("allowed");
    // The provider sink is unregulated without dataRules → holds.
    expect(proof.verdict).toBe("holds");
    expect(
      proof.assumptions.some((a) => a.includes("unregulated")),
    ).toBe(true);
  });
});
