// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * SSE chunk factories and frame-size batching/splitting
 * (`src/graph/exec-chunks.ts`)
 *
 * Split out of `exec-runtime.ts` (T12.3); re-exported from there, so existing
 * importers are unchanged. Pure functions only, no engine state.
 */

import crypto from "node:crypto";
import type {
  StreamError,
  ChatCompletionChunk,
  CitationSource,
} from "../types/openai.js";

// ---------------------------------------------------------------------------
// SSE chunk factories
// ---------------------------------------------------------------------------

export function makeTokenChunk(
  id: string,
  model: string,
  token: string,
): ChatCompletionChunk {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { content: token }, finish_reason: null }],
  };
}

/** Emit a reasoning/thinking token — shown as a collapsible block in Open WebUI. */
export function makeReasoningChunk(
  id: string,
  model: string,
  token: string,
): ChatCompletionChunk {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      { index: 0, delta: { reasoning_content: token }, finish_reason: null },
    ],
  };
}

/**
 * Emit a CALLER-supplied tool call as an OpenAI `tool_calls` delta chunk
 * (function-calling passthrough). The caller executes the tool and returns the
 * result on the next turn — aiperator does not run it.
 */
export function makeToolCallChunk(
  id: string,
  model: string,
  toolCallId: string,
  toolName: string,
  argsJson: string,
  index: number,
): ChatCompletionChunk {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index,
              id: toolCallId,
              type: "function",
              function: { name: toolName, arguments: argsJson },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
}

export function makeErrorChunk(
  model: string,
  error: StreamError,
): ChatCompletionChunk {
  return {
    id: crypto.randomUUID(),
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { content: null }, finish_reason: "error" }],
    error,
  } as ChatCompletionChunk & { error: StreamError };
}

/**
 * Splits citation sources into byte-bounded batches so each emitted `sources`
 * `chat.completion.chunk` stays under the aiohttp 131072-byte (128 KiB)
 * per-line cap of Open WebUI's SSE client.
 *
 * A grounding node can register 150+ documents in one call (e.g. the `tool`
 * node after `vectorsearch/get_summaries`); serialised into a single chunk
 * that easily exceeds the cap and aborts the client read with
 * "Got more than 131072 bytes when reading". Open WebUI merges the `sources`
 * arrays across chunks by `index`, so emitting one logical registration as
 * several frames is transparent to the client and keeps `[n]` numbering intact.
 *
 * At least one source is kept per batch, so a lone oversized source is emitted
 * on its own frame rather than dropped (correctness over the byte budget —
 * per-source size is bounded anyway: snippet ≤ 500 chars).
 *
 * @param sources       Ordered citation sources to emit.
 * @param maxBytes      Payload budget per frame. Default 120_000 leaves ample
 *                      headroom below 131072 for the `data: …\n\n` framing.
 * @param envelopeBytes Approx. serialized size of the chunk wrapper around an
 *                      empty `sources` array; counted toward each batch budget.
 */
export function batchCitationSources(
  sources: readonly CitationSource[],
  maxBytes = 120_000,
  envelopeBytes = 0,
): CitationSource[][] {
  return batchBySerializedBytes(sources, maxBytes, envelopeBytes);
}

/**
 * Generic byte-bounded batcher: splits `items` into groups whose serialized
 * JSON size (plus `envelopeBytes` for the enclosing chunk) stays under
 * `maxBytes`. Used for any SSE chunk that carries an array whose total size can
 * exceed the aiohttp 131072-byte (128 KiB) per-line cap of Open WebUI's client
 * — e.g. the per-node streamed `sources` chunk and the merged `sources` chunk
 * emitted at flow end. Open WebUI concatenates the arrays across chunks, so the
 * split is transparent. At least one item is kept per batch (a lone oversized
 * item is emitted on its own rather than dropped).
 */
export function batchBySerializedBytes<T>(
  items: readonly T[],
  maxBytes = 120_000,
  envelopeBytes = 0,
): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = envelopeBytes;
  for (const item of items) {
    // `+1` accounts for the comma separator between array elements.
    const itemBytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (batch.length > 0 && bytes + itemBytes > maxBytes) {
      batches.push(batch);
      batch = [];
      bytes = envelopeBytes;
    }
    batch.push(item);
    bytes += itemBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/**
 * Serialized byte size of the SSE frame a chunk becomes on the wire, including
 * the `data: ` prefix and the trailing `\n\n`. This is the exact quantity the
 * aiohttp reader in Open WebUI measures against its 131072-byte (128 KiB)
 * per-line cap.
 */
function sseFrameBytes(chunk: ChatCompletionChunk): number {
  return Buffer.byteLength(`data: ${JSON.stringify(chunk)}\n\n`);
}

/**
 * Final hard-cap guard for a single SSE `chat.completion.chunk`: guarantees the
 * frame it becomes on the wire stays under `maxFrameBytes` by splitting it into
 * several equivalent chunks when it would otherwise exceed the aiohttp
 * 131072-byte (128 KiB) per-line cap that aborts Open WebUI's read with
 * "Got more than 131072 bytes when reading".
 *
 * This is a byte-exact safety net downstream of the per-emitter splitters
 * (`sendToken`/`onReasoning` split by CHARACTERS, `registerCitations`/the
 * merged-source emitter batch by bytes). A 60_000-character `reasoning_content`
 * frame of heavily multibyte (UTF-8) or JSON-escape-heavy content can still
 * cross 128 KiB in BYTES; a single merged source with a large aggregated
 * `document[]` array can too. Rather than trusting every upstream emitter to
 * get the byte budget right, this makes the invariant hold at the one place
 * every frame passes through.
 *
 * Splitting is transparent to the client:
 *   - `sources[]` chunks: the array is re-batched by bytes; Open WebUI merges
 *     `sources` across chunks by `index`.
 *   - `delta.reasoning_content` / `delta.content` frames: the string is cut
 *     into byte-bounded slices the client concatenates back verbatim.
 *   - any other oversized shape (no splittable field): emitted unchanged as a
 *     best effort — these paths (tool_calls, groundedness, approval, error,
 *     finish) carry bounded payloads and are not expected to exceed the cap.
 *
 * Frames already under the cap are returned as `[chunk]` (the fast path).
 */
export function splitChunkByFrameBytes(
  chunk: ChatCompletionChunk,
  maxFrameBytes = 120_000,
): ChatCompletionChunk[] {
  if (sseFrameBytes(chunk) <= maxFrameBytes) return [chunk];

  // 1) sources[] array — re-batch by bytes (transparent: merged by `index`).
  if (Array.isArray(chunk.sources) && chunk.sources.length > 1) {
    const envelopeBytes = sseFrameBytes({ ...chunk, sources: [] });
    return batchBySerializedBytes(
      chunk.sources,
      maxFrameBytes,
      envelopeBytes,
    ).map((sources) => ({ ...chunk, sources }));
  }

  // 2) A string delta field — split into byte-bounded slices the client
  //    concatenates back. reasoning_content first (the largest payloads:
  //    tool-result detail blocks), then content.
  const choice = chunk.choices[0];
  const delta = choice?.delta;
  const field: "reasoning_content" | "content" | undefined =
    typeof delta?.reasoning_content === "string" &&
    delta.reasoning_content.length > 0
      ? "reasoning_content"
      : typeof delta?.content === "string" && delta.content.length > 0
        ? "content"
        : undefined;
  if (delta !== undefined && field !== undefined && choice !== undefined) {
    const text = delta[field] as string;
    const build = (slice: string): ChatCompletionChunk => ({
      ...chunk,
      choices: [{ ...choice, delta: { ...delta, [field]: slice } }],
    });
    return splitStringFieldByFrameBytes(text, maxFrameBytes, build);
  }

  // 3) No splittable field — emit as-is (best effort; bounded payload types).
  return [chunk];
}

/**
 * Splits `text` into the fewest slices such that each `build(slice)` serializes
 * to an SSE frame no larger than `maxFrameBytes`. Uses a per-slice binary
 * search on the character length so the byte budget holds exactly regardless of
 * multibyte/JSON-escape expansion — without measuring at every character.
 */
function splitStringFieldByFrameBytes(
  text: string,
  maxFrameBytes: number,
  build: (slice: string) => ChatCompletionChunk,
): ChatCompletionChunk[] {
  const out: ChatCompletionChunk[] = [];
  let start = 0;
  while (start < text.length) {
    let lo = 1;
    let hi = text.length - start;
    let best = 1; // always make progress; a 1-char frame is far below the cap
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (sseFrameBytes(build(text.slice(start, start + mid))) <= maxFrameBytes) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    out.push(build(text.slice(start, start + best)));
    start += best;
  }
  return out;
}
