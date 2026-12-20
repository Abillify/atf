// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Flow lint (`validate --lint`, T11.3): hints that never fail a validation.
 *
 * The rules look at a flow's authored shape (sub-flows merged in, `nodeDefaults`
 * still unexpanded) and point at configuration the author probably wants to
 * shorten or tighten:
 *   - `repeated-tool-list`: the same long tool list on several nodes;
 *   - `repeated-tool-args`: the same argument pinned on several exact `toolArgs`
 *     entries of one server, where a `"<server>/*"` entry would do;
 *   - `repeated-literal`: the same literal string on many places in the node
 *     configurations, where a `variables` entry or a template `params` entry fits;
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

/** Exact `toolArgs` entries of one server pinning one argument alike, worth a wildcard. */
export const REPEATED_TOOL_ARGS_MIN = 3;

/** How often one literal string may appear in the node configs before it is worth naming. */
export const REPEATED_LITERAL_MIN = 5;

/** Strings shorter than this are too incidental to name (field values like `id`, `top`). */
export const REPEATED_LITERAL_MIN_LENGTH = 3;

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

/** Whether a `toolArgs` key is a wildcard (`"*"` or `"<server>/*"`) rather than an exact ref. */
const isWildcardToolArgsKey = (key: string): boolean => key === "*" || key.endsWith("/*");

/** Server part of a tool ref, mirroring `tool-args-merge.ts` (`server/tool` -> `server`). */
function serverOfToolRef(ref: string): string {
  const slash = ref.indexOf("/");
  return slash > 0 ? ref.slice(0, slash) : ref;
}

/**
 * Collect every string value inside `value` with its path (objects by key,
 * arrays by index). Strings that already carry a `{{...}}` expression are
 * skipped: they are parameterised, which is exactly what the hint suggests.
 */
function collectStrings(value: unknown, path: string, out: Array<{ path: string; text: string }>): void {
  if (typeof value === "string") {
    if (!value.includes("{{")) out.push({ path, text: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      collectStrings(item, `${path}[${i}]`, out);
    });
    return;
  }
  if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) collectStrings(child, `${path}.${key}`, out);
  }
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

  // The same argument pinned on several exact toolArgs entries of one server.
  for (const node of nodes) {
    const config = isObject(node.config) ? node.config : undefined;
    const toolArgs = config !== undefined && isObject(config.toolArgs) ? config.toolArgs : undefined;
    if (toolArgs === undefined) continue;
    const byServer = new Map<string, Array<{ ref: string; args: Loose }>>();
    // Arguments a wildcard of this node already pins; the fix is in place when
    // the value matches, so the exact entries are duplicates, not a hint case.
    const wildcardPins = new Set<string>();
    for (const [ref, args] of Object.entries(toolArgs)) {
      if (!isObject(args)) continue;
      if (isWildcardToolArgsKey(ref)) {
        for (const [arg, value] of Object.entries(args)) {
          wildcardPins.add(`${ref}\u0000${arg}\u0000${JSON.stringify(value) ?? "undefined"}`);
        }
        continue;
      }
      const server = serverOfToolRef(ref);
      byServer.set(server, [...(byServer.get(server) ?? []), { ref, args }]);
    }
    const pinnedByWildcard = (server: string, arg: string, value: string): boolean =>
      wildcardPins.has(`${server}/*\u0000${arg}\u0000${value}`) || wildcardPins.has(`*\u0000${arg}\u0000${value}`);
    for (const [server, entries] of byServer) {
      if (entries.length < REPEATED_TOOL_ARGS_MIN) continue;
      // (argument, value) pairs and the exact refs pinning them; values compare
      // by their JSON form, so nested pins count as the same value.
      const shared = new Map<string, { value: string; refs: string[] }>();
      for (const entry of entries) {
        for (const [arg, value] of Object.entries(entry.args)) {
          const key = `${arg}\u0000${JSON.stringify(value) ?? "undefined"}`;
          const hit = shared.get(key) ?? { value: JSON.stringify(value) ?? "undefined", refs: [] };
          if (!hit.refs.includes(entry.ref)) hit.refs.push(entry.ref);
          shared.set(key, hit);
        }
      }
      for (const [key, hit] of shared) {
        if (hit.refs.length < REPEATED_TOOL_ARGS_MIN) continue;
        const arg = key.slice(0, key.indexOf("\u0000"));
        if (pinnedByWildcard(server, arg, hit.value)) continue;
        findings.push({
          rule: "repeated-tool-args",
          path: `nodes[${String(node.id)}].config.toolArgs`,
          message: `${hit.refs.length} exact \`toolArgs\` entries (${hit.refs.join(", ")}) pin \`${arg}\` to the same value (${hit.value}); move it to \`"${server}/*"\` once — unlike exact entries a wildcard applies only to tools whose input schema declares \`${arg}\``,
        });
      }
    }
  }

  // The same literal repeated through the node configurations.
  const literalHits = new Map<string, string[]>();
  for (const node of nodes) {
    const config = isObject(node.config) ? node.config : undefined;
    if (config === undefined) continue;
    const found: Array<{ path: string; text: string }> = [];
    collectStrings(config, `nodes[${String(node.id)}].config`, found);
    for (const { path, text } of found) {
      if (text.length < REPEATED_LITERAL_MIN_LENGTH) continue;
      literalHits.set(text, [...(literalHits.get(text) ?? []), path]);
    }
  }
  for (const [text, paths] of literalHits) {
    if (paths.length < REPEATED_LITERAL_MIN) continue;
    const shown = text.length > 60 ? `${text.slice(0, 57)}...` : text;
    findings.push({
      rule: "repeated-literal",
      path: paths.slice(0, 3).join(", "),
      message: `"${shown}" appears ${paths.length} times in the node configurations (${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ", ..." : ""}); write it once as a \`variables\` entry (or a template \`params\` entry) and reference it with \`{{vars.*}}\``,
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
