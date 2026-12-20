// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Field search (T6.2): bounded tuning of whitelisted node fields.
 *
 * Prompt optimization changes WHAT a node says; this changes HOW HARD it works:
 * how many tool round trips it may take, how much tool output it keeps, when
 * the loop guard fires, when history compression kicks in, how many chunks RAG
 * injects. These knobs are tuned by hand today, per flow, by feel.
 *
 * The search is deliberately small and safe:
 *
 *  - a closed whitelist ({@link OPTIMIZABLE_FIELDS}) of node fields with hard
 *    bounds — nothing outside the list is ever proposed, and every proposed
 *    value stays inside the field's documented range;
 *  - only fields the flow author actually SET are optimized (an unset field
 *    runs on the deployment default, which is a deliberate choice the search
 *    does not overwrite);
 *  - a deterministic grid per field (a "small raster"), capped and
 *    round-robined across fields so one node cannot consume the whole budget;
 *  - every candidate becomes a {@link StructuralEdit} with a `configPatch`, so
 *    the existing optimizer pipeline (validate → bench-eval → judge score,
 *    cost, latency → promotion gates) applies unchanged.
 *
 * The output is a patch in the `metadata.$include.patches` format (see
 * `flow-parser/normalize.ts`): `{ <nodeId>: <partial node> }`, deep-merged
 * into the node on load. A patch in that format can be pasted into the flow
 * file without touching anything else — comments, anchors and structure
 * survive, exactly like the comment-preserving editor write-back
 * (`flow-yaml-merge.ts`) protects them on a save.
 *
 * Pure module: no I/O, no LLM — the grid and the patch shape are unit-testable
 * on their own. No `any` at module boundaries.
 */

import type { FlowDefinition } from "../types/flow.js";
import type { StructuralEdit } from "./prompt-variant-generator.js";

/** One whitelisted, optimizable node field. */
export interface OptimizableFieldDef {
  /**
   * Dotted path under the node's `config` (e.g. `maxToolSteps` or
   * `toolResultBudget.perResultChars`).
   */
  key: string;
  /** Node types this field applies to. */
  nodeTypes: readonly string[];
  /** Hard bounds — a candidate outside them is never produced. */
  min: number;
  max: number;
  /** Integer fields only accept whole numbers. */
  integer: boolean;
  /** Deterministic grid of values to try (filtered to [min, max]). */
  grid: readonly number[];
  description: string;
}

/**
 * The closed whitelist from the plan. Bounds match the flow schema
 * (`flow-parser/validate.ts`) and the runtime defaults
 * (`tool-loop-detection.ts`, `history-compression.ts`); the plan's tighter
 * ratio range (0.5–0.9) applies where it is stricter than the schema.
 */
export const OPTIMIZABLE_FIELDS: readonly OptimizableFieldDef[] = [
  {
    key: "maxToolSteps",
    nodeTypes: ["llm"],
    min: 1,
    max: 64,
    integer: true,
    grid: [2, 4, 8, 16, 32, 64],
    description: "Model↔tool round trips allowed in one turn.",
  },
  {
    key: "toolResultBudget.perResultChars",
    nodeTypes: ["llm"],
    min: 1_000,
    max: 1_000_000,
    integer: true,
    grid: [2_000, 4_000, 8_000, 16_000, 32_000, 64_000],
    description: "Characters kept per tool result.",
  },
  {
    key: "toolResultBudget.perTurnChars",
    nodeTypes: ["llm"],
    min: 1_000,
    max: 2_000_000,
    integer: true,
    grid: [8_000, 16_000, 32_000, 64_000, 128_000, 256_000],
    description: "Characters kept for all tool results of one turn.",
  },
  {
    key: "toolLoopGuard.churnWarnAt",
    nodeTypes: ["llm"],
    min: 2,
    max: 64,
    integer: true,
    grid: [3, 4, 6, 8, 12],
    description: "Same-tool calls with varying args before the guard warns.",
  },
  {
    key: "toolLoopGuard.churnBlockAt",
    nodeTypes: ["llm"],
    min: 2,
    max: 128,
    integer: true,
    grid: [8, 10, 16, 24, 32],
    description: "Same-tool calls with varying args before the guard blocks.",
  },
  {
    key: "historyCompression.thresholdRatio",
    nodeTypes: ["llm"],
    min: 0.5,
    max: 0.9,
    integer: false,
    grid: [0.5, 0.6, 0.7, 0.8, 0.9],
    description: "Share of the input budget that triggers history compression.",
  },
  {
    key: "topK",
    nodeTypes: ["retrieval"],
    min: 1,
    max: 50,
    integer: true,
    grid: [2, 4, 6, 8, 12, 20, 30, 50],
    description: "Chunks the retrieval node injects.",
  },
];

/** One concrete candidate: change `fieldKey` on `nodeId` from `from` to `to`. */
export interface FieldCandidate {
  nodeId: string;
  fieldKey: string;
  from: number;
  to: number;
  /** Ready-to-evaluate structural edit carrying the config patch. */
  edit: StructuralEdit;
  /** Short unique label for the optimizer variant. */
  label: string;
  /** One-line human summary (`node.field: from → to`). */
  summary: string;
}

export interface PlanFieldCandidatesOptions {
  /** Upper bound on returned candidates. Default 8. */
  maxCandidates?: number;
  /** Restrict the search to these node ids. Default: every node. */
  nodeIds?: readonly string[];
  /**
   * Restrict the search to these whitelist keys (WS-26, T05: attribution
   * steering narrows the grid to the fields the dominant failure class
   * addresses). Keys outside `OPTIMIZABLE_FIELDS` match nothing, so this
   * can only narrow the whitelist, never extend it. Default: every field.
   */
  fieldKeys?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads the current numeric value of a dotted config path, if set. */
function getConfigNumber(
  node: { config?: Record<string, unknown> },
  key: string,
): number | undefined {
  let cur: unknown = node.config;
  for (const part of key.split(".")) {
    if (!isRecord(cur)) return undefined;
    cur = cur[part];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : undefined;
}

/**
 * Partial-config patch fragment for a dotted key and a value (no `config`
 * wrapper — `NodeEdit.configPatch` carries the config CONTENTS; the wrapper
 * is added when rendering the `metadata.$include.patches` output).
 */
function configPatchFor(key: string, value: number): Record<string, unknown> {
  const parts = key.split(".");
  let patch: Record<string, unknown> = { [parts[parts.length - 1] as string]: value };
  for (let i = parts.length - 2; i >= 0; i--) {
    patch = { [parts[i] as string]: patch };
  }
  return patch;
}

/**
 * Keep the churn pair consistent: a warn threshold must stay below the block
 * threshold actually in force on the node (its own value, else the runtime
 * default from `tool-loop-detection.ts`).
 */
function churnPairAllows(
  node: { config?: Record<string, unknown> },
  key: string,
  to: number,
): boolean {
  if (!key.startsWith("toolLoopGuard.")) return true;
  if (key === "toolLoopGuard.churnWarnAt") {
    const block = getConfigNumber(node, "toolLoopGuard.churnBlockAt") ?? 10;
    return to < block;
  }
  const warn = getConfigNumber(node, "toolLoopGuard.churnWarnAt") ?? 6;
  return to > warn;
}

function slugLabel(nodeId: string, key: string, to: number): string {
  const leaf = key.split(".").pop() ?? key;
  const value = Number.isInteger(to) ? String(to) : to.toFixed(2);
  const label = `f-${nodeId}-${leaf}-${value}`;
  return label.length <= 64 ? label : label.slice(0, 64);
}

/**
 * Plans the candidate grid for a flow: for every node that has a whitelisted
 * field SET, the field's grid values inside [min, max] (excluding the current
 * value and any value that would invert the churn warn/block pair) become
 * single-field candidates. Candidates are round-robined across
 * (node, field) groups and capped at `maxCandidates`, so the budget is spread
 * over the flow instead of exhausting itself on the first field.
 */
export function planFieldCandidates(
  flow: FlowDefinition,
  options: PlanFieldCandidatesOptions = {},
): FieldCandidate[] {
  const maxCandidates = Math.max(0, options.maxCandidates ?? 8);
  const nodeFilter =
    options.nodeIds !== undefined ? new Set(options.nodeIds) : undefined;
  const fieldFilter =
    options.fieldKeys !== undefined ? new Set(options.fieldKeys) : undefined;
  const groups: FieldCandidate[][] = [];
  const usedLabels = new Set<string>();

  for (const node of flow.nodes) {
    if (nodeFilter !== undefined && !nodeFilter.has(node.id)) continue;
    for (const field of OPTIMIZABLE_FIELDS) {
      if (fieldFilter !== undefined && !fieldFilter.has(field.key)) continue;
      if (!field.nodeTypes.includes(node.type)) continue;
      const current = getConfigNumber(node, field.key);
      if (current === undefined) continue; // unset → deployment default, not ours to change
      const values: FieldCandidate[] = [];
      for (const to of field.grid) {
        if (to < field.min || to > field.max) continue;
        if (field.integer && !Number.isInteger(to)) continue;
        if (to === current) continue;
        if (!churnPairAllows(node, field.key, to)) continue;
        const label = slugLabel(node.id, field.key, to);
        if (usedLabels.has(label)) continue;
        usedLabels.add(label);
        values.push({
          nodeId: node.id,
          fieldKey: field.key,
          from: current,
          to,
          label,
          summary: `${node.id}.${field.key}: ${current} → ${to}`,
          edit: {
            summary: `${node.id}.${field.key}: ${current} → ${to}`,
            nodes: [{ nodeId: node.id, configPatch: configPatchFor(field.key, to) }],
          },
        });
      }
      if (values.length > 0) groups.push(values);
    }
  }

  // Round-robin across groups so every optimizable field contributes before
  // any single field contributes twice, then cut to the budget.
  const out: FieldCandidate[] = [];
  for (let i = 0; out.length < maxCandidates; i++) {
    let took = false;
    for (const group of groups) {
      const c = group[i];
      if (c === undefined) continue;
      out.push(c);
      took = true;
      if (out.length >= maxCandidates) break;
    }
    if (!took) break;
  }
  return out;
}

/**
 * A measured single-field winner fed into compound planning (WS-26, T04):
 * the candidate that was evaluated, and by how much it beat the baseline.
 * Only candidates produced by {@link planFieldCandidates} may enter — that
 * is what keeps every compound candidate inside the field whitelist.
 */
export interface SingleFieldWinner {
  nodeId: string;
  label: string;
  /** Score improvement over the baseline (may be ≤ 0; planning drops those). */
  improvement: number;
  /** The evaluated single-field structural edit. */
  edit: StructuralEdit;
  summary: string;
}

/** A multi-node candidate built from single-field winners (WS-26, T04). */
export interface CompoundCandidate {
  /** Stable label (`c-<node>+<node>…`), unique per combination. */
  label: string;
  /** Combined edit: one node edit per participating node, each a whitelisted configPatch. */
  edit: StructuralEdit;
  /** Node ids touched, in greedy order. */
  nodeIds: string[];
  /** Number of fields changed (== nodeIds.length; one field per node). */
  fieldCount: number;
  /** Human summary joining the participating single-field summaries. */
  summary: string;
}

export interface PlanCompoundOptions {
  /** Upper bound on fields per compound candidate. Default 3, clamped 2–8. */
  maxFields?: number;
  /** Upper bound on returned compound candidates. Default 3. */
  maxCandidates?: number;
}

/**
 * Plans compound candidates from measured single-field winners (WS-26, T04,
 * ADR-0012 amendment): at most one winner per node (the best), only winners
 * that actually improved over the baseline, sorted greedily by improvement.
 * The output is the cumulative prefix chain — the two strongest nodes, then
 * +1 node, up to `maxFields` — so the caller evaluates a small greedy ladder
 * instead of the exponential combination space. Because every input edit is
 * a whitelisted single-field patch from {@link planFieldCandidates} and each
 * node contributes exactly one field, no field outside the whitelist can
 * enter a compound candidate. Fewer than two improving nodes → no compounds.
 *
 * Pure: no I/O, no evaluation — the caller scores the returned candidates on
 * the same bench as the single-field ones.
 */
export function planCompoundCandidates(
  winners: readonly SingleFieldWinner[],
  options: PlanCompoundOptions = {},
): CompoundCandidate[] {
  const maxFields = Math.max(2, Math.min(8, Math.floor(options.maxFields ?? 3)));
  const maxCandidates = Math.max(0, Math.floor(options.maxCandidates ?? 3));
  // Best improving winner per node — a compound never stacks two fields of
  // the same node (their interaction is unmodelled and the budget is small).
  const bestPerNode = new Map<string, SingleFieldWinner>();
  for (const w of winners) {
    if (w.improvement <= 0) continue;
    const prev = bestPerNode.get(w.nodeId);
    if (prev === undefined || w.improvement > prev.improvement) {
      bestPerNode.set(w.nodeId, w);
    }
  }
  const ordered = [...bestPerNode.values()].sort(
    (a, b) => b.improvement - a.improvement || a.label.localeCompare(b.label),
  );
  if (ordered.length < 2) return [];
  const out: CompoundCandidate[] = [];
  for (
    let size = 2;
    size <= Math.min(maxFields, ordered.length) && out.length < maxCandidates;
    size++
  ) {
    const parts = ordered.slice(0, size);
    const nodeIds = parts.map((p) => p.nodeId);
    const label = `c-${nodeIds.join("+")}`.slice(0, 64);
    out.push({
      label,
      edit: {
        summary: parts.map((p) => p.summary).join(" + "),
        nodes: parts.flatMap((p) => p.edit.nodes ?? []),
      },
      nodeIds,
      fieldCount: size,
      summary: parts.map((p) => p.summary).join(" + "),
    });
  }
  return out;
}

/**
 * Renders winning candidates as a `metadata.$include.patches` value:
 * `{ <nodeId>: <partial node> }`. Multiple candidates on the same node merge
 * into one partial node; the loader deep-merges each entry into the node of
 * that id (objects merge, arrays replace, `null` deletes), so the flow file
 * keeps its comments and structure around the patch.
 */
export function includePatchFromEdits(
  edits: readonly StructuralEdit[],
): Record<string, Record<string, unknown>> {
  const patches: Record<string, Record<string, unknown>> = {};
  for (const edit of edits) {
    for (const nodeEdit of edit.nodes ?? []) {
      const patch = nodeEdit.configPatch;
      if (patch === undefined) continue;
      // The partial node carries its changes under `config`.
      let target = patches[nodeEdit.nodeId];
      if (target === undefined) {
        target = {};
        patches[nodeEdit.nodeId] = target;
      }
      const existing = target["config"];
      const config: Record<string, unknown> = isRecord(existing)
        ? existing
        : {};
      target["config"] = config;
      deepMerge(config, patch);
    }
  }
  return patches;
}

/** Local deep merge (objects merge, scalars replace) for patch assembly. */
function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const existing = target[key];
    if (isRecord(existing) && isRecord(value)) {
      deepMerge(existing, value);
    } else {
      target[key] = isRecord(value) ? structuredClone(value) : value;
    }
  }
}
