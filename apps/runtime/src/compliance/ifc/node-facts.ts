// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-node facts of the static information-flow analysis (ADR 0077): which
 * model providers a node can call, which tools it can reach, and which
 * retrieval collections its tool calls can read.
 *
 * The proof claims "no false negatives", so every rule here errs towards MORE
 * sinks and sources:
 *
 *   - Node types are handled by exclusion. Only the types whose handler is
 *     known to call no model / no tool are exempt; any other type — including
 *     one a plugin registers — is treated like an `llm` node.
 *   - Model configurations are found by shape anywhere in the node, not by a
 *     list of field names (pool members, cascade escalation, media tools, the
 *     harness planner and narrator, …), so a new config field that carries a
 *     model is covered without touching this module.
 *   - A node that falls back to the deployment's default model is a provider
 *     sink. When the default is not known, the sink is the explicit
 *     {@link IFC_UNRESOLVED_MODEL}, never "no sink".
 *
 * Pure: no I/O, no env, no clock.
 */

import type { FlowNode, LlmConfig } from "../../types/flow.js";

/**
 * Provider ref of a model call whose provider cannot be determined. It is in
 * no `allowedProviders` list, so regulated classes reaching it are violations.
 */
export const IFC_UNRESOLVED_MODEL = "unresolved-model";

/** Deployment-wide models a flow file does not name (`DEFAULT_LLM`, …). */
export interface IfcDeploymentModels {
  /** `DEFAULT_LLM`; absent = not configured or not known. */
  defaultLlm?: LlmConfig;
  /** `FALLBACK_LLM` and `FALLBACK_CHAIN`, tried after a provider failure. */
  fallbackLlms?: readonly LlmConfig[];
}

/** A collection a node reads; `undefined` = chosen at run time, any of them. */
export interface CollectionRead {
  collection?: string;
}

/** A tool a node can call. */
export interface ToolSinkRef {
  ref: string;
  /**
   * The runtime makes this call itself, outside the approval gate
   * (`config.toolContext`, image/figure asset fetches). An approver rule
   * therefore releases nothing here.
   */
  ungated?: true;
}

/** Built-in types whose handler never calls a model with flow content. */
const NO_MODEL_TYPES: ReadonlySet<string> = new Set([
  "tool",
  "router",
  "retrieval",
  "memory",
  "transform",
  "trigger",
  "assistant-context",
  "assistant-learn",
]);

/** Built-in types whose handler never calls `node.tools`. */
const NO_TOOL_TYPES: ReadonlySet<string> = new Set([
  "classifier",
  "parallel",
  "agent-harness",
  "router",
  "retrieval",
  "memory",
  "transform",
  "trigger",
  "assistant-context",
  "assistant-learn",
]);

/** Built-in types that never try the deployment's fallback models. */
const NO_FALLBACK_TYPES: ReadonlySet<string> = new Set([
  "classifier",
  "agent-harness",
  "parallel",
]);

/** The tool server the runtime itself addresses for retrieval. */
const SEARCH_SERVER = "vectorsearch";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

/** Adds the provider of every model configuration found inside `value`. */
function collectProviders(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectProviders(entry, out);
    return;
  }
  if (!isRecord(value)) return;
  const { provider, model } = value;
  if (typeof provider === "string" && provider.trim() !== "" && typeof model === "string") {
    out.add(provider.trim());
  }
  for (const entry of Object.values(value)) collectProviders(entry, out);
}

/** Every provider an `llm` field can reach: the model itself and its pool. */
function llmProviders(llm: LlmConfig | undefined): Set<string> {
  const out = new Set<string>();
  if (llm === undefined) return out;
  if (typeof llm.provider === "string" && llm.provider.trim() !== "") {
    out.add(llm.provider.trim());
  }
  collectProviders(llm, out);
  return out;
}

/** Config keys that hold tool arguments, where `provider`/`model` are data. */
const ARGUMENT_KEYS: ReadonlySet<string> = new Set(["args", "toolArgs", "toolContext"]);

export interface NodeProviders {
  /** Sorted provider refs, {@link IFC_UNRESOLVED_MODEL} included. */
  providers: string[];
  /** The node can run on the deployment's default or fallback models. */
  usesDeploymentModels: boolean;
}

/** Every model provider a node can send its context to. */
export function nodeProviders(
  node: FlowNode,
  models: IfcDeploymentModels | undefined,
): NodeProviders {
  if (NO_MODEL_TYPES.has(node.type)) return { providers: [], usesDeploymentModels: false };
  const out = new Set<string>();
  for (const [key, value] of Object.entries(node.config ?? {})) {
    if (!ARGUMENT_KEYS.has(key)) collectProviders(value, out);
  }
  // A parallel node only runs the model of its RAG compression.
  if (node.type === "parallel") {
    return { providers: [...out].sort(), usesDeploymentModels: false };
  }

  const own = llmProviders(node.llm);
  for (const p of own) out.add(p);
  let unresolved = node.llm !== undefined && own.size === 0;
  for (const override of node.overrides ?? []) {
    if (override.llm === undefined) continue;
    const found = llmProviders(override.llm);
    if (found.size === 0) unresolved = true;
    for (const p of found) out.add(p);
  }

  let usesDeploymentModels = false;
  const plannerless =
    node.type === "agent-harness" && node.config?.["plannerless"] === true;
  const hasPlannerLlm =
    node.type === "agent-harness" && isRecord(node.config?.["plannerLlm"]);
  if (node.llm === undefined && !plannerless && !hasPlannerLlm) {
    usesDeploymentModels = true;
    const defaults = llmProviders(models?.defaultLlm);
    if (defaults.size === 0) unresolved = true;
    for (const p of defaults) out.add(p);
  }
  if (!NO_FALLBACK_TYPES.has(node.type) && (models?.fallbackLlms?.length ?? 0) > 0) {
    usesDeploymentModels = true;
    for (const llm of models?.fallbackLlms ?? []) {
      for (const p of llmProviders(llm)) out.add(p);
    }
  }
  if (unresolved) out.add(IFC_UNRESOLVED_MODEL);
  return { providers: [...out].sort(), usesDeploymentModels };
}

/** `config.codeMode.tools` when enabled (the sandbox RPC bridge, ADR 0048). */
function codeModeTools(config: Record<string, unknown> | undefined): string[] {
  const raw = config?.["codeMode"];
  return isRecord(raw) && raw["enabled"] === true ? strings(raw["tools"]) : [];
}

/** `config.toolContext` as far as the proof needs it (mirrors tool-context.ts). */
function toolContext(
  config: Record<string, unknown> | undefined,
): { ref: string; stages: Record<string, unknown>[] } | undefined {
  const raw = config?.["toolContext"];
  if (!isRecord(raw)) return undefined;
  const stages = [raw["pre"], raw["post"]].filter(isRecord);
  if (stages.length === 0) return undefined;
  const server = typeof raw["server"] === "string" && raw["server"] !== "" ? raw["server"] : SEARCH_SERVER;
  const tool = typeof raw["tool"] === "string" && raw["tool"] !== "" ? raw["tool"] : "retrieve_evidence";
  return { ref: `${server}/${tool}`, stages };
}

/** Asset sources of the image-inspection and figure tools (`get_asset`). */
function assetSources(
  config: Record<string, unknown> | undefined,
): Array<{ ref: string; collection: unknown }> {
  const out: Array<{ ref: string; collection: unknown }> = [];
  for (const key of ["imageInspection", "figureEmbedding"]) {
    const raw = config?.[key];
    const source = isRecord(raw) ? raw["assetSource"] : undefined;
    if (isRecord(source) && typeof source["server"] === "string") {
      out.push({ ref: `${source["server"]}/get_asset`, collection: source["collection"] });
    }
  }
  return out;
}

/** The tool refs a node lists itself (static, overrides, code mode). */
function declaredTools(node: FlowNode): string[] {
  return [
    ...strings(node.tools),
    ...(node.overrides ?? []).flatMap((o) => strings(o.tools)),
    ...codeModeTools(node.config),
  ];
}

/** Every tool a node can call, sorted; gated before ungated for one ref. */
export function nodeTools(node: FlowNode): ToolSinkRef[] {
  if (NO_TOOL_TYPES.has(node.type)) return [];
  const gated = [...new Set(declaredTools(node))].sort();
  const context = toolContext(node.config);
  const ungated = [
    ...new Set([
      ...(context !== undefined ? [context.ref] : []),
      ...assetSources(node.config).map((s) => s.ref),
    ]),
  ].sort();
  return [
    ...gated.map((ref) => ({ ref })),
    ...ungated.map((ref) => ({ ref, ungated: true as const })),
  ].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/**
 * Reads of one `collection` argument. A template (`{{…}}`) or a non-literal
 * value is decided at run time, so it may be any collection.
 */
function collectionReads(value: unknown): CollectionRead[] {
  const names = typeof value === "string" ? strings([value]) : strings(value);
  if (names.length === 0) return [{}];
  return names.map((name) => (name.includes("{{") ? {} : { collection: name }));
}

/** Arguments a node pins for one tool ref, in the runtime's merge order. */
function pinnedArgs(node: FlowNode, ref: string): Record<string, unknown> {
  const toolArgs = isRecord(node.config?.["toolArgs"]) ? node.config["toolArgs"] : {};
  if (node.type === "tool") {
    const own = toolArgs[ref];
    const shared = node.config?.["args"];
    return isRecord(own) ? own : isRecord(shared) ? shared : {};
  }
  const server = ref.slice(0, Math.max(0, ref.indexOf("/")));
  return Object.assign(
    {},
    ...["*", `${server}/*`, ref].map((key) => toolArgs[key]).filter(isRecord),
  ) as Record<string, unknown>;
}

/**
 * Collections a node can read: the `retrieval` node, the RAG profiles of a
 * `parallel` node, and collections read through tools. A tool call that pins
 * no collection can only be assumed to retrieve for the search server; there
 * the model picks the collection.
 */
export function nodeCollectionReads(node: FlowNode): CollectionRead[] {
  const reads: CollectionRead[] = [];
  if (node.type === "retrieval") {
    reads.push(...collectionReads(node.config?.["collection"]));
  } else if (node.type === "parallel") {
    reads.push(...ragProfileReads(node.config?.["ragProfiles"]));
  } else if (!NO_TOOL_TYPES.has(node.type)) {
    for (const ref of declaredTools(node)) {
      const args = pinnedArgs(node, ref);
      const value = args["collection"] ?? args["collections"];
      if (value !== undefined || ref.startsWith(`${SEARCH_SERVER}/`)) {
        reads.push(...collectionReads(value));
      }
    }
    const context = toolContext(node.config);
    for (const stage of context?.stages ?? []) {
      const args = isRecord(stage["arguments"]) ? stage["arguments"] : {};
      reads.push(...collectionReads(args["collection"] ?? args["collections"]));
    }
    for (const source of assetSources(node.config)) {
      reads.push(...collectionReads(source.collection));
    }
  }
  const seen = new Set<string>();
  return reads
    .filter((r) => {
      const key = r.collection ?? "";
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => ((a.collection ?? "") < (b.collection ?? "") ? -1 : 1));
}

function ragProfileReads(value: unknown): CollectionRead[] {
  if (!isRecord(value)) return [];
  const lists = [
    ...(isRecord(value["profiles"]) ? Object.values(value["profiles"]) : []),
    value["shared"],
  ];
  return lists.flatMap((list) =>
    Array.isArray(list)
      ? list
          .filter(isRecord)
          // The handler drops a source without a collection string.
          .filter((s) => typeof s["collection"] === "string")
          .flatMap((s) => collectionReads(s["collection"]))
      : [],
  );
}
