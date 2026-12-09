// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * RAG context markers and conversation history trimming
 * (`src/graph/exec-rag.ts`)
 *
 * Split out of `exec-runtime.ts` (T12.3); re-exported from there, so existing
 * importers are unchanged. Pure functions only, no engine state.
 */

import { SystemMessage } from "@langchain/core/messages";
import type { ModelMessage } from "ai";

// ---------------------------------------------------------------------------
// RAG context management — prevent accumulation across checkpointed turns
// ---------------------------------------------------------------------------

/**
 * Well-known prefix injected by the `parallel` node's RAG fusion step. Used as
 * a stable marker to identify system messages that carry RAG context, so they
 * can be stripped from prior turns to prevent unbounded growth in checkpointed
 * conversations. The prefix is intentionally kept as a short literal substring
 * rather than a regex so it is fast to match on every message.
 */
export const RAG_CONTEXT_MARKER =
  "The following sources are ordered by relevance to the question.";

/**
 * An alternative marker for tag-scoped RAG context, which begins with the
 * authoritative-source header before the standard citation preamble.
 */
const RAG_AUTHORITATIVE_MARKER = "Authoritative source tag for this question:";

/**
 * Markers used before the prompts were translated to English.
 *
 * A checkpointed conversation persists the system messages verbatim, so a
 * deployment that upgrades mid-conversation still has German-marked RAG context
 * in its history. Without these, `deduplicateRagContext` would stop recognising
 * those messages and the context would grow unbounded for the rest of the
 * session — the exact failure the marker exists to prevent. Safe to drop once no
 * live checkpoint predates the translation.
 */
const LEGACY_RAG_MARKERS = [
  "Die folgenden Quellen wurden nach Relevanz zur Frage sortiert.",
  "Gefragter Mandant:",
] as const;

/**
 * Returns `true` when the given BaseMessage content carries RAG context
 * injected by the parallel node's fusion step.
 */
export function isRagContextMessage(content: string): boolean {
  return (
    content.includes(RAG_CONTEXT_MARKER) ||
    content.startsWith(RAG_AUTHORITATIVE_MARKER) ||
    LEGACY_RAG_MARKERS.some((marker) => content.includes(marker))
  );
}

/**
 * Strips all RAG-context system messages from a `BaseMessage[]` array EXCEPT
 * for the LAST one (which is the freshest retrieval for the current turn).
 * This prevents RAG context from accumulating across checkpointed turns.
 *
 * When called on the messages entering the LLM handler:
 * - Turn 1: 1 RAG message → kept (no-op).
 * - Turn 3: 3 RAG messages → only the last is kept.
 *
 * Non-RAG system messages (e.g. the node's own system prompt) are untouched.
 */
export function deduplicateRagContext(
  messages: import("@langchain/core/messages").BaseMessage[],
): import("@langchain/core/messages").BaseMessage[] {
  // Find indices of all RAG-context system messages.
  const ragIndices: number[] = [];
  for (const [i, m] of messages.entries()) {
    if (m._getType() !== "system") continue;
    const content = typeof m.content === "string" ? m.content : "";
    if (isRagContextMessage(content)) ragIndices.push(i);
  }
  if (ragIndices.length <= 1) return messages; // nothing to dedup

  // Keep only the last RAG message; remove all earlier ones.
  const toRemove = new Set(ragIndices.slice(0, -1));
  return messages.filter((_, i) => !toRemove.has(i));
}

/**
 * Model-facing copy of `messages` with the injected RAG-context system
 * messages' document references replaced by their short ref-handles.
 *
 * The tool node's grounding sections carry `(Ref: ...)` lines that the header
 * explicitly advertises as `get_document`/`get_summary` arguments — the model
 * must re-quote them verbatim, and a small model truncates long paths
 * (trace 55c5b138). Registering the references happens in the tool node; this
 * masks ONLY the copy handed to the model, so the persisted state, the client
 * citations and every audit surface keep the real references. Non-RAG system
 * messages and messages without a masked change are returned by reference.
 */
export function maskRagContextForModel(
  messages: import("@langchain/core/messages").BaseMessage[],
  refHandles: import("./ref-handles.js").RefHandleRegistry,
): import("@langchain/core/messages").BaseMessage[] {
  let changed = false;
  const out = messages.map((m) => {
    if (m._getType() !== "system") return m;
    const content = typeof m.content === "string" ? m.content : "";
    if (content === "" || !isRagContextMessage(content)) return m;
    const masked = refHandles.maskText(content);
    if (masked === content) return m;
    changed = true;
    return new SystemMessage({
      content: masked,
      additional_kwargs: m.additional_kwargs,
      response_metadata: m.response_metadata,
      id: m.id,
      ...(m.name !== undefined ? { name: m.name } : {}),
    });
  });
  return changed ? out : messages;
}

// ---------------------------------------------------------------------------
// Conversation history trimming — sliding window for multi-turn dialogs
// ---------------------------------------------------------------------------

/**
 * Trims a ModelMessage[] to at most `maxTurns` user/assistant exchange pairs,
 * always preserving:
 *   - The leading system message(s) (position 0, role === "system").
 *   - The LAST `maxTurns` complete user→assistant exchanges.
 *   - Any trailing messages after the last assistant message (the current
 *     user query + any freshly injected context).
 *
 * This prevents unbounded context growth in multi-turn checkpointed dialogs
 * while keeping the system prompt and recent conversation intact.
 *
 * Tool messages (role: "tool") are kept alongside the assistant turn that
 * requested them — they count as part of the same "exchange".
 */
export function trimConversationHistory(
  messages: ModelMessage[],
  maxTurns: number,
): ModelMessage[] {
  if (maxTurns <= 0) return messages;

  // Separate leading system messages.
  const firstNonSystemIdx = messages.findIndex((m) => m.role !== "system");
  const systemEnd = firstNonSystemIdx === -1 ? messages.length : firstNonSystemIdx;
  const systemPrefix = messages.slice(0, systemEnd);
  const conversationMessages = messages.slice(systemEnd);

  if (conversationMessages.length === 0) return messages;

  // Identify turn boundaries: each "turn" starts with a user message.
  // A turn includes: user, [assistant, [tool, ...]*]*
  const turnStartIndices: number[] = [];
  for (const [i, m] of conversationMessages.entries()) {
    if (m.role === "user") {
      turnStartIndices.push(i);
    }
  }

  if (turnStartIndices.length <= maxTurns) return messages; // no trimming needed

  // Keep only the last `maxTurns` user-initiated turns.
  const keepFrom = turnStartIndices[turnStartIndices.length - maxTurns];
  if (keepFrom === undefined) return messages;
  return [...systemPrefix, ...conversationMessages.slice(keepFrom)];
}
