// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type { ChatMessage } from "../types/openai.js";
import type { ExecutionSnapshot } from "../graph/replay.js";
import type { Assertion, EvalCase, EvalDataset } from "./eval-runner.js";
import type { ExecutionFeedback, FeedbackReason } from "../feedback/execution-feedback.js";

const STOPWORDS = new Set<string>([
  "the", "a", "an", "and", "or", "but", "if", "then", "is", "are", "was", "were",
  "be", "been", "to", "of", "in", "on", "for", "with", "as", "at", "by", "it", "this",
  "that", "these", "those", "i", "you", "he", "she", "we", "they", "not", "no", "yes",
  "do", "does", "did", "can", "could", "should", "would", "will", "your", "our", "my",
  "me", "from", "about", "into", "over", "than", "so", "der", "die", "das", "und", "oder",
  "aber", "wenn", "ist", "sind", "war", "waren", "sein", "zu", "von", "in", "auf", "für",
  "mit", "als", "bei", "es", "dies", "diese", "nicht", "kein", "keine", "ja", "ich", "du",
  "wir", "sie", "ihr", "mein", "dein", "aus", "über", "auch", "ein", "eine", "einen", "dem",
  "den", "des",
]);

export function extractKeyPhrases(text: string, n = 3): string[] {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  const frequency = new Map<string, { count: number; first: number }>();
  tokens.forEach((token, index) => {
    if (STOPWORDS.has(token)) return;
    const current = frequency.get(token);
    if (current === undefined) frequency.set(token, { count: 1, first: index });
    else current.count++;
  });
  return [...frequency.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
    .slice(0, Math.max(0, n))
    .map(([word]) => word);
}

export interface AutoEvalOptions {
  keyPhrases?: number;
  judgeCriteria?: string;
  judgeThreshold?: number;
  minResponseChars?: number;
}

/** Human-readable reason labels for the judge prompt. */
export const REASON_LABEL: Record<FeedbackReason, string> = {
  wrong_data: "wrong or invented data/numbers",
  incomplete: "incomplete answer",
  wrong_action: "wrong action or tool",
  not_understood: "question not understood",
  too_long: "too long / not concise",
  wrong_language: "wrong language",
  slow: "too slow",
  other: "other",
};

/** Aggregated end-user verdict on one execution (any 👎 wins over 👍). */
export interface UserVerdict {
  rating: "up" | "down";
  votes: number;
  reasons: FeedbackReason[];
  comments: string[];
}

export function verdictOf(entries: readonly ExecutionFeedback[] | undefined): UserVerdict | undefined {
  if (entries === undefined || entries.length === 0) return undefined;
  const down = entries.filter((e) => e.rating === "down");
  const relevant = down.length > 0 ? down : entries;
  return {
    rating: down.length > 0 ? "down" : "up",
    votes: relevant.length,
    reasons: [...new Set(relevant.flatMap((e) => e.reasons))],
    comments: relevant.map((e) => e.comment).filter((c): c is string => c !== undefined && c !== ""),
  };
}

/**
 * Judge criteria for a case whose production answer users REJECTED: the old
 * answer becomes a counter-example (never the reference), and the users'
 * reasons and explanations define what the new answer must fix.
 */
function rejectedCriteria(base: string | undefined, verdict: UserVerdict, rejected: string): string {
  const lines = [
    base ?? "Does the assistant's answer correctly and completely address the user's question?",
    "",
    `A previous production answer to this exact conversation was rated NOT HELPFUL by ${verdict.votes} user(s).`,
  ];
  if (verdict.reasons.length > 0) lines.push(`Reported problems: ${verdict.reasons.map((r) => REASON_LABEL[r]).join("; ")}.`);
  for (const c of verdict.comments.slice(0, 5)) lines.push(`User explanation: "${c.replace(/\s+/g, " ").slice(0, 600)}"`);
  lines.push(
    "Rejected answer (counter-example, do NOT reward similarity to it):",
    `"""${rejected.slice(0, 1500)}"""`,
    "Score high only if the new answer avoids the reported problems and follows the user's explanation where it is reasonable.",
  );
  return lines.join("\n");
}

export function snapshotToCase(
  snapshot: ExecutionSnapshot,
  options: AutoEvalOptions = {},
  verdict?: UserVerdict,
): EvalCase | undefined {
  const response = snapshot.responseText.trim();
  if (snapshot.messages.length === 0) return undefined;

  if (verdict?.rating === "down") {
    // An empty or broken answer is exactly what a negative rating may be about,
    // so the minimum-length filter does not apply here.
    return {
      id: `auto-${snapshot.executionId}`,
      flow: snapshot.flowId,
      messages: snapshot.messages,
      assert: [
        {
          type: "llmJudge",
          criteria: rejectedCriteria(options.judgeCriteria, verdict, response),
          threshold: options.judgeThreshold ?? 0.7,
        },
      ],
      metadata: {
        ...(snapshot.metadata ?? {}),
        source: "production-snapshot",
        capturedAt: snapshot.createdAt,
        userRating: "down",
        userVotes: verdict.votes,
        userReasons: verdict.reasons,
        userComments: verdict.comments,
        rejectedResponse: response,
      },
    };
  }

  if (response.length < Math.max(1, options.minResponseChars ?? 1)) return undefined;

  const assertions: Assertion[] = extractKeyPhrases(response, options.keyPhrases ?? 3)
    .map((value) => ({ type: "contains", value, caseSensitive: false }));
  if (options.judgeCriteria !== undefined) {
    assertions.push({
      type: "llmJudge",
      criteria: options.judgeCriteria,
      threshold: options.judgeThreshold ?? 0.7,
    });
  }
  if (assertions.length === 0) return undefined;

  return {
    id: `auto-${snapshot.executionId}`,
    flow: snapshot.flowId,
    messages: snapshot.messages,
    assert: assertions,
    expected: response,
    metadata: {
      ...(snapshot.metadata ?? {}),
      source: "production-snapshot",
      capturedAt: snapshot.createdAt,
      baselineResponse: response,
      ...(verdict?.rating === "up" ? { userRating: "up", userVotes: verdict.votes } : {}),
    },
  };
}

function dedupeKey(messages: ChatMessage[]): string {
  return messages.map((message) => {
    const text = typeof message.content === "string"
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map((block) => {
            const value = block as { type?: string; text?: string };
            return value.type === "text" ? (value.text ?? "") : `[${value.type}]`;
          }).join(" ")
        : "";
    return `${message.role}:${text.replace(/\s+/g, " ").trim().toLowerCase()}`;
  }).join("\u0001");
}

export interface BuildDatasetOptions extends AutoEvalOptions {
  name?: string;
  maxCases?: number;
  dedupe?: boolean;
  flows?: string[];
  /**
   * End-user ratings keyed by execution id (see ExecutionFeedbackStore). When
   * given, rejected answers become "must improve" cases and the dataset is
   * ordered rejected → confirmed → unrated, so a bounded `maxCases` keeps the
   * cases users actually cared about.
   */
  feedback?: ReadonlyMap<string, readonly ExecutionFeedback[]>;
  /** Only use rated snapshots (requires `feedback`). */
  ratedOnly?: boolean;
}

/** Pure transformation of caller-supplied snapshots; performs no I/O or retention. */
export function buildAutoEvalDataset(
  snapshots: readonly ExecutionSnapshot[],
  options: BuildDatasetOptions = {},
): EvalDataset {
  const flowFilter = options.flows !== undefined && options.flows.length > 0
    ? new Set(options.flows)
    : undefined;
  const verdicts = new Map<string, UserVerdict>();
  if (options.feedback !== undefined) {
    for (const s of snapshots) {
      const v = verdictOf(options.feedback.get(s.executionId));
      if (v !== undefined) verdicts.set(s.executionId, v);
    }
  }
  const rank = (s: ExecutionSnapshot): number => {
    const v = verdicts.get(s.executionId);
    return v === undefined ? 2 : v.rating === "down" ? 0 : 1;
  };
  const sorted = [...snapshots]
    .filter((s) => options.ratedOnly !== true || verdicts.has(s.executionId))
    .sort(
      (a, b) => rank(a) - rank(b) || Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
  const seen = new Set<string>();
  const cases: EvalCase[] = [];
  const maxCases = options.maxCases === undefined
    ? undefined
    : Math.max(0, Math.floor(options.maxCases));
  if (maxCases === 0) return { name: options.name ?? "auto-eval (production)", cases };

  for (const snapshot of sorted) {
    if (flowFilter !== undefined && !flowFilter.has(snapshot.flowId)) continue;
    const evalCase = snapshotToCase(snapshot, options, verdicts.get(snapshot.executionId));
    if (evalCase === undefined) continue;
    if (options.dedupe ?? true) {
      const key = `${snapshot.flowId}\u0002${dedupeKey(snapshot.messages)}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    cases.push(evalCase);
    if (maxCases !== undefined && cases.length >= maxCases) break;
  }

  return { name: options.name ?? "auto-eval (production)", cases };
}
