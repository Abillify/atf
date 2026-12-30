// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Citation de-duplication, context placeholders, attachment and query readers
 * (`src/graph/exec-context.ts`)
 *
 * Split out of `exec-runtime.ts` (T12.3); re-exported from there, so existing
 * importers are unchanged. Pure functions only, no engine state.
 */

import type { RequestContext, } from "../types/monitoring.js";
import type {
  Citation,
} from "../types/openai.js";
import {
  renderTemplateNamespaced,
  TEMPLATE_PLACEHOLDER_RE,
  type TurnSnapshot,
} from "./classification-access.js";
import { piiPromptContext } from "./pii-prompt-scope.js";
// Type-only — erased at compile time, so this does not create a runtime import
// cycle with graph-engine.ts (which value-imports this module).
import type { AgentState } from "./graph-engine.js";

/**
 * Collapses vectorsearch citations to one entry per document, keyed by url
 * (falling back to title), keeping the highest-scoring chunk's snippet/score,
 * and sorts by score descending. Mirrors the deduplication used for the tool
 * result accordion so the citation numbering `[n]` lines up with the document
 * overview the user sees.
 */
export function dedupeCitations(citations: Citation[]): Citation[] {
  const byDoc = new Map<string, Citation>();
  for (const c of citations) {
    const key = c.url.length > 0 ? c.url : c.title;
    const existing = byDoc.get(key);
    if (existing === undefined) {
      byDoc.set(key, { ...c });
    } else if (c.similarity_score > existing.similarity_score) {
      existing.similarity_score = c.similarity_score;
      existing.snippet = c.snippet;
      existing.title = c.title;
    }
  }
  return Array.from(byDoc.values()).sort(
    (a, b) => b.similarity_score - a.similarity_score,
  );
}

/**
 * Resolves `{{context.<path>}}` placeholders in an LLM system-prompt string
 * using the per-request {@link RequestContext}.  Unknown paths resolve to an
 * empty string so prompts degrade gracefully when a field is absent (e.g.
 * anonymous requests without a userName).
 */
/**
 * Resolves `{{context.<path>}}` and `{{now.<field>}}` placeholders in an LLM
 * system-prompt string.
 *
 * `{{context.<path>}}` reads the per-request {@link RequestContext}; unknown
 * paths resolve to an empty string so prompts degrade gracefully.
 *
 * `{{now.<field>}}` injects the current date/time, so a responder that calls
 * time-based tools (worktime, parking) can resolve relative ranges
 * ("heute"/"morgen"/"diese Woche") to concrete dates itself — the context the
 * mcpgate router LLM used to prepend before it was retired. Fields:
 *   {{now.date}}     → YYYY-MM-DD
 *   {{now.time}}     → HH:MM
 *   {{now.datetime}} → YYYY-MM-DD HH:MM
 *   {{now.weekday}}  → localised weekday (e.g. "Dienstag")
 *   {{now.iso}}      → full ISO-8601 with offset
 *   {{now.timezone}} → IANA timezone used
 * Times are rendered in {@link NOW_TIMEZONE} (Europe/Berlin) to match the
 * worktime/parking domain, independent of the host's clock timezone.
 */
export function resolveContextPlaceholders(
  template: string | undefined,
  ctx: RequestContext,
  namespaces?: { node?: TurnSnapshot; turn?: TurnSnapshot[] },
  now: Date = new Date(),
): string | undefined {
  if (template === undefined || template === "") return template;
  if (!template.includes("{{")) return template;
  // Known template roots. Unknown roots are left intact by
  // renderTemplateNamespaced (so unrelated `{{…}}` text is not swallowed); a
  // known root with a missing sub-path resolves to "" (graceful degradation).
  //   {{context.<path>}}                         → per-request RequestContext
  //   {{now.date|time|datetime|weekday|iso|timezone}}
  //   {{node.<id>.classification.<field>}}        → this run's classifier output
  //   {{turn[<n>].<id>.classification.<field>}}   → n runs ago (0 = current)
  const roots: Record<string, unknown> = {
    // The vault may put placeholders for the caller's own name and address here.
    context: piiPromptContext(ctx),
    now: nowTokens(now),
    node: namespaces?.node ?? {},
    turn: namespaces?.turn ?? [],
  };
  return renderTemplateNamespaced(template, roots);
}

/**
 * Resolves an LLM node's `turnContext` template with the same placeholder
 * roots as {@link resolveContextPlaceholders} and returns the trimmed text, or
 * `undefined` when there is nothing worth sending.
 *
 * Omission rule: when the template references at least one known-root
 * placeholder (`context`, `now`, `node`, `turn`) and EVERY such placeholder
 * resolves to an empty/whitespace value, the whole block is dropped — a static
 * frame like "Bildkontext: " without its value would only mislead the model.
 * Each placeholder is resolved individually: an unknown root stays intact (so
 * it neither counts as referenced nor as empty). A template without any
 * known-root placeholder is sent as-is when non-empty.
 */
export function resolveTurnContext(
  template: unknown,
  ctx: RequestContext,
  namespaces?: { node?: TurnSnapshot; turn?: TurnSnapshot[] },
  now: Date = new Date(),
): string | undefined {
  if (typeof template !== "string" || template.trim() === "") return undefined;
  let referenced = 0;
  let nonEmpty = 0;
  for (const match of template.matchAll(TEMPLATE_PLACEHOLDER_RE)) {
    const value = resolveContextPlaceholders(match[0], ctx, namespaces, now);
    if (value === match[0]) continue; // unknown root — left intact
    referenced++;
    if ((value ?? "").trim() !== "") nonEmpty++;
  }
  if (referenced > 0 && nonEmpty === 0) return undefined;
  const resolved = (
    resolveContextPlaceholders(template, ctx, namespaces, now) ?? ""
  ).trim();
  return resolved === "" ? undefined : resolved;
}

/** Timezone the `{{now.*}}` prompt placeholders render in. */
export const NOW_TIMEZONE = "Europe/Berlin";

/**
 * Computes the `{{now.*}}` token values for a given instant, formatted in
 * {@link NOW_TIMEZONE}. Exported for unit testing.
 */
export function nowTokens(now: Date = new Date()): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: NOW_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (t: string): string =>
    parts.find((p) => p.type === t)?.value ?? "";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const time = `${get("hour")}:${get("minute")}`;
  const weekday = new Intl.DateTimeFormat("de-DE", {
    timeZone: NOW_TIMEZONE,
    weekday: "long",
  }).format(now);
  return {
    date,
    time,
    datetime: `${date} ${time}`,
    weekday,
    iso: now.toISOString(),
    timezone: NOW_TIMEZONE,
  };
}

/**
 * De-duplicates repeated entries in comma-separated LIST lines of an injected
 * MCP tool-guidance block. Motivation: some servers build enumerations from
 * upstream data that contains duplicates — e.g. a ticket tool's guidance
 * "Known epics" line repeats names like "Internal Development ID" ~6× and
 * "Example Gamma EG" twice, which bloats every responder prompt (and is re-sent on
 * each agent-loop step).
 *
 * Conservative by design: a line is only rewritten when it looks like a plain
 * comma-separated list — at least 4 items, every item short and free of
 * JSON/structural characters (`{}[]":`) and sentence punctuation — so prose and
 * JSON arrays (e.g. the parking user list) are left untouched. Order and the
 * first occurrence's original text are preserved; a line without duplicates is
 * returned unchanged.
 */
export function dedupeGuidanceListLines(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (!line.includes(",")) return line;
      // Skip JSON / structured lines (e.g. `[{"login":...}]`).
      if (/[{}[\]":]/.test(line)) return line;
      const parts = line.split(",").map((p) => p.trim());
      if (parts.length < 4) return line;
      if (parts.some((p) => p.length === 0 || p.length > 60 || /[.!?]/.test(p)))
        return line;
      const seen = new Set<string>();
      const out: string[] = [];
      for (const p of parts) {
        const key = p.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(p);
      }
      return out.length === parts.length ? line : out.join(", ");
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// State readers
// ---------------------------------------------------------------------------

const ATTACHED_FILES_BLOCK_RE = /<attached_files>[\s\S]*?<\/attached_files>/gi;

/**
 * Removes Open WebUI `<attached_files>…</attached_files>` blocks from a user
 * text and collapses the leading/repeated blank lines the removal leaves
 * behind. Open WebUI stores file attachments as a separate text part listing
 * file ids and names; used as a retrieval query that markup only adds noise to
 * embedding/BM25 search (local-model trace 01636a1d). Text without the markup
 * is returned unchanged.
 */
export function stripAttachmentMarkup(text: string): string {
  if (!/<attached_files>/i.test(text)) return text;
  return text
    .replace(ATTACHED_FILES_BLOCK_RE, "")
    .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, "\n\n")
    .replace(/^\s+/, "");
}

export function lastUserQuery(state: AgentState): string {
  for (const m of state.messages.toReversed()) {
    if (m._getType() === "human") {
      const c = m.content;
      if (typeof c === "string") return stripAttachmentMarkup(c).trim();
      if (Array.isArray(c)) {
        return c
          .map((p) => {
            const pp = p as { type?: string; text?: string };
            return pp.type === "text"
              ? stripAttachmentMarkup(pp.text ?? "")
              : "";
          })
          .join(" ")
          .trim();
      }
    }
  }
  return "";
}

/**
 * Whether any message carries an image/file attachment. Used by LLM nodes with
 * `config.inputFilter === "attachments"` (e.g. a vision-extraction step) so they
 * are skipped entirely when the request has nothing to extract — otherwise the
 * vision model would just answer the text question and its output would be
 * streamed to the client as a duplicate answer.
 */
export function messagesHaveAttachments(state: AgentState): boolean {
  for (const m of state.messages) {
    const c = m.content;
    if (!Array.isArray(c)) continue;
    for (const part of c) {
      const t = (part as { type?: string }).type;
      if (t === "image_url" || t === "image" || t === "file") return true;
    }
  }
  return false;
}

/**
 * Whether the most recent human message carries an image/file attachment.
 * Unlike `messagesHaveAttachments`, this intentionally ignores attachments
 * from prior checkpointed turns so optional vision preprocessing cannot leak
 * stale image context into a later text-only request.
 */
export function lastUserMessageHasAttachments(state: AgentState): boolean {
  for (const m of state.messages.toReversed()) {
    if (m._getType() !== "human") continue;
    const c = m.content;
    if (!Array.isArray(c)) return false;
    return c.some((part) => {
      const t = (part as { type?: string }).type;
      return t === "image_url" || t === "image" || t === "file";
    });
  }
  return false;
}
