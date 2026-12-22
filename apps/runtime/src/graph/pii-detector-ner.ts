// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * BERT-NER PII detector (`src/graph/pii-detector-ner.ts`)
 *
 * In-process Named Entity Recognition using ONNX Runtime via the
 * `@huggingface/transformers` (transformers.js v4) library. Detects unstructured
 * PII that regex cannot catch:
 *   - Person names (PER)
 *   - Locations / addresses (LOC)
 *   - Organizations (ORG)
 *
 * The default model (`Xenova/bert-base-multilingual-cased-ner-hrl`, the
 * ONNX-converted build — transformers.js cannot load raw PyTorch weights) is
 * multilingual and covers German and English with a single model.
 *
 * ── Why the library's own pipeline is not used ───────────────────────────────
 * It returns no character offsets and silently leaves out tokens the vocabulary
 * does not know. Searching the text for the reported word pieces finds "Max" in
 * "Maximal" and leaves the real name in clear text. This detector therefore
 * takes ALL tokens from the tokenizer, in order, and walks them along the text
 * ({@link alignTokens}). A token that does not fit is an error, never a dropped
 * entity, so the registry's fail mode decides.
 *
 * `@huggingface/transformers` is a heavy dependency with native components
 * (`sharp`, `onnxruntime-node`) whose install scripts must be trusted (see
 * `trustedDependencies` in package.json). It is lazy-loaded on first `detect()`;
 * a load failure makes `detect()` throw so the registry fail-mode governs the
 * outcome (fail-open skips NER; fail-closed blocks). Note: the Node backend is
 * native onnxruntime-node — it works in the plain runtime (production) but
 * crashes Bun's TEST runner, so real-model validation lives in `scripts/ner-smoke.ts`.
 *
 * Priority: 20 (below regex — regex is deterministic and check-digit validated;
 * NER is probabilistic and used for the entity types regex cannot cover).
 *
 * No `any` at module boundaries.
 */

import { availableParallelism } from "node:os";

import type { PiiDetector } from "./pii-detector.js";
import type { PiiMatch, PiiType } from "./output-guardrails.js";
import type { Logger } from "../observability/logger.js";

// ---------------------------------------------------------------------------
// Tokens and labels
// ---------------------------------------------------------------------------

/** One token of the text with the model's best label for it. */
export interface NerToken {
  /** Raw label, e.g. "B-PER", "I-LOC", or "O". */
  entity: string;
  /** Confidence in [0,1]. */
  score: number;
  /** The tokenizer's own piece: "##ung", "\u2581Anna", or its unknown token. */
  word: string;
}

/** Returns every token of `text` in order, including "O" and unknown tokens. */
export type NerPipeline = (text: string) => Promise<NerToken[]>;

/** Entity type (after stripping the BIO prefix) → PII type. */
const ENTITY_TYPE_TO_PII: Record<string, PiiType | undefined> = {
  PER: "person",
  PERSON: "person",
  PERSON_NAME: "person",
  PERSON_ALIAS: "person",
  LOC: "location",
  GPE: "location",
  LOCATION: "location",
  GEO_LOCATION: "location",
  POSTAL_ADDRESS: "location",
  ORG: "organization",
  ORGANIZATION: "organization",
  ORGANIZATION_NAME: "organization",
  EMAIL_ADDRESS: "email",
  PHONE_NUMBER: "phone",
  BANK_ACCOUNT_IDENTIFIER: "iban",
  PAYMENT_CARD: "creditCard",
  AUTH_SECRET: "secret",
};

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface BertNerDetectorConfig {
  /**
   * Model identifier (HuggingFace hub ID or local path). Defaults to a
   * multilingual model that covers German + English.
   */
  model?: string;
  /** Minimum confidence score (0–1) to accept a detected token. Default: 0.75. */
  confidenceThreshold?: number;
  /** Optional logger for diagnostics. */
  logger?: Logger;
  /** Optional cache directory for downloaded models. */
  cacheDir?: string;
  /** Weights to load, e.g. "q8" for `model_quantized.onnx`. Default: "fp32". */
  dtype?: NerDtype;
}

const NER_DTYPES = ["fp32", "fp16", "q8", "q4", "q4f16"] as const;
export type NerDtype = (typeof NER_DTYPES)[number];

/**
 * Reads `PII_NER_MODEL`: one or more models, separated by commas, each with an
 * optional `:dtype`. Without a value, the default model.
 */
export function parseNerModels(value?: string): Array<{ model?: string; dtype?: NerDtype }> {
  const models = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const dtype = NER_DTYPES.find((candidate) => entry.endsWith(`:${candidate}`));
      return dtype === undefined
        ? { model: entry }
        : { model: entry.slice(0, -dtype.length - 1), dtype };
    });
  return models.length > 0 ? models : [{}];
}

// Must be an ONNX-converted model (transformers.js cannot load raw PyTorch
// weights). The Xenova/ conversion of Davlan's multilingual NER model covers
// German + English (PER/LOC/ORG) and is verified to load + detect correctly.
const DEFAULT_MODEL = "Xenova/bert-base-multilingual-cased-ner-hrl";
const DEFAULT_CONFIDENCE = 0.75;

// ---------------------------------------------------------------------------
// Alignment: tokens → character positions (pure)
// ---------------------------------------------------------------------------

/** WordPiece's token for a whole word that it cannot spell. */
const WORDPIECE_UNKNOWN = "[UNK]";
/** SentencePiece's token for unknown characters, and its byte-wise spelling of them. */
const CHARACTER_UNKNOWN = /^(?:<unk>|<0x[0-9A-F]{2}>)$/;
/** SentencePiece's sign for a space. */
const SPACE_SIGN = "\u2581";
/** Invisible characters that a tokenizer may or may not drop. */
const DROPPED = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\s\uFFFD]/u;
/** BERT cuts words at these: ASCII signs, punctuation, and every CJK ideograph. */
const WORDPIECE_SINGLE = /[!-/:-@[-`{-~\p{P}\p{Script=Han}]/u;

/**
 * Tokenizers normalize differently (accents, compatibility forms, case, invisible
 * characters). Text and tokens are both reduced to the same bare form, character
 * by character, and in that form they must agree.
 */
function bareForm(value: string): string {
  let bare = "";
  for (const char of value) {
    for (const part of char.normalize("NFKD")) {
      if (!DROPPED.test(part) && !/\p{M}/u.test(part)) bare += part.toLowerCase();
    }
  }
  return bare;
}

/**
 * The bare form of a text without the characters in `skip`, with the original
 * [start, end) of every unit in it.
 */
function bareText(text: string, skip: string): { bare: string; starts: number[]; ends: number[] } {
  let bare = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let at = 0;
  for (const char of text) {
    const reduced = char === skip ? "" : bareForm(char);
    const end = at + char.length;
    bare += reduced;
    for (let i = 0; i < reduced.length; i += 1) {
      starts.push(at);
      ends.push(end);
    }
    // A combining mark belongs to the letter it follows.
    if (
      ends.at(-1) === at &&
      /^\p{M}$/u.test(char) &&
      !WORDPIECE_SINGLE.test(charBefore(text, at))
    ) {
      ends[ends.length - 1] = end;
    }
    at = end;
  }
  return { bare, starts, ends };
}

/** The end of the word that starts at or after `from`, cut the way BERT does. */
function wordpieceWordEnd(text: string, from: number): number {
  let at = from;
  while (at < text.length && DROPPED.test(charAt(text, at))) at += charAt(text, at).length;
  if (text.startsWith(WORDPIECE_UNKNOWN, at)) return at + WORDPIECE_UNKNOWN.length;
  if (WORDPIECE_SINGLE.test(charAt(text, at))) return at + charAt(text, at).length;
  while (at < text.length) {
    const char = charAt(text, at);
    if (/[\t\n\r\p{Z}]/u.test(char) || WORDPIECE_SINGLE.test(char)) break;
    at += char.length;
  }
  return at;
}

interface Span {
  start: number;
  end: number;
}

/** Thrown when tokens and text do not fit together. Never contains text. */
export class NerAlignmentError extends Error {
  constructor(tokenIndex: number) {
    super(`NER tokens do not match the text (at token ${tokenIndex})`);
    this.name = "NerAlignmentError";
  }
}

/**
 * Finds the position of every token by walking the text once. The result has one
 * entry per token, `undefined` for tokens without visible characters.
 *
 * @throws NerAlignmentError when a token does not fit or text is left over, for
 *         example because the model cut the input off.
 */
export function alignTokens(
  tokens: readonly NerToken[],
  text: string,
): Array<Span | undefined> {
  // SentencePiece writes a space as "\u2581" and spells "##" out. WordPiece uses
  // "##" only to mark a continuation.
  const sentencePiece = tokens.some(({ word }) => word.includes(SPACE_SIGN));
  const { bare, starts, ends } = bareText(text, sentencePiece ? SPACE_SIGN : "");
  const spans: Array<Span | undefined> = tokens.map(() => undefined);
  const place = (index: number, from: number, to: number): void => {
    const start = starts[from];
    const end = ends[to - 1];
    if (to > from && start !== undefined && end !== undefined) spans[index] = { start, end };
  };
  /** Next unread unit of `bare`, and the end of the last read word in `text`. */
  let cursor = 0;
  let textEnd = 0;
  /** Unknown characters end where the next known token begins. */
  let unknown: number[] = [];
  const closeUnknown = (to: number): void => {
    for (const index of unknown) place(index, cursor, to);
    unknown = [];
  };

  for (const [index, token] of tokens.entries()) {
    const word = sentencePiece
      ? token.word.replaceAll(SPACE_SIGN, "")
      : token.word.replace(/^##/, "");
    if (word === WORDPIECE_UNKNOWN) {
      textEnd = wordpieceWordEnd(text, textEnd);
      const from = cursor;
      while (cursor < bare.length && (starts[cursor] ?? 0) < textEnd) cursor += 1;
      place(index, from, cursor);
      continue;
    }
    if (CHARACTER_UNKNOWN.test(word) && !bare.startsWith(bareForm(word), cursor)) {
      unknown.push(index);
      continue;
    }
    const piece = bareForm(word);
    if (piece === "") {
      // A lone combining mark: nothing to report, but the text behind it comes next.
      const found = text.indexOf(word, textEnd);
      if (found !== -1 && bareForm(text.slice(textEnd, found)) === "") textEnd = found + word.length;
      continue;
    }
    const at = unknown.length > 0 ? bare.indexOf(piece, cursor) : cursor;
    if (at === -1 || !bare.startsWith(piece, at)) throw new NerAlignmentError(index);
    closeUnknown(at);
    cursor = at + piece.length;
    place(index, at, cursor);
    textEnd = ends[cursor - 1] ?? textEnd;
  }
  if (unknown.length > 0) {
    closeUnknown(bare.length);
    cursor = bare.length;
  }
  if (cursor !== bare.length) throw new NerAlignmentError(tokens.length);
  return spans;
}

// ---------------------------------------------------------------------------
// Aggregation: labelled tokens → entities (pure)
// ---------------------------------------------------------------------------

/** Splits a label into its prefix ("B"/"I"/"E"/"S"/"") and bare type ("PER"). */
function splitLabel(label: string): { prefix: string; type: string } {
  const match = /^([BIES])-(.*)$/.exec(label);
  return match === null
    ? { prefix: "", type: label }
    : { prefix: match[1] ?? "", type: match[2] ?? "" };
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}\p{Cf}]/u;

/** Widens a span to whole words, so that no piece of a name stays behind. */
function widenToWords(text: string, span: Span): Span {
  let { start, end } = span;
  if (WORD_CHAR.test(charAt(text, start))) {
    while (start > 0 && WORD_CHAR.test(charBefore(text, start))) {
      start -= charBefore(text, start).length;
    }
  }
  if (WORD_CHAR.test(charBefore(text, end))) {
    while (end < text.length && WORD_CHAR.test(charAt(text, end))) {
      end += charAt(text, end).length;
    }
  }
  return { start, end };
}

function charAt(text: string, at: number): string {
  const code = text.codePointAt(at);
  return code === undefined ? "" : String.fromCodePoint(code);
}

function charBefore(text: string, at: number): string {
  const low = text.charCodeAt(at - 1);
  return low >= 0xdc00 && low <= 0xdfff && at > 1 ? text.slice(at - 2, at) : text.charAt(at - 1);
}

/**
 * Pure transform: all tokens of a text with their labels → PII spans.
 * Consecutive tokens of one type form one entity until a `B-`/`S-` label, an
 * uncertain token or another type. Every entity is widened to whole words.
 */
export function nerTokensToMatches(
  tokens: readonly NerToken[],
  text: string,
  confidence: number,
  types?: readonly PiiType[],
): PiiMatch[] {
  const wanted = types !== undefined && types.length > 0 ? new Set(types) : undefined;
  const spans = alignTokens(tokens, text);
  const found: PiiMatch[] = [];
  let open: PiiMatch | undefined;

  for (const [index, token] of tokens.entries()) {
    const span = spans[index];
    if (span === undefined) continue;
    const { prefix, type } = splitLabel(token.entity);
    const piiType = ENTITY_TYPE_TO_PII[type.toUpperCase()];
    if (token.score < confidence || piiType === undefined || wanted?.has(piiType) === false) {
      open = undefined;
      continue;
    }
    const starts = prefix === "B" || prefix === "S" || prefix === "";
    if (open !== undefined && open.type === piiType && !starts) {
      open.end = span.end;
    } else {
      open = { type: piiType, value: "", ...span };
      found.push(open);
    }
  }
  return mergeOverlapping(
    found.map((m) => ({ ...m, ...widenToWords(text, m) })),
    text,
  );
}

// ---------------------------------------------------------------------------
// Long texts
// ---------------------------------------------------------------------------

/**
 * The model reads at most 512 tokens and transformers.js silently cuts off the
 * rest, so a long text is read in windows. BERT's word pieces never outnumber
 * the characters, which keeps 500 characters below the limit for any text.
 */
const WINDOW_CHARS = 500;
/** An entity up to this length lies completely in at least one window. */
const WINDOW_OVERLAP_CHARS = 100;

/** Moves a cut back to just after the last whitespace, at most to `min`. */
function cutAtWhitespace(text: string, at: number, min: number): number {
  for (let i = at; i > min; i -= 1) {
    if (/\s/.test(text.charAt(i - 1))) return i;
  }
  return at;
}

/**
 * Runs the model over the whole text, window by window, and returns spans with
 * offsets into `text`. A failing window rejects the call, so the registry's
 * fail mode decides instead of a part of the text going unread.
 */
export async function detectInWindows(
  pipe: NerPipeline,
  text: string,
  confidence: number,
  types?: readonly PiiType[],
): Promise<PiiMatch[]> {
  const found: PiiMatch[] = [];
  let start = 0;
  for (;;) {
    const limit = start + WINDOW_CHARS;
    const end =
      limit >= text.length
        ? text.length
        : cutAtWhitespace(text, limit, limit - WINDOW_OVERLAP_CHARS / 2);
    const part = text.slice(start, end);
    const tokens = await pipe(part);
    for (const m of nerTokensToMatches(tokens, part, confidence, types)) {
      found.push({ ...m, start: m.start + start, end: m.end + start });
    }
    if (end === text.length) break;
    start = cutAtWhitespace(
      text,
      end - WINDOW_OVERLAP_CHARS,
      end - WINDOW_OVERLAP_CHARS * 2,
    );
  }
  return mergeOverlapping(found, text);
}

/**
 * Two windows report an entity in their overlap twice, and one of them may have
 * seen only a part of it. Two entities can also share a word. Overlapping spans
 * become one that covers both, with the type of the longer one, so no part of a
 * value is left in the text.
 */
function mergeOverlapping(found: PiiMatch[], text: string): PiiMatch[] {
  const merged: PiiMatch[] = [];
  for (const span of [...found].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const m = { ...span, value: text.slice(span.start, span.end) };
    const last = merged.at(-1);
    if (last === undefined || m.start >= last.end) {
      merged.push(m);
      continue;
    }
    const end = Math.max(last.end, m.end);
    merged[merged.length - 1] = {
      type: m.end - m.start > last.end - last.start ? m.type : last.type,
      value: text.slice(last.start, end),
      start: last.start,
      end,
    };
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Detector implementation
// ---------------------------------------------------------------------------

/** More threads than this gain little for one short window. */
const MAX_INFERENCE_THREADS = 4;

/**
 * Threads for one inference. ONNX Runtime sizes its pool by the host's cores and
 * ignores a container CPU limit: with 128 cores and a limit of 1 CPU the spinning
 * threads use up the quota, and a single sentence takes 12 s instead of 65 ms.
 */
export function inferenceThreads(available: number = availableParallelism()): number {
  return Math.min(MAX_INFERENCE_THREADS, Math.max(1, Math.floor(available)));
}

/** The parts of a loaded transformers.js pipeline that are used here. */
interface LoadedModel {
  tokenizer: ((text: string) => unknown) & {
    tokenize(text: string, options: { add_special_tokens: boolean }): string[];
  };
  model: ((inputs: unknown) => Promise<{ logits: { dims: number[]; data: ArrayLike<number> } }>) & {
    config: { id2label: Record<string, string> };
  };
}

/** Model tokens that stand for no text. Unknown tokens do, and are kept. */
const STRUCTURE_TOKENS = new Set(["[CLS]", "[SEP]", "[PAD]", "<s>", "</s>", "<pad>", "<bos>", "<eos>"]);

/** Runs the model and labels every token, including the unknown ones. */
export function labelTokens({ tokenizer, model }: LoadedModel): NerPipeline {
  return async (text) => {
    const pieces = tokenizer.tokenize(text, { add_special_tokens: true });
    const { logits } = await model(tokenizer(text));
    const [, count = 0, labels = 0] = logits.dims;
    if (count !== pieces.length) throw new NerAlignmentError(Math.min(count, pieces.length));
    const tokens: NerToken[] = [];
    for (const [index, word] of pieces.entries()) {
      // Only the first and the last token can be structure; elsewhere it is text.
      if ((index === 0 || index === count - 1) && STRUCTURE_TOKENS.has(word)) continue;
      let best = 0;
      let top = Number.NEGATIVE_INFINITY;
      for (let label = 0; label < labels; label += 1) {
        const value = logits.data[index * labels + label] ?? Number.NaN;
        if (Number.isNaN(value)) throw new Error("NER model returned no usable scores");
        if (value > top) {
          top = value;
          best = label;
        }
      }
      let sum = 0;
      for (let label = 0; label < labels; label += 1) {
        sum += Math.exp((logits.data[index * labels + label] ?? 0) - top);
      }
      tokens.push({ entity: model.config.id2label[best] ?? "O", score: 1 / sum, word });
    }
    return tokens;
  };
}

/**
 * In-process BERT-NER detector using transformers.js (ONNX Runtime).
 * Lazy-loads the model on first invocation; a load failure throws so the
 * registry's fail-mode governs the outcome.
 */
export class BertNerDetector implements PiiDetector {
  readonly name: string;
  readonly priority = 20;

  private pipe: NerPipeline | undefined;
  private loadPromise: Promise<NerPipeline | undefined> | undefined;
  private readonly modelId: string;
  private readonly confidence: number;
  private readonly logger?: Logger;
  private readonly cacheDir?: string;
  private readonly dtype: NerDtype;

  constructor(config?: BertNerDetectorConfig) {
    this.modelId = config?.model ?? DEFAULT_MODEL;
    this.confidence = config?.confidenceThreshold ?? DEFAULT_CONFIDENCE;
    this.logger = config?.logger;
    this.cacheDir = config?.cacheDir;
    this.dtype = config?.dtype ?? "fp32";
    this.name = `ner:${this.modelId.split("/").pop() ?? "bert"}`;
  }

  async detect(text: string, types?: readonly PiiType[]): Promise<PiiMatch[]> {
    const pipe = await this.getPipeline();
    if (pipe === undefined) {
      throw new Error(`BERT-NER pipeline unavailable (model: ${this.modelId})`);
    }
    return detectInWindows(pipe, text, this.confidence, types);
  }

  // ── Pipeline lifecycle ────────────────────────────────────────────────────

  private async getPipeline(): Promise<NerPipeline | undefined> {
    if (this.pipe !== undefined) return this.pipe;
    if (this.loadPromise !== undefined) return this.loadPromise;
    this.loadPromise = this.loadPipeline();
    this.pipe = await this.loadPromise;
    return this.pipe;
  }

  private async loadPipeline(): Promise<NerPipeline | undefined> {
    try {
      this.logger?.info("Loading BERT-NER model (first use — may take a moment)", {
        model: this.modelId,
      });

      // Dynamically imported HERE rather than statically at module top-level.
      // `@huggingface/transformers` pulls in native components (onnxruntime-node,
      // sharp) that were previously loaded into EVERY process at startup — via
      // `PiiDetectorFactory` (bootstrap/persistence.ts) importing this module
      // even when NER-based PII detection is never enabled — adding measurable
      // startup latency and RSS to every replica/pod. The header comment above
      // already claimed this was "lazy-loaded on first detect()", which was true
      // only for the model PIPELINE, not for the module/native bindings; this
      // makes the claim actually correct.
      const { pipeline, env } = await import("@huggingface/transformers");

      // Allow local model paths in addition to the remote hub.
      env.allowLocalModels = true;

      const built = await pipeline("token-classification", this.modelId, {
        ...(this.cacheDir !== undefined ? { cache_dir: this.cacheDir } : {}),
        dtype: this.dtype,
        session_options: { intraOpNumThreads: inferenceThreads(), interOpNumThreads: 1 },
      });

      const pipe = labelTokens(built as unknown as LoadedModel);
      // A tokenizer this file cannot align would fail on every text: say so once, at load.
      await detectInWindows(pipe, "Frau Müller wohnt in Köln.", this.confidence);

      this.logger?.info("BERT-NER model loaded successfully", { model: this.modelId });
      return pipe;
    } catch (err) {
      this.logger?.error(
        "Failed to load BERT-NER model — NER detection unavailable for this replica",
        {
          model: this.modelId,
          error: err instanceof Error ? err.message : String(err),
        },
      );
      return undefined;
    }
  }
}
