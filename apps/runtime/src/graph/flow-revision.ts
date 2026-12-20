// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Revision identity of a loaded flow, reported in the debug trace.
 *
 * `metadata.version` is declared by a human and can be forgotten or reused.
 * `flow_digest` is computed from the definition the runtime actually executes
 * (prompt files, sub-flows and model shortcuts already expanded), so two
 * traces with the same digest ran identical flow logic, whatever the declared
 * version says. `subflow_versions` lists the sub-flow files merged into the
 * flow with the version each declares.
 */
import { createHash } from "node:crypto";
import { canonicalizeForBundleHash } from "../observability/evidence-bundle.js";
import type { FlowDefinition } from "../types/flow.js";
import type {
  DebugPromptPackageVersion,
  DebugSubflowVersion,
} from "../types/debug-trace.js";

/** Metadata that never changes behaviour (layout, prose) or is load-time bookkeeping. */
const NON_BEHAVIOURAL_METADATA = new Set([
  "ui",
  "changelog",
  "$includeOrigins",
  "$includeEdgeOrigins",
  "$subflowVersions",
  "$templateProvenance",
  "$promptPackageVersions",
]);

/** Load-time bookkeeping key holding `relPath -> declared sub-flow version`. */
export const SUBFLOW_VERSIONS_KEY = "$subflowVersions";

/**
 * Load-time bookkeeping key holding the prompt-package files a `#[[pkg:…]]`
 * include resolved to (ADR 0075, WS21-T18): an array of
 * `{ name, version, file, sha256 }`. Written by the parser next to
 * `$subflowVersions`; excluded from the digest like the other bookkeeping
 * keys, because the inlined prompt content is already part of the digest.
 */
export const PROMPT_PACKAGE_VERSIONS_KEY = "$promptPackageVersions";

/** `sha256:<hex>` over the canonical form of the executed flow definition. */
export function computeFlowDigest(flow: FlowDefinition): string {
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flow.metadata ?? {})) {
    if (!NON_BEHAVIOURAL_METADATA.has(key)) metadata[key] = value;
  }
  const canonical = canonicalizeForBundleHash({ ...flow, metadata });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

/** Sub-flow files merged into the flow, with the version each declares (null = none). */
export function subflowVersionsOf(flow: FlowDefinition): DebugSubflowVersion[] {
  const raw = (flow.metadata as Record<string, unknown> | undefined)?.[
    SUBFLOW_VERSIONS_KEY
  ];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>)
    .map(([path, version]) => ({
      path,
      version: typeof version === "string" ? version : null,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Prompt-package files the flow included via `#[[pkg:…]]` (ADR 0075,
 * WS21-T18), each with the version its range resolved to and the SHA-256 of
 * the file bytes that were inlined. Written by the parser under
 * {@link PROMPT_PACKAGE_VERSIONS_KEY}; malformed entries are dropped rather
 * than trusted. Sorted by package name, then file path.
 */
export function promptPackageVersionsOf(
  flow: FlowDefinition,
): DebugPromptPackageVersion[] {
  const raw = (flow.metadata as Record<string, unknown> | undefined)?.[
    PROMPT_PACKAGE_VERSIONS_KEY
  ];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (e): e is DebugPromptPackageVersion =>
        e !== null &&
        typeof e === "object" &&
        typeof (e as DebugPromptPackageVersion).name === "string" &&
        typeof (e as DebugPromptPackageVersion).version === "string" &&
        typeof (e as DebugPromptPackageVersion).file === "string" &&
        typeof (e as DebugPromptPackageVersion).sha256 === "string",
    )
    .map(({ name, version, file, sha256 }) => ({ name, version, file, sha256 }))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.file.localeCompare(b.file),
    );
}

/**
 * The flow template an instance was expanded from (ADR 0075, WS21-T08), or
 * `undefined` for a flow that does not extend a template. Written by the
 * loader under `$templateProvenance`; excluded from the digest above, so the
 * `flow_digest` of an instance is the digest of its expanded definition.
 */
export function templateProvenanceOf(
  flow: FlowDefinition,
): { id: string; version: string; sha256: string } | undefined {
  const raw = (flow.metadata as Record<string, unknown> | undefined)?.[
    "$templateProvenance"
  ];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.id !== "string" ||
    typeof rec.version !== "string" ||
    typeof rec.sha256 !== "string"
  ) {
    return undefined;
  }
  return { id: rec.id, version: rec.version, sha256: rec.sha256 };
}
