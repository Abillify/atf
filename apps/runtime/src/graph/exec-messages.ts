// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Message sanitisation and conversation-shape repair for the model call
 * (`src/graph/exec-messages.ts`)
 *
 * Split out of `exec-runtime.ts` (T12.3); re-exported from there, so existing
 * importers are unchanged. Pure functions only, no engine state.
 */

import type { ModelMessage } from "ai";
import type { LlmConfig } from "../types/flow.js";

// ---------------------------------------------------------------------------
// Message sanitization
// ---------------------------------------------------------------------------

/**
 * Removes replayed Gemini 3 function-call turns that cannot be validated.
 *
 * Gemini 3 requires the opaque thought signature from its original response on
 * every historical function call. OpenAI-compatible clients do not expose that
 * Google-only metadata. Keeping such a call makes the native Google API reject
 * the complete request, so remove the unsigned call and its matching result.
 */
export function stripUnsignedGeminiToolHistory(
  messages: ModelMessage[],
  llm: LlmConfig,
): ModelMessage[] {
  if (
    llm.provider !== "google" ||
    !/(?:^|\/)gemini-3(?:[.\-/]|$)/i.test(llm.model)
  ) {
    return messages;
  }

  const unsignedCallIds = new Set<string>();
  const result: ModelMessage[] = [];

  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const retained = message.content.filter((rawPart) => {
        const part = rawPart as {
          type?: string;
          toolCallId?: string;
          providerMetadata?: {
            google?: { thoughtSignature?: unknown };
          };
        };
        if (part.type !== "tool-call") return true;

        const signature = part.providerMetadata?.google?.thoughtSignature;
        if (typeof signature === "string" && signature.length > 0) return true;
        if (part.toolCallId !== undefined) unsignedCallIds.add(part.toolCallId);
        return false;
      });

      if (retained.length > 0) {
        result.push({ ...message, content: retained } as ModelMessage);
      }
      continue;
    }

    if (message.role === "tool" && Array.isArray(message.content)) {
      const retained = message.content.filter((rawPart) => {
        const part = rawPart as { type?: string; toolCallId?: string };
        return !(
          part.type === "tool-result" &&
          part.toolCallId !== undefined &&
          unsignedCallIds.has(part.toolCallId)
        );
      });
      if (retained.length > 0) {
        result.push({ ...message, content: retained } as ModelMessage);
      }
      continue;
    }

    result.push(message);
  }

  return result;
}

/**
 * Some providers (Gemma via LM Studio, Mistral, etc.) reject system messages
 * that appear after the first position in the message list. RAG retrieval and
 * memory nodes inject system messages mid-conversation as grounding context.
 * This function moves those into the content of the preceding user (or
 * assistant) message so the list stays valid for all providers.
 *
 * Strategy:
 *   - At most ONE system message is kept, and only when it is still in the
 *     leading position (i.e. before any user/assistant/tool turn). That is the
 *     node's system prompt (or an Open WebUI "User Context:" header).
 *   - Every other system message — a second leading one, or any grounding
 *     context injected mid-conversation by retrieval/memory/tool nodes — is
 *     buffered and merged into an adjacent non-system turn. This guarantees the
 *     output never carries a system message outside position 0, which strict
 *     providers (Google Gemini: "system messages are only supported at the
 *     beginning of the conversation") reject.
 *
 * Note: the node-level system prompt is prepended by the caller AFTER this
 * runs. Keeping a non-leading system message here would therefore yield two
 * system messages (prepended prompt + the stray one) — exactly the failure
 * mode this avoids.
 */
export function sanitizeSystemMessages(
  messages: ModelMessage[],
): ModelMessage[] {
  if (messages.length === 0) return messages;

  const result: ModelMessage[] = [];
  const pendingContext: string[] = [];
  let keptLeadingSystem = false;
  let seenNonSystem = false;

  for (const msg of messages) {
    if (msg.role === "system") {
      if (!seenNonSystem && !keptLeadingSystem) {
        // True leading system message — keep it in system position.
        keptLeadingSystem = true;
        result.push(msg);
      } else {
        // A second leading system message, or any mid-conversation system
        // message — buffer its content to be merged into an adjacent turn.
        const text =
          typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content);
        pendingContext.push(text);
      }
      continue;
    }
    seenNonSystem = true;
    if (pendingContext.length > 0) {
      if (typeof msg.content === "string") {
        // Plain-text turn — safe to prepend the buffered context as text.
        const prefix = `${pendingContext.join("\n\n")}\n\n`;
        pendingContext.length = 0;
        result.push({ ...msg, content: prefix + msg.content } as ModelMessage);
      } else {
        // Structured turn (tool-result / tool-call / multimodal parts). Its
        // content MUST stay an array — JSON.stringify-ing it collapses the
        // structure to a string and breaks the ModelMessage[] schema (the AI
        // SDK requires a `tool` message's content to be an array). Emit the
        // buffered context as its own user turn (provider-valid in any
        // position) and keep the structured message untouched.
        result.push({
          role: "user",
          content: pendingContext.join("\n\n"),
        } as ModelMessage);
        pendingContext.length = 0;
        result.push(msg);
      }
    } else {
      result.push(msg);
    }
  }

  // If there were trailing system messages with no following turn, append them
  // to the last message — but only when it carries plain-text content. When the
  // last turn is structured (e.g. a tool result whose content is an array of
  // tool-result parts), stringifying it would break the ModelMessage[] schema,
  // so emit the buffered context as a final user turn instead.
  const last = result[result.length - 1];
  if (pendingContext.length > 0 && last !== undefined) {
    if (typeof last.content === "string") {
      result[result.length - 1] = {
        ...last,
        content: `${last.content}\n\n${pendingContext.join("\n\n")}`,
      } as ModelMessage;
    } else {
      result.push({
        role: "user",
        content: pendingContext.join("\n\n"),
      } as ModelMessage);
    }
    pendingContext.length = 0;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Volatile prompt guidance placement (prompt-cache preservation)
// ---------------------------------------------------------------------------

/**
 * Attaches volatile, per-request guidance text to the message list WITHOUT
 * touching the cacheable prefix.
 *
 * The problem this solves: MCP tool guidance (`getInstructions`) and the
 * "these tools are unavailable" note depend on live server state and on the
 * per-request semantic tool selection. Concatenated onto the FRONT of the system
 * prompt — where they used to live — any change to either invalidates the entire
 * prompt cache: the system message is message 0, so a single changed character
 * there forces a full re-prefill of every subsequent token. On a local
 * OpenAI-compatible server (LM Studio / llama.cpp) that is the difference
 * between a near-instant warm KV cache and reprocessing the whole conversation
 * on every turn.
 *
 * The fix is placement, not content: the guidance is appended to the LAST user
 * message instead. That message is the newest turn — it was never part of the
 * previous request's cacheable prefix anyway — so re-sending changed guidance
 * costs nothing in cache terms. Everything before it stays byte-identical.
 *
 * Why not a second system message: {@link sanitizeSystemMessages} exists because
 * strict providers (Gemini, Gemma/Mistral via LM Studio) reject system messages
 * outside position 0, and the Anthropic provider cannot represent a system block
 * that appears after a user turn. Appending to an existing user message changes
 * neither the message count nor any role, so it is safe on every provider.
 *
 * Recency also helps instruction-following: guidance immediately before the
 * model's turn is followed at least as reliably as guidance buried at the top of
 * a long system prompt.
 *
 * Falls back to returning the list unchanged when there is no user message to
 * attach to (the caller then keeps the guidance in the system prompt, trading
 * cache efficiency for correctness). Pure — never mutates the input.
 */
export function attachVolatileGuidance(
  messages: ModelMessage[],
  guidance: string,
): { messages: ModelMessage[]; attached: boolean } {
  const text = guidance.trim();
  if (text === "") return { messages, attached: false };

  // Target the LAST user message: appending to an earlier one would invalidate
  // everything after it, which is the exact problem being fixed.
  const targetIdx = messages.findLastIndex((m) => m.role === "user");
  const target = targetIdx === -1 ? undefined : messages[targetIdx];
  if (target === undefined) return { messages, attached: false };

  const content = target.content;

  let nextContent: ModelMessage["content"];
  if (typeof content === "string") {
    nextContent = `${content}\n\n${text}`;
  } else if (Array.isArray(content)) {
    // Multimodal / structured user turn: append a text part rather than
    // stringifying the array, which would destroy image/file parts.
    nextContent = [
      ...content,
      { type: "text", text },
    ] as ModelMessage["content"];
  } else {
    // Unknown content shape — leave it alone rather than risk corrupting it.
    return { messages, attached: false };
  }

  const next = [...messages];
  next[targetIdx] = { ...target, content: nextContent } as ModelMessage;
  return { messages: next, attached: true };
}

/**
 * Validates and fixes conversation structure for strict providers like AWS Bedrock.
 *
 * Bedrock rejects conversations that:
 * 1. Start with an assistant message containing tool-calls (without a preceding user message)
 * 2. Have tool-calls without matching tool-results
 * 3. Have orphaned tool messages
 *
 * This function ensures the conversation always starts with a valid turn (system or user)
 * and never begins with an assistant message containing tool-calls.
 *
 * @param messages - The message list after sanitizeSystemMessages
 * @returns Message list safe for strict providers
 */
export function ensureValidConversationStart(
  messages: ModelMessage[],
): ModelMessage[] {
  if (messages.length === 0) return messages;

  // Check if the first non-system message is an assistant message with tool-calls
  const firstNonSystemIdx = messages.findIndex((m) => m.role !== "system");
  const firstNonSystem =
    firstNonSystemIdx === -1 ? undefined : messages[firstNonSystemIdx];
  if (firstNonSystem === undefined) {
    // Only system messages - this is fine
    return messages;
  }

  // Check if it's an assistant message with tool-calls
  if (firstNonSystem.role === "assistant") {
    const content = firstNonSystem.content;
    const hasToolCalls =
      Array.isArray(content) &&
      content.some((part: unknown) => {
        const p = part as { type?: string };
        return p.type === "tool-call";
      });

    if (hasToolCalls) {
      // This is invalid for Bedrock - remove all tool-calls from this message
      // or skip it entirely if it has no text content
      const textParts = Array.isArray(content)
        ? content.filter((part: unknown) => {
            const p = part as { type?: string };
            return p.type === "text";
          })
        : [];

      if (textParts.length > 0) {
        // Keep the message but remove tool-calls
        const textContent = textParts
          .map((part: unknown) => {
            const p = part as { text?: string };
            return p.text || "";
          })
          .join("\n")
          .trim();

        return [
          ...messages.slice(0, firstNonSystemIdx),
          { role: "assistant", content: textContent } as ModelMessage,
          ...messages.slice(firstNonSystemIdx + 1),
        ];
      } else {
        // No text content - skip this message entirely
        return [
          ...messages.slice(0, firstNonSystemIdx),
          ...messages.slice(firstNonSystemIdx + 1),
        ];
      }
    }
  }

  return messages;
}

/**
 * Removes tool-call parts that the AI SDK prompt builder would reject.
 *
 * `convertToLanguageModelPrompt` (ai@7) requires that every `tool-call` part in
 * an assistant message is answered by a matching `tool-result` part in the
 * tool message(s) IMMEDIATELY following it. A `tool-call` whose result is
 * missing there — or a duplicate `tool-call` reusing an id whose result was
 * already consumed by an earlier call — throws `AI_MissingToolResultsError`
 * and aborts the whole request before it ever reaches the model.
 *
 * How a poisoned thread arises (the production regression this guards):
 * a passthrough (client-executed) tool call is persisted with empty args
 * (`aiResponseMessagesToBaseMessages` strips them for DLP), but the client
 * replays the same call with its real args. The threaded-history fingerprint
 * differs, so the whole client transcript is appended instead of just the new
 * tool result — leaving TWO assistant messages with the SAME tool-call id and
 * only ONE result, sitting after the second call. The id-set based
 * `filterOrphanedToolResults` cannot see this (the id does have a result
 * somewhere), so both calls survive into the prompt and the first one — now
 * followed by system/user messages rather than its result — fails.
 *
 * This pass is the prompt-level safety net: it walks the message list, and for
 * each assistant tool-call keeps it only when an unconsumed matching result
 * directly follows. Each id is consumed once, so a duplicate call is dropped
 * while the call that actually owns the result is kept. Assistant messages
 * left with no content and tool messages left with no results are dropped.
 *
 * Pure and idempotent: a structurally valid prompt is returned by identity, so
 * the cacheable prefix is untouched. Returns counts of what was removed so the
 * caller can emit a diagnostic.
 */
export function removeOrphanedToolCalls(messages: ModelMessage[]): {
  messages: ModelMessage[];
  removedToolCalls: number;
  removedToolResults: number;
} {
  const partId = (part: unknown): string | undefined => {
    const id = (part as { toolCallId?: unknown }).toolCallId;
    return typeof id === "string" ? id : undefined;
  };
  const partType = (part: unknown): string | undefined =>
    (part as { type?: unknown }).type as string | undefined;

  // Pass 1: for every assistant tool-call occurrence, decide whether it owns
  // an unconsumed result in the contiguous run of tool messages right after
  // it. Keyed by message index, not id alone — two assistant messages may
  // share one id and only the occurrence adjacent to the result may survive.
  const keptByIndex = new Map<number, Set<string>>();
  const consumed = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m === undefined || m.role !== "assistant" || !Array.isArray(m.content))
      continue;
    const callIds = m.content
      .filter((p) => partType(p) === "tool-call")
      .map(partId)
      .filter((id): id is string => id !== undefined);
    if (callIds.length === 0) continue;
    const available = new Set<string>();
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j];
      if (next === undefined || next.role !== "tool") break;
      if (Array.isArray(next.content)) {
        for (const p of next.content) {
          if (partType(p) === "tool-result") {
            const id = partId(p);
            if (id !== undefined) available.add(id);
          }
        }
      }
    }
    const kept = new Set<string>();
    for (const id of callIds) {
      if (available.has(id) && !consumed.has(id)) {
        kept.add(id);
        consumed.add(id);
      }
    }
    if (kept.size > 0) keptByIndex.set(i, kept);
  }
  const keptResultIds = new Set<string>(consumed);

  // Pass 2: rebuild, dropping unowned tool-call parts and orphaned results.
  let removedToolCalls = 0;
  let removedToolResults = 0;
  let changed = false;
  const out: ModelMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m === undefined) continue;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const hasCall = m.content.some((p) => partType(p) === "tool-call");
      if (!hasCall) {
        out.push(m);
        continue;
      }
      const keptIds = keptByIndex.get(i);
      const kept = m.content.filter((p) => {
        if (partType(p) !== "tool-call") return true;
        const id = partId(p);
        const keep = id !== undefined && keptIds?.has(id) === true;
        if (!keep) removedToolCalls++;
        return keep;
      });
      if (kept.length === 0) {
        changed = true;
        continue; // assistant left empty — drop it
      }
      if (kept.length !== m.content.length) {
        changed = true;
        out.push({ ...m, content: kept } as ModelMessage);
      } else {
        out.push(m);
      }
      continue;
    }
    if (m.role === "tool" && Array.isArray(m.content)) {
      const kept = m.content.filter((p) => {
        if (partType(p) !== "tool-result") return true;
        const id = partId(p);
        const keep = id !== undefined && keptResultIds.has(id);
        if (!keep) removedToolResults++;
        return keep;
      });
      if (kept.length === 0) {
        changed = true;
        continue; // tool message left empty — drop it
      }
      if (kept.length !== m.content.length) {
        changed = true;
        out.push({ ...m, content: kept } as ModelMessage);
      } else {
        out.push(m);
      }
      continue;
    }
    out.push(m);
  }

  return {
    messages: changed ? out : messages,
    removedToolCalls,
    removedToolResults,
  };
}

/**
 * Default text for the turn {@link ensureTrailingUserTurn} appends. Deliberately
 * task-neutral: it must not describe an outcome, only re-open the model's turn
 * and mark the preceding assistant content as engine-supplied context.
 */
export const TRAILING_USER_TURN_TEXT =
  "The preceding assistant messages are supplied context, not your answer. " +
  "Perform the task from the system instruction now and emit exclusively the " +
  "result it requires.";

/**
 * Guarantees the prompt does not END on an assistant turn.
 *
 * Why this exists: engine-internal context is injected as assistant messages —
 * the agent-harness returns its aggregated findings as one `AIMessage`
 * (`resultMode: "context"`), and {@link sanitizeSystemMessages} folds a TRAILING
 * system message (e.g. the coverage verifier's sanitized ledger) into the last
 * message, which is exactly that assistant turn. The resulting message list ends
 * with `assistant`, and an OpenAI-compatible chat endpoint then renders
 * `…<|im_start|>assistant\n<context><|im_end|>\n<|im_start|>assistant\n`: the
 * model is asked to open a SECOND consecutive assistant turn directly after one
 * that already closed. Qwen builds answer that by emitting the end token
 * immediately — an empty completion, deterministically, at temperature 0, on
 * every retry and on every fallback candidate (both local candidates are Qwen).
 * That is the "empty LLM response (no visible text and no tool call)" a
 * fail-closed coverage verifier encountered after a long-running test.
 *
 * Appending one short user turn removes the double-assistant shape, so the model
 * gets a normal turn boundary to answer at, and simultaneously restores the
 * role semantics: carried findings are context handed to the model, not words it
 * supposedly already said.
 *
 * Pure. A list that already ends with a user/tool turn is returned unchanged, so
 * the ordinary chat path (which always ends with the new user message) and the
 * cacheable prefix are untouched.
 */
export function ensureTrailingUserTurn(
  messages: ModelMessage[],
  text: string = TRAILING_USER_TURN_TEXT,
): { messages: ModelMessage[]; appended: boolean } {
  const last = messages[messages.length - 1];
  if (last === undefined || last.role !== "assistant") {
    return { messages, appended: false };
  }
  return {
    messages: [...messages, { role: "user", content: text } as ModelMessage],
    appended: true,
  };
}
