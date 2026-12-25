// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * PII vault at the tool boundary (`src/graph/pii-tool-boundary.ts`, ADR 0036)
 *
 * The vault replaces personal data in the conversation with placeholders, so
 * the model plans tool calls with placeholders too:
 * `ticket_lookup(email="[[PII:EMAIL:…]]")`. A tool that has to look the value
 * up in a real system finds nothing with that. For the tools an operator lists
 * in `PII_VAULT_DETOKENIZE_TOOLS`, this module puts the real values back into
 * the arguments immediately before the call leaves the Runtime.
 *
 * The list IS the security boundary: a listed tool — and whatever it talks
 * to, an MCP server on another host included — receives real personal data.
 * The default is therefore empty, which keeps today's behaviour.
 *
 * Order at the boundary, fixed by the two call sites (`agent-tools.ts`,
 * `handlers/tool.ts`): required-parameter check → egress DLP on the
 * model-supplied arguments → taint and approval → the effective-arguments
 * trace → THIS step → evidence contract, transaction token, `callTool`.
 * Approval prompts, audit records, debug traces, receipts and the tool
 * journal therefore keep the placeholder form; only what goes on the wire
 * (and the hashes that bind it) sees the real values.
 *
 * No `any` at module boundaries.
 */

import { toolRequiresApproval } from "./approval-gate.js";
import { PII_TOKEN_MARKER } from "./pii-vault.js";

/** The one vault capability this boundary needs. */
export interface PiiDetokenizer {
  detokenize(executionId: string, text: string, tenantId?: string): Promise<string>;
}

/** Narrow metrics sink, structurally satisfied by the app-wide `Metrics`. */
export interface PiiToolBoundaryMetrics {
  recordCounter(name: string, labels: Record<string, string>, by?: number): void;
}

/** Counter of tool calls whose arguments were detokenized, by tool. */
export const PII_TOOL_DETOKENIZED_METRIC =
  "aiperator_pii_vault_tool_detokenized_total";

export interface PiiToolBoundary {
  /** Whether `toolRef` (`server/tool`) is on the allowlist. */
  applies(toolRef: string): boolean;
  /**
   * Returns the arguments to send. For a listed tool every placeholder inside
   * a string value — at any depth of objects and arrays — is replaced by its
   * real value; a placeholder the vault cannot resolve stays as it is. The
   * SAME object is returned when nothing changed, so a caller can tell by
   * identity whether real values were put in.
   */
  detokenizeArgs<T>(
    toolRef: string,
    executionId: string,
    args: T,
    tenantId?: string,
  ): Promise<T>;
}

/** Depth beyond which arguments are passed through untouched. */
const MAX_DEPTH = 32;

export async function mapStrings(
  value: unknown,
  replace: (text: string) => Promise<unknown>,
  depth: number,
  wants: (text: string) => boolean = (text) => text.includes(PII_TOKEN_MARKER),
): Promise<unknown> {
  if (typeof value === "string") {
    return wants(value) ? replace(value) : value;
  }
  if (depth >= MAX_DEPTH || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out: unknown[] = [];
    for (const item of value) {
      const mapped = await mapStrings(item, replace, depth + 1, wants);
      if (mapped !== item) changed = true;
      out.push(mapped);
    }
    return changed ? out : value;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const mapped = await mapStrings(item, replace, depth + 1, wants);
    if (mapped !== item) changed = true;
    out[key] = mapped;
  }
  return changed ? out : value;
}

/**
 * Builds the boundary, or `undefined` when no tool is listed — the call sites
 * then skip the step entirely.
 */
export function createPiiToolBoundary(
  vault: PiiDetokenizer,
  patterns: readonly string[],
  metrics?: PiiToolBoundaryMetrics,
): PiiToolBoundary | undefined {
  const list = patterns.map((p) => p.trim()).filter((p) => p !== "");
  if (list.length === 0) return undefined;
  // Same pattern grammar as `APPROVAL_REQUIRE_TOOLS`: full ref, bare tool
  // name, `server/*`, `*`, or a `*` glob (`crm/update_*`).
  const applies = (toolRef: string): boolean =>
    toolRequiresApproval(toolRef, undefined, list);
  return {
    applies,
    async detokenizeArgs<T>(
      toolRef: string,
      executionId: string,
      args: T,
      tenantId?: string,
    ): Promise<T> {
      if (!applies(toolRef)) return args;
      const mapped = await mapStrings(
        args,
        (text) => vault.detokenize(executionId, text, tenantId),
        0,
      );
      if (mapped !== args) {
        metrics?.recordCounter(PII_TOOL_DETOKENIZED_METRIC, { tool: toolRef });
      }
      return mapped as T;
    },
  };
}

// ---------------------------------------------------------------------------
// Process-wide registration
// ---------------------------------------------------------------------------
//
// The vault wraps the engine from the outside (ADR 0007), so the tool call
// sites deep inside it have no reference to it. Like the transaction
// orchestrator (`getTransactionOrchestrator`), the boundary is registered once
// at bootstrap and read where a tool call is dispatched.

let active: PiiToolBoundary | undefined;

/** Registers (or, with `undefined`, clears) the boundary for this process. */
export function setPiiToolBoundary(boundary: PiiToolBoundary | undefined): void {
  active = boundary;
}

/** The registered boundary, or `undefined` when no tool is listed. */
export function getPiiToolBoundary(): PiiToolBoundary | undefined {
  return active;
}

// ---------------------------------------------------------------------------
// Tool results and retrieved content (ADR 0036, step 4)
// ---------------------------------------------------------------------------
//
// `PII_VAULT_SCOPE=messages+context` extends the vault from the inbound
// messages to the text that enters the model context during a run: tool
// results (LLM tool loop and `tool` nodes) and the chunks a `retrieval` node
// injects. The call sites tokenize AFTER the injection scan, the taint
// labels, citation registration and ref-handle masking have taken their copy,
// so the citations streamed to the caller keep the real titles and snippets,
// and BEFORE the text is stored as a tool result or put into a message. The
// tool-result copy that the groundedness gate scores is the tokenized one as
// well: with consistent placeholders (step 2) the answer and its sources then
// carry the same token for the same value, so lexical support still matches.

/** The one vault capability the context scope needs. */
export interface PiiTokenizer extends PiiDetokenizer {
  tokenize(
    executionId: string,
    tenantId: string | undefined,
    text: string,
    flowId?: string,
  ): Promise<string>;
  /** See `PiiVault.nameNote`. */
  nameNote?(executionId: string, text: string): string | undefined;
}

export interface PiiContextScope {
  /**
   * Returns `value` with every string leaf tokenized. The SAME object comes
   * back when nothing was detected. Throws when detection fails under
   * `PII_DETECTOR_FAIL_MODE=closed`, so plaintext never reaches the model
   * silently; the caller treats that like a failed tool call.
   */
  tokenizeValue<T>(
    ctx: { executionId: string; clientId?: string; flowId?: string },
    value: T,
  ): Promise<T>;
  /**
   * `content`, a tokenized tool result the model is about to read, with a note
   * on the names in it that may be a name from the conversation. The SAME value
   * comes back when there is nothing to say or no place to say it: only text
   * and MCP content lists can take a note without changing their data.
   */
  withNameNote<T>(ctx: { executionId: string }, content: T): T;
  /**
   * The inverse for values that go to the CALLER rather than the model —
   * citations built from an already tokenized result — so the sources list a
   * user sees carries the real text. Unresolvable placeholders stay as they are.
   */
  restoreValue<T>(ctx: { executionId: string; clientId?: string }, value: T): Promise<T>;
}

/**
 * Whether a string can hold a personal value. A table of customers has "Ute" or
 * "Kern" in a field of its own, so short strings count too. Left out are those
 * without two letters or five characters, and codes of up to three capitals
 * ("EUR", "API", "ID"), which the models take for organizations.
 */
function mayHoldPii(text: string): boolean {
  if (text.length >= 5) return true;
  return /\p{L}.*\p{L}/su.test(text) && !/^\P{Ll}{1,3}$/u.test(text);
}

export function createPiiContextScope(vault: PiiTokenizer): PiiContextScope {
  return {
    async tokenizeValue<T>(
      ctx: { executionId: string; clientId?: string; flowId?: string },
      value: T,
    ): Promise<T> {
      // A list repeats its statuses and units in every row; ask once for each.
      const harmless = new Set<string>();
      const mapped = await mapStrings(
        value,
        async (text) => {
          const tokenized = await vault.tokenize(ctx.executionId, ctx.clientId, text, ctx.flowId);
          if (tokenized === text) harmless.add(text);
          return tokenized;
        },
        0,
        (text) => mayHoldPii(text) && !harmless.has(text),
      );
      return mapped as T;
    },
    withNameNote<T>(ctx: { executionId: string }, content: T): T {
      if (typeof content === "string") {
        const note = vault.nameNote?.(ctx.executionId, content);
        return (note === undefined ? content : `${content}\n\n${note}`) as T;
      }
      if (!Array.isArray(content) || content.length === 0) return content;
      const parts = content as Array<{ type?: unknown; text?: unknown } | null>;
      if (!parts.every((part) => part !== null && typeof part?.type === "string")) return content;
      const text = parts.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
      const note = vault.nameNote?.(ctx.executionId, text);
      return (note === undefined ? content : [...parts, { type: "text", text: note }]) as T;
    },
    async restoreValue<T>(ctx: { executionId: string; clientId?: string }, value: T): Promise<T> {
      const mapped = await mapStrings(
        value,
        (text) => vault.detokenize(ctx.executionId, text, ctx.clientId),
        0,
      );
      return mapped as T;
    },
  };
}

let activeContextScope: PiiContextScope | undefined;

/** Registers (or clears) the context scope for this process. */
export function setPiiContextScope(scope: PiiContextScope | undefined): void {
  activeContextScope = scope;
}

/** The registered context scope, or `undefined` with `PII_VAULT_SCOPE=messages`. */
export function getPiiContextScope(): PiiContextScope | undefined {
  return activeContextScope;
}
