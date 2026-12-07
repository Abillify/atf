// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Flow-level topic guard (T14.10).
 *
 * A flow may declare `topicGuard` with example sentences for allowed topics
 * (`allow`) and forbidden ones (`deny`). The latest user message is embedded
 * once and compared to the examples by cosine similarity: a strong match on a
 * deny example, or — when an allow list exists — no match above the threshold,
 * is a violation. Depending on `onViolation` the engine either refuses the run
 * with a configurable answer before any node executes (`refuse`) or lets it
 * run and records the verdict for observability (`flag`).
 *
 * Design notes:
 *   - The embedding backend is the injected {@link Embedder} contract from
 *     `semantic-cache.ts`; the guard never reaches for a provider itself.
 *   - Example vectors are embedded once per distinct sentence and memoised,
 *     so a steady-state flow pays one embedding call per request (the query).
 *   - Fail-open: a missing embedder or a failing embedding call yields an
 *     `error` verdict that never blocks the execution — the guard is an
 *     opt-in refinement layer on top of the existing guardrails, and an
 *     outage of the embedding provider must not take the flow down.
 *   - A flow without the field never calls the embedder at all; the engine
 *     only consults it when `topicGuard` is present.
 */

import type { Embedder } from "./semantic-cache.js";
import { cosineSimilarity } from "./semantic-cache.js";
import type { FlowTopicGuard } from "../types/flow.js";

/** Cosine-similarity cut-off used when the flow does not set `threshold`. */
export const TOPIC_GUARD_DEFAULT_THRESHOLD = 0.7;

/** Answer emitted on a `refuse` violation when `refuseMessage` is absent. */
export const TOPIC_GUARD_DEFAULT_REFUSAL =
  "I'm sorry, but this request is outside the topics this assistant handles.";

/** Which side the query matched best. */
export type TopicGuardMatch = "allow" | "deny" | "none";

/** Why the guard decided as it did; absent for a clean allow. */
export type TopicGuardReason = "denied_topic" | "no_allowed_topic" | "error";

export interface TopicGuardVerdict {
  /** `deny` when a forbidden example matched, `allow` when an allowed one did. */
  matched: TopicGuardMatch;
  /** Best cosine similarity against the `allow` examples (0 when empty). */
  bestAllow: number;
  /** Best cosine similarity against the `deny` examples (0 when empty). */
  bestDeny: number;
  violated: boolean;
  reason?: TopicGuardReason;
  /** Embedding failure message, present only with `reason: "error"`. */
  error?: string;
}

function maxSimilarity(query: number[], examples: number[][]): number {
  let best = 0;
  for (const example of examples) {
    const sim = cosineSimilarity(query, example);
    if (sim > best) best = sim;
  }
  return best;
}

/**
 * Embedding-similarity evaluator for one embedder. Example vectors are
 * memoised per distinct sentence (the resolved text, so `{{vars.x}}`
 * expansions are keyed correctly); the query itself is never cached.
 */
export class TopicGuardEvaluator {
  private readonly exampleVectors = new Map<string, number[]>();

  constructor(private readonly embedder: Embedder) {}

  private async embedSentence(text: string): Promise<number[]> {
    const cached = this.exampleVectors.get(text);
    if (cached !== undefined) return cached;
    const vector = await this.embedder.embed(text);
    this.exampleVectors.set(text, vector);
    return vector;
  }

  /**
   * Classifies `text` against the guard. Never throws: an embedding failure
   * produces an `error` verdict with `violated: false` (fail-open), so the
   * caller can record it and let the execution proceed.
   */
  async evaluate(
    guard: FlowTopicGuard,
    text: string,
  ): Promise<TopicGuardVerdict> {
    const allow = guard.allow ?? [];
    const deny = guard.deny ?? [];
    const threshold = guard.threshold ?? TOPIC_GUARD_DEFAULT_THRESHOLD;
    if (text.trim().length === 0) {
      return { matched: "none", bestAllow: 0, bestDeny: 0, violated: false };
    }
    try {
      const [query, allowVectors, denyVectors] = await Promise.all([
        this.embedder.embed(text),
        Promise.all(allow.map((sentence) => this.embedSentence(sentence))),
        Promise.all(deny.map((sentence) => this.embedSentence(sentence))),
      ]);
      const bestAllow = maxSimilarity(query, allowVectors);
      const bestDeny = maxSimilarity(query, denyVectors);
      if (deny.length > 0 && bestDeny >= threshold) {
        return {
          matched: "deny",
          bestAllow,
          bestDeny,
          violated: true,
          reason: "denied_topic",
        };
      }
      if (allow.length > 0 && bestAllow < threshold) {
        return {
          matched: "none",
          bestAllow,
          bestDeny,
          violated: true,
          reason: "no_allowed_topic",
        };
      }
      // Either an allow example matched, or the guard has no allow list and
      // nothing was denied — the match label says which side matched best.
      return {
        matched: allow.length > 0 ? "allow" : "none",
        bestAllow,
        bestDeny,
        violated: false,
      };
    } catch (err) {
      return {
        matched: "none",
        bestAllow: 0,
        bestDeny: 0,
        violated: false,
        reason: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
