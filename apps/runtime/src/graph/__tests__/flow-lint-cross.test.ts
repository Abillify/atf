// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS21-T14 `template-candidate`: two flows whose nodes agree after IDs and
 * literals are normalised away are reported as candidates for a shared
 * template. Template instances (`extends`) never take part — two instances of
 * one template are near-identical by construction and the hint would be wrong.
 */
import { describe, expect, test } from "bun:test";
import {
  lintFlowSet,
  TEMPLATE_CANDIDATE_MIN_SIMILARITY,
  type FlowSourceEntry,
} from "../flow-lint-cross.js";

const node = (id: string, type: string, config: Record<string, unknown> = {}) => ({
  id,
  type,
  config,
});

const flow = (nodes: unknown[]) => ({ id: "f", name: "F", nodes, edges: [] });

const entry = (file: string, source: unknown): FlowSourceEntry => ({ file, source });

describe("template-candidate", () => {
  test("two copies that differ only in IDs and literals are reported", () => {
    const a = entry(
      "acme.yaml",
      flow([node("retrieve", "retrieval", { collection: "acme_docs" }), node("answer", "llm", { model: "gpt-4o" })]),
    );
    const b = entry(
      "globex.yaml",
      flow([
        node("search", "retrieval", { collection: "globex_manual" }),
        node("respond", "llm", { model: "gpt-4o-mini" }),
      ]),
    );
    const findings = lintFlowSet([a, b]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      rule: "template-candidate",
      files: ["acme.yaml", "globex.yaml"],
      similarity: 1,
    });
    expect(findings[0]?.message).toContain("template");
    expect(findings[0]?.path).toContain("acme.yaml");
  });

  test("a structurally different flow is not reported", () => {
    const a = entry("a.yaml", flow([node("x", "retrieval", { collection: "one" })]));
    const b = entry(
      "b.yaml",
      flow([
        node("x", "retrieval", { collection: "one", topK: 5, rerank: true }),
        node("y", "llm", { model: "m" }),
      ]),
    );
    expect(lintFlowSet([a, b])).toEqual([]);
  });

  test("similarity below the threshold stays quiet, at it is reported", () => {
    // Three shared normalised nodes, one extra on each side: 3/5 = 0.6 < 0.8.
    const shared = [node("r", "retrieval"), node("a", "llm"), node("e", "end")];
    const below = lintFlowSet([
      entry("a.yaml", flow([...shared, node("p", "prompt")])),
      entry("b.yaml", flow([...shared, node("q", "guard")])),
    ]);
    expect(below).toEqual([]);
    // Dropping the differing nodes reaches 1.0; one extra node gives 3/4 = 0.75,
    // still below; two shared of two is exact.
    expect(TEMPLATE_CANDIDATE_MIN_SIMILARITY).toBe(0.8);
    const at = lintFlowSet([entry("a.yaml", flow(shared)), entry("b.yaml", flow(shared))]);
    expect(at).toHaveLength(1);
    expect(at[0]?.similarity).toBe(1);
  });

  test("template instances never take part", () => {
    const instance = (file: string) =>
      entry(file, { extends: { template: "t@^1", params: { collection: file } } });
    // Two instances expand to the same flow; raw they carry no nodes at all,
    // and a node-carrying document with `extends` must be skipped defensively.
    const withNodes = (file: string) =>
      entry(file, { extends: { template: "t@^1" }, ...flow([node("r", "retrieval")]) });
    expect(lintFlowSet([instance("a.yaml"), instance("b.yaml")])).toEqual([]);
    expect(lintFlowSet([withNodes("a.yaml"), withNodes("b.yaml")])).toEqual([]);
    // Skipping leaves one usable flow, so an instance never pairs with a copy.
    expect(lintFlowSet([withNodes("a.yaml"), entry("b.yaml", flow([node("r", "retrieval")]))])).toEqual([]);
  });

  test("unreadable shapes, empty node lists and a single file yield nothing", () => {
    expect(lintFlowSet([])).toEqual([]);
    expect(lintFlowSet([entry("a.yaml", flow([node("x", "llm")]))])).toEqual([]);
    expect(lintFlowSet([entry("a.yaml", flow([])), entry("b.yaml", flow([]))])).toEqual([]);
    expect(lintFlowSet([entry("a.yaml", null), entry("b.yaml", flow([node("x", "llm")]))])).toEqual([]);
  });

  test("node order does not matter, multiplicity does", () => {
    const a = entry("a.yaml", flow([node("x", "llm"), node("y", "retrieval")]));
    const b = entry("b.yaml", flow([node("q", "retrieval"), node("p", "llm")]));
    expect(lintFlowSet([a, b])).toHaveLength(1);
    // One file repeats the llm node: multisets {llm:2, retrieval:1} vs {llm:1,
    // retrieval:1} -> 2/3 = 0.67 < 0.8.
    const c = entry("c.yaml", flow([node("x", "llm"), node("z", "llm"), node("y", "retrieval")]));
    expect(lintFlowSet([c, b])).toEqual([]);
  });
});
