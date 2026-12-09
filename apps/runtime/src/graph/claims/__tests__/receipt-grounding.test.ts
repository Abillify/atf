// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the receipt projection of a claims verdict set (T3.5 / ADR-0046):
 * hash correctness, passage resolution through the citation marker, the
 * positional fallback, and the PII rule (no claim or passage text leaks).
 */

import { describe, test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { projectClaimsGrounding } from "../receipt-grounding.js";
import type { ClaimDecomposition } from "../decompose.js";
import type {
  ClaimEvidence,
  ClaimVerificationResult,
  ClaimVerificationSet,
} from "../verify.js";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const passageA =
  "Der schriftliche Vertrag zwischen beiden Parteien wurde gestern unterzeichnet.";
const passageB =
  "Die offene Rechnung über fünftausend Euro ist vollständig beglichen.";

const markedEvidence: ClaimEvidence[] = [
  { marker: 1, source: "Dok A", document_id: "doc-a", text: passageA },
  { marker: 2, source: "Dok B", chunk_id: "chunk-b", char_start: 10, char_end: 80, text: passageB },
];

const decomposition: ClaimDecomposition = {
  decomposer: "deterministic",
  claims: [
    { id: "c1", text: "Der Vertrag wurde unterzeichnet.", char_span: [0, 32], citation_markers: [1] },
    { id: "c2", text: "Die Rechnung ist beglichen.", char_span: [32, 61], citation_markers: [2] },
  ],
};

function resultSet(results: ClaimVerificationResult[]): ClaimVerificationSet {
  return {
    verifier: { kind: "lexical", model: "scripted" },
    fail_mode: "open",
    results,
    claims_total: results.length,
    supported: results.filter((r) => r.verdict === "supported").length,
    contradicted: results.filter((r) => r.verdict === "contradicted").length,
    unverifiable: results.filter((r) => r.verdict === "unverifiable").length,
    errored: 0,
    no_evidence: false,
    supported_ratio: 0.5,
  };
}

describe("projectClaimsGrounding", () => {
  test("hashes claim and passage, resolves the passage by marker", () => {
    const set = resultSet([
      {
        claim_id: "c1",
        verdict: "supported",
        score: 0.9,
        errored: false,
        evidence_span: {
          evidence_index: 0,
          source: "Dok A",
          marker: 1,
          document_id: "doc-a",
        },
      },
      {
        claim_id: "c2",
        verdict: "contradicted",
        score: 0.8,
        errored: false,
        evidence_span: {
          // Positional index deliberately wrong: the marker must win.
          evidence_index: 0,
          source: "Dok B",
          marker: 2,
          chunk_id: "chunk-b",
          char_start: 10,
          char_end: 80,
        },
      },
    ]);
    const g = projectClaimsGrounding(set, decomposition, markedEvidence);
    expect(g.verifier).toEqual({ kind: "lexical", model: "scripted" });
    expect(g.supported_ratio).toBe(0.5);
    expect(g.claims).toHaveLength(2);
    const [first, second] = g.claims;
    expect(first?.claim_hash).toBe(sha256Hex("Der Vertrag wurde unterzeichnet."));
    expect(first?.verdict).toBe("supported");
    expect(first?.evidence_hash).toBe(sha256Hex(passageA));
    expect(first?.evidence_ref).toEqual({
      source: "Dok A",
      document_id: "doc-a",
      chunk_id: null,
      char_start: null,
      char_end: null,
    });
    expect(second?.claim_hash).toBe(sha256Hex("Die Rechnung ist beglichen."));
    expect(second?.evidence_hash).toBe(sha256Hex(passageB));
    expect(second?.evidence_ref).toEqual({
      source: "Dok B",
      document_id: null,
      chunk_id: "chunk-b",
      char_start: 10,
      char_end: 80,
    });
  });

  test("a span without a marker never hashes through marked evidence", () => {
    // The verifier saw a marker-filtered array, so a positional index without
    // a marker cannot be trusted against the global evidence: no hash.
    const set = resultSet([
      {
        claim_id: "c1",
        verdict: "supported",
        score: 1,
        errored: false,
        evidence_span: { evidence_index: 0, source: "Dok A" },
      },
    ]);
    const g = projectClaimsGrounding(set, decomposition, markedEvidence);
    expect(g.claims[0]?.evidence_ref?.source).toBe("Dok A");
    expect(g.claims[0]?.evidence_hash).toBeNull();
  });

  test("unmarked evidence falls back to the positional index", () => {
    const unmarked: ClaimEvidence[] = [
      { source: "tool-x", text: passageA },
      { source: "tool-y", text: passageB },
    ];
    const set = resultSet([
      {
        claim_id: "c1",
        verdict: "supported",
        score: 1,
        errored: false,
        evidence_span: { evidence_index: 1, source: "tool-y" },
      },
    ]);
    const g = projectClaimsGrounding(set, decomposition, unmarked);
    expect(g.claims[0]?.evidence_hash).toBe(sha256Hex(passageB));
  });

  test("a verdict without a span carries no evidence at all", () => {
    const set = resultSet([
      { claim_id: "c1", verdict: "unverifiable", score: 0, errored: false },
    ]);
    const g = projectClaimsGrounding(set, decomposition, markedEvidence);
    expect(g.claims[0]?.evidence_ref).toBeNull();
    expect(g.claims[0]?.evidence_hash).toBeNull();
  });

  test("an unknown claim id still hashes deterministically (over the id)", () => {
    const set = resultSet([
      { claim_id: "ghost", verdict: "supported", score: 1, errored: false },
    ]);
    const g = projectClaimsGrounding(set, decomposition, markedEvidence);
    expect(g.claims[0]?.claim_hash).toBe(sha256Hex("ghost"));
  });

  test("no claim or passage text appears in the projection", () => {
    const set = resultSet([
      {
        claim_id: "c1",
        verdict: "supported",
        score: 1,
        errored: false,
        evidence_span: { evidence_index: 0, source: "Dok A", marker: 1 },
      },
    ]);
    const json = JSON.stringify(projectClaimsGrounding(set, decomposition, markedEvidence));
    for (const secret of [
      "Der Vertrag wurde unterzeichnet.",
      "Die Rechnung ist beglichen.",
      passageA,
      passageB,
    ]) {
      expect(json).not.toContain(secret);
    }
  });
});
