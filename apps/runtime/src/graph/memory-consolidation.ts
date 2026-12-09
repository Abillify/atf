// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Bitemporal memory consolidation (`src/graph/memory-consolidation.ts`, ADR 0052)
 *
 * Opt-in (`MEMORY_CONSOLIDATION=on`). Facts carry when they held in the world
 * (`validFrom`/`validTo`), when ATF learned them (`recordedAt`), what replaced
 * them (`supersededBy`), and where they came from (`sourceExecutionId`,
 * `sourceTrust`, `confidence`). All of it lives in the vector store's metadata,
 * so the in-memory and the Postgres backend need no schema change, and an entry
 * without these attributes is valid without limit.
 *
 * On capture the extraction model sees the facts the scope already holds and
 * answers with operations: `add`, `update` (a new version that supersedes an
 * old one) or `invalidate` (a fact the user contradicted). The model may only
 * name ids it was shown. A model outage fails open: nothing is captured.
 *
 * No `any` at module boundaries.
 */

import crypto from "node:crypto";
import { generateObject, jsonSchema } from "ai";
import type { LanguageModel } from "ai";
import type { RetrievedChunk } from "./vector-store.js";
import type { MemoryExtractInput } from "./memory-extractor.js";
import type { MemoryScope, RememberOptions } from "./memory-store.js";
import type { Metrics } from "../observability/metrics.js";

// ---------------------------------------------------------------------------
// Attributes
// ---------------------------------------------------------------------------

export interface MemoryTemporal {
  /** ISO time the fact started to hold. Absent = from the beginning. */
  validFrom?: string;
  /** ISO time the fact stopped holding. Absent = still holds. */
  validTo?: string;
  /** ISO time ATF learned the fact. */
  recordedAt?: string;
  /** Id of the fact that replaced this one. */
  supersededBy?: string;
  /** Run that produced the fact. */
  sourceExecutionId?: string;
  /** Trust of the run's content when the fact was captured. Absent = unknown. */
  sourceTrust?: "trusted" | "untrusted";
  /** Extractor confidence in [0, 1]. */
  confidence?: number;
}

/** Metadata keys a client cannot set while consolidation is on. */
export const RESERVED_TEMPORAL_KEYS: ReadonlySet<string> = new Set([
  "validFrom",
  "validTo",
  "recordedAt",
  "supersededBy",
  "sourceExecutionId",
  "sourceTrust",
  "confidence",
]);

/** The metadata object for a write: `recordedAt` always, the rest when given. */
export function temporalMetadata(
  t: MemoryTemporal,
  now: Date,
): Record<string, unknown> {
  return {
    recordedAt: t.recordedAt ?? now.toISOString(),
    ...(t.validFrom !== undefined ? { validFrom: t.validFrom } : {}),
    ...(t.validTo !== undefined ? { validTo: t.validTo } : {}),
    ...(t.supersededBy !== undefined ? { supersededBy: t.supersededBy } : {}),
    ...(t.sourceExecutionId !== undefined
      ? { sourceExecutionId: t.sourceExecutionId }
      : {}),
    ...(t.sourceTrust !== undefined ? { sourceTrust: t.sourceTrust } : {}),
    ...(typeof t.confidence === "number" && Number.isFinite(t.confidence)
      ? { confidence: Math.min(1, Math.max(0, t.confidence)) }
      : {}),
  };
}

/** The temporal attributes present in stored metadata, type-checked. */
export function readTemporal(
  md: Record<string, unknown>,
): MemoryTemporal {
  const str = (k: string): string | undefined =>
    typeof md[k] === "string" && (md[k] as string).length > 0
      ? (md[k] as string)
      : undefined;
  const validFrom = str("validFrom");
  const validTo = str("validTo");
  const recordedAt = str("recordedAt");
  const supersededBy = str("supersededBy");
  const sourceExecutionId = str("sourceExecutionId");
  const trust = md.sourceTrust;
  const conf = md.confidence;
  return {
    ...(validFrom !== undefined ? { validFrom } : {}),
    ...(validTo !== undefined ? { validTo } : {}),
    ...(recordedAt !== undefined ? { recordedAt } : {}),
    ...(supersededBy !== undefined ? { supersededBy } : {}),
    ...(sourceExecutionId !== undefined ? { sourceExecutionId } : {}),
    ...(trust === "trusted" || trust === "untrusted"
      ? { sourceTrust: trust }
      : {}),
    ...(typeof conf === "number" && Number.isFinite(conf)
      ? { confidence: conf }
      : {}),
  };
}

/**
 * Whether a stored fact holds at `at`. No attributes = valid without limit. An
 * unparseable bound is ignored (we never write one; a foreign value must not
 * hide a fact).
 */
export function isValidAt(
  md: Record<string, unknown> | undefined,
  at: Date,
): boolean {
  if (md === undefined) return true;
  const t = at.getTime();
  const from = typeof md.validFrom === "string" ? Date.parse(md.validFrom) : NaN;
  const to = typeof md.validTo === "string" ? Date.parse(md.validTo) : NaN;
  if (!Number.isNaN(from) && from > t) return false;
  if (!Number.isNaN(to) && to <= t) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export type MemoryOperation =
  | { op: "add"; text: string; confidence?: number }
  | { op: "update"; id: string; text: string; confidence?: number }
  | { op: "invalidate"; id: string };

/** A fact the scope already holds, as shown to the extraction model. */
export interface KnownFact {
  id: string;
  text: string;
}

export type MemoryOperationsExtract = (
  input: MemoryExtractInput,
  known: KnownFact[],
) => Promise<MemoryOperation[]>;

export interface CaptureProvenance {
  sourceExecutionId?: string;
  sourceTrust?: "trusted" | "untrusted";
}

export interface ConsolidationResult {
  added: number;
  updated: number;
  invalidated: number;
  /** Operations dropped: unknown id, empty text, or no change. */
  rejected: number;
}

/**
 * Validates the model's raw operations. Drops anything malformed and anything
 * naming an id that was not shown; bounds the count and the text length.
 */
export function sanitizeOperations(
  raw: unknown,
  knownIds: ReadonlySet<string>,
  maxOps: number,
  maxChars: number,
): { ops: MemoryOperation[]; rejected: number } {
  if (!Array.isArray(raw)) return { ops: [], rejected: 0 };
  const ops: MemoryOperation[] = [];
  let rejected = 0;
  for (const item of raw) {
    if (ops.length >= maxOps) {
      rejected++;
      continue;
    }
    if (typeof item !== "object" || item === null) {
      rejected++;
      continue;
    }
    const o = item as Record<string, unknown>;
    const text =
      typeof o.text === "string"
        ? o.text.trim().slice(0, maxChars).trim()
        : "";
    const id = typeof o.id === "string" ? o.id : "";
    const confidence =
      typeof o.confidence === "number" && Number.isFinite(o.confidence)
        ? Math.min(1, Math.max(0, o.confidence))
        : undefined;
    if (o.op === "add" && text.length > 0) {
      ops.push({
        op: "add",
        text,
        ...(confidence !== undefined ? { confidence } : {}),
      });
    } else if (o.op === "update" && text.length > 0 && knownIds.has(id)) {
      ops.push({
        op: "update",
        id,
        text,
        ...(confidence !== undefined ? { confidence } : {}),
      });
    } else if (o.op === "invalidate" && knownIds.has(id)) {
      ops.push({ op: "invalidate", id });
    } else {
      rejected++;
    }
  }
  return { ops, rejected };
}

/** Stable id of a fact by its text, as the existing auto-capture derives it. */
export function factId(text: string): string {
  return crypto.createHash("sha256").update(text.toLowerCase()).digest("hex");
}

export interface ConsolidationDeps {
  recallChunks(
    scope: MemoryScope,
    query: string,
    topK: number,
  ): Promise<RetrievedChunk[]>;
  remember(
    scope: MemoryScope,
    text: string,
    opts: RememberOptions,
  ): Promise<string | undefined>;
  closeVersion(
    scope: MemoryScope,
    chunk: RetrievedChunk,
    supersededBy: string | undefined,
    at: Date,
  ): Promise<void>;
  extract: MemoryOperationsExtract;
  now: () => Date;
  logger?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

const SIMILAR_FACTS = 8;
const MAX_OPS = 8;
const MAX_FACT_CHARS = 240;

/** Runs one consolidation pass for a captured turn. Never throws. */
export async function applyConsolidation(
  deps: ConsolidationDeps,
  scope: MemoryScope,
  input: MemoryExtractInput,
  provenance: CaptureProvenance,
): Promise<ConsolidationResult> {
  const result: ConsolidationResult = {
    added: 0,
    updated: 0,
    invalidated: 0,
    rejected: 0,
  };
  const message = input.userMessage.trim();
  if (message.length === 0) return result;

  try {
    const similar = await deps.recallChunks(scope, message, SIMILAR_FACTS);
    const byId = new Map(similar.map((c) => [c.id, c]));
    const raw = await deps.extract(
      input,
      similar.map((c) => ({ id: c.id, text: c.text })),
    );
    const { ops, rejected } = sanitizeOperations(
      raw,
      new Set(byId.keys()),
      MAX_OPS,
      MAX_FACT_CHARS,
    );
    result.rejected += rejected;

    const now = deps.now();
    const closed = new Set<string>();
    const source: MemoryTemporal = {
      ...(provenance.sourceExecutionId !== undefined
        ? { sourceExecutionId: provenance.sourceExecutionId }
        : {}),
      ...(provenance.sourceTrust !== undefined
        ? { sourceTrust: provenance.sourceTrust }
        : {}),
    };

    for (const op of ops) {
      try {
        if (op.op === "add") {
          const id = await deps.remember(scope, op.text, {
            kind: "fact",
            id: factId(op.text),
            temporal: {
              ...source,
              validFrom: now.toISOString(),
              ...(op.confidence !== undefined
                ? { confidence: op.confidence }
                : {}),
            },
          });
          if (id !== undefined) result.added++;
          else result.rejected++;
        } else if (op.op === "update") {
          const old = byId.get(op.id);
          if (old === undefined || closed.has(op.id)) {
            result.rejected++;
            continue;
          }
          const newId = factId(op.text);
          if (newId === old.id) {
            result.rejected++; // same text: nothing changed
            continue;
          }
          // New version first: a failure between the two writes leaves both
          // valid (the pre-consolidation behaviour), never neither.
          const written = await deps.remember(scope, op.text, {
            kind: "fact",
            id: newId,
            temporal: {
              ...source,
              validFrom: now.toISOString(),
              ...(op.confidence !== undefined
                ? { confidence: op.confidence }
                : {}),
            },
          });
          if (written === undefined) {
            result.rejected++;
            continue;
          }
          await deps.closeVersion(scope, old, written, now);
          closed.add(op.id);
          result.updated++;
        } else {
          const old = byId.get(op.id);
          if (old === undefined || closed.has(op.id)) {
            result.rejected++;
            continue;
          }
          await deps.closeVersion(scope, old, undefined, now);
          closed.add(op.id);
          result.invalidated++;
        }
      } catch (err) {
        result.rejected++;
        deps.logger?.warn("Memory consolidation operation failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    deps.logger?.warn("Memory consolidation failed (fail-open)", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// LLM operation extractor
// ---------------------------------------------------------------------------

export interface MemoryOperationsExtractorOptions {
  /** Abort the model call after this many ms (fail-open). Default 8000. */
  timeoutMs?: number;
  logger?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
  metrics?: Metrics;
}

const OPERATIONS_SYSTEM_PROMPT =
  "You maintain a personal long-term memory about ONE user of an assistant. " +
  "You are given the facts already stored (each with an id) and a single " +
  "conversation turn. Answer with operations:\n" +
  "- add: a NEW durable fact about THE USER not yet stored.\n" +
  "- update: the user changed or corrected a stored fact; give its id and the " +
  "new full text.\n" +
  "- invalidate: the user said a stored fact is no longer true and nothing " +
  "replaces it; give its id.\n" +
  "Only durable, user-specific facts count: identity, role, stable preferences, " +
  "persistent constraints, long-lived responsibilities. Never store the " +
  "assistant's claims, one-off tasks, transient details, or third parties. " +
  "Use only ids from the stored list. Write each fact as a short statement in " +
  "the SAME LANGUAGE as the user's message. Prefer an EMPTY list: most turns " +
  "change nothing. Never invent facts.";

const OPERATIONS_SCHEMA = jsonSchema<{ operations: unknown[] }>({
  type: "object",
  properties: {
    operations: {
      type: "array",
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["add", "update", "invalidate"] },
          id: { type: "string" },
          text: { type: "string" },
          confidence: { type: "number" },
        },
        required: ["op"],
        additionalProperties: false,
      },
    },
  },
  required: ["operations"],
  additionalProperties: false,
});

/** Builds the operation extractor for a model. Bounded; fails open with no operations. */
export function createMemoryOperationsExtractor(
  model: LanguageModel,
  opts: MemoryOperationsExtractorOptions = {},
): MemoryOperationsExtract {
  const timeoutMs = opts.timeoutMs ?? 8000;
  return async (input, known) => {
    const userMessage = input.userMessage.trim();
    if (userMessage.length === 0) return [];
    const assistant = input.assistantMessage?.trim();
    const stored =
      known.length === 0
        ? "(none)"
        : known.map((k) => `[${k.id}] ${k.text}`).join("\n");
    const turn =
      `STORED FACTS:\n${stored}\n\nUSER:\n${userMessage}` +
      (assistant !== undefined && assistant.length > 0
        ? `\n\nASSISTANT (context only — never store its claims):\n${assistant}`
        : "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const { object } = await generateObject({
        model,
        schema: OPERATIONS_SCHEMA,
        system: OPERATIONS_SYSTEM_PROMPT,
        messages: [{ role: "user", content: turn }],
        abortSignal: controller.signal,
        temperature: 0,
      });
      return Array.isArray(object.operations)
        ? (object.operations as MemoryOperation[])
        : [];
    } catch (err) {
      opts.metrics?.recordCounter("aiperator_degraded_total", {
        component: "memory_consolidation",
      });
      opts.logger?.warn("Memory operation extraction failed (fail-open)", {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    } finally {
      clearTimeout(timer);
    }
  };
}
