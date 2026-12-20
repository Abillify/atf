// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for the bounded field search (T6.2) — `src/graph/field-search.ts`.
 *
 * Pure tests: the whitelist and its bounds, that only author-set fields are
 * varied, grid filtering against hard bounds, the churn warn/block pair
 * staying consistent, the round-robin budget, and the
 * `metadata.$include.patches` output shape. The optimizer pipeline
 * integration lives in `flow-optimizer-field-search.test.ts`.
 */

import { describe, test, expect } from "bun:test";
import {
  OPTIMIZABLE_FIELDS,
  planFieldCandidates,
  planCompoundCandidates,
  includePatchFromEdits,
  type SingleFieldWinner,
} from "../field-search.js";
import type { StructuralEdit } from "../prompt-variant-generator.js";
import type { FlowDefinition } from "../../types/flow.js";

function flowWith(nodes: FlowDefinition["nodes"]): FlowDefinition {
  return {
    id: "patched-flow",
    name: "Patched Flow",
    nodes,
    edges: [],
  };
}

describe("OPTIMIZABLE_FIELDS — the whitelist (T6.2)", () => {
  test("contains exactly the planned fields with the planned bounds", () => {
    const byKey = new Map(OPTIMIZABLE_FIELDS.map((f) => [f.key, f]));
    expect([...byKey.keys()].sort()).toEqual(
      [
        "historyCompression.thresholdRatio",
        "maxToolSteps",
        "toolLoopGuard.churnBlockAt",
        "toolLoopGuard.churnWarnAt",
        "toolResultBudget.perResultChars",
        "toolResultBudget.perTurnChars",
        "topK",
      ].sort(),
    );
    // Bounds from the plan.
    expect(byKey.get("maxToolSteps")?.min).toBe(1);
    expect(byKey.get("maxToolSteps")?.max).toBe(64);
    expect(byKey.get("historyCompression.thresholdRatio")?.min).toBe(0.5);
    expect(byKey.get("historyCompression.thresholdRatio")?.max).toBe(0.9);
    expect(byKey.get("topK")?.min).toBe(1);
    expect(byKey.get("topK")?.max).toBe(50);
    expect(byKey.get("topK")?.nodeTypes).toEqual(["retrieval"]);
  });

  test("every grid value respects its field's bounds and integrality", () => {
    for (const field of OPTIMIZABLE_FIELDS) {
      for (const value of field.grid) {
        expect(value).toBeGreaterThanOrEqual(field.min);
        expect(value).toBeLessThanOrEqual(field.max);
        if (field.integer) expect(Number.isInteger(value)).toBe(true);
      }
    }
  });
});

describe("planFieldCandidates", () => {
  test("unset fields are skipped — an author never set them", () => {
    const flow = flowWith([
      { id: "responder", type: "llm", systemPrompt: "Answer." },
    ]);
    expect(planFieldCandidates(flow)).toEqual([]);
  });

  test("only whitelisted fields are considered", () => {
    const flow = flowWith([
      {
        id: "responder",
        type: "llm",
        config: { temperature: 0.9, someUnknownKnob: 3 },
      },
    ]);
    expect(planFieldCandidates(flow)).toEqual([]);
  });

  test("grid values exclude the current value and stay inside the bounds", () => {
    const flow = flowWith([
      { id: "responder", type: "llm", config: { maxToolSteps: 4 } },
    ]);
    const candidates = planFieldCandidates(flow, { maxCandidates: 100 });
    expect(candidates.length).toBeGreaterThan(0);
    for (const c of candidates) {
      expect(c.fieldKey).toBe("maxToolSteps");
      expect(c.from).toBe(4);
      expect(c.to).not.toBe(4);
      expect(c.to).toBeGreaterThanOrEqual(1);
      expect(c.to).toBeLessThanOrEqual(64);
    }
    // The grid [2,4,8,16,32,64] minus the current 4.
    expect(candidates.map((c) => c.to)).toEqual([2, 8, 16, 32, 64]);
  });

  test("a nested field produces a nested config patch", () => {
    const flow = flowWith([
      {
        id: "responder",
        type: "llm",
        config: { toolResultBudget: { perResultChars: 8_000 } },
      },
    ]);
    const candidates = planFieldCandidates(flow, { maxCandidates: 1 });
    expect(candidates).toHaveLength(1);
    const c = candidates[0];
    if (c === undefined) throw new Error("expected a candidate");
    expect(c.fieldKey).toBe("toolResultBudget.perResultChars");
    // configPatch carries the config CONTENTS (the `config` wrapper is added
    // only when rendering the $include.patches output).
    expect(c.edit.nodes?.[0]?.configPatch).toEqual({
      toolResultBudget: { perResultChars: c.to },
    });
    expect(c.summary).toContain("toolResultBudget.perResultChars");
  });

  test("the churn pair stays consistent with the values in force", () => {
    // warn=6, block=10 (the runtime defaults, set explicitly here).
    const flow = flowWith([
      {
        id: "responder",
        type: "llm",
        config: { toolLoopGuard: { churnWarnAt: 6, churnBlockAt: 10 } },
      },
    ]);
    const candidates = planFieldCandidates(flow, { maxCandidates: 100 });
    const warns = candidates.filter(
      (c) => c.fieldKey === "toolLoopGuard.churnWarnAt",
    );
    const blocks = candidates.filter(
      (c) => c.fieldKey === "toolLoopGuard.churnBlockAt",
    );
    // warn grid [3,4,6,8,12] minus current 6, minus 12 (>= block 10).
    expect(warns.map((c) => c.to)).toEqual([3, 4, 8]);
    // block grid [8,10,16,24,32] minus current 10, minus 8 (<= warn 6? no:
    // 8 > 6 stays allowed).
    expect(blocks.map((c) => c.to)).toEqual([8, 16, 24, 32]);
    for (const c of warns) expect(c.to).toBeLessThan(10);
    for (const c of blocks) expect(c.to).toBeGreaterThan(6);
  });

  test("the churn pair uses the runtime defaults when only one side is set", () => {
    // Only churnWarnAt set → block defaults to 10 → 12 must not be proposed.
    const flow = flowWith([
      { id: "responder", type: "llm", config: { toolLoopGuard: { churnWarnAt: 6 } } },
    ]);
    const warns = planFieldCandidates(flow, { maxCandidates: 100 }).filter(
      (c) => c.fieldKey === "toolLoopGuard.churnWarnAt",
    );
    expect(warns.map((c) => c.to)).toEqual([3, 4, 8]);
  });

  test("a boolean toolLoopGuard is not a numeric field and is skipped", () => {
    const flow = flowWith([
      { id: "responder", type: "llm", config: { toolLoopGuard: true } },
    ]);
    expect(planFieldCandidates(flow)).toEqual([]);
  });

  test("candidates round-robin across fields and respect the budget", () => {
    const flow = flowWith([
      { id: "responder", type: "llm", config: { maxToolSteps: 4 } },
      { id: "search", type: "retrieval", config: { topK: 4 } },
    ]);
    // maxToolSteps has 5 candidates, topK has 7 → budget 4 takes one from
    // each group first, then a second from each.
    const candidates = planFieldCandidates(flow, { maxCandidates: 4 });
    expect(candidates).toHaveLength(4);
    expect(candidates.map((c) => c.fieldKey)).toEqual([
      "maxToolSteps",
      "topK",
      "maxToolSteps",
      "topK",
    ]);
    // Labels are unique and short enough for a variant label.
    const labels = candidates.map((c) => c.label);
    expect(new Set(labels).size).toBe(labels.length);
    for (const label of labels) expect(label.length).toBeLessThanOrEqual(64);
  });

  test("nodeIds restricts the search", () => {
    const flow = flowWith([
      { id: "responder", type: "llm", config: { maxToolSteps: 4 } },
      { id: "search", type: "retrieval", config: { topK: 4 } },
    ]);
    const candidates = planFieldCandidates(flow, {
      maxCandidates: 100,
      nodeIds: ["search"],
    });
    expect(candidates.length).toBeGreaterThan(0);
    for (const c of candidates) {
      expect(c.nodeId).toBe("search");
      expect(c.fieldKey).toBe("topK");
    }
  });

  test("fieldKeys restricts the search to the mapped fields (WS-26, T05)", () => {
    const flow = flowWith([
      {
        id: "responder",
        type: "llm",
        config: { maxToolSteps: 4, "toolResultBudget.perResultChars": 8000 },
      },
      { id: "search", type: "retrieval", config: { topK: 4 } },
    ]);
    // Only the tool-loop knobs — maxToolSteps, not the budget or topK.
    const candidates = planFieldCandidates(flow, {
      maxCandidates: 100,
      fieldKeys: ["toolLoopGuard.churnWarnAt", "toolLoopGuard.churnBlockAt", "maxToolSteps"],
    });
    expect(candidates.length).toBeGreaterThan(0);
    for (const c of candidates) expect(c.fieldKey).toBe("maxToolSteps");
  });

  test("fieldKeys can only narrow the whitelist, never extend it", () => {
    const flow = flowWith([
      { id: "responder", type: "llm", config: { maxToolSteps: 4 } },
    ]);
    // A key outside OPTIMIZABLE_FIELDS matches nothing → empty, not a new knob.
    expect(
      planFieldCandidates(flow, { maxCandidates: 100, fieldKeys: ["temperature"] }),
    ).toEqual([]);
    // An empty fieldKeys set matches nothing either.
    expect(
      planFieldCandidates(flow, { maxCandidates: 100, fieldKeys: [] }),
    ).toEqual([]);
  });

  test("a non-integer ratio field yields fractional candidates within 0.5–0.9", () => {
    const flow = flowWith([
      {
        id: "responder",
        type: "llm",
        config: { historyCompression: { thresholdRatio: 0.8 } },
      },
    ]);
    const candidates = planFieldCandidates(flow, { maxCandidates: 100 });
    expect(candidates.map((c) => c.to)).toEqual([0.5, 0.6, 0.7, 0.9]);
    for (const c of candidates) {
      expect(c.to).toBeGreaterThanOrEqual(0.5);
      expect(c.to).toBeLessThanOrEqual(0.9);
    }
  });
});

describe("includePatchFromEdits — metadata.$include.patches output", () => {
  test("renders { <nodeId>: <partial node> } for one edit", () => {
    const flow = flowWith([
      { id: "responder", type: "llm", config: { maxToolSteps: 4 } },
    ]);
    const candidates = planFieldCandidates(flow, { maxCandidates: 1 });
    if (candidates.length === 0) throw new Error("expected a candidate");
    const patches = includePatchFromEdits([candidates[0].edit]);
    expect(Object.keys(patches)).toEqual(["responder"]);
    expect(patches["responder"]).toEqual({
      config: { maxToolSteps: candidates[0].to },
    });
  });

  test("multiple edits on the same node merge into one partial node", () => {
    const edits: StructuralEdit[] = [
      {
        summary: "a",
        nodes: [{ nodeId: "n1", configPatch: { maxToolSteps: 8 } }],
      },
      {
        summary: "b",
        nodes: [
          {
            nodeId: "n1",
            configPatch: { toolResultBudget: { perResultChars: 16_000 } },
          },
        ],
      },
    ];
    expect(includePatchFromEdits(edits)).toEqual({
      n1: {
        config: {
          maxToolSteps: 8,
          toolResultBudget: { perResultChars: 16_000 },
        },
      },
    });
  });

  test("edits without a configPatch and unknown nodes contribute nothing", () => {
    const edits: StructuralEdit[] = [
      { summary: "prompt only", nodes: [{ nodeId: "n1", systemPrompt: "hi" }] },
    ];
    expect(includePatchFromEdits(edits)).toEqual({});
  });

  test("prototype keys in a patch are dropped", () => {
    const edits: StructuralEdit[] = [
      {
        summary: "evil",
        nodes: [
          {
            nodeId: "n1",
            configPatch: JSON.parse(
              '{"__proto__": {"polluted": true}, "maxToolSteps": 2}',
            ),
          },
        ],
      },
    ];
    const patches = includePatchFromEdits(edits);
    expect(patches["n1"]).toEqual({ config: { maxToolSteps: 2 } });
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("planCompoundCandidates — greedy multi-node combinations (WS-26, T04)", () => {
  function winner(
    nodeId: string,
    key: string,
    to: number,
    improvement: number,
  ): SingleFieldWinner {
    return {
      nodeId,
      label: `f-${nodeId}-${key}-${to}`,
      improvement,
      edit: {
        summary: `${nodeId}.${key}: → ${to}`,
        nodes: [{ nodeId, configPatch: { [key]: to } }],
      },
      summary: `${nodeId}.${key}: → ${to}`,
    };
  }

  test("two improving winners on different nodes produce one compound", () => {
    const out = planCompoundCandidates([
      winner("a", "maxToolSteps", 8, 0.2),
      winner("b", "topK", 12, 0.1),
    ]);
    expect(out).toHaveLength(1);
    const c = out[0];
    if (c === undefined) throw new Error("expected a compound candidate");
    expect(c.label).toBe("c-a+b");
    expect(c.fieldCount).toBe(2);
    // The combined edit carries exactly the two whitelisted single-field patches.
    expect(c.edit.nodes).toEqual([
      { nodeId: "a", configPatch: { maxToolSteps: 8 } },
      { nodeId: "b", configPatch: { topK: 12 } },
    ]);
    // And it renders as one multi-node $include.patches value.
    expect(includePatchFromEdits([c.edit])).toEqual({
      a: { config: { maxToolSteps: 8 } },
      b: { config: { topK: 12 } },
    });
  });

  test("greedy order: strongest improvements first, ladder up to maxFields", () => {
    const out = planCompoundCandidates(
      [
        winner("a", "maxToolSteps", 8, 0.1),
        winner("b", "topK", 12, 0.3),
        winner("c", "topK", 20, 0.2),
      ],
      { maxFields: 3 },
    );
    // Ladder: [b,c] then [b,c,a] — the weakest node joins last.
    expect(out.map((c) => c.nodeIds)).toEqual([["b", "c"], ["b", "c", "a"]]);
    expect(out.map((c) => c.fieldCount)).toEqual([2, 3]);
  });

  test("maxFields caps the compound size", () => {
    const out = planCompoundCandidates(
      [
        winner("a", "maxToolSteps", 8, 0.3),
        winner("b", "topK", 12, 0.2),
        winner("c", "topK", 20, 0.1),
      ],
      { maxFields: 2 },
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.nodeIds).toEqual(["a", "b"]);
  });

  test("only the best winner per node participates", () => {
    const out = planCompoundCandidates([
      winner("a", "maxToolSteps", 8, 0.1),
      winner("a", "maxToolSteps", 16, 0.4),
      winner("b", "topK", 12, 0.2),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.edit.nodes).toEqual([
      { nodeId: "a", configPatch: { maxToolSteps: 16 } },
      { nodeId: "b", configPatch: { topK: 12 } },
    ]);
  });

  test("non-improving winners are dropped — one improving node yields nothing", () => {
    expect(
      planCompoundCandidates([
        winner("a", "maxToolSteps", 8, 0.2),
        winner("b", "topK", 12, 0),
        winner("c", "topK", 20, -0.1),
      ]),
    ).toEqual([]);
    expect(planCompoundCandidates([])).toEqual([]);
  });

  test("maxCandidates caps the ladder", () => {
    const out = planCompoundCandidates(
      [
        winner("a", "maxToolSteps", 8, 0.4),
        winner("b", "topK", 12, 0.3),
        winner("c", "topK", 20, 0.2),
        winner("d", "topK", 30, 0.1),
      ],
      { maxFields: 4, maxCandidates: 1 },
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.nodeIds).toEqual(["a", "b"]);
  });
});
