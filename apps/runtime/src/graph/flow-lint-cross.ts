// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Cross-file flow lint (WS21-T14, ADR 0075): the `template-candidate` rule.
 *
 * Flow families are usually born by copying one file and editing the customer
 * details out of it. Once two files agree on their node *structure* — same
 * node types, same configuration shapes, only IDs and literals differing —
 * they are one template with per-instance `params`. This module compares a set
 * of flow sources pairwise after normalising away exactly those differences
 * and reports the pairs worth merging.
 *
 * Pure: the caller loads the files (the CLI does, it already collects them)
 * and decides where to attach the findings. Files that are already template
 * instances (`extends`) are skipped by the caller contract *and* defensively
 * here: two instances of one template are near-identical by construction, and
 * pointing at "a shared template" for them would be nonsense.
 */

import type { LintFinding } from "./flow-lint.js";

/** Node-set Jaccard similarity (after normalisation) from which a pair is reported. */
export const TEMPLATE_CANDIDATE_MIN_SIMILARITY = 0.8;

/** One flow source with the file it came from; `source` is the parsed document. */
export interface FlowSourceEntry {
  file: string;
  source: unknown;
}

/** A `template-candidate` finding names both files it compares. */
export interface CrossFlowLintFinding extends LintFinding {
  rule: "template-candidate";
  /** The two flow files, in the order the pair was formed. */
  files: [string, string];
  /** Similarity of the normalised node multisets, 0..1. */
  similarity: number;
}

type Loose = Record<string, unknown>;

const isObject = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Normalise one node: the `id` and every string/number/boolean literal become
 * placeholders, so only the structure (keys, array shapes, node `type`) is
 * left to compare. `type` survives because a different node type is a real
 * difference, not a copy artifact.
 */
function normalizeNode(node: Loose): Loose {
  const strip = (value: unknown): unknown => {
    if (typeof value === "string") return "«string»";
    if (typeof value === "number" || typeof value === "boolean") return "«scalar»";
    if (Array.isArray(value)) return value.map(strip);
    if (isObject(value)) {
      const out: Loose = {};
      for (const [key, child] of Object.entries(value)) out[key] = strip(child);
      return out;
    }
    return value;
  };
  const out: Loose = {};
  for (const [key, child] of Object.entries(node)) {
    out[key] = key === "id" ? "«id»" : key === "type" ? child : strip(child);
  }
  return out;
}

/** Sorted normalised node signatures of one flow document; empty when it has no nodes. */
function nodeSignatures(source: unknown): string[] {
  if (!isObject(source) || !Array.isArray(source.nodes)) return [];
  return source.nodes
    .filter(isObject)
    .map((node) => JSON.stringify(normalizeNode(node)))
    .sort();
}

function multiset(signatures: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const s of signatures) counts.set(s, (counts.get(s) ?? 0) + 1);
  return counts;
}

/** Jaccard similarity over node multisets: |intersection| / |union| by multiplicity. */
function similarity(a: Map<string, number>, b: Map<string, number>): number {
  let intersection = 0;
  let union = 0;
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const ca = a.get(key) ?? 0;
    const cb = b.get(key) ?? 0;
    intersection += Math.min(ca, cb);
    union += Math.max(ca, cb);
  }
  return union === 0 ? 0 : intersection / union;
}

/** Whether a parsed document is a template instance (skipped, see module doc). */
const isTemplateInstance = (source: unknown): boolean => isObject(source) && source.extends !== undefined;

/**
 * Report every pair of flows whose normalised nodes agree by at least
 * {@link TEMPLATE_CANDIDATE_MIN_SIMILARITY}. Pairwise over the given set;
 * 50 files stay far below a second, so no cheaper index is needed.
 */
export function lintFlowSet(entries: readonly FlowSourceEntry[]): CrossFlowLintFinding[] {
  const usable = entries
    .filter((e) => !isTemplateInstance(e.source))
    .map((e) => ({ file: e.file, counts: multiset(nodeSignatures(e.source)) }))
    .filter((e) => e.counts.size > 0);
  const findings: CrossFlowLintFinding[] = [];
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const a = usable[i] as (typeof usable)[number];
      const b = usable[j] as (typeof usable)[number];
      const s = similarity(a.counts, b.counts);
      if (s < TEMPLATE_CANDIDATE_MIN_SIMILARITY) continue;
      findings.push({
        rule: "template-candidate",
        files: [a.file, b.file],
        similarity: s,
        path: `flows[${a.file},${b.file}]`,
        message:
          `${a.file} and ${b.file} are ${(s * 100).toFixed(0)}% similar after ` +
          `normalising node IDs and literals — consider extracting a shared ` +
          `template under flows/templates/ with typed params (ADR 0075)`,
      });
    }
  }
  return findings;
}
