// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * PII vault engine decorator (`src/graph/pii-vault-engine.ts`)
 *
 * Wraps a {@link GraphEngineService} so the reversible PII tokenization vault
 * (`pii-vault.ts`) sits transparently around EVERY call path that reaches the
 * engine — SSE streaming, non-streaming, async jobs, replay, triggers, MCP —
 * without touching any of those call sites individually:
 *
 *   ingress:  ChatMessage[] text content is tokenized before `executeFlow`
 *             delegates to the real engine, so no node handler, LLM provider,
 *             or MCP tool ever sees the raw PII.
 *             The arguments of tool calls in the history count as message
 *             text: they reach the provider like any other content.
 *   egress:   every `onChunk` the real engine emits has its `delta.content`
 *             and `delta.reasoning_content` detokenized (streaming-safe — a
 *             placeholder split across two chunks is still caught) before the
 *             caller's `onChunk` sees it, so the end user gets their real data
 *             back. The arguments of client tool calls are restored too: the
 *             caller executes those tools and owns the data.
 *   cleanup:  the vault's mapping for the execution is released once the run
 *             finishes (`onDone`) or throws, so nothing outlives the request
 *             that created it.
 *
 * This is the ONLY integration point required — decorate the engine once in
 * bootstrap and every consumer (chat routes, triggers, replay, MCP server)
 * gets the vault for free.
 *
 * No `any` at module boundaries.
 */

import type {
  GraphEngineService,
  CompiledAgentGraph,
} from "./graph-engine/state.js";
import type { RequestContext } from "../types/monitoring.js";
import type {
  ChatMessage,
  ChatCompletionChunk,
  ContentBlock,
  MessageToolCall,
  TokenUsage,
  ToolCallChunk,
} from "../types/openai.js";
import type { MonitoringServiceInterface } from "../monitoring/monitoring-service.js";
import type { FlowGuardrailOverride } from "./flow-guardrail-resolver.js";
import type { FlowDefinition } from "../types/flow.js";
import { PII_TOKEN_MARKER, type PiiVault } from "./pii-vault.js";
import { mapStrings } from "./pii-tool-boundary.js";
import {
  scanAttachmentBlock,
  type MultimodalOptions,
} from "./pii-image-scanner.js";

/** Numbers with fewer digits cannot be a phone, card or account number. */
const MIN_NUMBER_DIGITS = 7;
/** Nesting beyond which arguments are tokenized as raw text instead. */
const MAX_ARGUMENT_DEPTH = 32;

/**
 * Tokenizes the JSON arguments of one tool call from the history: string
 * values, object keys, and numbers long enough to be personal data. Raw text
 * is scanned as a whole when it is not JSON or nests too deeply, so nothing
 * passes unscanned. Numbers that became placeholders are remembered in
 * `numbers`, which lets the way back restore them as numbers.
 */
async function tokenizeArguments(
  raw: string,
  tokenize: (text: string) => Promise<string>,
  numbers: Set<string>,
): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return tokenize(raw);
  }
  let tooDeep = false;
  let changed = false;
  const walk = async (value: unknown, depth: number): Promise<unknown> => {
    if (typeof value === "string") {
      const safe = await tokenize(value);
      if (safe !== value) changed = true;
      return safe;
    }
    if (typeof value === "number") {
      const text = String(value);
      if (text.replace(/\D/g, "").length < MIN_NUMBER_DIGITS) return value;
      const safe = await tokenize(text);
      if (safe === text) return value;
      changed = true;
      numbers.add(text);
      return safe;
    }
    if (value === null || typeof value !== "object") return value;
    if (depth >= MAX_ARGUMENT_DEPTH) {
      tooDeep = true;
      return value;
    }
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) items.push(await walk(item, depth + 1));
      return items;
    }
    const entries: Array<[string, unknown]> = [];
    for (const [key, item] of Object.entries(value)) {
      const safeKey = await tokenize(key);
      if (safeKey !== key) changed = true;
      entries.push([safeKey, await walk(item, depth + 1)]);
    }
    return Object.fromEntries(entries);
  };
  const mapped = await walk(parsed, 0);
  if (tooDeep) return tokenize(raw);
  // Unchanged arguments stay byte-identical (provider prompt caches).
  return changed ? JSON.stringify(mapped) : raw;
}

/** Tokenizes the arguments of every tool call an assistant message carries. */
async function tokenizeToolCalls(
  calls: readonly MessageToolCall[],
  tokenize: (text: string) => Promise<string>,
  numbers: Set<string>,
): Promise<MessageToolCall[]> {
  const out: MessageToolCall[] = [];
  for (const call of calls) {
    const raw = call.function.arguments;
    out.push(
      typeof raw === "string" && raw !== ""
        ? {
            ...call,
            function: {
              ...call.function,
              arguments: await tokenizeArguments(raw, tokenize, numbers),
            },
          }
        : call,
    );
  }
  return out;
}

/**
 * Restores the arguments of a client tool call. The engine emits them as one
 * complete JSON document per call (`makeToolCallChunk`), so values are put
 * back inside the parsed document and quotes in a value cannot break it.
 * Arguments that are not JSON keep their placeholders.
 */
async function detokenizeToolCalls(
  calls: readonly ToolCallChunk[],
  detokenize: (text: string) => Promise<string>,
  numbers: ReadonlySet<string>,
): Promise<ToolCallChunk[]> {
  const restore = async (text: string): Promise<unknown> => {
    const real = await detokenize(text);
    return numbers.has(real) && !numbers.has(text) ? Number(real) : real;
  };
  const out: ToolCallChunk[] = [];
  for (const call of calls) {
    const raw = call.function.arguments;
    if (typeof raw !== "string" || !raw.includes(PII_TOKEN_MARKER)) {
      out.push(call);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      out.push(call);
      continue;
    }
    const mapped = await mapStrings(parsed, restore, 0);
    out.push({
      ...call,
      function: { ...call.function, arguments: JSON.stringify(mapped) },
    });
  }
  return out;
}

/**
 * Tokenizes the text content of every message (string content and text content
 * blocks), its tool-call arguments and reasoning and, when a multimodal control is active, applies it to image/file
 * attachment blocks before they reach the provider (ADR-0016).
 */
async function tokenizeMessages(
  vault: PiiVault,
  executionId: string,
  tenantId: string | undefined,
  messages: readonly ChatMessage[],
  flowId: string,
  numbers: Set<string>,
  multimodal?: MultimodalOptions,
): Promise<ChatMessage[]> {
  const tokenize = (text: string): Promise<string> =>
    vault.tokenize(executionId, tenantId, text, flowId);
  const out: ChatMessage[] = [];
  const multimodalActive =
    multimodal !== undefined && multimodal.mode !== "off";
  for (const original of messages) {
    const msg: ChatMessage = { ...original };
    if (Array.isArray(msg.tool_calls)) {
      msg.tool_calls = await tokenizeToolCalls(msg.tool_calls, tokenize, numbers);
    }
    if (typeof msg.reasoning_content === "string") {
      msg.reasoning_content = await tokenize(msg.reasoning_content);
    }
    if (typeof msg.content === "string") {
      out.push({
        ...msg,
        content: await vault.tokenize(executionId, tenantId, msg.content, flowId),
      });
      continue;
    }
    if (Array.isArray(msg.content)) {
      const blocks: ContentBlock[] = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          blocks.push({
            type: "text",
            text: await vault.tokenize(executionId, tenantId, block.text, flowId),
          });
        } else if (multimodalActive) {
          // Image / file attachment — one-way control (strip, redact, or
          // describe), since pixels cannot be reversibly tokenized like text.
          const { block: scanned, action } = await scanAttachmentBlock(
            block,
            multimodal,
          );
          if (action === "described" && scanned.type === "text") {
            // The vision description is routed through the SAME text
            // tokenization as normal content, so any PII it contains is redacted
            // before the downstream provider ever sees it.
            blocks.push({
              type: "text",
              text: await vault.tokenize(
                executionId,
                tenantId,
                scanned.text,
                flowId,
              ),
            });
          } else {
            blocks.push(scanned);
          }
        } else {
          blocks.push(block);
        }
      }
      out.push({ ...msg, content: blocks });
      continue;
    }
    out.push(msg);
  }
  return out;
}

/**
 * Wraps `engine` so every {@link GraphEngineService.executeFlow} call tokenizes
 * inbound message text and detokenizes outbound chunk content through `vault`.
 * All other methods delegate unchanged.
 */
export function withPiiVault(
  engine: GraphEngineService,
  vault: PiiVault,
  multimodal?: MultimodalOptions,
): GraphEngineService {
  return {
    buildGraph(
      flow: FlowDefinition,
      knownToolIds?: Set<string>,
    ): CompiledAgentGraph {
      return engine.buildGraph(flow, knownToolIds);
    },

    async executeFlow(
      flowId: string,
      messages: ChatMessage[],
      ctx: RequestContext,
      onChunk: (chunk: ChatCompletionChunk) => Promise<void>,
      onDone: (usage: TokenUsage) => Promise<void>,
      monitoring?: MonitoringServiceInterface,
      guardrailOverride?: FlowGuardrailOverride,
      onFinalResponse?: (response: string) => void | Promise<void>,
    ): Promise<void> {
      const executionId = ctx.executionId;
      const tenantId = ctx.clientId;

      const numbers = new Set<string>();
      vault.beginRun(flowId, ctx);
      let tokenizedMessages: ChatMessage[];
      try {
        tokenizedMessages = await tokenizeMessages(
          vault,
          executionId,
          tenantId,
          messages,
          flowId,
          numbers,
          multimodal,
        );
        vault.conversationRead(executionId);
      } catch (err) {
        // The run ends here, so nothing else would drop what it stored.
        await vault.release(executionId, tenantId);
        throw err;
      }

      const detokStream = vault.createDetokenizeStream(executionId, tenantId);
      // Reasoning is a text stream of its own, with its own split placeholders.
      const reasoningStream = vault.createDetokenizeStream(executionId, tenantId);
      const emitText = async (
        delta: { content: string } | { reasoning_content: string },
      ): Promise<void> => {
        await onChunk({
          id: `pii-vault-flush-${executionId}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: flowId,
          choices: [{ index: 0, delta, finish_reason: null }],
        });
      };
      const flushReasoning = async (): Promise<void> => {
        const rest = await reasoningStream.flush();
        if (rest.length > 0) await emitText({ reasoning_content: rest });
      };
      const wrappedOnChunk = async (
        chunk: ChatCompletionChunk,
      ): Promise<void> => {
        const firstChoice = chunk.choices[0];
        const delta = firstChoice?.delta;
        if (firstChoice === undefined || delta === undefined) {
          await onChunk(chunk);
          return;
        }
        const content = delta.content;
        const reasoning = delta.reasoning_content;
        const toolCalls = delta.tool_calls;
        const hasContent = typeof content === "string" && content.length > 0;
        const hasReasoning = typeof reasoning === "string" && reasoning.length > 0;
        const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
        if (!hasContent && !hasReasoning && !hasToolCalls) {
          await onChunk(chunk);
          return;
        }

        // Buffered reasoning belongs before the answer or call that follows it.
        if (!hasReasoning) await flushReasoning();
        const next = { ...delta };
        if (hasReasoning) {
          const safe = await reasoningStream.push(reasoning);
          if (safe.length > 0) next.reasoning_content = safe;
          else delete next.reasoning_content;
        }
        if (hasContent) {
          const safe = await detokStream.push(content);
          if (safe.length > 0) next.content = safe;
          else delete next.content;
        }
        if (hasToolCalls) {
          next.tool_calls = await detokenizeToolCalls(
            toolCalls,
            (text) => vault.detokenize(executionId, text, tenantId),
            numbers,
          );
        }
        // Everything is buffered — nothing safe to emit yet.
        if (
          next.content === undefined &&
          next.reasoning_content === undefined &&
          next.tool_calls === undefined &&
          (firstChoice.finish_reason ?? null) === null
        ) {
          return;
        }
        await onChunk({
          ...chunk,
          choices: [{ ...firstChoice, delta: next }, ...chunk.choices.slice(1)],
        });
      };

      let flushed = false;
      const flushRemainder = async (): Promise<void> => {
        if (flushed) return;
        flushed = true;
        await flushReasoning();
        const remainder = await detokStream.flush();
        if (remainder.length > 0) await emitText({ content: remainder });
      };

      try {
        await engine.executeFlow(
          flowId,
          tokenizedMessages,
          ctx,
          wrappedOnChunk,
          async (usage) => {
            await flushRemainder();
            await onDone(usage);
          },
          monitoring,
          guardrailOverride,
          onFinalResponse === undefined
            ? undefined
            : async (response) => {
                await onFinalResponse(
                  await vault.detokenize(executionId, response, tenantId),
                );
              },
        );
      } finally {
        await flushRemainder();
        await vault.release(executionId, tenantId);
      }
    },

    invalidateCache(flowId: string): void {
      engine.invalidateCache(flowId);
    },

    hasCapacity(): boolean {
      return engine.hasCapacity();
    },

    getQueueState() {
      return engine.getQueueState();
    },

    ...(engine.setDebugStore !== undefined
      ? { setDebugStore: engine.setDebugStore.bind(engine) }
      : {}),
    ...(engine.setToolAuthzEngine !== undefined
      ? { setToolAuthzEngine: engine.setToolAuthzEngine.bind(engine) }
      : {}),
    ...(engine.setCompliancePolicy !== undefined
      ? { setCompliancePolicy: engine.setCompliancePolicy.bind(engine) }
      : {}),
  };
}
