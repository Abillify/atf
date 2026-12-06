// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Context offload with retrievable placeholders (T14.8).
 *
 * When the prompt gets large, the existing stages shorten content LOSSILY:
 * history compression summarises old turns and the tool-result budget elides
 * middles — information that never comes back. This module adds a LOSSLESS
 * stage between them: content items over `minItemChars` are parked in a
 * run-scoped store and replaced, in the MODEL-FACING copy only, by a short
 * placeholder naming the key. The model can hand the key to the
 * `retrieve_content` tool (see `context-offload-tool.ts`) and get the original
 * bytes back. The persisted state keeps the originals, so audit, history and
 * client surfaces are unaffected.
 *
 * Which items go: the least relevant to the CURRENT question first. Relevance
 * is Okapi-BM25 over the candidate set — deterministic, dependency-free and
 * good enough to tell "the document the question is about" from "the unrelated
 * earlier lookup". Embedding relevance would need a model call per assembly;
 * BM25 keeps the stage free and idempotent.
 *
 * Three properties mirror `tool-result-budget.ts`:
 *
 * 1. **Deterministic.** Keys are content hashes, so the same original always
 *    yields the same key across turns, nodes and replays, and the placeholder
 *    text is a pure function of (key, source, length). The prompt prefix
 *    therefore survives re-assembly exactly like the budget's marker does.
 * 2. **Gated on real pressure.** Offloading only starts above
 *    `thresholdRatio` of the input budget, and only while the context window
 *    is known — the same "don't guess the window" rule as the budget and the
 *    compressor. Below the threshold the message list is returned unchanged
 *    (same reference), so flows without pressure — and flows without the
 *    config field — are byte-identical.
 * 3. **Bounded store.** The run store caps item count and total characters
 *    (LRU). An evicted key stays visible in old placeholders but reports
 *    honestly that it is gone; nothing silently returns wrong bytes.
 *
 * Ordering vs the other stages (documented in `history-compression.ts` too):
 * compression first (it needs to SEE everything to summarise it), then this
 * offload, then the tool-result budget as the final hard cap. Offloading
 * before compression would hide content from the summariser; running the
 * budget first would have elided content this stage could have kept
 * retrievable.
 */

import { createHash } from "node:crypto";
import type { ModelMessage } from "ai";

// ---------------------------------------------------------------------------
// Run-scoped store
// ---------------------------------------------------------------------------

/** Default cap on live offloaded items per run. */
const DEFAULT_MAX_ITEMS = 64;
/** Default cap on total offloaded characters per run (4M chars ≈ 1M tokens). */
const DEFAULT_MAX_TOTAL_CHARS = 4_000_000;

/** One parked content item with its provenance. */
export interface OffloadedItem {
  /** Model-facing key, `ctx-<12 hex>`. */
  readonly key: string;
  /** The ORIGINAL text, byte-for-byte — including any provenance label it carried. */
  readonly text: string;
  /** Where the content came from (`<server>/<tool>`, or the message role). */
  readonly sourceRef: string;
  /** Original length in characters. */
  readonly chars: number;
}

/** Per-execution parking store for offloaded content. */
export interface ContextOffloadStore {
  /**
   * Parks one item and returns its key. Identical text returns the same key
   * (content hash) and refreshes its LRU position. Evicts the oldest items
   * beyond the count/character caps.
   */
  put(text: string, sourceRef: string): string;
  /** Resolves a key, refreshing its LRU position. Undefined when evicted/unknown. */
  get(key: string): OffloadedItem | undefined;
  /** Live item count. */
  readonly size: number;
  /** Total characters retained. */
  readonly totalChars: number;
}

export interface ContextOffloadStoreOptions {
  /** Maximum live items. Default 64. */
  maxItems?: number;
  /** Maximum total characters retained. Default 4_000_000. */
  maxTotalChars?: number;
}

/**
 * Creates the run-scoped store. Lifetime is the flow execution: the engine
 * builds one per run (like the image-reference registry), so keys resolve for
 * every node and every agent-loop step of that run and are simply gone after
 * it — no durable copy, no cross-run leakage.
 */
export function createContextOffloadStore(
  options?: ContextOffloadStoreOptions,
): ContextOffloadStore {
  const maxItems = Math.max(1, options?.maxItems ?? DEFAULT_MAX_ITEMS);
  const maxTotalChars = Math.max(
    1_000,
    options?.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS,
  );
  /** insertion-ordered → predictable LRU eviction */
  const items = new Map<string, OffloadedItem>();
  let totalChars = 0;

  function evictIfNeeded(): void {
    while (items.size > maxItems || totalChars > maxTotalChars) {
      const oldest = items.keys().next();
      if (oldest.done === true) return;
      const dropped = items.get(oldest.value);
      items.delete(oldest.value);
      if (dropped !== undefined) totalChars -= dropped.chars;
    }
  }

  return {
    put(text, sourceRef) {
      const key = `ctx-${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;
      const existing = items.get(key);
      if (existing !== undefined) {
        // Same bytes parked again (next turn re-assembles the same history):
        // refresh the LRU position instead of double-counting the characters.
        totalChars -= existing.chars;
        items.delete(key);
      }
      items.set(key, { key, text, sourceRef, chars: text.length });
      totalChars += text.length;
      evictIfNeeded();
      return key;
    },
    get(key) {
      const wanted = key.trim();
      if (wanted === "") return undefined;
      const item = items.get(wanted);
      if (item === undefined) return undefined;
      items.delete(wanted);
      items.set(wanted, item);
      return item;
    },
    get size() {
      return items.size;
    },
    get totalChars() {
      return totalChars;
    },
  };
}

// ---------------------------------------------------------------------------
// BM25 relevance to the current question
// ---------------------------------------------------------------------------

const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** The query is the last user turn; cap it so one huge turn cannot skew scores. */
const MAX_QUERY_CHARS = 4_000;

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/u)
    .filter((token) => token.length > 2);
}

/**
 * Okapi-BM25 scores of `docs` against `query`. Deterministic and local — the
 * deliberate alternative to an embedding call per prompt assembly. Scores are
 * only compared WITHIN one candidate set (relative ranking), which is exactly
 * what BM25's idf normalisation is for.
 */
export function bm25Scores(query: string, docs: readonly string[]): number[] {
  const queryTokens = tokenize(query.slice(0, MAX_QUERY_CHARS));
  if (queryTokens.length === 0) return docs.map(() => 0);
  const tokenized = docs.map(tokenize);
  const avgLen =
    tokenized.reduce((sum, doc) => sum + doc.length, 0) /
    Math.max(1, tokenized.length);
  const docFreq = new Map<string, number>();
  for (const doc of tokenized) {
    const seen = new Set(doc);
    for (const term of seen) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  const n = tokenized.length;
  return tokenized.map((doc) => {
    const tf = new Map<string, number>();
    for (const term of doc) tf.set(term, (tf.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of queryTokens) {
      const termFreq = tf.get(term);
      if (termFreq === undefined) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      const denom =
        termFreq + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / Math.max(1, avgLen)));
      score += idf * ((termFreq * (BM25_K1 + 1)) / denom);
    }
    return score;
  });
}

// ---------------------------------------------------------------------------
// Message-list transform
// ---------------------------------------------------------------------------

/** Default: only items of at least this size are offload candidates. */
export const DEFAULT_OFFLOAD_MIN_ITEM_CHARS = 4_000;
/** Default: offload starts above 70 % of the input budget. */
export const DEFAULT_OFFLOAD_THRESHOLD_RATIO = 0.7;

interface ToolResultPartLike {
  type?: string;
  toolName?: string;
  output?: { type?: string; value?: unknown };
}

/** Text of a tool-result part, or undefined for shapes we must not rewrite. */
function readToolResultText(part: ToolResultPartLike): string | undefined {
  const output = part.output;
  if (output === undefined || output === null) return undefined;
  if (output.type === "text") {
    return typeof output.value === "string" ? output.value : undefined;
  }
  if (output.type === "json") {
    try {
      return JSON.stringify(output.value) ?? undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Text of a user/assistant message, or undefined when it is not plain text. */
function readPlainTextContent(message: ModelMessage): string | undefined {
  if (message.role !== "user" && message.role !== "assistant") return undefined;
  if (typeof message.content === "string") return message.content;
  // Array content may carry images or tool calls — rewriting individual parts
  // there risks breaking tool-call pairing, so such messages are left alone.
  return undefined;
}

interface Candidate {
  msgIdx: number;
  /** Index into the content array; -1 for plain-string message content. */
  partIdx: number;
  text: string;
  sourceRef: string;
  kind: "tool" | "text";
}

/** Deterministic placeholder. Pure function of (key, source, length). */
export function offloadPlaceholder(
  key: string,
  sourceRef: string,
  chars: number,
): string {
  return (
    `\n\n[content offloaded for this run (key ${key}): ${sourceRef}, ` +
    `${chars} characters. Nothing was lost — call retrieve_content with ` +
    `key="${key}" to read the original back.]\n\n`
  );
}

export interface ContextOffloadInput {
  store: ContextOffloadStore;
  /** Items shorter than this are never offloaded. */
  minItemChars: number;
  /** Offload engages above this share of the input budget. */
  thresholdRatio: number;
  /** Current utilisation from `measureContextPressure`; undefined = unknown. */
  utilization?: number;
  /** Token estimate of the list BEFORE offloading. */
  estimatedTokens: number;
  /** Input budget (window minus output reserve); undefined = unknown. */
  inputBudget?: number;
  /** Characters per token for this model (see `charsPerTokenFor`). */
  charsPerToken: number;
}

export interface ContextOffloadStats {
  /** Items parked and replaced by placeholders. */
  offloaded: number;
  /** Characters removed from the model-facing copy (net of placeholder text). */
  charsSaved: number;
}

/** The text of the LAST user turn — the "current question" for relevance. */
function currentQuestion(messages: readonly ModelMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message === undefined || message.role !== "user") continue;
    if (typeof message.content === "string") {
      if (message.content.trim() !== "") return message.content;
      continue;
    }
    if (Array.isArray(message.content)) {
      const parts = (message.content as Array<{ type?: string; text?: unknown }>)
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text as string);
      const joined = parts.join("\n");
      if (joined.trim() !== "") return joined;
    }
  }
  return "";
}

/**
 * Parks large, low-relevance content items in the run store and replaces them
 * with placeholders — model-facing copy only.
 *
 * Returns the SAME array reference when nothing was offloaded (no pressure,
 * window unknown, or no candidate), so callers can cheaply detect a no-op and
 * flows without the config field are provably untouched.
 *
 * Selection: candidates are tool-result parts and plain-text user/assistant
 * messages of at least `minItemChars`. The newest tool result (what the model
 * just asked for) and the last user turn (the question itself) are never
 * candidates. Items are offloaded least-relevant-first until the projected
 * utilisation drops to the threshold or candidates run out.
 */
export function offloadLargeContent(
  messages: ModelMessage[],
  input: ContextOffloadInput,
): { messages: ModelMessage[]; stats: ContextOffloadStats } {
  const stats: ContextOffloadStats = { offloaded: 0, charsSaved: 0 };
  // Unknown window or no pressure → identical list. Same "don't guess" rule
  // as budgetForContextWindow and the compressor.
  if (
    input.utilization === undefined ||
    input.inputBudget === undefined ||
    input.inputBudget <= 0 ||
    input.utilization <= input.thresholdRatio
  ) {
    return { messages, stats };
  }

  const query = currentQuestion(messages);
  const candidates: Candidate[] = [];
  let lastToolResult: { msgIdx: number; partIdx: number } | undefined;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  for (const [msgIdx, msg] of messages.entries()) {
    if (msg.role === "tool" && Array.isArray(msg.content)) {
      for (const [partIdx, rawPart] of (msg.content as ToolResultPartLike[]).entries()) {
        if (rawPart.type !== "tool-result") continue;
        const text = readToolResultText(rawPart);
        if (text === undefined) continue;
        lastToolResult = { msgIdx, partIdx };
        if (text.length < input.minItemChars) continue;
        candidates.push({
          msgIdx,
          partIdx,
          text,
          sourceRef:
            typeof rawPart.toolName === "string" && rawPart.toolName !== ""
              ? rawPart.toolName
              : "tool",
          kind: "tool",
        });
      }
      continue;
    }
    if (msgIdx === lastUserIdx) continue;
    const text = readPlainTextContent(msg);
    if (text === undefined || text.length < input.minItemChars) continue;
    candidates.push({ msgIdx, partIdx: -1, text, sourceRef: msg.role, kind: "text" });
  }

  // The newest tool result is what the model just requested — offloading it
  // in the very next assembly would make the loop unable to use its own call.
  if (lastToolResult !== undefined) {
    const keep = candidates.findIndex(
      (c) =>
        c.kind === "tool" &&
        c.msgIdx === lastToolResult?.msgIdx &&
        c.partIdx === lastToolResult?.partIdx,
    );
    if (keep >= 0) candidates.splice(keep, 1);
  }
  if (candidates.length === 0) return { messages, stats };

  const scores = bm25Scores(query, candidates.map((c) => c.text));
  const ranked = candidates
    .map((candidate, i) => ({ candidate, score: scores[i] ?? 0 }))
    .sort((a, b) =>
      a.score !== b.score
        ? a.score - b.score
        : a.candidate.msgIdx !== b.candidate.msgIdx
          ? a.candidate.msgIdx - b.candidate.msgIdx
          : a.candidate.partIdx - b.candidate.partIdx,
    );

  // Offload least-relevant-first until the projected utilisation is back under
  // the threshold. The projection uses the same chars/token factor the
  // estimator applies, so the decision is stable across replays. The
  // placeholder-name length is fixed (`ctx-` + 12 hex), so the projected
  // saving matches the final bytes exactly.
  const chosen: Candidate[] = [];
  let savedTokens = 0;
  for (const { candidate } of ranked) {
    const projected =
      (input.estimatedTokens - savedTokens) / input.inputBudget;
    if (projected <= input.thresholdRatio) break;
    chosen.push(candidate);
    const placeholderChars = offloadPlaceholder(
      "ctx-000000000000",
      candidate.sourceRef,
      candidate.text.length,
    ).length;
    savedTokens += Math.floor(
      Math.max(0, candidate.text.length - placeholderChars) /
        Math.max(1, input.charsPerToken),
    );
  }
  if (chosen.length === 0) return { messages, stats };

  // Park and rewrite. Copy-on-write: only touched messages/parts are rebuilt.
  const out = [...messages];
  for (const candidate of chosen) {
    const key = input.store.put(candidate.text, candidate.sourceRef);
    const placeholder = offloadPlaceholder(
      key,
      candidate.sourceRef,
      candidate.text.length,
    );
    stats.offloaded++;
    stats.charsSaved += Math.max(0, candidate.text.length - placeholder.length);
    const msg = out[candidate.msgIdx];
    if (msg === undefined) continue;
    if (candidate.kind === "tool" && Array.isArray(msg.content)) {
      const parts = [...(msg.content as ToolResultPartLike[])];
      const part = parts[candidate.partIdx];
      if (part === undefined) continue;
      parts[candidate.partIdx] = {
        ...part,
        output: { type: "text", value: placeholder },
      };
      out[candidate.msgIdx] = { ...msg, content: parts } as ModelMessage;
    } else {
      out[candidate.msgIdx] = { ...msg, content: placeholder } as ModelMessage;
    }
  }
  return { messages: out, stats };
}
