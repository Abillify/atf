// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Soundness of the static information-flow proof (ADR 0077: "no false
 * negatives"). Every flow here really moves a forbidden class to a sink at run
 * time, so a "holds" verdict would be wrong. The cases are the ways a node
 * reaches a model, a tool or another node without the flow file spelling it
 * out as `llm` node + edge.
 */

import { describe, expect, test } from "bun:test";
import type { FlowDefinition, FlowNode, LlmConfig } from "../../types/flow.js";
import type { IfcToolInfo } from "../ifc/analyze.js";
import { IFC_UNRESOLVED_MODEL } from "../ifc/node-facts.js";
import { proveFlow, type ProveFlowInput } from "../ifc/prove-flow.js";
import type { CompliancePolicy } from "../policy-schema.js";

const CLOUD: LlmConfig = { provider: "openai", model: "gpt" };
const LOCAL: LlmConfig = { provider: "ollama", model: "local" };

/** `confidential` may only be processed locally; `cases` holds such data. */
const POLICY = {
  version: "1",
  dataRules: [{ dataClass: "confidential", allowedProviders: [{ provider: "ollama" }] }],
  informationFlow: { collections: { cases: ["confidential"], faq: ["public"] } },
} as unknown as CompliancePolicy;

const TOOLS: IfcToolInfo[] = [
  { id: "crm/update", annotations: { readOnlyHint: false } },
  { id: "vectorsearch/search", annotations: { readOnlyHint: true } },
];

interface Edge {
  source: string;
  target: string;
  conditions?: string;
}

function prove(
  nodes: FlowNode[],
  edges: Edge[] = [],
  input: Partial<ProveFlowInput> & { dataClasses?: FlowDefinition["dataClasses"] } = {},
) {
  const { dataClasses = ["public"], ...rest } = input;
  return proveFlow({
    flow: { id: "f", name: "f", dataClasses, nodes, edges } as FlowDefinition,
    flowDigest: "sha256:f",
    policy: POLICY,
    tools: TOOLS,
    createdAt: "2026-12-20T00:00:00.000Z",
    ...rest,
  });
}

/** `"<node>-><ref>"` of every violated sink. */
function violated(proof: ReturnType<typeof prove>): string[] {
  return proof.sinks
    .filter((s) => s.status === "violated")
    .map((s) => `${s.nodeId}->${s.sink.ref}`);
}

const RETRIEVE: FlowNode = { id: "r", type: "retrieval", config: { collection: "cases" } };
const WRITE: FlowNode = { id: "w", type: "tool", tools: ["crm/update"] };

describe("every node that calls a model is a provider sink", () => {
  const cases: Array<[string, FlowNode]> = [
    ["classifier", { id: "n", type: "classifier", llm: CLOUD }],
    ["plan", { id: "n", type: "plan", llm: CLOUD }],
    ["agent-harness planner from llm", { id: "n", type: "agent-harness", llm: CLOUD }],
    [
      "agent-harness plannerLlm",
      { id: "n", type: "agent-harness", config: { plannerLlm: CLOUD } },
    ],
    [
      "agent-harness progress narrator",
      {
        id: "n",
        type: "agent-harness",
        config: { plannerless: true, progressNarrator: { llm: CLOUD } },
      },
    ],
    [
      "RAG compression of a parallel node",
      { id: "n", type: "parallel", config: { ragCompression: { enabled: true, llm: CLOUD } } },
    ],
    [
      "pool member",
      {
        id: "n",
        type: "llm",
        llm: { ...LOCAL, pool: { strategy: "fallback", candidates: [LOCAL, CLOUD] } },
      },
    ],
    [
      "cascade escalation",
      { id: "n", type: "llm", llm: LOCAL, config: { cascade: { escalateTo: CLOUD } } },
    ],
    [
      "history summariser",
      { id: "n", type: "llm", llm: LOCAL, config: { historyCompression: { llm: CLOUD } } },
    ],
    [
      "media tool",
      { id: "n", type: "llm", llm: LOCAL, config: { mediaTools: [{ name: "draw", llm: CLOUD }] } },
    ],
    ["node type registered by a plugin", { id: "n", type: "acme-agent", llm: CLOUD }],
  ];
  for (const [name, node] of cases) {
    test(name, () => {
      const proof = prove([node], [], { dataClasses: ["confidential"] });
      expect(proof.verdict).toBe("violated");
      expect(violated(proof)).toContain("n->openai");
    });
  }

  test("model-free nodes ignore an llm field and model-like tool arguments", () => {
    const proof = prove(
      [
        { id: "route", type: "router", llm: CLOUD },
        {
          id: "look",
          type: "tool",
          tools: ["vectorsearch/search"],
          config: { args: { provider: "openai", model: "x", collection: "faq" } },
        },
      ],
      [{ source: "route", target: "look" }],
      { dataClasses: ["confidential"] },
    );
    expect(proof.sinks.filter((s) => s.sink.kind === "provider")).toEqual([]);
    expect(proof.verdict).toBe("holds");
  });
});

describe("models the flow file does not name", () => {
  const NO_MODEL: FlowNode = { id: "n", type: "llm" };

  test("the default model is the sink of a node without a model", () => {
    const run = (defaultLlm: LlmConfig) =>
      prove([NO_MODEL], [], {
        dataClasses: ["confidential"],
        deploymentModels: { defaultLlm },
      });
    expect(violated(run(CLOUD))).toEqual(["n->openai"]);
    const local = run(LOCAL);
    expect(local.verdict).toBe("holds");
    // A signed proof names what it was computed with.
    expect(local.runtimePreconditions.some((p) => p.includes("DEFAULT_LLM"))).toBe(true);
  });

  test("an unknown default never holds for a regulated class", () => {
    const proof = prove([NO_MODEL], [], { dataClasses: ["confidential"] });
    expect(violated(proof)).toEqual([`n->${IFC_UNRESOLVED_MODEL}`]);
    expect(proof.assumptions.some((a) => a.includes("provider is not known"))).toBe(true);
  });

  test("an unexpanded shortcut is not a known provider", () => {
    const proof = prove(
      [{ id: "n", type: "llm", llm: { shortcut: "fast" } as unknown as LlmConfig }],
      [],
      { dataClasses: ["confidential"], deploymentModels: { defaultLlm: LOCAL } },
    );
    expect(violated(proof)).toEqual([`n->${IFC_UNRESOLVED_MODEL}`]);
  });

  test("the deployment's fallback models are sinks of llm and plan nodes", () => {
    for (const type of ["llm", "plan"]) {
      const proof = prove([{ id: "n", type, llm: LOCAL }], [], {
        dataClasses: ["confidential"],
        deploymentModels: { fallbackLlms: [CLOUD] },
      });
      expect(violated(proof)).toEqual(["n->openai"]);
    }
  });
});

describe("data that moves without an explicit edge", () => {
  const ragProfiles = { default: "d", profiles: { d: [{ collection: "cases" }] } };

  test("RAG results of a parallel node reach its successors, with or without children", () => {
    for (const parallelNodes of [[], ["k"]]) {
      const proof = prove(
        [
          { id: "p", type: "parallel", parallelNodes, config: { ragProfiles } },
          { id: "k", type: "llm", llm: CLOUD },
          WRITE,
        ],
        [{ source: "p", target: "w" }],
      );
      // The child runs next to the retrieval and does not see its results.
      expect(violated(proof)).toEqual(["w->crm/update"]);
    }
  });

  test("agent-harness: the result of one target reaches another and the planner", () => {
    const proof = prove([
      {
        id: "h",
        type: "agent-harness",
        llm: CLOUD,
        config: { allowlist: ["r", "w"] },
      },
      RETRIEVE,
      WRITE,
    ]);
    expect(violated(proof)).toEqual(["h->openai", "w->crm/update"]);
    const write = proof.sinks.find((s) => s.nodeId === "w");
    expect(write?.witness).toEqual([
      "node:r",
      "edge:r->h",
      "node:h",
      "edge:h->w",
      "node:w",
      "tool:crm/update",
    ]);
  });

  test("agent-harness: the verifier is not on the allowlist but sees the findings", () => {
    const proof = prove([
      {
        id: "h",
        type: "agent-harness",
        config: {
          plannerless: true,
          allowlist: ["r"],
          verification: { target: "v", passSignal: "PASS" },
        },
      },
      RETRIEVE,
      { id: "v", type: "llm", llm: CLOUD },
    ]);
    expect(violated(proof)).toEqual(["v->openai"]);
  });

  test("a fallback node runs in place of the failed node", () => {
    const proof = prove(
      [
        RETRIEVE,
        {
          id: "a",
          type: "llm",
          llm: LOCAL,
          config: { errorStrategy: "fallback", fallbackNodeId: "b" },
        },
        { id: "b", type: "llm", llm: CLOUD },
      ],
      [{ source: "r", target: "a" }],
    );
    expect(violated(proof)).toEqual(["b->openai"]);
  });

  test("a loop without a free entry still receives the user request", () => {
    const proof = prove(
      [
        { id: "a", type: "llm", llm: LOCAL },
        { id: "b", type: "tool", tools: ["crm/update"] },
      ],
      [
        { source: "a", target: "b" },
        { source: "b", target: "a", conditions: "classification.retry == 'yes'" },
      ],
      { dataClasses: ["confidential"] },
    );
    expect(violated(proof)).toEqual(["b->crm/update"]);
  });

  test("nested containers do not depend on the order in the file", () => {
    const nodes: FlowNode[] = [
      { id: "inner", type: "parallel", parallelNodes: ["r"] },
      { id: "outer", type: "parallel", parallelNodes: ["inner"] },
      RETRIEVE,
      WRITE,
    ];
    const edges = [{ source: "outer", target: "w" }];
    for (const order of [nodes, [...nodes].reverse()]) {
      expect(violated(prove(order, edges))).toEqual(["w->crm/update"]);
    }
  });
});

describe("collections read through tools", () => {
  const agent = (config: Record<string, unknown>): FlowNode => ({
    id: "n",
    type: "llm",
    llm: CLOUD,
    tools: ["vectorsearch/search"],
    config,
  });

  test("a pinned collection carries its classes", () => {
    const pin = (collection: string) =>
      prove([agent({ toolArgs: { "vectorsearch/*": { collection } } })]);
    expect(violated(pin("cases"))).toEqual(["n->openai"]);
    expect(pin("faq").verdict).toBe("holds");
  });

  test("a collection chosen at run time may be any annotated one", () => {
    for (const config of [
      {},
      { toolArgs: { "vectorsearch/search": { collection: "{{context.kb}}" } } },
    ]) {
      const proof = prove([agent(config)]);
      expect(violated(proof)).toEqual(["n->openai"]);
      expect(proof.assumptions.some((a) => a.includes("without a fixed collection"))).toBe(true);
    }
  });

  test("a tool node reads the collection in config.args", () => {
    const proof = prove(
      [
        {
          id: "look",
          type: "tool",
          tools: ["vectorsearch/search"],
          config: { args: { collection: "cases" } },
        },
        { id: "n", type: "llm", llm: CLOUD },
      ],
      [{ source: "look", target: "n" }],
    );
    expect(violated(proof)).toEqual(["n->openai"]);
  });
});

describe("calls outside the approval gate", () => {
  test("an approver rule does not release a toolContext lookup", () => {
    const proof = prove(
      [
        {
          id: "n",
          type: "llm",
          llm: LOCAL,
          tools: ["crm/update"],
          config: {
            toolContext: {
              server: "crm",
              tool: "lookup",
              pre: { match: ["*"], queryTemplate: "{{args}}" },
            },
          },
        },
      ],
      [],
      {
        dataClasses: ["confidential"],
        globalApprovalPatterns: ["crm/*"],
        piiVault: { enabled: true },
      },
    );
    expect(violated(proof)).toEqual(["n->crm/lookup"]);
    expect(proof.sinks.find((s) => s.sink.ref === "crm/update")?.status).toBe("declassified");
  });
});

describe("the PII vault releases only what it really tokenized", () => {
  const PERSONAL = {
    version: "1",
    informationFlow: { collections: { cases: ["personal"], faq: ["public"] } },
  } as unknown as CompliancePolicy;
  const STRICT = { enabled: true, scope: "messages+context", failMode: "closed" } as const;
  const RETRIEVE_THEN_WRITE = {
    nodes: [RETRIEVE, WRITE],
    edges: [{ source: "r", target: "w" }],
  };
  type Vault = NonNullable<ProveFlowInput["piiVault"]>;
  const verdict = (
    piiVault: Vault,
    { nodes, edges = [] }: { nodes: FlowNode[]; edges?: Edge[] },
    dataClasses: FlowDefinition["dataClasses"] = ["personal"],
  ) => prove(nodes, edges, { policy: PERSONAL, dataClasses, piiVault }).verdict;

  test("the request is covered in either scope", () => {
    for (const scope of ["messages", "messages+context"] as const) {
      expect(verdict({ ...STRICT, scope }, { nodes: [WRITE] })).toBe("holds");
    }
  });

  test("retrieved text is covered only with the context scope", () => {
    const run = (vault: Vault) => verdict(vault, RETRIEVE_THEN_WRITE, ["public"]);
    expect(run({ ...STRICT, scope: "messages" })).toBe("violated");
    expect(run({ enabled: true, failMode: "closed" })).toBe("violated");
    expect(run(STRICT)).toBe("holds");
  });

  test("a detector that fails open releases nothing", () => {
    expect(verdict({ ...STRICT, failMode: "open" }, { nodes: [WRITE] })).toBe("violated");
    expect(verdict({ enabled: true, scope: "messages+context" }, { nodes: [WRITE] })).toBe(
      "violated",
    );
  });

  test("tool results reach the next call, inside one node and across nodes", () => {
    const loop: FlowNode = {
      id: "n",
      type: "llm",
      llm: LOCAL,
      tools: ["vectorsearch/search", "crm/update"],
      config: { toolArgs: { "vectorsearch/search": { collection: "faq" } } },
    };
    const lookUp: FlowNode = {
      id: "look",
      type: "tool",
      tools: ["vectorsearch/search"],
      config: { args: { collection: "faq" } },
    };
    const chain = { nodes: [lookUp, WRITE], edges: [{ source: "look", target: "w" }] };
    for (const flow of [{ nodes: [loop] }, chain]) {
      expect(verdict({ ...STRICT, scope: "messages" }, flow)).toBe("violated");
      expect(verdict(STRICT, flow)).toBe("holds");
    }
  });

  test("memory and the RAG profiles of a parallel node are never covered", () => {
    const memory: FlowNode = { id: "m", type: "memory" };
    expect(
      verdict(STRICT, { nodes: [memory, WRITE], edges: [{ source: "m", target: "w" }] }),
    ).toBe("violated");
    const parallel: FlowNode = {
      id: "p",
      type: "parallel",
      config: { ragProfiles: { shared: [{ id: "a", collection: "cases" }] } },
    };
    expect(
      verdict(STRICT, { nodes: [parallel, WRITE], edges: [{ source: "p", target: "w" }] }),
    ).toBe("violated");
  });

  test("the document says why the vault was not counted", () => {
    const { assumptions } = prove([RETRIEVE, WRITE], [{ source: "r", target: "w" }], {
      policy: PERSONAL,
      piiVault: { ...STRICT, scope: "messages" },
    });
    expect(assumptions.some((a) => a.includes("PII_VAULT_SCOPE=messages"))).toBe(true);
  });
});
