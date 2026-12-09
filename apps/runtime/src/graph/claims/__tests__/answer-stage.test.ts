// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the claims answer stage (T3.4 / ADR-0046): the decompose → verify
 * glue, the projection onto the groundedness result contract, and the
 * citation → evidence mapping. The verifier is scripted; the decomposer and
 * the citation registry are exercised for real.
 */

import { describe, test, expect } from "bun:test";
import type { Citation } from "../../../types/openai.js";
import {
  claimEvidenceFromCitations,
  claimsOutcomeToGroundednessResult,
  createClaimsAnswerStageRunner,
  evaluateAnswerClaims,
} from "../answer-stage.js";
import type {
  ClaimEvidence,
  ClaimVerifier,
  ClaimVerification,
} from "../verify.js";

/** Scripted verifier: fixed verdict per claim, in document order. */
function scriptedVerifier(
  verdicts: Array<Partial<ClaimVerification> | undefined>,
): ClaimVerifier {
  let i = 0;
  return {
    kind: "lexical",
    model: "scripted",
    async verify(): Promise<ClaimVerification> {
      const v = verdicts[i] ?? {};
      i++;
      return {
        verdict: v.verdict ?? "supported",
        score: v.score ?? 1,
        ...(v.evidence_span !== undefined ? { evidence_span: v.evidence_span } : {}),
        ...(v.reason !== undefined ? { reason: v.reason } : {}),
        errored: v.errored ?? false,
      };
    },
  };
}

const evidence: ClaimEvidence[] = [
  {
    marker: 1,
    source: "Dok A",
    text: "Der schriftliche Vertrag zwischen beiden Parteien wurde gestern unterzeichnet.",
  },
  {
    marker: 2,
    source: "Dok B",
    text: "Die offene Rechnung über fünftausend Euro ist vollständig beglichen.",
  },
];

// Sentences above the decomposer's default content-token floor, so the
// deterministic split keeps both of them.
const ANSWER =
  "Der schriftliche Vertrag zwischen beiden Parteien wurde gestern unterzeichnet [1]. " +
  "Die offene Rechnung über fünftausend Euro ist vollständig beglichen [2].";

describe("evaluateAnswerClaims", () => {
  test("decomposes deterministically and verifies every claim", async () => {
    const answer = ANSWER;
    const outcome = await evaluateAnswerClaims(
      answer,
      evidence,
      { verifier: scriptedVerifier([{}, {}]) },
    );
    expect(outcome.decomposition.decomposer).toBe("deterministic");
    expect(outcome.decomposition.claims).toHaveLength(2);
    expect(outcome.set.claims_total).toBe(2);
    expect(outcome.set.supported).toBe(2);
    expect(outcome.set.supported_ratio).toBe(1);
    expect(outcome.set.verifier.model).toBe("scripted");
  });

  test("failMode closed counts errored claims against the ratio", async () => {
    const answer = ANSWER;
    const open = await evaluateAnswerClaims(
      answer,
      evidence,
      {
        verifier: scriptedVerifier([
          {},
          { verdict: "unverifiable", score: 0, errored: true },
        ]),
        failMode: "open",
      },
    );
    expect(open.set.supported_ratio).toBe(1);
    const closed = await evaluateAnswerClaims(
      answer,
      evidence,
      {
        verifier: scriptedVerifier([
          {},
          { verdict: "unverifiable", score: 0, errored: true },
        ]),
        failMode: "closed",
      },
    );
    expect(closed.set.supported_ratio).toBe(0.5);
  });

  test("an empty evidence set is no_evidence, not a failure", async () => {
    const answer =
      "Der schriftliche Vertrag zwischen beiden Parteien wurde gestern unterzeichnet [1].";
    const outcome = await evaluateAnswerClaims(
      answer,
      [],
      { verifier: scriptedVerifier([]) },
    );
    expect(outcome.set.no_evidence).toBe(true);
    expect(outcome.set.supported_ratio).toBe(1);
  });
});

describe("claimsOutcomeToGroundednessResult", () => {
  test("projects the verdict set onto the existing contract", async () => {
    const answer = ANSWER;
    const outcome = await evaluateAnswerClaims(
      answer,
      evidence,
      {
        verifier: scriptedVerifier([
          {},
          { verdict: "contradicted", score: 0.9, reason: "Dok B sagt das Gegenteil." },
        ]),
      },
    );
    const result = claimsOutcomeToGroundednessResult(outcome, 0.7);
    expect(result.score).toBe(0.5);
    expect(result.checkedSentences).toBe(2);
    expect(result.groundedSentences).toBe(1);
    expect(result.noSources).toBe(false);
    expect(result.passed).toBe(false);
    // The unsupported entry carries the verbatim claim text, not the id.
    expect(result.unsupported).toHaveLength(1);
    expect(result.unsupported[0]?.sentence).toContain("beglichen");
    expect(result.unsupported[0]?.grounded).toBe(false);
  });

  test("no evidence maps to noSources (pure-chat pass)", async () => {
    const outcome = await evaluateAnswerClaims(
      "Eine Aussage.",
      [],
      { verifier: scriptedVerifier([]) },
    );
    const result = claimsOutcomeToGroundednessResult(outcome, 0.7);
    expect(result.noSources).toBe(true);
    expect(result.passed).toBe(true);
  });
});

describe("createClaimsAnswerStageRunner", () => {
  test("the runner composes evaluate + project with the pass threshold", async () => {
    const runner = createClaimsAnswerStageRunner(
      { verifier: scriptedVerifier([{ verdict: "unverifiable", score: 0 }]) },
      0.7,
    );
    const report = await runner(
      "Der schriftliche Vertrag zwischen beiden Parteien wurde gestern unterzeichnet [1].",
      evidence,
    );
    expect(report.result.score).toBe(0);
    expect(report.result.passed).toBe(false);
    expect(report.set.verifier.kind).toBe("lexical");
    expect(report.decomposition.decomposer).toBe("deterministic");
  });
});

describe("claimEvidenceFromCitations", () => {
  function citation(overrides: Partial<Citation>): Citation {
    return {
      title: "Titel",
      url: "https://example.invalid/doc",
      snippet: "Snippet text",
      similarity_score: 0.5,
      ...overrides,
    };
  }

  test("maps registry indices to markers, preferring the evidence passage", () => {
    const citations = new Map<number, Citation>([
      [
        1,
        citation({
          displayTitle: "Anzeige A",
          document_id: "doc-1",
          evidence: [
            {
              text: "Voller Belegtext",
              chunk_id: "chunk-9",
              char_start: 10,
              char_end: 24,
            },
          ],
        }),
      ],
      [2, citation({ chunk_id: "chunk-2", char_start: 0, char_end: 8 })],
      [4, citation({ title: "Lücke danach" })],
    ]);
    const out = claimEvidenceFromCitations((i) => citations.get(i), 4);
    // Index 3 is unregistered and skipped; markers keep the registry index.
    expect(out.map((e) => e.marker)).toEqual([1, 2, 4]);
    const first = out[0];
    expect(first?.source).toBe("Anzeige A");
    expect(first?.document_id).toBe("doc-1");
    expect(first?.chunk_id).toBe("chunk-9");
    expect(first?.char_start).toBe(10);
    expect(first?.char_end).toBe(24);
    expect(first?.text).toBe("Voller Belegtext");
    const second = out[1];
    expect(second?.text).toBe("Snippet text");
    expect(second?.chunk_id).toBe("chunk-2");
    expect(second?.char_start).toBe(0);
  });

  test("an empty registry yields no evidence", () => {
    expect(claimEvidenceFromCitations(() => undefined, 0)).toEqual([]);
  });
});
