// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Write protection for flow-template instances (ADR 0075 decision 8).
 *
 * An instance file keeps its own YAML on disk — the Studio edits the instance,
 * not the expansion. The editor, however, loads and submits the EXPANDED
 * canvas (the loader builds the editable source form after template expansion),
 * so a naive save would flatten the expansion into the instance file and
 * destroy the `extends` reference on the first edit.
 *
 * This module decides, for one write over a file whose current content carries
 * `extends`, whether the submitted definition may be written and what content
 * lands on disk:
 *
 * - Submission is the expanded source form (no `extends`): accepted only while
 *   its `nodes`/`edges` still match what the current file expands to (with
 *   sub-flow includes merged, exactly as the editor's source form sees them).
 *   Any node or edge change is a template change in disguise — refused with
 *   409 and "edit the template or add a patch". An accepted write updates only
 *   the instance's own fields (`metadata`, `variables`, `nodeDefaults`); the
 *   file's `extends` and `patches` stay untouched and no `nodes`/`edges` key is
 *   ever written into the instance.
 * - Submission itself carries `extends` (an API client writing the instance
 *   source form): `extends.params` and `patches` are the instance's own and
 *   stay editable — accepted once the expansion resolves against the template
 *   registry, and the submitted instance form is what gets written.
 *
 * The decision also carries the un-merged expansion for validation: the write
 * route validates `expandForValidation(expanded)` exactly like a normal source
 * form, so template instances keep the same schema/semantic gate without the
 * route knowing anything about templates. Mounted by POST/PUT /flows/write in
 * `flows-routes-ops.ts`.
 */

import { isDeepStrictEqual } from "node:util";
import { resolveFlowSourceIncludes } from "../graph/flow-parser/normalize.js";
import { loadTemplateRegistry } from "../graph/flow-parser/template-registry.js";

/** Instance fields the Studio may edit on an instance file (ADR 0075 d-8). */
const INSTANCE_EDITABLE_KEYS = ["metadata", "variables", "nodeDefaults"] as const;

/** Runtime bookkeeping keys that must never be written into a flow file. */
const BOOKKEEPING_KEYS = new Set([
  "$templateProvenance",
  "$includeOrigins",
  "$includeEdgeOrigins",
  "$subflowVersions",
  "$promptPackageVersions",
]);

export type TemplateWriteDecision =
  /** Neither the current file nor the submission uses a template — normal write. */
  | { kind: "not-an-instance" }
  /** Refused; `message` is the operator-facing reason (409 or 400). */
  | { kind: "blocked"; message: string; status: 400 | 409 }
  /**
   * Accepted. `content` is the instance-form object to serialise (never
   * contains `nodes`/`edges` for a canvas write); `expanded` is the un-merged
   * expansion to run through `expandForValidation` before writing.
   */
  | {
      kind: "instance-write";
      content: Record<string, unknown>;
      expanded: Record<string, unknown>;
    };

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extendsRefLabel(extendsValue: unknown): string {
  const obj = asObject(extendsValue);
  const ref = obj?.template;
  return typeof ref === "string" ? ref : "<unknown>";
}

function blockedMessage(extendsValue: unknown): string {
  return (
    `This flow extends the template "${extendsRefLabel(extendsValue)}". ` +
    "Its nodes and edges come from the template and cannot be written into the " +
    "instance file — edit the template or add a patch."
  );
}

/**
 * The instance's own fields: keys the instance file already declared, plus
 * keys whose submitted value differs from what the template expansion
 * provides (those are the instance's overrides). Keys equal to the expansion
 * came from the template and stay out of the file; runtime bookkeeping keys
 * are always dropped.
 */
function ownFields(
  submittedValue: unknown,
  currentValue: unknown,
  expandedValue: unknown,
): Record<string, unknown> | undefined {
  const submitted = asObject(submittedValue);
  if (submitted === undefined) return undefined;
  const current = asObject(currentValue);
  const expanded = asObject(expandedValue);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(submitted)) {
    if (BOOKKEEPING_KEYS.has(key)) continue;
    const inCurrent = current !== undefined && key in current;
    const overridesTemplate =
      expanded === undefined ||
      !(key in expanded) ||
      !isDeepStrictEqual(value, expanded[key]);
    if (inCurrent || overridesTemplate) result[key] = value;
  }
  return result;
}

/**
 * Build the instance-form content for an accepted canvas write: the current
 * file (its `extends`, `patches` and every other key stay untouched) with the
 * instance's own fields updated from the submission. Never carries `nodes`
 * or `edges`.
 *
 * `metadata` is deep-merged by the overlay, so it is filtered per key (own
 * keys and overrides stay, template-equal values the file never declared are
 * dropped). Every other editable key (`name`, `variables`, `nodeDefaults`, …)
 * REPLACES its template counterpart in the expansion, so it is written as a
 * whole: writing only a diff would silently drop the template's entries.
 */
function buildInstanceUpdate(
  current: Record<string, unknown>,
  submitted: Record<string, unknown>,
  expanded: Record<string, unknown>,
): Record<string, unknown> {
  const out = structuredClone(current);
  const neverWrite = new Set(["extends", "patches", "nodes", "edges", "id"]);
  const keys = new Set([
    ...Object.keys(submitted),
    ...INSTANCE_EDITABLE_KEYS,
    "name",
    "description",
  ]);
  for (const key of keys) {
    if (neverWrite.has(key) || BOOKKEEPING_KEYS.has(key)) continue;
    const inCurrent = key in current;
    const inSubmitted = key in submitted;
    if (key === "metadata") {
      const own = ownFields(submitted.metadata, current.metadata, expanded.metadata);
      if (own === undefined) {
        if (inCurrent && !inSubmitted) delete out.metadata;
        continue;
      }
      if (Object.keys(own).length === 0) delete out.metadata;
      else out.metadata = own;
      continue;
    }
    if (!inSubmitted) {
      if (inCurrent) delete out[key];
      continue;
    }
    if (
      inCurrent ||
      !(key in expanded) ||
      !isDeepStrictEqual(submitted[key], expanded[key])
    ) {
      out[key] = structuredClone(submitted[key]);
    }
  }
  return out;
}

/** Apply the instance's own top-level fields over an expansion — the overlay
 * order of `expandInstanceFlow` (instance wins, `metadata` merged). */
function applyOwnFields(
  expanded: Record<string, unknown>,
  submitted: Record<string, unknown>,
): Record<string, unknown> {
  const out = structuredClone(expanded);
  for (const key of INSTANCE_EDITABLE_KEYS) {
    const own = asObject(submitted[key]);
    if (own === undefined) continue;
    if (key === "metadata") {
      const base = asObject(out.metadata) ?? {};
      out.metadata = { ...base, ...structuredClone(own) };
    } else {
      out[key] = structuredClone(own);
    }
  }
  return out;
}

/**
 * Decide one write whose current file (or submission) carries `extends`.
 * `currentParsed` is the parsed current file content (undefined for a new
 * file); `submitted` is the definition as submitted to /flows/write.
 */
export function guardTemplateInstanceWrite(
  flowsDir: string,
  fileName: string,
  submitted: unknown,
  currentParsed: Record<string, unknown> | undefined,
): TemplateWriteDecision {
  const submittedObj = asObject(submitted);
  if (submittedObj === undefined) return { kind: "not-an-instance" };

  const currentHasExtends = currentParsed !== undefined && "extends" in currentParsed;
  const submittedHasExtends = "extends" in submittedObj;
  if (!currentHasExtends && !submittedHasExtends) return { kind: "not-an-instance" };

  const registry = loadTemplateRegistry(flowsDir);

  // An instance-form submission (carries `extends`): `extends.params` and
  // `patches` are the instance's own fields and stay editable. Accept once the
  // expansion resolves — a broken parameter or patch must not reach the disk.
  if (submittedHasExtends) {
    const expansion = registry.expandInstance(structuredClone(submittedObj));
    if ("errors" in expansion) {
      return {
        kind: "blocked",
        status: 400,
        message: `The submitted instance does not expand against its template: ${expansion.errors.join("; ")}`,
      };
    }
    const content = structuredClone(submittedObj);
    for (const key of INSTANCE_EDITABLE_KEYS) {
      const own = asObject(content[key]);
      if (own === undefined) continue;
      for (const bookkeeping of BOOKKEEPING_KEYS) delete own[bookkeeping];
    }
    return { kind: "instance-write", content, expanded: expansion.raw };
  }

  // The current file is an instance and the submission is the expanded canvas
  // form: nodes/edges must still match the current expansion, or the write is
  // a template edit in disguise.
  const currentExpansion = registry.expandInstance(
    structuredClone(currentParsed as Record<string, unknown>),
  );
  if ("errors" in currentExpansion) {
    return {
      kind: "blocked",
      status: 409,
      message:
        `This flow extends "${extendsRefLabel((currentParsed as Record<string, unknown>).extends)}" ` +
        `but the template cannot be resolved: ${currentExpansion.errors.join("; ")}. ` +
        "Fix the template before writing the instance.",
    };
  }

  // The expansion with the submission's own fields applied: this is what the
  // write route validates (via expandForValidation), and what the canvas must
  // match after the same sub-flow merge the editor's source form went through.
  const expanded = applyOwnFields(currentExpansion.raw, submittedObj);
  const forCompare = structuredClone(expanded);
  resolveFlowSourceIncludes(forCompare, flowsDir, fileName);
  if (
    !isDeepStrictEqual(submittedObj.nodes ?? [], forCompare.nodes ?? []) ||
    !isDeepStrictEqual(submittedObj.edges ?? [], forCompare.edges ?? [])
  ) {
    return {
      kind: "blocked",
      status: 409,
      message: blockedMessage((currentParsed as Record<string, unknown>).extends),
    };
  }

  return {
    kind: "instance-write",
    content: buildInstanceUpdate(
      currentParsed as Record<string, unknown>,
      submittedObj,
      currentExpansion.raw,
    ),
    expanded,
  };
}
