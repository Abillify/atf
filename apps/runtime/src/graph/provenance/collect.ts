// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Provenance collection points (ADR-0047).
 *
 * Where the platform already sees the trust signal of arriving content, this
 * module records it per value into the execution's
 * {@link ProvenanceRegistry}. The three collection points mirror the taint
 * marking in `injection-findings.ts` — same sources, same precedence — but
 * label values instead of the run:
 *
 * - Tool results: untrusted when the Gate `_meta["io.atf/content-trust"]`
 *   label or a Search `content_trust` label says so, or when the serving MCP
 *   server is not explicitly `contentTrust: "trusted"`; trusted otherwise.
 *   The same precedence `markTaintFromUntrustedSource` applies.
 * - Retrieval chunks: untrusted, source `retrieval/<collection>` — Search
 *   labels everything untrusted today (ADR 0032).
 * - The user's request text and the system prompt: trusted. This is the
 *   planner/user boundary of the CaMeL pattern and a declared policy choice,
 *   not an observation (ADR-0047 §3).
 *
 * Every function is a no-op when no registry is present, so a run that did
 * not opt in pays nothing.
 */

import { GATE_CONTENT_TRUST_META_KEY } from "../injection-findings.js";
import { collectNumbers, collectStrings, type ProvenanceRegistry } from "./registry.js";
import { labelFor, type ProvenanceLabel } from "./labels.js";

/** True when the MCP result `_meta` carries the Gate's untrusted label. */
function metaLabelsUntrusted(meta: unknown): boolean {
  if (meta === null || typeof meta !== "object") return false;
  const label = (meta as Record<string, unknown>)[GATE_CONTENT_TRUST_META_KEY];
  return (
    label !== null &&
    typeof label === "object" &&
    (label as Record<string, unknown>).content_trust === "untrusted"
  );
}

/**
 * Label a tool result the way the taint rule labels the run: an explicit
 * untrusted `_meta` label wins; otherwise the server's configured trust
 * decides (an unknown server is untrusted).
 */
export function labelToolResult(
  sourceRef: string,
  meta: unknown,
  contentTrustOf: ((server: string) => "trusted" | "untrusted") | undefined,
): ProvenanceLabel {
  if (metaLabelsUntrusted(meta)) return labelFor("untrusted", [sourceRef]);
  const server = sourceRef.split("/")[0] ?? "";
  const trusted = contentTrustOf?.(server) === "trusted";
  return labelFor(trusted ? "trusted" : "untrusted", [sourceRef]);
}

/** Register every string of a (JSON-ish) tool result under `label`. */
export function registerToolResult(
  registry: ProvenanceRegistry | undefined,
  content: unknown,
  label: ProvenanceLabel,
): void {
  if (registry === undefined) return;
  for (const text of collectStrings(content)) {
    registry.register(text, label);
  }
  for (const number of collectNumbers(content)) {
    registry.registerNumber(number, label);
  }
}


/** Register retrieved chunk texts: untrusted, source `retrieval/<collection>`. */
export function registerRetrieval(
  registry: ProvenanceRegistry | undefined,
  collection: string,
  texts: readonly string[],
): void {
  if (registry === undefined) return;
  const label = labelFor("untrusted", [`retrieval/${collection}`]);
  for (const text of texts) {
    registry.register(text, label);
  }
}

/**
 * Register the request's own text as the trust root: system messages and the
 * user's turns are `trusted`. Of a structured message only the text parts
 * count: an attached file is content the user passed on, not something they
 * said, so its values stay unknown. Called once per run before any node
 * executes.
 */
export function registerRequestInputs(
  registry: ProvenanceRegistry | undefined,
  messages: ReadonlyArray<{ role: string; content: unknown }>,
): void {
  if (registry === undefined) return;
  for (const message of messages) {
    if (message.role !== "system" && message.role !== "user") continue;
    const label = labelFor("trusted", [message.role]);
    for (const text of spokenTexts(message.content)) {
      registry.register(text, label);
    }
  }
}

/** What the user wrote, one entry per turn that has any text. */
export function userTexts(
  messages: ReadonlyArray<{ role: string; content: unknown }>,
): string[] {
  return messages
    .filter((message) => message.role === "user")
    .map((message) => spokenTexts(message.content).join("\n").trim())
    .filter((text) => text !== "");
}

/** The text a message states itself: string content, or its text parts. */
function spokenTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: unknown) => {
    if (typeof part === "string") return [part];
    if (part === null || typeof part !== "object") return [];
    const { type, text } = part as { type?: unknown; text?: unknown };
    return (type === "text" || type === "input_text") && typeof text === "string"
      ? [text]
      : [];
  });
}
