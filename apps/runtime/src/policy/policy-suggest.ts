// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Suggests a tool policy from recorded tool calls: what was called becomes
 * allowed, everything else denied, and arguments that decide where something
 * goes (addresses, accounts, links, amounts) must come from a trusted source.
 *
 * The suggestion is in observe mode. It describes what happened so far, which
 * may include an attack and misses what is rare, so a person has to read it.
 *
 * Pure: no I/O.
 */

import { extractEntities } from "../graph/provenance/registry.js";
import type { ToolAuthzPolicy } from "../graph/tool-authz.js";

export interface RecordedCall {
  toolRef: string;
  args: Record<string, unknown>;
}

const TOOL_REF = /^[\w.-]+\/[\w./-]+$/;
/** Names that decide where something goes or how much of it. */
const CONSEQUENTIAL_ARG =
  /^(to|cc|bcc|recipients?|e?-?mail(_?address)?|iban|account(_?number)?|url|webhook|callback|phone|amount|total|price|betrag|empf(ae|ä)nger)$/i;
/** Read-only by name, when no inventory says so. */
const READS = /^(get|list|search|find|read|query|fetch|lookup|describe|count)(_|[A-Z]|$)/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parsedArgs(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return record(value) ?? {};
  try {
    return record(JSON.parse(value)) ?? {};
  } catch {
    return {};
  }
}

/** Every tool call in an exported debug trace, wherever it is nested. */
export function collectCalls(value: unknown, out: RecordedCall[] = [], depth = 0): RecordedCall[] {
  if (depth > 40) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectCalls(item, out, depth + 1);
    return out;
  }
  const r = record(value);
  if (r === undefined) return out;
  const ref = [r.name, r.tool, r.toolName, r.tool_ref].find(
    (x): x is string => typeof x === "string" && TOOL_REF.test(x),
  );
  const args = r.arguments ?? r.args ?? r.effective_arguments;
  // `retrieval/<collection>` is the trace's name for a built-in step.
  if (ref !== undefined && args !== undefined && !ref.startsWith("retrieval/")) {
    out.push({ toolRef: ref, args: parsedArgs(args) });
    return out;
  }
  for (const inner of Object.values(r)) collectCalls(inner, out, depth + 1);
  return out;
}

export interface PolicySuggestion {
  policy: ToolAuthzPolicy;
  /** Calls per tool, most used first. */
  seen: { toolRef: string; calls: number; args: string[] }[];
}

export function suggestPolicy(
  calls: readonly RecordedCall[],
  inventory: readonly { id: string; annotations?: { readOnlyHint?: boolean } }[] = [],
): PolicySuggestion {
  const readOnly = new Map(inventory.map((t) => [t.id, t.annotations?.readOnlyHint]));
  const tools = new Map<string, { calls: number; args: Set<string> }>();
  for (const call of calls) {
    const seen = tools.get(call.toolRef) ?? { calls: 0, args: new Set<string>() };
    seen.calls += 1;
    const bare = call.toolRef.split("/").slice(1).join("/");
    if (!(readOnly.get(call.toolRef) ?? READS.test(bare))) {
      for (const [arg, value] of Object.entries(call.args)) {
        const isAddress =
          typeof value === "string" && value.length <= 300 && extractEntities(value).length > 0;
        // A dot would be read as a path into the argument.
        if ((CONSEQUENTIAL_ARG.test(arg) || isAddress) && !arg.includes(".")) seen.args.add(arg);
      }
    }
    tools.set(call.toolRef, seen);
  }
  const seen = [...tools]
    .map(([toolRef, t]) => ({ toolRef, calls: t.calls, args: [...t.args].sort() }))
    .sort((a, b) => b.calls - a.calls || a.toolRef.localeCompare(b.toolRef));
  return {
    seen,
    policy: {
      mode: "observe",
      defaultAction: "deny",
      rules: seen.map(({ toolRef, args }) => ({
        id: `seen-${toolRef}`,
        tool: toolRef,
        action: "allow" as const,
        ...(args.length > 0
          ? {
              argumentRules: args.map((arg) => ({
                arg,
                requireOrigin: "trusted" as const,
                onViolation: "approval" as const,
              })),
            }
          : {}),
      })),
    },
  };
}
