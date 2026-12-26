// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Compliance policy inheritance and scoping (`src/compliance/policy-resolver.ts`)
 *
 * Resolves the optional `extends` / `scopes` fields of a compliance policy
 * file (ADR-0009, amended 2026-12-07) into the single effective policy the
 * evaluator and the decision receipt work with:
 *
 *   - `extends: <name>` loads a base policy file (resolved relative to the
 *     extending file, `.yaml`/`.yml`/`.json` extension optional) and merges
 *     the two. The extending file's rules win: for the first-match rule kinds
 *     (data / approval / retention / audit) its entries are placed before the
 *     base's, and per-`dataClass` (data/retention) or per-`actionPrefix`
 *     (audit) base entries the child already defines are dropped. `modelRules`
 *     combine as a deduplicated union (child first) because every applicable
 *     model rule is evaluated and blocks take precedence anyway. `failClosed`
 *     is inherited from the base unless the child sets it explicitly.
 *     `scopes` are inherited from the base when the child omits them — a base
 *     can therefore confine a whole policy family. The resolved policy never
 *     carries `extends` (the base's rules are inlined), so the receipt hash
 *     covers exactly the effective rules.
 *   - Chains are followed transitively; cycles, missing parents, and parents
 *     outside the flows directory are load errors (the loader then keeps the
 *     last valid policy or blocks admission — never fails open).
 *   - A file without `extends` resolves to the parsed policy object itself,
 *     byte-for-byte: existing policy files keep their receipt hash unchanged.
 *
 * `scopes` are carried through the merge; request-level scope matching lives
 * with the evaluator (`policyMatchesScope` in `policy-evaluator.ts`), not
 * here — this module only resolves files into one effective policy.
 *
 * No `any` at module boundaries.
 */

import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "@atf/canonical-json";
import { parseFlowFile } from "../util/parse-flow-file.js";
import {
  CompliancePolicySchema,
  type CompliancePolicy,
} from "./policy-schema.js";

/** Hard bound on inheritance depth — guards against pathological chains. */
const MAX_CHAIN_DEPTH = 16;

const POLICY_EXTENSIONS = [".yaml", ".yml", ".json"] as const;

export interface ResolvedPolicyChain {
  /** The effective policy: merged rules, no `extends` field. */
  policy: CompliancePolicy;
  /** Absolute paths of every file in the chain, entry file first. */
  files: string[];
}

interface LoadedPolicyFile {
  filePath: string;
  /** Parsed and schema-validated policy (defaults applied). */
  policy: CompliancePolicy;
  /** Whether the raw file set `failClosed` explicitly. */
  explicitFailClosed: boolean;
}

/**
 * Resolve the policy file at `entryFile` (inside `flowsDir`) including its
 * `extends` chain. Throws on unreadable files, schema violations, cycles,
 * missing parents, or parents escaping `flowsDir` — callers must treat a
 * throw as a load failure, never as "no policy".
 */
export function resolvePolicyChain(
  flowsDir: string,
  entryFile: string,
): ResolvedPolicyChain {
  const rootDir = path.resolve(flowsDir);
  const chain: LoadedPolicyFile[] = [];
  const seen = new Set<string>();

  let current = loadPolicyFile(entryFile);
  for (;;) {
    const abs = path.resolve(current.filePath);
    if (seen.has(abs)) {
      throw new Error(`extends cycle at ${path.relative(rootDir, abs) || abs}`);
    }
    seen.add(abs);
    chain.push(current);
    if (chain.length > MAX_CHAIN_DEPTH) {
      throw new Error(`extends chain deeper than ${MAX_CHAIN_DEPTH} files`);
    }
    const baseRef = current.policy.extends;
    if (baseRef === undefined) break;
    current = loadPolicyFile(
      resolveExtendsTarget(rootDir, path.dirname(abs), baseRef),
    );
  }

  if (chain.length === 1 && chain[0].policy.extends === undefined) {
    // No inheritance: the parsed object IS the effective policy. Returning it
    // unchanged keeps the receipt hash of existing files byte-identical.
    return { policy: chain[0].policy, files: chain.map((f) => f.filePath) };
  }

  // Fold from the root base down to the entry file: each child overrides the
  // accumulated parent.
  let effective = chain[chain.length - 1].policy;
  for (let i = chain.length - 2; i >= 0; i--) {
    effective = mergePolicies(chain[i].policy, effective, chain[i].explicitFailClosed);
  }
  return { policy: effective, files: chain.map((f) => f.filePath) };
}

/**
 * Merge a child policy over its (already resolved) parent. Child entries come
 * first so the evaluator's first-match semantics (`find` on data/approval/
 * retention/audit rules) pick the child; per-key base entries the child
 * redefines are dropped entirely. `modelRules` are a deduplicated union since
 * all applicable rules are evaluated. The result never carries `extends`.
 */
function mergePolicies(
  child: CompliancePolicy,
  parent: CompliancePolicy,
  childExplicitFailClosed: boolean,
): CompliancePolicy {
  const merged: CompliancePolicy = {
    version: "1",
    failClosed: childExplicitFailClosed ? child.failClosed : parent.failClosed,
  };
  const childDescription = child.description ?? parent.description;
  if (childDescription !== undefined) merged.description = childDescription;
  const scopes = child.scopes ?? parent.scopes;
  if (scopes !== undefined) merged.scopes = scopes;

  if (child.dataRules !== undefined || parent.dataRules !== undefined) {
    const childRules = child.dataRules ?? [];
    const childClasses = new Set(childRules.map((r) => r.dataClass));
    const baseRules = (parent.dataRules ?? []).filter(
      (r) => !childClasses.has(r.dataClass),
    );
    const dataRules = [...childRules, ...baseRules];
    if (dataRules.length > 0) merged.dataRules = dataRules;
  }

  if (
    child.approvalRules !== undefined ||
    parent.approvalRules !== undefined
  ) {
    const approvalRules = unionDistinct(
      child.approvalRules ?? [],
      parent.approvalRules ?? [],
    );
    if (approvalRules.length > 0) merged.approvalRules = approvalRules;
  }

  if (
    child.retentionRules !== undefined ||
    parent.retentionRules !== undefined
  ) {
    const childRules = child.retentionRules ?? [];
    const childClasses = new Set(childRules.map((r) => r.dataClass));
    const baseRules = (parent.retentionRules ?? []).filter(
      (r) => !childClasses.has(r.dataClass),
    );
    const retentionRules = [...childRules, ...baseRules];
    if (retentionRules.length > 0) merged.retentionRules = retentionRules;
  }

  if (child.auditRules !== undefined || parent.auditRules !== undefined) {
    const childRules = child.auditRules ?? [];
    const childPrefixes = new Set(childRules.map((r) => r.actionPrefix));
    const baseRules = (parent.auditRules ?? []).filter(
      (r) => !childPrefixes.has(r.actionPrefix),
    );
    const auditRules = [...childRules, ...baseRules];
    if (auditRules.length > 0) merged.auditRules = auditRules;
  }

  if (child.modelRules !== undefined || parent.modelRules !== undefined) {
    const modelRules = unionDistinct(
      child.modelRules ?? [],
      parent.modelRules ?? [],
    );
    if (modelRules.length > 0) merged.modelRules = modelRules;
  }

  // One section, not merged field by field: `enforcement` has a default, so a
  // field-wise merge could not tell an omitted value from an explicit `off`.
  const informationFlow = child.informationFlow ?? parent.informationFlow;
  if (informationFlow !== undefined) merged.informationFlow = informationFlow;

  return merged;
}

/**
 * Concatenate child-then-parent entries, dropping parent entries that are
 * byte-identical (canonical JSON) to a child entry. Order-preserving; used
 * for the rule kinds where every entry is evaluated (approval rules are
 * matched with `find`, so child-first ordering already lets the child win —
 * the deduplication only removes exact duplicates that would double-report).
 */
function unionDistinct<T>(child: T[], parent: T[]): T[] {
  const seen = new Set(child.map((entry) => canonicalJson(entry)));
  return [
    ...child,
    ...parent.filter((entry) => {
      const key = canonicalJson(entry);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  ];
}

function loadPolicyFile(filePath: string): LoadedPolicyFile {
  let raw: unknown;
  try {
    raw = parseFlowFile(filePath);
  } catch (err) {
    throw new Error(
      `${filePath} unreadable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const result = CompliancePolicySchema.safeParse(raw);
  if (!result.success) {
    throw new Error(
      `${filePath} schema validation failed: ${result.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return {
    filePath,
    policy: result.data,
    explicitFailClosed:
      typeof raw === "object" &&
      raw !== null &&
      "failClosed" in raw &&
      (raw as Record<string, unknown>).failClosed !== undefined,
  };
}

/**
 * Resolve an `extends` reference to an existing file. The reference is
 * relative to the extending file's directory; the target must stay inside
 * `flowsDir` (no escaping via `..`). Missing target is an error — an extends
 * chain that silently drops a base would weaken enforcement.
 */
function resolveExtendsTarget(
  rootDir: string,
  fromDir: string,
  ref: string,
): string {
  const base = path.resolve(fromDir, ref);
  const candidates: string[] = [];
  if (POLICY_EXTENSIONS.some((ext) => ref.toLowerCase().endsWith(ext))) {
    candidates.push(base);
  } else {
    for (const ext of POLICY_EXTENSIONS) candidates.push(base + ext);
  }
  for (const candidate of candidates) {
    const abs = path.resolve(candidate);
    const rel = path.relative(rootDir, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `extends "${ref}" resolves outside the flows directory`,
      );
    }
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  }
  throw new Error(
    `extends "${ref}" not found relative to ${path.relative(rootDir, fromDir) || "."}`,
  );
}
