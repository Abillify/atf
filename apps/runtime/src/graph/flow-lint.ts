// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Flow lint (`validate --lint`, T11.3): hints that never fail a validation.
 *
 * The rules look at a flow's authored shape (sub-flows merged in, `nodeDefaults`
 * still unexpanded) and point at configuration the author probably wants to
 * shorten or tighten:
 *   - `repeated-tool-list`: the same long tool list on several nodes;
 *   - `rerank-budget`: explicit `rerank: true` while `RERANK_TIME_BUDGET_MS` is unset;
 *   - `missing-version`: no `metadata.version`;
 *   - `untrusted-write-tool`: a retrieval node together with a write tool that no
 *     `argumentRules` entry of the tool-authorization policy covers;
 *   - `unused-node-defaults`: `nodeDefaults` for a node type no node has.
 *
 * Pure: the caller supplies the environment, the tool inventory and the policy.
 */

import { applyNodeDefaults } from "./flow-parser/normalize.js";
import { toolMatches, type ToolAuthzPolicy } from "./tool-authz.js";
import type { ToolInfo } from "../policy/policy-prove.js";

export interface LintFinding {
  rule: string;
  /** Location within the flow, e.g. `nodes[a]` or `metadata.version`. */
  path: string;
  message: string;
}

export interface LintOptions {
  /** Environment to look `RERANK_TIME_BUDGET_MS` up in. */
  env?: Record<string, string | undefined>;
  /** Tool inventory (`tools/list` results); without it the write-tool rule cannot run. */
  tools?: readonly ToolInfo[];
  /** Tool-authorization policy whose `argumentRules` cover write tools. */
  toolAuthz?: ToolAuthzPolicy;
}

/** A tool list this long, repeated, is worth sharing. */
export const REPEATED_TOOL_LIST_MIN = 4;

type Loose = Record<string, unknown>;

const isObject = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);

function nodesOf(flow: Loose): Loose[] {
  return Array.isArray(flow.nodes) ? flow.nodes.filter(isObject) : [];
}

function toolList(node: Loose): string[] | undefined {
  return Array.isArray(node.tools) && node.tools.every((t) => typeof t === "string")
    ? (node.tools as string[])
    : undefined;
}

/** Whether `rerank: true` appears anywhere inside `value`. */
function hasExplicitRerank(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasExplicitRerank);
  if (!isObject(value)) return false;
  return Object.entries(value).some(([k, v]) => (k === "rerank" && v === true) || hasExplicitRerank(v));
}

/** Inventory tools a node's tool patterns allow; a pattern naming a tool unknown to the inventory stays as is. */
function expandTools(patterns: readonly string[], inventory: readonly ToolInfo[]): string[] {
  const out = new Set<string>();
  for (const p of patterns) {
    const hits = inventory.filter((t) => toolMatches(p, t.id));
    if (hits.length === 0) out.add(p);
    for (const h of hits) out.add(h.id);
  }
  return [...out];
}

const isWriteTool = (id: string, inventory: readonly ToolInfo[]): boolean => {
  const info = inventory.find((t) => t.id === id);
  // Only a tool the inventory knows can be judged; annotations that do not
  // declare read-only mean it may write (the rule taint tracking applies too).
  return info !== undefined && info.annotations?.readOnlyHint !== true;
};

const coveredByArgumentRules = (id: string, policy: ToolAuthzPolicy | undefined): boolean =>
  (policy?.rules ?? []).some((r) => (r.argumentRules?.length ?? 0) > 0 && toolMatches(r.tool ?? "*", id));

/** Lint findings for one flow in its authored form. */
export function lintFlow(source: unknown, opts: LintOptions = {}): LintFinding[] {
  if (!isObject(source)) return [];
  const findings: LintFinding[] = [];
  const nodes = nodesOf(source);

  // Repeated long tool lists.
  const groups = new Map<string, { tools: string[]; ids: string[] }>();
  for (const node of nodes) {
    const tools = toolList(node);
    if (tools === undefined || tools.length < REPEATED_TOOL_LIST_MIN) continue;
    const key = JSON.stringify([...new Set(tools)].sort());
    const group = groups.get(key) ?? { tools, ids: [] };
    group.ids.push(String(node.id));
    groups.set(key, group);
  }
  for (const { tools, ids } of groups.values()) {
    if (ids.length < 2) continue;
    findings.push({
      rule: "repeated-tool-list",
      path: `nodes[${ids.join(",")}]`,
      message: `${ids.length} nodes (${ids.join(", ")}) carry the same ${tools.length} tools; share the list with \`nodeDefaults\` or a YAML anchor`,
    });
  }

  // Explicit rerank without a time budget.
  const env = opts.env ?? {};
  const rerankNodes = nodes.filter((n) => hasExplicitRerank(n.config)).map((n) => String(n.id));
  if (rerankNodes.length > 0 && (env.RERANK_TIME_BUDGET_MS ?? "").trim() === "") {
    findings.push({
      rule: "rerank-budget",
      path: `nodes[${rerankNodes.join(",")}]`,
      message: `\`rerank: true\` on ${rerankNodes.join(", ")} while RERANK_TIME_BUDGET_MS is not set; without it a slow reranker has no time bound (set it for Search)`,
    });
  }

  // Missing version.
  const metadata = isObject(source.metadata) ? source.metadata : undefined;
  if (metadata?.version === undefined) {
    findings.push({
      rule: "missing-version",
      path: "metadata.version",
      message: "no metadata.version; flow_version in the debug trace cannot tell rollouts apart",
    });
  }

  // nodeDefaults for a type nobody uses.
  if (isObject(source.nodeDefaults)) {
    const used = new Set(nodes.map((n) => n.type));
    for (const type of Object.keys(source.nodeDefaults)) {
      if (!used.has(type)) {
        findings.push({
          rule: "unused-node-defaults",
          path: `nodeDefaults.${type}`,
          message: `nodeDefaults names the type "${type}", but no node of this flow has it`,
        });
      }
    }
  }

  // Untrusted retrieval next to a write tool without argument rules.
  if (opts.tools !== undefined) {
    const effective = structuredClone(source);
    applyNodeDefaults(effective);
    const effectiveNodes = nodesOf(effective);
    const retrievalIds = effectiveNodes.filter((n) => n.type === "retrieval").map((n) => String(n.id));
    if (retrievalIds.length > 0) {
      const uncovered = new Map<string, string[]>();
      for (const node of effectiveNodes) {
        const patterns = toolList(node);
        if (patterns === undefined) continue;
        for (const id of expandTools(patterns, opts.tools)) {
          if (isWriteTool(id, opts.tools) && !coveredByArgumentRules(id, opts.toolAuthz)) {
            uncovered.set(id, [...(uncovered.get(id) ?? []), String(node.id)]);
          }
        }
      }
      for (const [tool, nodeIds] of uncovered) {
        findings.push({
          rule: "untrusted-write-tool",
          path: `nodes[${nodeIds.join(",")}]`,
          message: `retrieval (${retrievalIds.join(", ")}) can put untrusted content in front of ${nodeIds.join(", ")}, which may call the write tool ${tool}; no argumentRules entry covers it`,
        });
      }
    }
  }

  return findings;
}
