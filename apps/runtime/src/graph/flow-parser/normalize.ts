// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Flow Parser — Normalization and Include Resolution
 *
 * Handles pre-validation transformations:
 * 1. Prompt file includes — `#[[file:<relPath>]]`
 * 2. Sub-flow includes — `metadata.$include.subflows`
 * 3. Variable resolution — `{{vars.<name>}}`
 */

import {
  createLoadTimeResolver,
  currentVariableContext,
  evaluateFlowVariables,
  hasLoadTimePlaceholders,
  type VariableContext,
} from "./variable-values.js";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { FlowDefinition } from "../../types/flow.js";
import type { DebugPromptPackageVersion } from "../../types/debug-trace.js";
import { parseFlowFile } from "../../util/parse-flow-file.js";
import {
  PKG_INCLUDE_RE,
  parsePkgRef,
  resolvePkgInclude,
} from "./prompt-package.js";
import {
  loadPromptPackageRegistry,
  type PromptPackageRegistry,
} from "./prompt-package-registry.js";
import { PROMPT_PACKAGE_VERSIONS_KEY } from "../flow-revision.js";

// ---------------------------------------------------------------------------
// Prompt File Includes
// ---------------------------------------------------------------------------

/**
 * Pattern for prompt file includes: `#[[file:relative/path.md]]`
 * Captured group 1 is the relative path.
 */
const PROMPT_INCLUDE_RE = /#\[\[file:([^\]]+)\]\]/g;

/**
 * Mutable sink for prompt-package provenance (ADR 0075, WS21-T18): every
 * `#[[pkg:…]]` file that resolves successfully appends one entry. The parser
 * entry point records the collected entries under
 * `metadata.$promptPackageVersions` (see `flow-revision.ts`), from where the
 * debug trace and the AI-BOM read them. Duplicate includes of the same file
 * collapse into one entry.
 */
type PkgProvenanceSink = DebugPromptPackageVersion[];

/**
 * Resolves `#[[pkg:<name>@<range>/<file>]]` markers inside a single string
 * (ADR 0075, WS21-T17). Unlike `#[[file:…]]`, a package include is an
 * explicit versioned dependency: an unknown package, an unsatisfied range,
 * a missing file or a path escaping the package throws a
 * {@link FlowIncludeError} — the flow does not load with silently dropped
 * prompt content (fail-closed). Nested markers in the loaded file resolve
 * recursively up to `maxDepth`. Each resolved file is recorded in
 * `pkgProvenance` with the version the range resolved to and the SHA-256 of
 * the raw file bytes (WS21-T18).
 */
function resolvePkgString(
  text: string,
  flowsDir: string,
  packages: () => PromptPackageRegistry,
  fileName: string,
  depth: number,
  maxDepth: number,
  pkgProvenance?: PkgProvenanceSink,
): string {
  if (depth > maxDepth) return text;
  return text.replace(PKG_INCLUDE_RE, (_match, body: string) => {
    const ref = parsePkgRef(body);
    if ("error" in ref) throw new FlowIncludeError(ref.error);
    const registry = packages();
    const resolved = resolvePkgInclude(
      ref,
      registry.available(),
      (name, version) => registry.get(name, version),
      (dir, ...parts) => path.resolve(dir, ...parts),
      (p) => path.normalize(p),
    );
    if ("error" in resolved) throw new FlowIncludeError(resolved.error);
    let included: string;
    let sha256: string;
    try {
      // Read once as bytes: the SHA-256 in the provenance entry covers the
      // exact bytes that were inlined (same raw-bytes rule as the template
      // provenance in template-registry.ts).
      const bytes = fs.readFileSync(resolved.filePath);
      sha256 = createHash("sha256").update(bytes).digest("hex");
      included = bytes.toString("utf-8");
    } catch (err) {
      throw new FlowIncludeError(
        `prompt package file "${ref.file}" of "${ref.name}@${resolved.pkg.manifest.version}" could not be read: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (pkgProvenance !== undefined) {
      const entry: DebugPromptPackageVersion = {
        name: ref.name,
        version: resolved.pkg.manifest.version,
        file: ref.file,
        sha256,
      };
      if (
        !pkgProvenance.some(
          (e) =>
            e.name === entry.name &&
            e.version === entry.version &&
            e.file === entry.file,
        )
      ) {
        pkgProvenance.push(entry);
      }
    }
    return resolvePromptString(
      included,
      flowsDir,
      fileName,
      depth + 1,
      maxDepth,
      packages,
      pkgProvenance,
    );
  });
}

/**
 * Resolves `#[[file:<relPath>]]` markers inside a single string.
 * `relPath` is resolved relative to `flowsDir`.
 * Nested includes in the loaded file are resolved recursively up to `maxDepth`.
 * Package markers (`#[[pkg:…]]`) resolve first, against `packages`.
 */
function resolvePromptString(
  text: string,
  flowsDir: string,
  fileName: string,
  depth: number,
  maxDepth: number,
  packages: () => PromptPackageRegistry,
  pkgProvenance?: PkgProvenanceSink,
): string {
  if (depth > maxDepth) return text;
  const withPkgs = resolvePkgString(
    text,
    flowsDir,
    packages,
    fileName,
    depth,
    maxDepth,
    pkgProvenance,
  );
  return withPkgs.replace(PROMPT_INCLUDE_RE, (_match, relPath: string) => {
    const absPath = path.resolve(flowsDir, relPath.trim());
    try {
      const included = fs.readFileSync(absPath, "utf-8");
      return resolvePromptString(
        included,
        flowsDir,
        relPath.trim(),
        depth + 1,
        maxDepth,
        packages,
      );
    } catch (err) {
      process.stderr.write(
        `${JSON.stringify({
          level: "warn",
          component: "flow-parser",
          fileName,
          reason: `Prompt include not found: "${relPath}"`,
          details: err instanceof Error ? err.message : String(err),
        })}\n`,
      );
      return "";
    }
  });
}

/**
 * Walks all `systemPrompt` fields in a raw flow object (nodes + overrides)
 * and resolves any `#[[file:...]]` markers in-place.
 */
function resolvePromptIncludes(
  raw: Record<string, unknown>,
  flowsDir: string,
  fileName: string,
  pkgProvenance?: PkgProvenanceSink,
): void {
  const nodes = raw.nodes;
  if (!Array.isArray(nodes)) return;
  // The package registry is scanned lazily and memoised for this flow file:
  // a flow with no `#[[pkg:…]]` marker (direct or nested in a `file:` include)
  // never touches `prompts/`, so existing flows are completely unaffected. The
  // per-dir mtime cache inside the registry keeps repeated scans cheap.
  let packagesCache: PromptPackageRegistry | undefined;
  const packages = (): PromptPackageRegistry =>
    (packagesCache ??= loadPromptPackageRegistry(flowsDir));
  for (const node of nodes) {
    if (typeof node !== "object" || node === null) continue;
    const n = node as Record<string, unknown>;

    if (typeof n.systemPrompt === "string") {
      n.systemPrompt = resolvePromptString(
        n.systemPrompt,
        flowsDir,
        fileName,
        0,
        5,
        packages,
        pkgProvenance,
      );
    }

    const overrides = n.overrides;
    if (Array.isArray(overrides)) {
      for (const override of overrides) {
        if (typeof override !== "object" || override === null) continue;
        const o = override as Record<string, unknown>;
        if (typeof o.systemPrompt === "string") {
          o.systemPrompt = resolvePromptString(
            o.systemPrompt,
            flowsDir,
            fileName,
            0,
            5,
            packages,
            pkgProvenance,
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Sub-flow Includes
// ---------------------------------------------------------------------------

/**
 * Shape of the `metadata.$include` object in a flow JSON file.
 */
interface FlowIncludeDirective {
  subflows?: string[];
  /**
   * `{ <nodeId>: <partial node> }`: deep-merged into the included node of that
   * id (objects recursively, arrays replaced, `null` deletes the key). The
   * parent keeps changing only what it names, instead of replacing the whole
   * node by redefining its id.
   */
  patches?: Record<string, unknown>;
}

/** A flow's include directive is wrong in a way that stops the flow from loading. */
export class FlowIncludeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowIncludeError";
  }
}

/** Source-form-only bookkeeping key holding `$include.patches` between load and save. */
export const INCLUDE_PATCHES_KEY = "$includePatches";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deep-merges `patch` into `target` (in place): plain objects recursively,
 * arrays and scalars replace, `null` deletes the key.
 */
export function deepMergePatch(
  target: Record<string, unknown>,
  patch: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(patch)) {
    // A patch comes from a flow file: never let it reach the prototype chain.
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (value === null) {
      delete target[key];
    } else if (isPlainObject(value) && isPlainObject(target[key])) {
      deepMergePatch(target[key] as Record<string, unknown>, value);
    } else {
      target[key] = isPlainObject(value) ? structuredClone(value) : value;
    }
  }
}

/** Top-level flow key holding per-node-type defaults (see {@link applyNodeDefaults}). */
export const NODE_DEFAULTS_KEY = "nodeDefaults";

/**
 * Expands `nodeDefaults` of a flow onto its nodes, in place, and removes the
 * key (so a second call is a no-op and the runtime definition carries only the
 * effective nodes). `nodeDefaults` maps a node type to a partial node; for every
 * node of that type the defaults are the base and the node wins: objects merge
 * recursively, arrays and scalars of the node replace the default, `null` in
 * the node drops the default key. A flow without `nodeDefaults` is untouched.
 * Returns an error message for a malformed `nodeDefaults`, else undefined.
 */
export function applyNodeDefaults(raw: Record<string, unknown>): string | undefined {
  if (!(NODE_DEFAULTS_KEY in raw)) return undefined;
  const defaults = raw[NODE_DEFAULTS_KEY];
  if (defaults === undefined) {
    delete raw[NODE_DEFAULTS_KEY];
    return undefined;
  }
  if (!isPlainObject(defaults)) {
    return "nodeDefaults must map node types to partial nodes";
  }
  for (const [type, partial] of Object.entries(defaults)) {
    if (type.trim().length === 0) return "nodeDefaults has an empty node type";
    if (!isPlainObject(partial)) {
      return `nodeDefaults.${type} must be an object`;
    }
    for (const forbidden of ["id", "type"]) {
      if (forbidden in partial) {
        return `nodeDefaults.${type} must not set "${forbidden}"`;
      }
    }
  }
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  raw.nodes = nodes.map((node) => {
    if (!isPlainObject(node) || typeof node.type !== "string") return node;
    const base = defaults[node.type];
    if (!isPlainObject(base)) return node;
    const merged = structuredClone(base);
    deepMergePatch(merged, node);
    return merged;
  });
  delete raw[NODE_DEFAULTS_KEY];
  return undefined;
}

/**
 * Applies `$include.patches` to the nodes of `raw`. Throws a
 * {@link FlowIncludeError} for a malformed patch set, an id that matches no
 * node, or a patch that would change a node's id (its edges would dangle).
 */
export function applyIncludePatches(
  raw: Record<string, unknown>,
  patches: unknown,
): void {
  if (!isPlainObject(patches)) {
    throw new FlowIncludeError("$include.patches must map node ids to partial nodes");
  }
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  for (const [nodeId, patch] of Object.entries(patches)) {
    if (!isPlainObject(patch)) {
      throw new FlowIncludeError(`patch for node ${nodeId} must be an object`);
    }
    const node = nodes.find((n): n is Record<string, unknown> => isPlainObject(n) && n.id === nodeId);
    if (node === undefined) {
      throw new FlowIncludeError(`patch targets unknown node ${nodeId}`);
    }
    if ("id" in patch && patch.id !== nodeId) {
      throw new FlowIncludeError(`patch for node ${nodeId} must not change its id`);
    }
    deepMergePatch(node, patch);
  }
}

/**
 * Reads, parses and resolves a sub-flow JSON file.
 * Returns its nodes and edges arrays, or empty arrays on any error.
 */
function loadSubflowRaw(
  absPath: string,
  flowsDir: string,
  parentFileName: string,
  depth: number,
  maxDepth: number,
  visited: Set<string>,
  resolvePrompts = true,
  warnDuplicates = true,
  onWarning?: (reason: string) => void,
  pkgProvenance?: PkgProvenanceSink,
): { nodes: unknown[]; edges: unknown[] } {
  const empty = { nodes: [], edges: [] };
  if (depth > maxDepth) {
    process.stderr.write(
      `${JSON.stringify({
        level: "warn",
        component: "flow-parser",
        fileName: parentFileName,
        reason: `Sub-flow include depth limit (${maxDepth}) reached, skipping: "${absPath}"`,
      })}\n`,
    );
    return empty;
  }
  if (visited.has(absPath)) {
    process.stderr.write(
      `${JSON.stringify({
        level: "warn",
        component: "flow-parser",
        fileName: parentFileName,
        reason: `Circular sub-flow include detected, skipping: "${absPath}"`,
      })}\n`,
    );
    return empty;
  }
  visited.add(absPath);

  let raw: Record<string, unknown>;
  try {
    raw = parseFlowFile(absPath) as Record<string, unknown>;
  } catch (err) {
    process.stderr.write(
      `${JSON.stringify({
        level: "warn",
        component: "flow-parser",
        fileName: parentFileName,
        reason: `Failed to read sub-flow: "${absPath}"`,
        details: err instanceof Error ? err.message : String(err),
      })}\n`,
    );
    return empty;
  }

  if (resolvePrompts) resolvePromptIncludes(raw, flowsDir, absPath, pkgProvenance);
  resolveSubflowIncludes(
    raw,
    flowsDir,
    absPath,
    depth + 1,
    maxDepth,
    visited,
    undefined,
    resolvePrompts,
    undefined,
    warnDuplicates,
    onWarning,
    pkgProvenance,
  );

  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const edges = Array.isArray(raw.edges) ? raw.edges : [];
  return { nodes, edges };
}

/**
 * Processes `metadata.$include.subflows` in a raw flow object.
 * Merges sub-flow nodes (parent wins on duplicate IDs) and edges.
 * Strips the `$include` key from metadata.
 *
 * `origins`, when provided, is populated with `nodeId -> relPath` for every
 * node merged in **at this call's direct level** (`depth` is whatever the
 * caller passed — callers that care about origins only pass `origins` for
 * their own top-level call, so a node's origin is always the direct
 * `$include.subflows` entry the requested flow declared, even if that
 * included file itself nests further includes — those nested merges still
 * happen structurally but are not separately attributed). This is what lets
 * `POST /flows/write` write a saved flow's nodes back to the sub-flow file
 * they came from instead of flattening everything into the parent file —
 * see `resolveFlowIncludes` below and `src/routes/flows-shared.ts`.
 */
function resolveSubflowIncludes(
  raw: Record<string, unknown>,
  flowsDir: string,
  fileName: string,
  depth: number,
  maxDepth: number,
  visited: Set<string>,
  origins?: Record<string, string>,
  resolvePrompts = true,
  edgeOrigins?: Record<string, string>,
  /**
   * Emit the duplicate-node-ID warning. The loader merges every flow twice
   * (editable source form + runtime form); only the runtime merge warns, so
   * each duplicate is reported once. Skipping the node is unaffected.
   */
  warnDuplicates = true,
  /**
   * Optional collector for the duplicate-node-ID reason. The offline validator
   * counts the skipped node as a validation warning of the file instead of
   * only writing the JSON log line.
   */
  onWarning?: (reason: string) => void,
  /** Provenance sink for `#[[pkg:…]]` files resolved while merging (WS21-T18). */
  pkgProvenance?: PkgProvenanceSink,
): void {
  const metadata = raw.metadata;
  if (typeof metadata !== "object" || metadata === null) return;
  const meta = metadata as Record<string, unknown>;

  const includeDirective = meta.$include;
  if (typeof includeDirective !== "object" || includeDirective === null) return;

  const directive = includeDirective as FlowIncludeDirective;
  const subflowPaths = directive.subflows;
  const patches = directive.patches;

  delete meta.$include;

  if (!Array.isArray(subflowPaths) || subflowPaths.length === 0) return;

  const parentNodes: unknown[] = Array.isArray(raw.nodes)
    ? raw.nodes
    : [];
  const parentEdges: unknown[] = Array.isArray(raw.edges)
    ? raw.edges
    : [];
  raw.nodes = parentNodes;
  raw.edges = parentEdges;

  const existingNodeIds = new Set<string>(
    parentNodes
      .filter(
        (n): n is Record<string, unknown> =>
          typeof n === "object" && n !== null,
      )
      .map((n) => n.id)
      .filter((id): id is string => typeof id === "string"),
  );

  /** Nodes this call merged in: the only ones `patches` may address. */
  const mergedNodes: Record<string, unknown>[] = [];
  for (const relPath of subflowPaths) {
    if (typeof relPath !== "string") continue;
    const absPath = path.resolve(flowsDir, relPath.trim());
    const { nodes: subNodes, edges: subEdges } = loadSubflowRaw(
      absPath,
      flowsDir,
      fileName,
      depth,
      maxDepth,
      visited,
      resolvePrompts,
      warnDuplicates,
      onWarning,
      pkgProvenance,
    );

    for (const node of subNodes) {
      if (typeof node !== "object" || node === null) continue;
      const n = node as Record<string, unknown>;
      const id = n.id;
      if (typeof id !== "string") continue;
      if (existingNodeIds.has(id)) {
        const reason = `Sub-flow node ID "${id}" already exists in parent flow — skipping sub-flow node`;
        if (warnDuplicates) process.stderr.write(
          `${JSON.stringify({
            level: "warn",
            component: "flow-parser",
            fileName,
            reason,
            subflow: relPath,
          })}\n`,
        );
        if (warnDuplicates) onWarning?.(reason);
        continue;
      }
      existingNodeIds.add(id);
      parentNodes.push(node);
      mergedNodes.push(n);
      if (depth === 0 && origins !== undefined) {
        origins[id] = relPath.trim();
      }
    }

    for (const edge of subEdges) {
      parentEdges.push(edge);
      if (depth === 0 && edgeOrigins !== undefined) {
        const key = includeEdgeKey(edge);
        if (key !== undefined) edgeOrigins[key] = relPath.trim();
      }
    }
  }

  if (patches !== undefined) {
    if (depth === 0 && !resolvePrompts) {
      // Editable source form: the sub-flow nodes stay as the sub-flow file has
      // them (saving writes them back there), and the patches wait in
      // bookkeeping until the runtime form is materialized. Checked now so a
      // wrong id is reported when the flow loads, not when it is first run.
      applyIncludePatches({ nodes: structuredClone(mergedNodes) }, patches);
      meta[INCLUDE_PATCHES_KEY] = patches;
    } else {
      applyIncludePatches({ nodes: mergedNodes }, patches);
    }
  }
}

// ---------------------------------------------------------------------------
// Variable Resolution
// ---------------------------------------------------------------------------

/**
 * Resolves `{{vars.<name>}}` references in the `nodes` and `edges` of a raw flow
 * object (pre-validation) using `raw.variables` merged with optional overrides.
 * Mutates `raw` in place.
 */
export function resolveRawFlowVariables(
  raw: Record<string, unknown>,
  overrides: Record<string, unknown> | undefined,
  fileName: string,
  context?: VariableContext,
): void {
  const declared = raw.variables;
  const baseVars =
    typeof declared === "object" &&
    declared !== null &&
    !Array.isArray(declared)
      ? (declared as Record<string, unknown>)
      : {};
  if (
    Object.keys(baseVars).length === 0 &&
    Object.keys(overrides ?? {}).length === 0 &&
    !hasLoadTimePlaceholders(raw.nodes, false) &&
    !hasLoadTimePlaceholders(raw.edges, false)
  ) {
    return;
  }
  const ctx = context ?? currentVariableContext();
  // Variables may reference each other, constants, public env and contain
  // calculations — evaluate them before substituting into nodes/edges.
  const { values: effective, errors } = evaluateFlowVariables(baseVars, overrides, ctx);
  for (const e of errors) {
    process.stderr.write(
      `${JSON.stringify({
        level: "warn",
        component: "flow-parser",
        fileName,
        reason: `Flow variable "${e.name}" could not be evaluated: ${e.message}`,
      })}\n`,
    );
  }

  const warnUnresolved = (placeholder: string, message: string): void => {
    process.stderr.write(
      `${JSON.stringify({
        level: "warn",
        component: "flow-parser",
        fileName,
        reason: `${placeholder} left unresolved: ${message}`,
      })}\n`,
    );
  };

  // Nodes and edges: variables, constants, public env and calculations.
  const walk = createLoadTimeResolver(effective, ctx, warnUnresolved);
  if (Array.isArray(raw.nodes)) {
    raw.nodes = raw.nodes.map(walk);
  }
  if (Array.isArray(raw.edges)) {
    raw.edges = raw.edges.map(walk);
  }
}

// ---------------------------------------------------------------------------
// Variable resolution + memoisation
// ---------------------------------------------------------------------------

/**
 * Per-flow memo of resolved variants, keyed by the effective variable set.
 *
 * ## Why this is memoised
 *
 * `applyFlowVariables` runs on EVERY request and `structuredClone`s the entire
 * flow. Every production flow here declares `variables`, so the fast path never
 * applies, and production flows may be large (for example, 658 lines /
 * ~42 KB). The clone was therefore pure per-request overhead for a result that
 * is identical across requests: the function is pure in
 * (flow, effective variables).
 *
 * ## Why a WeakMap keyed by the flow OBJECT
 *
 * Invalidation comes for free. The registry holds one object per flow id and
 * replaces it on hot-reload, so a changed file yields a new key and the stale
 * memo becomes unreachable — no explicit cache-busting to forget, and no way for
 * an edited flow to keep serving its old resolution.
 *
 * A useful side effect: the resolved flow now has a STABLE identity across
 * requests, which is what makes the checksum memo in `graph-engine/compile.ts`
 * effective (it is a WeakMap on the same object).
 */
const variantMemo = new WeakMap<
  FlowDefinition,
  Map<string, FlowDefinition>
>();

/**
 * Bound on distinct variable sets memoised per flow. A request may supply
 * `variableOverrides`, so an adversarial or simply varied caller could otherwise
 * grow this without limit. Oldest-first eviction (insertion-ordered Map).
 */
const MAX_VARIANTS_PER_FLOW = 64;

/** Deterministic key for a variable set — key order must not create a miss. */
function variableSetKey(vars: Record<string, unknown>): string {
  const keys = Object.keys(vars).sort();
  return JSON.stringify(keys.map((k) => [k, vars[k]]));
}

/**
 * Returns a FlowDefinition with all `{{vars.<name>}}` references resolved
 * against the flow's declared `variables` merged with the supplied overrides.
 *
 * The input flow is not mutated. Unknown variable references are left as-is.
 *
 * Memoised per (flow object, effective variable set) — see {@link variantMemo}.
 * The returned object must therefore be treated as **read-only**: it is shared
 * across every request resolving to the same variable set. Nothing in the engine
 * mutates a flow definition (the graph compiler only reads it), and the previous
 * behaviour of handing out a fresh clone each time was accidental rather than
 * relied upon.
 */
/** Per-flow memo: does the flow need load-time resolution without variables? */
const loadTimeMemo = new WeakMap<FlowDefinition, boolean>();
function flowHasLoadTimePlaceholders(flow: FlowDefinition): boolean {
  let has = loadTimeMemo.get(flow);
  if (has === undefined) {
    has = hasLoadTimePlaceholders(flow.nodes, false) || hasLoadTimePlaceholders(flow.edges, false);
    loadTimeMemo.set(flow, has);
  }
  return has;
}

export function applyFlowVariables(
  flow: FlowDefinition,
  overrides?: Record<string, unknown>,
): FlowDefinition {
  const baseVars = flow.variables ?? {};
  const raw = { ...baseVars, ...(overrides ?? {}) };
  if (Object.keys(raw).length === 0 && !flowHasLoadTimePlaceholders(flow)) return flow;

  // Keyed on the RAW set: evaluation is a pure function of it plus constants
  // and env — a constants change reloads the flows (new memo keys), env is
  // fixed for the process lifetime.
  const key = variableSetKey(raw);
  let variants = variantMemo.get(flow);
  if (variants === undefined) {
    variants = new Map();
    variantMemo.set(flow, variants);
  }
  const hit = variants.get(key);
  if (hit !== undefined) return hit;

  const clone = structuredClone(flow) as FlowDefinition & {
    nodes: unknown[];
    edges: unknown[];
  };
  const ctx = currentVariableContext();
  const effective = evaluateFlowVariables(baseVars, overrides, ctx).values;
  const walk = createLoadTimeResolver(effective, ctx, () => {});
  clone.nodes = (clone.nodes as unknown[]).map(walk) as FlowDefinition["nodes"];
  clone.edges = (clone.edges as unknown[]).map(walk) as FlowDefinition["edges"];

  while (variants.size >= MAX_VARIANTS_PER_FLOW) {
    const oldest = variants.keys().next().value;
    if (oldest === undefined) break;
    variants.delete(oldest);
  }
  variants.set(key, clone);
  return clone;
}

/**
 * Entry point: applies all include resolution to a raw parsed flow object
 * before it reaches schema validation.
 *
 * Order:
 *   1. Prompt includes (`#[[file:...]]`)
 *   2. Sub-flow includes (`metadata.$include.subflows`)
 *
 * After merging, records which sub-flow file each merged-in node came from
 * as `metadata.$includeOrigins` (`nodeId -> relPath`) — a read/write-time-only
 * bookkeeping field, never itself persisted to a flow file. It lets the
 * editor (`GET /flows/:id` → Studio builder → `POST /flows/write`) round-trip
 * an `$include`-composed flow without flattening the sub-flow's nodes back
 * into the parent file on every save; see `src/routes/flows-shared.ts`. Omitted
 * entirely when the flow uses no includes, so every flow that doesn't use
 * this feature is completely unaffected.
 *
 * Note: `{{vars.<name>}}` references are intentionally NOT resolved here.
 */
export function resolveFlowIncludes(
  raw: Record<string, unknown>,
  flowsDir: string,
  fileName: string,
  onWarning?: (reason: string) => void,
): void {
  // WS21-T18: collect the provenance of every `#[[pkg:…]]` file resolved for
  // this flow (own nodes, nodeDefaults and merged sub-flows) and record it
  // under `metadata.$promptPackageVersions` — load-time bookkeeping like
  // `$subflowVersions`, read by the debug trace and the AI-BOM, excluded from
  // the flow digest and stripped before a flow is written back.
  const pkgProvenance: PkgProvenanceSink = [];
  resolvePromptIncludes(raw, flowsDir, fileName, pkgProvenance);
  // `nodeDefaults` hold partial nodes of their own: resolve their prompt
  // includes here, so the defaults are complete when they are applied later.
  const defaults = raw[NODE_DEFAULTS_KEY];
  if (isPlainObject(defaults)) {
    resolvePromptIncludes(
      { nodes: Object.values(defaults).filter(isPlainObject) },
      flowsDir,
      fileName,
      pkgProvenance,
    );
  }
  mergeSubflows(raw, flowsDir, fileName, true, onWarning, pkgProvenance);
  if (pkgProvenance.length > 0) {
    const metadata = raw.metadata;
    const meta =
      typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)
        : {};
    meta[PROMPT_PACKAGE_VERSIONS_KEY] = [...pkgProvenance].sort(
      (a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file),
    );
    raw.metadata = meta;
  }
}

/**
 * Editable SOURCE form of a flow: sub-flows are merged in (tagged via
 * `metadata.$includeOrigins`, exactly as `resolveFlowIncludes` does) so the
 * editor sees the whole graph, but every other indirection stays a reference —
 * `#[[file:…]]` prompt includes, `{{vars.*}}` placeholders and `llm.shortcut`.
 * Saving this form keeps the file's authoring structure intact instead of
 * writing back what the parser expanded it to.
 *
 * `materializeFlowSource` (loader.ts) turns it into the runtime definition.
 */
export function resolveFlowSourceIncludes(
  raw: Record<string, unknown>,
  flowsDir: string,
  fileName: string,
): void {
  mergeSubflows(raw, flowsDir, fileName, false);
}

/** Resolves `#[[file:…]]` prompt includes on every node (incl. merged sub-flow nodes). */
export function resolveFlowPromptIncludes(
  raw: Record<string, unknown>,
  flowsDir: string,
  fileName: string,
  pkgProvenance?: PkgProvenanceSink,
): void {
  resolvePromptIncludes(raw, flowsDir, fileName, pkgProvenance);
}

/**
 * Key identifying a merged sub-flow edge in `metadata.$includeEdgeOrigins`:
 * its `id`, or `source->target` for an id-less edge.
 */
export function includeEdgeKey(edge: unknown): string | undefined {
  if (typeof edge !== "object" || edge === null) return undefined;
  const e = edge as Record<string, unknown>;
  if (typeof e.id === "string" && e.id.length > 0) return e.id;
  if (typeof e.source === "string" && typeof e.target === "string") {
    return `${e.source}->${e.target}`;
  }
  return undefined;
}

/** Source-form-only bookkeeping key; stripped before the runtime sees a flow. */
export const INCLUDE_EDGE_ORIGINS_KEY = "$includeEdgeOrigins";

/** The sub-flow file's own `metadata.version`, or null when unreadable/absent. */
function declaredSubflowVersion(absPath: string): string | null {
  try {
    const raw = parseFlowFile(absPath) as Record<string, unknown> | null;
    const version = (raw?.metadata as Record<string, unknown> | undefined)
      ?.version;
    return typeof version === "string" || typeof version === "number"
      ? String(version)
      : null;
  } catch {
    return null;
  }
}

function mergeSubflows(
  raw: Record<string, unknown>,
  flowsDir: string,
  fileName: string,
  resolvePrompts: boolean,
  onWarning?: (reason: string) => void,
  pkgProvenance?: PkgProvenanceSink,
): void {
  const origins: Record<string, string> = {};
  // Edge origins are only needed to write a SOURCE form back (an edge between
  // nodes of two different sub-flows lives in one of those files, which the
  // node origins alone can't tell). The runtime form stays as it always was.
  const edgeOrigins: Record<string, string> | undefined = resolvePrompts
    ? undefined
    : {};
  resolveSubflowIncludes(
    raw,
    flowsDir,
    fileName,
    0,
    3,
    new Set<string>(),
    origins,
    resolvePrompts,
    edgeOrigins,
    // Only the runtime merge warns about duplicate node IDs (see above).
    resolvePrompts,
    onWarning,
    pkgProvenance,
  );
  if (
    Object.keys(origins).length > 0 ||
    (edgeOrigins !== undefined && Object.keys(edgeOrigins).length > 0)
  ) {
    const metadata = raw.metadata;
    const meta =
      typeof metadata === "object" && metadata !== null
        ? (metadata as Record<string, unknown>)
        : {};
    if (Object.keys(origins).length > 0) {
      meta.$includeOrigins = origins;
      // The version each merged sub-flow file declares, so the debug trace can
      // report `subflow_versions`. Load-time bookkeeping like `$includeOrigins`:
      // dropped again before a flow is written back (routes/flows-shared.ts).
      const versions: Record<string, string | null> = {};
      for (const rel of new Set(Object.values(origins))) {
        versions[rel] = declaredSubflowVersion(path.resolve(flowsDir, rel));
      }
      meta.$subflowVersions = versions;
    }
    if (edgeOrigins !== undefined && Object.keys(edgeOrigins).length > 0) {
      meta[INCLUDE_EDGE_ORIGINS_KEY] = edgeOrigins;
    }
    raw.metadata = meta;
  }
}
