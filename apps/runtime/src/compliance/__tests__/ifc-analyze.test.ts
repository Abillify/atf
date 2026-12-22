// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Case matrix for the IFC analyzer (WS23-T06, ADR 0077). One test per case
 * from the plan; every flow is synthetic (`acme`, `crm`, `example.test`).
 * The graph comes from the real builder (`ifc/graph.ts`) so the matrix also
 * guards the graph/analysis seam.
 */

import { describe, expect, it } from "bun:test";
import type { FlowDefinition } from "../../types/flow.js";
import { buildIfcGraph } from "../ifc/graph.js";
import {
  analyzeIfc,
  type IfcAnalysisInput,
  type IfcProof,
  type IfcProofSinkEntry,
} from "../ifc/analyze.js";
import type { CompliancePolicy } from "../policy-schema.js";

const CREATED = "2026-12-18T00:00:00.000Z";

function flow(partial: Partial<FlowDefinition> & { id: string }): FlowDefinition {
  return { name: partial.id, ...partial } as FlowDefinition;
}

function analyse(
  definition: FlowDefinition,
  overrides: Partial<IfcAnalysisInput> = {},
): IfcProof {
  return analyzeIfc({
    graph: buildIfcGraph(definition),
    flowDigest: "sha256:flow",
    tools: [],
    createdAt: CREATED,
    ...overrides,
  });
}

function sinkEntry(
  proof: IfcProof,
  kind: string,
  nodeId?: string,
): IfcProofSinkEntry | undefined {
  return proof.sinks.find(
    (s) => s.sink.kind === kind && (nodeId === undefined || s.nodeId === nodeId),
  );
}

const POLICY_WITH_COLLECTION: CompliancePolicy = {
  version: "1",
  failClosed: true,
  informationFlow: {
    forbiddenClasses: ["confidential", "personal"],
    collections: { acme_docs: ["confidential"] },
    enforcement: "off",
  },
};

/** retrieve(acme_docs) → answer(llm openai, tool crm/update). */
const RETRIEVE_TO_WRITE_TOOL = flow({
  id: "retrieve-write",
  dataClasses: ["internal"],
  nodes: [
    { id: "retrieve", type: "retrieval", config: { collection: "acme_docs" } },
    {
      id: "answer",
      type: "llm",
      llm: { provider: "ollama", model: "local" },
      tools: ["crm/update"],
    },
  ],
  edges: [{ source: "retrieve", target: "answer" }],
});

const EGRESS_INVENTORY = [
  { id: "crm/update", annotations: { readOnlyHint: false } },
];

describe("WS23-T06 case matrix", () => {
  it("retrieval (confidential) → write tool without approver rule: violated with witness", () => {
    const proof = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: EGRESS_INVENTORY,
    });
    expect(proof.verdict).toBe("violated");
    const s = sinkEntry(proof, "tool", "answer");
    expect(s?.status).toBe("violated");
    expect(s?.reachingClasses).toEqual(["confidential"]);
    expect(s?.witness).toEqual([
      "node:retrieve",
      "edge:retrieve->answer",
      "node:answer",
      "tool:crm/update",
    ]);
  });

  it("same flow with an approver rule for the tool: declassified (approval)", () => {
    const proof = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: EGRESS_INVENTORY,
      approvalRules: [
        { toolPattern: "crm/*", ref: "approval-rule:global:crm" },
      ],
    });
    const s = sinkEntry(proof, "tool", "answer");
    expect(s?.status).toBe("declassified");
    expect(s?.declassifiedBy).toEqual({
      kind: "approval",
      ref: "approval-rule:global:crm",
    });
    expect(proof.verdict).toBe("holds");
    expect(
      proof.runtimePreconditions.some((p) => p.includes("approval gate")),
    ).toBe(true);
  });

  it("read-only tool: allowed", () => {
    const proof = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: [{ id: "crm/update", annotations: { readOnlyHint: true } }],
    });
    expect(sinkEntry(proof, "tool", "answer")?.status).toBe("allowed");
    expect(proof.verdict).toBe("holds");
  });

  it("tool without annotations: egress, recorded in assumptions", () => {
    const proof = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: [{ id: "crm/update" }],
    });
    expect(sinkEntry(proof, "tool", "answer")?.status).toBe("violated");
    expect(proof.assumptions).toContain(
      "tool crm/update has no annotations: treated as egress",
    );
  });

  it("tool missing from the inventory: egress, recorded in assumptions", () => {
    const proof = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: [],
    });
    expect(sinkEntry(proof, "tool", "answer")?.status).toBe("violated");
    expect(proof.assumptions).toContain(
      "tool crm/update is not in the tool inventory: treated as egress (fail safe)",
    );
  });

  it("openWorldHint true despite readOnlyHint true: egress", () => {
    const proof = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: [
        {
          id: "crm/update",
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
      ],
    });
    expect(sinkEntry(proof, "tool", "answer")?.status).toBe("violated");
  });

  it("destructiveHint true despite readOnlyHint true: egress", () => {
    const proof = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: [
        {
          id: "crm/update",
          annotations: { readOnlyHint: true, destructiveHint: true },
        },
      ],
    });
    expect(sinkEntry(proof, "tool", "answer")?.status).toBe("violated");
  });

  it("class only in one parallel branch: other branch's sink stays allowed, merged sink violates", () => {
    // input → P(parallel: a=retrieval(acme_docs), b=transform) → answer(tool)
    const def = flow({
      id: "parallel-branch",
      dataClasses: ["internal"],
      nodes: [
        {
          id: "p",
          type: "parallel",
          parallelNodes: ["a", "b"],
        },
        { id: "a", type: "retrieval", config: { collection: "acme_docs" } },
        { id: "b", type: "tool", tools: ["crm/read"] },
        {
          id: "answer",
          type: "llm",
          llm: { provider: "ollama", model: "local" },
          tools: ["crm/update"],
        },
      ],
      // The graph builder reroutes the fan's outgoing edge to each child and
      // makes every child reach the merge — children need no explicit edges.
      edges: [
        { source: "a", target: "answer" },
        { source: "b", target: "answer" },
      ],
    });
    const proof = analyse(def, {
      policy: POLICY_WITH_COLLECTION,
      tools: [
        { id: "crm/read", annotations: { readOnlyHint: true } },
        { id: "crm/update", annotations: { readOnlyHint: false } },
      ],
    });
    // Branch b only carries `internal` → its sink is allowed.
    expect(sinkEntry(proof, "tool", "b")?.status).toBe("allowed");
    expect(sinkEntry(proof, "tool", "b")?.reachingClasses).toEqual([]);
    // After the merge, confidential reaches the answer tool → violated.
    expect(sinkEntry(proof, "tool", "answer")?.status).toBe("violated");
    expect(proof.verdict).toBe("violated");
  });

  it("sub-flow node with a sink is analysed (merged graph)", () => {
    // Sub-flows are merged before buildIfcGraph; a merged node carrying a
    // tool sink must be found like any other.
    const def = flow({
      id: "with-subflow",
      dataClasses: ["confidential"],
      nodes: [
        {
          id: "sub__extract",
          type: "tool",
          tools: ["crm/update"],
        },
      ],
      edges: [],
    });
    const proof = analyse(def, { tools: EGRESS_INVENTORY });
    const s = sinkEntry(proof, "tool", "sub__extract");
    expect(s?.status).toBe("violated");
    expect(s?.reachingClasses).toContain("confidential");
    expect(s?.witness?.[0]).toBe("input");
  });

  it("memory write is a sink, memory read is a source", () => {
    const def = flow({
      id: "memory-flow",
      dataClasses: ["confidential"],
      nodes: [
        { id: "mem", type: "memory", config: {} },
        { id: "learn", type: "assistant-learn", config: {} },
      ],
      edges: [{ source: "mem", target: "learn" }],
    });
    const proof = analyse(def, { tools: [] });
    const s = sinkEntry(proof, "memory", "learn");
    expect(s?.status).toBe("violated");
    expect(s?.reachingClasses).toContain("confidential");
    // The witness starts at the memory-read source (shortest path).
    expect(s?.witness?.[0]).toBe("node:mem");
    expect(proof.verdict).toBe("violated");
  });

  it("non-local provider not permitted for the class: violated, kind provider", () => {
    const def = flow({
      id: "provider-flow",
      dataClasses: ["confidential"],
      nodes: [
        {
          id: "gen",
          type: "llm",
          llm: { provider: "openai", model: "gpt-test" },
        },
      ],
      edges: [],
    });
    const policy: CompliancePolicy = {
      version: "1",
      failClosed: true,
      dataRules: [
        {
          dataClass: "confidential",
          allowedProviders: [{ provider: "anthropic" }],
        },
      ],
    };
    const proof = analyse(def, { policy, tools: [] });
    const s = sinkEntry(proof, "provider", "gen");
    expect(s?.status).toBe("violated");
    expect(s?.reachingClasses).toEqual(["confidential"]);
    expect(proof.verdict).toBe("violated");
  });

  it("permitted provider for the class: allowed", () => {
    const def = flow({
      id: "provider-ok",
      dataClasses: ["confidential"],
      nodes: [
        {
          id: "gen",
          type: "llm",
          llm: { provider: "anthropic", model: "claude-test" },
        },
      ],
      edges: [],
    });
    const policy: CompliancePolicy = {
      version: "1",
      failClosed: true,
      dataRules: [
        {
          dataClass: "confidential",
          allowedProviders: [{ provider: "anthropic" }],
        },
      ],
    };
    const proof = analyse(def, { policy, tools: [] });
    expect(sinkEntry(proof, "provider", "gen")?.status).toBe("allowed");
    expect(proof.verdict).toBe("holds");
  });

  it("flow declaring only public: holds", () => {
    const def = flow({
      id: "public-only",
      dataClasses: ["public"],
      nodes: [
        {
          id: "answer",
          type: "llm",
          llm: { provider: "openai", model: "gpt-test" },
          tools: ["crm/update"],
        },
      ],
      edges: [],
    });
    const proof = analyse(def, { tools: [] });
    expect(proof.verdict).toBe("holds");
    for (const s of proof.sinks) {
      expect(s.reachingClasses).toEqual([]);
      expect(s.status).toBe("allowed");
    }
  });

  it("undeclared flow dataClasses: all classes, fail safe, recorded", () => {
    const def = flow({
      id: "undeclared",
      nodes: [
        { id: "answer", type: "tool", tools: ["crm/update"] },
      ],
      edges: [],
    });
    const proof = analyse(def, { tools: [] });
    expect(proof.verdict).toBe("violated");
    expect(
      proof.assumptions.some((a) => a.includes("no dataClasses")),
    ).toBe(true);
    expect(sinkEntry(proof, "tool", "answer")?.reachingClasses.length).toBe(
      proof.forbiddenClasses.length,
    );
  });

  it("PII vault tokenizes personal-only egress: declassified (pii-vault)", () => {
    const def = flow({
      id: "pii-flow",
      dataClasses: ["personal"],
      nodes: [{ id: "call", type: "tool", tools: ["crm/update"] }],
      edges: [],
    });
    const proof = analyse(def, {
      tools: EGRESS_INVENTORY,
      piiVault: { enabled: true, scope: "messages+context", failMode: "closed" },
    });
    const s = sinkEntry(proof, "tool", "call");
    expect(s?.status).toBe("declassified");
    expect(s?.declassifiedBy?.kind).toBe("pii-vault");
    expect(proof.verdict).toBe("holds");
  });

  it("PII vault does not declassify when the tool de-tokenizes", () => {
    const def = flow({
      id: "pii-detok",
      dataClasses: ["personal"],
      nodes: [{ id: "call", type: "tool", tools: ["crm/update"] }],
      edges: [],
    });
    const proof = analyse(def, {
      tools: EGRESS_INVENTORY,
      piiVault: { enabled: true, scope: "messages+context", failMode: "closed", detokenizeTools: ["crm/update"] },
    });
    expect(sinkEntry(proof, "tool", "call")?.status).toBe("violated");
  });

  it("PII vault does not declassify mixed classes", () => {
    const def = flow({
      id: "pii-mixed",
      dataClasses: ["personal", "confidential"],
      nodes: [{ id: "call", type: "tool", tools: ["crm/update"] }],
      edges: [],
    });
    const proof = analyse(def, {
      tools: EGRESS_INVENTORY,
      piiVault: { enabled: true, scope: "messages+context", failMode: "closed" },
    });
    expect(sinkEntry(proof, "tool", "call")?.status).toBe("violated");
  });

  it("determinism: same inputs → byte-identical document; createdAt excluded", () => {
    const args = (): IfcAnalysisInput => ({
      graph: buildIfcGraph(RETRIEVE_TO_WRITE_TOOL),
      flowDigest: "sha256:flow",
      policy: POLICY_WITH_COLLECTION,
      tools: EGRESS_INVENTORY,
      createdAt: CREATED,
    });
    const a = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: EGRESS_INVENTORY,
    });
    const b = analyzeIfc(args());
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const c = analyzeIfc({ ...args(), createdAt: "2020-01-01T00:00:00.000Z" });
    expect(JSON.stringify({ ...c, createdAt: a.createdAt })).toBe(
      JSON.stringify(a),
    );
  });

  it("digests: policy null vs set differ; tool order does not matter", () => {
    const base = analyse(RETRIEVE_TO_WRITE_TOOL, { tools: [] });
    const withPolicy = analyse(RETRIEVE_TO_WRITE_TOOL, {
      policy: POLICY_WITH_COLLECTION,
      tools: [],
    });
    expect(base.policyDigest).not.toBe(withPolicy.policyDigest);
    const t1 = analyse(RETRIEVE_TO_WRITE_TOOL, {
      tools: [
        { id: "a/tool", annotations: { readOnlyHint: true } },
        { id: "b/tool", annotations: { readOnlyHint: true } },
      ],
    });
    const t2 = analyse(RETRIEVE_TO_WRITE_TOOL, {
      tools: [
        { id: "b/tool", annotations: { readOnlyHint: true } },
        { id: "a/tool", annotations: { readOnlyHint: true } },
      ],
    });
    expect(t1.toolInventoryDigest).toBe(t2.toolInventoryDigest);
  });
});
