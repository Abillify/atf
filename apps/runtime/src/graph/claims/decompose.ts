// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Claim decomposition (`src/graph/claims/decompose.ts`) — task T3.2 of
 * ADR-0046.
 *
 * Turns an answer into the atomic statements a verifier can judge one at a
 * time. The unit is the CLAIM, not the sentence: a sentence that cites two
 * sources and asserts two things has to become two claims, otherwise one
 * supported conjunct vouches for an unsupported one and the verdict is
 * worthless.
 *
 * The one invariant everything else rests on:
 *
 *     answer.slice(claim.char_span[0], claim.char_span[1]) === claim.text
 *
 * A claim is therefore always a verbatim slice of the answer, and a receipt
 * that reports "3 of 11 claims unsupported" stays checkable against the bytes
 * the user actually received. Both decomposers enforce it: the deterministic
 * one by construction (it splits with offsets rather than by rebuilding
 * strings), the LLM one by resolving every returned text back into the answer
 * and rejecting the whole result when a single claim cannot be located.
 *
 * Two decomposers, in the order ADR-0046 fixes:
 *   - deterministic (default) — structural: fenced code, headings and the
 *     sources section are dropped, list items become their own segments, and
 *     what is left is split into sentences. No model, no provider call, fully
 *     unit-testable, and it never invents a claim.
 *   - LLM (`GROUNDING_DECOMPOSER_MODEL`) — `generateObject` over the same
 *     answer, used only to split where the sentence split under-splits
 *     (run-on sentences, comma chains). It refines; it does not author: the
 *     output is accepted only when every claim resolves to a verbatim slice,
 *     the claims do not overlap, and no citation marker is invented or lost.
 *     Anything else falls back to the deterministic result with a reason.
 *
 * Citation markers are always recomputed from the claim text, never taken from
 * the model. `citation_markers` uses the same `[n]` semantics as the answer
 * citation index and the sources check (`citedIndices`), so a marker means the
 * same thing everywhere.
 *
 * No `any` at module boundaries.
 */

import { generateObject, type LanguageModel } from "ai";
import { z } from "zod";
import { contentTokens } from "../groundedness.js";
import {
  citedIndices,
  DEFAULT_SOURCES_HEADING,
} from "../answer-sources-check.js";

/** A single atomic statement of an answer, as a verbatim slice of it. */
export interface Claim {
  /** Stable in document order: `c1`, `c2`, … — never reused within an answer. */
  id: string;
  /** Verbatim answer text; equals `answer.slice(...char_span)`. */
  text: string;
  /** `[start, end)` character offsets into the answer. */
  char_span: [number, number];
  /** The `[n]` markers inside the claim, deduplicated and ascending. */
  citation_markers: number[];
}

/** Which decomposer produced the claims. */
export type ClaimDecomposer = "deterministic" | "llm";

export interface ClaimDecomposition {
  claims: Claim[];
  decomposer: ClaimDecomposer;
  /**
   * Set when an LLM decomposition was requested but rejected, in which case
   * `claims` are the deterministic ones. Surfaced in the trace so a verdict is
   * always readable as "relative to this decomposition" (ADR-0046 limits).
   */
  fallback_reason?: string;
}

export interface DecomposeOptions {
  /**
   * Segments with fewer content tokens than this carry no checkable assertion
   * and are dropped (greetings, "Zusammenfassend:", headings). Same meaning and
   * same default as the lexical gate's `minContentTokens`.
   */
  minContentTokens?: number;
  /**
   * Heading text of the trailing sources section, which lists sources rather
   * than asserting anything. Defaults to the shared `## Quellen`.
   */
  sourcesHeading?: string;
}

const DEFAULT_MIN_CONTENT_TOKENS = 4;

/** Fenced code block delimiters, matching the sources check's rule. */
const FENCE_RE = /^[ \t]*(```|~~~)/;
/** ATX heading, optionally closed with trailing `#`s. */
const HEADING_RE = /^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/;
/** Markdown/ordered/unordered list bullet at line start. */
const LIST_MARKER_RE = /^([ \t]*(?:[-*+•]|\(?[0-9]{1,3}[.)]|[a-zA-Z][.)])[ \t]+)/u;
/** A line that is only a sources entry: `[n] Title …`. Not an assertion. */
const CITATION_ENTRY_RE = /^[ \t]*(?:[-*+][ \t]+|\d+\.[ \t]+)?\*{0,2}\[\d+\]/;
/**
 * Semicolon/colon enumeration inside one sentence. Split only when the piece
 * actually enumerates (see `splitEnumerations`), never on every separator.
 */
const ENUMARATION_SPLIT_RE = /([;:])/u;

function headingTextOf(heading: string): string {
  const match = HEADING_RE.exec(heading.trim());
  return (match?.[1] ?? heading.replace(/^#+/, "")).trim().toLowerCase();
}

/** A sentence-level piece of the answer with absolute offsets. */
interface Slice {
  text: string;
  start: number;
  end: number;
}

/**
 * Trim a raw slice while keeping `answer.slice(start, end) === text` true.
 * Returns `undefined` for whitespace-only input.
 */
function trimSlice(text: string, base: number): Slice | undefined {
  const leading = text.length - text.trimStart().length;
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const start = base + leading;
  return { text: trimmed, start, end: start + trimmed.length };
}

/**
 * Offset-preserving sentence split. Mirrors {@link splitSentences} (terminal
 * punctuation followed by whitespace, or a hard newline) but reports absolute
 * offsets instead of losing them, which is what makes the span invariant hold.
 */
function splitSentencesWithOffsets(text: string, base: number): Slice[] {
  const slices: Slice[] = [];
  const boundary = /(?<=[.!?])\s+|\n+/gu;
  let cursor = 0;
  let match = boundary.exec(text);
  while (match !== null) {
    const raw = text.slice(cursor, match.index);
    const slice = trimSlice(raw, base + cursor);
    if (slice !== undefined) slices.push(slice);
    cursor = match.index + match[0].length;
    match = boundary.exec(text);
  }
  const tail = trimSlice(text.slice(cursor), base + cursor);
  if (tail !== undefined) slices.push(tail);
  return slices;
}

/**
 * Split one sentence on `;`/`:` when every resulting piece is a claim in its
 * own right. The rule is deliberately loss-free: if any piece would fall below
 * `minContentTokens` — a label such as "Hinweis:", or a dependent tail — the
 * sentence stays whole. Losing an assertion to a dropped fragment is worse for
 * verification than leaving two assertions in one claim, and it keeps a lone
 * colon in "Note: this is one statement" from becoming two claims.
 */
function splitEnumerations(slice: Slice, minContentTokens: number): Slice[] {
  if (!ENUMARATION_SPLIT_RE.test(slice.text)) return [slice];
  const pieces: Slice[] = [];
  let cursor = 0;
  const separator = new RegExp(ENUMARATION_SPLIT_RE.source, "gu");
  let match = separator.exec(slice.text);
  while (match !== null) {
    const raw = slice.text.slice(cursor, match.index);
    const piece = trimSlice(raw, slice.start + cursor);
    if (piece !== undefined) pieces.push(piece);
    cursor = match.index + match[0].length;
    match = separator.exec(slice.text);
  }
  const tail = trimSlice(slice.text.slice(cursor), slice.start + cursor);
  if (tail !== undefined) pieces.push(tail);
  if (pieces.length < 2) return [slice];
  for (const piece of pieces) {
    if (contentTokens(piece.text).length < minContentTokens) return [slice];
  }
  return pieces;
}

/**
 * Structural pass over the answer: fenced code, headings and the trailing
 * sources section are dropped, list items become their own segment, and every
 * remaining paragraph is split into sentences with absolute offsets.
 */
function collectSegments(
  answer: string,
  options: DecomposeOptions,
): Slice[] {
  const sourcesHeading = headingTextOf(
    options.sourcesHeading ?? DEFAULT_SOURCES_HEADING,
  );
  const lines = answer.split("\n");
  const segments: Slice[] = [];
  const paragraph: Slice[] = [];

  let offset = 0;
  let inFence = false;
  let inSourcesSection = false;

  const flushParagraph = (): void => {
    if (paragraph.length === 0) return;
    const start = paragraph[0].start;
    const end = paragraph[paragraph.length - 1].end;
    const text = answer.slice(start, end);
    for (const sentence of splitSentencesWithOffsets(text, start)) {
      segments.push(sentence);
    }
    paragraph.length = 0;
  };

  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1; // + the "\n" that split() removed

    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      flushParagraph();
      continue;
    }
    if (inFence) continue;

    const heading = HEADING_RE.exec(line);
    if (heading !== null) {
      flushParagraph();
      if (headingTextOf(heading[1]) === sourcesHeading) {
        // Everything below the sources heading lists sources, not claims.
        inSourcesSection = true;
      }
      continue;
    }
    if (inSourcesSection) continue;

    if (line.trim() === "") {
      flushParagraph();
      continue;
    }

    // A list item is its own segment: an enumeration is a list of assertions,
    // and joining the items into one paragraph would score them as one.
    const bullet = LIST_MARKER_RE.exec(line);
    if (bullet !== null) {
      flushParagraph();
      const itemText = line.slice(bullet[1].length);
      const itemStart = lineStart + bullet[1].length;
      if (CITATION_ENTRY_RE.test(itemText)) continue;
      for (const sentence of splitSentencesWithOffsets(itemText, itemStart)) {
        segments.push(sentence);
      }
      continue;
    }

    if (CITATION_ENTRY_RE.test(line)) continue;

    const slice = trimSlice(line, lineStart);
    if (slice === undefined) {
      flushParagraph();
      continue;
    }
    paragraph.push(slice);
  }
  flushParagraph();

  return segments;
}

/** Ascending, deduplicated `[n]` markers of a claim text. */
function markersOf(text: string): number[] {
  return [...citedIndices(text)].sort((a, b) => a - b);
}

/**
 * Deterministic decomposition. Every returned claim is a verbatim slice of
 * `answer`, in document order, with ids `c1..cN`.
 */
export function decomposeClaims(
  answer: string,
  options: DecomposeOptions = {},
): ClaimDecomposition {
  const minContentTokens =
    options.minContentTokens ?? DEFAULT_MIN_CONTENT_TOKENS;
  const claims: Claim[] = [];
  for (const segment of collectSegments(answer, options)) {
    for (const sentence of splitEnumerations(segment, minContentTokens)) {
      // splitSentences already dropped empty pieces; a claim still needs an
      // assertion, so a piece made only of stopwords or markers is skipped.
      if (contentTokens(sentence.text).length < minContentTokens) continue;
      claims.push({
        id: `c${claims.length + 1}`,
        text: sentence.text,
        char_span: [sentence.start, sentence.end],
        citation_markers: markersOf(sentence.text),
      });
    }
  }
  return { claims, decomposer: "deterministic" };
}

const llmClaimsSchema = z.object({
  claims: z.array(z.string().min(1)).min(1),
});

const DECOMPOSER_SYSTEM_PROMPT = [
  "You split one answer into atomic claims for independent fact-checking.",
  "Rules:",
  "- Copy each claim VERBATIM from the answer. Never rephrase, translate,",
  "  summarise, merge unrelated statements, or add words.",
  "- One claim asserts exactly one thing. Split every sentence that asserts",
  "  several things, and keep each part's citation markers with it.",
  "- Keep the `[n]` citation markers inside the copied text.",
  "- Do not emit headings, source lists, code blocks, greetings or labels",
  "  such as 'Summary:'.",
  "- Preserve the order in which the claims appear in the answer.",
].join("\n");

/**
 * Locate a claim text the model returned as a verbatim slice of the answer.
 * Exact match first; then a whitespace-insensitive scan, because a model
 * collapses newlines and list indentation when copying. The returned span is
 * always the answer's own text, never the model's.
 */
function locateClaim(answer: string, claimText: string): Slice | undefined {
  const exact = answer.indexOf(claimText);
  if (exact >= 0) {
    return { text: claimText, start: exact, end: exact + claimText.length };
  }
  const index = normalizedAnswerIndex(answer);
  if (index === undefined) return undefined;
  const wanted = index.normalize(claimText);
  if (wanted === "") return undefined;
  const at = index.collapsed.indexOf(wanted);
  if (at < 0 || index.collapsed.indexOf(wanted, at + 1) >= 0) {
    // Not found, or ambiguous — an ambiguous copy is not verifiable enough.
    return undefined;
  }
  const start = index.offsets[at] as number;
  // The last collapsed character of the match is non-whitespace by
  // construction, so its offset + 1 is exactly the end of the claim.
  const end = (index.offsets[at + wanted.length - 1] as number) + 1;
  return { text: answer.slice(start, end), start, end };
}

/**
 * Whitespace-collapsed view of the answer with a map back to absolute offsets:
 * `offsets[i]` is the answer index of `collapsed[i]`. Built once per answer
 * (memoised by identity) so a per-claim lookup stays linear instead of
 * quadratic over the answer.
 */
interface NormalizedAnswer {
  collapsed: string;
  /** Absolute answer offset of each collapsed character. */
  offsets: number[];
  /** Collapse a model-returned string the same way. */
  normalize: (text: string) => string;
}

let normalizedCache: {
  answer: string;
  value: NormalizedAnswer;
} | null = null;

function collapse(text: string): { collapsed: string; offsets: number[] } {
  let collapsed = "";
  const offsets: number[] = [];
  let pendingSpace = false;
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i] as string;
    if (/\s/.test(character)) {
      if (collapsed !== "") pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      collapsed += " ";
      offsets.push(i - 1);
      pendingSpace = false;
    }
    collapsed += character;
    offsets.push(i);
  }
  return { collapsed, offsets };
}

function normalizedAnswerIndex(
  answer: string,
): NormalizedAnswer | undefined {
  if (normalizedCache?.answer === answer) return normalizedCache.value;
  const { collapsed, offsets } = collapse(answer);
  if (collapsed === "") return undefined;
  const value: NormalizedAnswer = {
    collapsed,
    offsets,
    normalize: (text: string) => collapse(text).collapsed,
  };
  // Single-entry cache: decomposition runs per answer, never interleaved.
  normalizedCache = { answer, value };
  return value;
}


/** True when `[a1,b1)` and `[a2,b2)` overlap (touching is allowed). */
function overlaps(a: Slice, b: Slice): boolean {
  return a.start < b.end && b.start < a.end;
}

export interface LlmDecomposeOptions extends DecomposeOptions {
  /** Bounds the decomposer call — it runs before the answer is finished. */
  signal?: AbortSignal;
}

/**
 * LLM-assisted decomposition. Falls back to {@link decomposeClaims} — with
 * `fallback_reason` set — rather than trusting an unverifiable split, because a
 * claim that is not a slice of the answer breaks the receipt's whole
 * checkability argument.
 *
 * The LLM result is rejected when any claim cannot be located verbatim, when
 * claims overlap or are out of order, or when the union of citation markers
 * differs from the deterministic one: a decomposer may re-cut the text, it may
 * not silently drop or invent a citation.
 */
export async function decomposeClaimsWithLlm(
  answer: string,
  model: LanguageModel,
  options: LlmDecomposeOptions = {},
): Promise<ClaimDecomposition> {
  const fallback = decomposeClaims(answer, options);
  const union = (claims: readonly Claim[]): number[] => [
    ...new Set(claims.flatMap((claim) => claim.citation_markers)),
  ].sort((a, b) => a - b);
  const expectedMarkers = union(fallback.claims);

  const reject = (reason: string): ClaimDecomposition => ({
    claims: fallback.claims,
    decomposer: "deterministic",
    fallback_reason: reason,
  });

  let raw: string[];
  try {
    const { object } = await generateObject({
      model,
      schema: llmClaimsSchema,
      system: DECOMPOSER_SYSTEM_PROMPT,
      prompt: `Answer:\n${answer}`,
      temperature: 0,
      ...(options.signal !== undefined ? { abortSignal: options.signal } : {}),
    });
    raw = object.claims;
  } catch (error) {
    return reject(
      `decomposer call failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const located: Slice[] = [];
  for (const claimText of raw) {
    const slice = locateClaim(answer, claimText);
    if (slice === undefined) {
      return reject(`claim not found verbatim in the answer: ${claimText.slice(0, 80)}`);
    }
    located.push(slice);
  }
  if (located.length === 0) return reject("decomposer returned no claims");

  const minContentTokens =
    options.minContentTokens ?? DEFAULT_MIN_CONTENT_TOKENS;
  for (let i = 0; i < located.length; i += 1) {
    const current = located[i];
    if (contentTokens(current.text).length < minContentTokens) {
      return reject(`claim carries no assertion: ${current.text.slice(0, 80)}`);
    }
    if (i > 0) {
      const previous = located[i - 1];
      if (overlaps(previous, current)) {
        return reject("decomposer produced overlapping claims");
      }
      if (current.start < previous.start) {
        return reject("decomposer produced claims out of order");
      }
    }
  }

  const claims: Claim[] = located.map((slice, index) => ({
    id: `c${index + 1}`,
    text: slice.text,
    char_span: [slice.start, slice.end],
    citation_markers: markersOf(slice.text),
  }));

  const got = union(claims);
  if (got.join(",") !== expectedMarkers.join(",")) {
    return reject("decomposer changed the set of citation markers");
  }

  return { claims, decomposer: "llm" };
}
