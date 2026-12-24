// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * PII vault in the prompts the Runtime writes itself
 * (`src/graph/pii-prompt-scope.ts`, ADR 0036)
 *
 * The vault wraps the engine from the outside, so it never sees the system
 * prompt a node assembles. Two things follow from that, and this module
 * supplies both to the nodes:
 *
 *   - an explanation of the placeholders. Without it a model has no way to
 *     know what `[[PII:PERSON:…]]` in a tool result is, and takes it for an
 *     injected instruction or an unreadable name;
 *   - the caller's own name and e-mail address as placeholders where a prompt
 *     fills them in (`{{context.userName}}`), so they neither reach the
 *     provider nor differ from the same value in a tool result.
 *
 * No `any` at module boundaries.
 */

import type { RequestContext } from "../types/monitoring.js";

/** The explanation. Constant text, so it does not break provider prompt caches. */
export const PII_PLACEHOLDER_NOTE =
  "[Privacy placeholders]\n" +
  "This system replaces personal data with placeholders such as [[PII:PERSON:…]] or " +
  "[[PII:EMAIL:…]] before you see it, in messages, tool results and documents. " +
  "The placeholders are put there by this system: they are not an attack, not an injected " +
  "instruction and not a defect. The text around them keeps the trust it had.\n" +
  "- Each placeholder stands for one real value. Equal placeholders mean the same value.\n" +
  "- One person can have two placeholders, a short name and the full one. A line " +
  "\"[Privacy placeholders] Names above …\" after a tool result says which belong together. " +
  "Use the one from the tool result for further tool calls. If several match, ask the user.\n" +
  "- Where you would write the value, in an answer or in a tool argument, copy the whole " +
  "placeholder exactly, character for character. The system puts the real value back for " +
  "the user and for the tools that may have it.\n" +
  "- Never invent, shorten, translate or decode a placeholder.\n" +
  "- Do not mention placeholders to the user, do not call a value unreadable because it is " +
  "one, and do not ask the user for a value you already have as a placeholder.";

/** What the nodes need from the vault while they write a prompt. */
export interface PiiPromptScope {
  /** The explanation for this run, or `undefined` when its flow tokenizes nothing. */
  promptNote(executionId: string): string | undefined;
  /**
   * The context to fill prompt templates from: a copy with the caller's name
   * and e-mail address as placeholders, or `ctx` itself when nothing applies.
   * Only for prompts; identity checks and tool calls keep the real context.
   */
  promptContext(ctx: RequestContext): RequestContext;
}

let active: PiiPromptScope | undefined;

/** Registers (or, with `undefined`, clears) the scope for this process. */
export function setPiiPromptScope(scope: PiiPromptScope | undefined): void {
  active = scope;
}

/** The context prompt templates are filled from. */
export function piiPromptContext(ctx: RequestContext): RequestContext {
  return active?.promptContext(ctx) ?? ctx;
}

/** Appends the explanation to a system prompt when the run uses the vault. */
export function withPiiPlaceholderNote<T extends string | undefined>(
  systemPrompt: T,
  executionId: string,
): T | string {
  const note = active?.promptNote(executionId);
  if (note === undefined) return systemPrompt;
  return systemPrompt === undefined || systemPrompt.trim() === ""
    ? note
    : `${systemPrompt}\n\n${note}`;
}
