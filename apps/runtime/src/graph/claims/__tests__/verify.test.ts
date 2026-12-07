// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import type { LanguageModel } from "ai";
import { decomposeClaims, type Claim } from "../decompose.js";
import {
  type ClaimEvidence,
  type ClaimVerifier,
  type ClaimVerificationSet,
  createClaimVerifier,
  createLexicalClaimVerifier,
  createLlmClaimVerifier,
  createNliHttpClaimVerifier,
  evidenceForClaim,
  formatEvidenceBlock,
  parseNliPairScores,
  verifyClaims,
} from "../verify.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function claim(text: string, markers: number[] = []): Claim {
  return {
    id: "c1",
    text,
    char_span: [0, text.length],
    citation_markers: markers,
  };
}

function evidence(
  source: string,
  text: string,
  extra: Partial<ClaimEvidence> = {},
): ClaimEvidence {
  return { source, text, ...extra };
}

const CONTRACT_CHUNK = evidence(
  "contract.pdf",
  "Der Schuldner hat die offene Rechnung niemals bezahlt.",
  { marker: 2, document_id: "doc-9", chunk_id: "chunk-9-3", char_start: 120, char_end: 176 },
);
const STATUTE_CHUNK = evidence(
  "zpo.pdf",
  "Ein Widerspruch ist nur innerhalb der Frist von zwei Wochen zulässig.",
  { marker: 3, document_id: "doc-4", chunk_id: "chunk-4-1" },
);

// ---------------------------------------------------------------------------
// Evidence selection
// ---------------------------------------------------------------------------

describe("evidenceForClaim", () => {
  test("a claim without markers is checked against everything", () => {
    const all = [CONTRACT_CHUNK, STATUTE_CHUNK];
    expect(evidenceForClaim(claim("Irgendeine Aussage."), all)).toBe(all);
  });

  test("markers select the passages they name", () => {
    const picked = evidenceForClaim(claim("Irgendeine Aussage.", [3]), [
      CONTRACT_CHUNK,
      STATUTE_CHUNK,
    ]);
    expect(picked).toHaveLength(1);
    expect(picked[0].source).toBe("zpo.pdf");
  });

  test("markers pointing at nothing fall back to the whole set", () => {
    const picked = evidenceForClaim(claim("Irgendeine Aussage.", [7]), [
      CONTRACT_CHUNK,
      STATUTE_CHUNK,
    ]);
    expect(picked).toHaveLength(2);
  });

  test("evidence without markers cannot be selected", () => {
    const unmarked = [evidence("a.pdf", "Text A"), evidence("b.pdf", "Text B")];
    expect(evidenceForClaim(claim("Aussage.", [1]), unmarked)).toHaveLength(2);
  });

  test("the evidence block is numbered positionally with its source", () => {
    const block = formatEvidenceBlock([CONTRACT_CHUNK, STATUTE_CHUNK]);
    expect(block).toContain("[1] (contract.pdf)");
    expect(block).toContain("[2] (zpo.pdf)");
    expect(block.indexOf("[2]")).toBeGreaterThan(block.indexOf("[1]"));
  });
});

// ---------------------------------------------------------------------------
// Backend: lexical
// ---------------------------------------------------------------------------

describe("createLexicalClaimVerifier", () => {
  const verifier = createLexicalClaimVerifier();

  test("reports the emergency backend honestly", () => {
    expect(verifier.kind).toBe("lexical");
    expect(verifier.model).toBe("lexical-containment");
  });

  test("a claim whose content tokens are present is supported", async () => {
    const result = await verifier.verify(
      claim("Der Schuldner hat die Rechnung niemals bezahlt."),
      [CONTRACT_CHUNK],
    );
    expect(result.verdict).toBe("supported");
    expect(result.score).toBe(1);
    expect(result.errored).toBe(false);
    expect(result.evidence_span?.source).toBe("contract.pdf");
    expect(result.evidence_span?.chunk_id).toBe("chunk-9-3");
    expect(result.evidence_span?.char_end).toBe(176);
  });

  test("a claim the evidence is silent about is unverifiable, never contradicted", async () => {
    const result = await verifier.verify(
      claim("Die Forderung ist seit 2020 vollständig verjährt und erloschen."),
      [CONTRACT_CHUNK],
    );
    expect(result.verdict).toBe("unverifiable");
    expect(result.errored).toBe(false);
    expect(result.reason).toContain("below threshold");
  });

  test("a contradicting passage still cannot be detected lexically", async () => {
    // The tokens of the claim are present in the refuting passage, so lexical
    // containment reports support. This is the limitation ADR-0046 records.
    const refuting = evidence(
      "court.pdf",
      "Der Schuldner hat die offene Rechnung vollständig bezahlt.",
    );
    const result = await verifier.verify(
      claim("Der Schuldner hat die offene Rechnung niemals bezahlt."),
      [refuting],
    );
    expect(result.verdict).toBe("supported");
  });

  test("empty evidence is unverifiable and not an error", async () => {
    const result = await verifier.verify(claim("Eine Aussage mit Inhalt."), []);
    expect(result.verdict).toBe("unverifiable");
    expect(result.errored).toBe(false);
    expect(result.reason).toContain("no evidence");
  });

  test("a claim without content tokens is not assessable", async () => {
    const result = await verifier.verify(claim("Ja, gern."), [CONTRACT_CHUNK]);
    expect(result.verdict).toBe("unverifiable");
    expect(result.reason).toContain("no content tokens");
  });

  test("evidence without content tokens is reported as no sources", async () => {
    const result = await verifier.verify(
      claim("Eine substantive Aussage hier."),
      [evidence("blank.pdf", "   ")],
    );
    expect(result.verdict).toBe("unverifiable");
    expect(result.reason).toContain("no content tokens");
  });

  test("the support threshold is configurable", async () => {
    const strict = createLexicalClaimVerifier({ sentenceSupportThreshold: 0.99 });
    const result = await strict.verify(
      claim("Der Schuldner hat die Rechnung niemals bezahlt und widerrief."),
      [CONTRACT_CHUNK],
    );
    expect(result.verdict).toBe("unverifiable");
  });
});

// ---------------------------------------------------------------------------
// Backend: nli-http
// ---------------------------------------------------------------------------

function fetchReturning(
  body: unknown,
  options: { status?: number; throws?: boolean } = {},
): { fn: typeof fetch; calls: RequestInit[] } {
  const calls: RequestInit[] = [];
  const fn = (async (_url: unknown, init?: RequestInit) => {
    calls.push(init ?? {});
    if (options.throws === true) throw new Error("ECONNREFUSED");
    return new Response(JSON.stringify(body), {
      status: options.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe("parseNliPairScores", () => {
  test("a flat probability is the entailment score", () => {
    const [first] = parseNliPairScores([0.91], 1, 0.5);
    expect(first.verdict).toBe("supported");
    expect(first.score).toBe(0.91);
  });

  test("a low probability is unverifiable, never contradicted", () => {
    const [first] = parseNliPairScores([0.02], 1, 0.5);
    expect(first.verdict).toBe("unverifiable");
    expect(first.reason).toContain("below");
  });

  test("{ score } entries are accepted", () => {
    const [first] = parseNliPairScores([{ score: 0.7 }], 1, 0.5);
    expect(first.verdict).toBe("supported");
  });

  test("a label distribution is read by label name, not by order", () => {
    const body = [[
      { label: "neutral", score: 0.1 },
      { label: "contradiction", score: 0.85 },
      { label: "entailment", score: 0.05 },
    ]];
    const [first] = parseNliPairScores(body, 1, 0.5);
    expect(first.verdict).toBe("contradicted");
    expect(first.score).toBe(0.85);
  });

  test("label names are normalised rather than taken by position", () => {
    const body = [[{ label: "Not Entailment", score: 0.7 }, { label: "Entailment", score: 0.2 }]];
    const [first] = parseNliPairScores(body, 1, 0.5);
    expect(first.verdict).toBe("unverifiable");
    expect(first.score).toBe(0.7);
  });

  test("not_entailment is a refusal and never support", () => {
    // `not_entailment` contains the substring `entail`; reading it as support
    // would turn a refusal into a green light.
    const [first] = parseNliPairScores(
      [[{ label: "not_entailment", score: 0.98 }]],
      1,
      0.5,
    );
    expect(first.verdict).toBe("unverifiable");
  });

  test("a bare negative label is a contradiction rather than a refusal", () => {
    const [first] = parseNliPairScores(
      [[{ label: "no", score: 0.9 }]],
      1,
      0.5,
    );
    expect(first.verdict).toBe("contradicted");
  });

  test("an entailment argmax below the threshold is unverifiable", () => {
    const body = [[
      { label: "entailment", score: 0.4 },
      { label: "neutral", score: 0.3 },
    ]];
    const [first] = parseNliPairScores(body, 1, 0.5);
    expect(first.verdict).toBe("unverifiable");
  });

  test("a wrong number of entries is unusable", () => {
    expect(() => parseNliPairScores([0.5, 0.6], 1, 0.5)).toThrow(
      "expected an array of 1 score(s)",
    );
  });

  test("an entry that is neither score nor distribution is unusable", () => {
    expect(() => parseNliPairScores(["ja"], 1, 0.5)).toThrow(
      "neither a score nor a label distribution",
    );
  });

  test("a distribution with no known category is unusable", () => {
    expect(() =>
      parseNliPairScores([[{ label: "maybe", score: 1 }]], 1, 0.5),
    ).toThrow("no entailment/contradiction/neutral category");
  });
});

describe("createNliHttpClaimVerifier", () => {
  const base = {
    url: "http://classifier.local:8080/predict",
    model: "nli-de-v1",
  };

  test("one request carries every passage of the claim as a pair", async () => {
    const { fn, calls } = fetchReturning([
      [
        { label: "entailment", score: 0.9 },
        { label: "neutral", score: 0.1 },
      ],
      [
        { label: "entailment", score: 0.2 },
        { label: "neutral", score: 0.8 },
      ],
    ]);
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    const result = await verifier.verify(
      claim("Der Schuldner hat die Rechnung niemals bezahlt."),
      [CONTRACT_CHUNK, STATUTE_CHUNK],
    );
    expect(result.verdict).toBe("supported");
    expect(result.evidence_span?.evidence_index).toBe(0);
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(String(calls[0].body)) as {
      model: string;
      inputs: string[][];
    };
    expect(payload.model).toBe("nli-de-v1");
    expect(payload.inputs).toHaveLength(2);
    expect(payload.inputs[0][1]).toBe(
      "Der Schuldner hat die Rechnung niemals bezahlt.",
    );
  });

  test("a single passage sends one pair rather than a nested array", async () => {
    const { fn, calls } = fetchReturning([0.95]);
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    await verifier.verify(claim("Eine Aussage."), [CONTRACT_CHUNK]);
    const payload = JSON.parse(String(calls[0].body)) as { inputs: unknown[] };
    expect(payload.inputs).toHaveLength(2);
    expect(typeof payload.inputs[0]).toBe("string");
    expect(payload.inputs[1]).toBe("Eine Aussage.");
  });

  test("a contradicting passage wins over a neutral one", async () => {
    const { fn } = fetchReturning([
      [
        { label: "entailment", score: 0.1 },
        { label: "contradiction", score: 0.2 },
      ],
      [
        { label: "entailment", score: 0.05 },
        { label: "contradiction", score: 0.88 },
      ],
    ]);
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    const result = await verifier.verify(claim("Die Frist ist abgelaufen."), [
      CONTRACT_CHUNK,
      STATUTE_CHUNK,
    ]);
    expect(result.verdict).toBe("contradicted");
    expect(result.evidence_span?.evidence_index).toBe(1);
  });

  test("a supporting passage wins over a contradicting one", async () => {
    const { fn } = fetchReturning([
      [
        { label: "contradiction", score: 0.1 },
        { label: "entailment", score: 0.7 },
      ],
      [
        { label: "contradiction", score: 0.9 },
        { label: "entailment", score: 0.05 },
      ],
    ]);
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    const result = await verifier.verify(claim("Die Frist ist abgelaufen."), [
      CONTRACT_CHUNK,
      STATUTE_CHUNK,
    ]);
    expect(result.verdict).toBe("supported");
    expect(result.evidence_span?.evidence_index).toBe(0);
  });

  test("a transport failure is unverifiable with errored, never a throw", async () => {
    const { fn } = fetchReturning(null, { throws: true });
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    const result = await verifier.verify(claim("Eine Aussage."), [
      CONTRACT_CHUNK,
    ]);
    expect(result.verdict).toBe("unverifiable");
    expect(result.errored).toBe(true);
    expect(result.reason).toContain("ECONNREFUSED");
  });

  test("a non-2xx response is an error, not a verdict", async () => {
    const { fn } = fetchReturning({ error: "overloaded" }, { status: 503 });
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    const result = await verifier.verify(claim("Eine Aussage."), [
      CONTRACT_CHUNK,
    ]);
    expect(result.verdict).toBe("unverifiable");
    expect(result.errored).toBe(true);
    expect(result.reason).toContain("HTTP 503");
  });

  test("an invalid JSON body is an error", async () => {
    const fn = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    const result = await verifier.verify(claim("Eine Aussage."), [
      CONTRACT_CHUNK,
    ]);
    expect(result.errored).toBe(true);
    expect(result.reason).toContain("invalid JSON");
  });

  test("an unusable payload shape is an error", async () => {
    const { fn } = fetchReturning({ unexpected: true });
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    const result = await verifier.verify(claim("Eine Aussage."), [
      CONTRACT_CHUNK,
    ]);
    expect(result.errored).toBe(true);
    expect(result.reason).toContain("unusable NLI response");
  });

  test("no evidence means no request at all", async () => {
    const { fn, calls } = fetchReturning([0.9]);
    const verifier = createNliHttpClaimVerifier({ ...base, fetchFn: fn });
    const result = await verifier.verify(claim("Eine Aussage."), []);
    expect(result.verdict).toBe("unverifiable");
    expect(result.errored).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("a bearer token is sent when configured", async () => {
    const { fn, calls } = fetchReturning([0.9]);
    const verifier = createNliHttpClaimVerifier({
      ...base,
      token: "secret-token",
      fetchFn: fn,
    });
    await verifier.verify(claim("Eine Aussage."), [CONTRACT_CHUNK]);
    const headers = calls[0].headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer secret-token");
  });
});

// ---------------------------------------------------------------------------
// Backend: llm
// ---------------------------------------------------------------------------

function fakeModel(
  obj: unknown,
  options: { throws?: boolean } = {},
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "fake",
    modelId: "fake-claim-judge",
    doGenerate: async () => {
      if (options.throws === true) throw new Error("provider unavailable");
      return {
        content: [{ type: "text" as const, text: JSON.stringify(obj) }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: { total: 1 },
          outputTokens: { total: 1 },
        },
        warnings: [],
      };
    },
  } as unknown as LanguageModel;
}

const llmBase = { modelId: "fake-claim-judge" };

describe("createLlmClaimVerifier", () => {
  test("a supported verdict carries the passage the judge named", async () => {
    const verifier = createLlmClaimVerifier({
      ...llmBase,
      model: fakeModel({
        verdict: "supported",
        score: 0.9,
        evidence: 2,
        reason: "Die Passage nennt die Frist.",
      }),
    });
    const result = await verifier.verify(claim("Die Frist beträgt zwei Wochen."), [
      CONTRACT_CHUNK,
      STATUTE_CHUNK,
    ]);
    expect(result.verdict).toBe("supported");
    expect(result.score).toBe(0.9);
    expect(result.evidence_span?.evidence_index).toBe(1);
    expect(result.evidence_span?.source).toBe("zpo.pdf");
    expect(result.reason).toBe("Die Passage nennt die Frist.");
  });

  test("a contradicted verdict is preserved", async () => {
    const verifier = createLlmClaimVerifier({
      ...llmBase,
      model: fakeModel({
        verdict: "contradicted",
        score: 0.8,
        evidence: 1,
        reason: "Die Rechnung ist beglichen.",
      }),
    });
    const result = await verifier.verify(
      claim("Die Rechnung ist offen."),
      [CONTRACT_CHUNK],
    );
    expect(result.verdict).toBe("contradicted");
  });

  test("an out-of-range evidence index simply names no passage", async () => {
    const verifier = createLlmClaimVerifier({
      ...llmBase,
      model: fakeModel({
        verdict: "supported",
        score: 0.7,
        evidence: 9,
        reason: "",
      }),
    });
    const result = await verifier.verify(claim("Eine Aussage."), [
      CONTRACT_CHUNK,
    ]);
    expect(result.verdict).toBe("supported");
    expect(result.evidence_span).toBeUndefined();
  });

  test("a null evidence index names no passage", async () => {
    const verifier = createLlmClaimVerifier({
      ...llmBase,
      model: fakeModel({
        verdict: "unverifiable",
        score: 0.2,
        evidence: null,
        reason: "keine Passage",
      }),
    });
    const result = await verifier.verify(claim("Eine Aussage."), [
      CONTRACT_CHUNK,
    ]);
    expect(result.evidence_span).toBeUndefined();
  });

  test("a judge outage becomes unverifiable with errored, not an exception", async () => {
    const verifier = createLlmClaimVerifier({
      ...llmBase,
      model: fakeModel(null, { throws: true }),
    });
    const result = await verifier.verify(claim("Eine Aussage."), [
      CONTRACT_CHUNK,
    ]);
    expect(result.verdict).toBe("unverifiable");
    expect(result.errored).toBe(true);
    expect(result.reason).toContain("provider unavailable");
  });

  test("malformed model output is an error rather than a guess", async () => {
    const verifier = createLlmClaimVerifier({
      ...llmBase,
      model: fakeModel({ verdict: "probably", score: 5 }),
    });
    const result = await verifier.verify(claim("Eine Aussage."), [
      CONTRACT_CHUNK,
    ]);
    expect(result.errored).toBe(true);
    expect(result.reason).toContain("claim judge failed");
  });

  test("no evidence means no model call", async () => {
    const verifier = createLlmClaimVerifier({
      ...llmBase,
      model: fakeModel(null, { throws: true }),
    });
    const result = await verifier.verify(claim("Eine Aussage."), []);
    expect(result.verdict).toBe("unverifiable");
    expect(result.errored).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

describe("createClaimVerifier", () => {
  test("a configured local classifier is preferred over the judge", () => {
    const verifier = createClaimVerifier({
      nliUrl: "http://classifier.local:8080/predict",
      nliModel: "nli-de-v1",
      llmModel: fakeModel({}),
      llmModelId: "judge",
    });
    expect(verifier.kind).toBe("nli-http");
    expect(verifier.model).toBe("nli-de-v1");
  });

  test("without a classifier the judge is the fallback", () => {
    const verifier = createClaimVerifier({
      llmModel: fakeModel({}),
      llmModelId: "judge-v2",
    });
    expect(verifier.kind).toBe("llm");
    expect(verifier.model).toBe("judge-v2");
  });

  test("with neither configured the emergency backend is used", () => {
    expect(createClaimVerifier({}).kind).toBe("lexical");
  });

  test("an incomplete NLI configuration does not select the NLI backend", () => {
    expect(
      createClaimVerifier({ nliUrl: "http://x.local/predict" }).kind,
    ).toBe("lexical");
    expect(createClaimVerifier({ nliModel: "nli-de-v1" }).kind).toBe("lexical");
  });

  test("a preferred backend that is not configured warns and falls back", () => {
    const warnings: Record<string, unknown>[] = [];
    const logger = {
      warn: (message: string, fields?: Record<string, unknown>) =>
        warnings.push({ message, ...fields }),
      info: () => {},
      error: () => {},
      debug: () => {},
    } as unknown as import("../../../observability/logger.js").Logger;
    const verifier = createClaimVerifier(
      { preferred: "nli-http", llmModel: fakeModel({}), llmModelId: "judge" },
      logger,
    );
    expect(verifier.kind).toBe("llm");
    expect(warnings[0].message).toContain("GROUNDING_NLI_URL");
  });

  test("a preferred lexical backend is honoured even when others exist", () => {
    const verifier = createClaimVerifier({
      preferred: "lexical",
      nliUrl: "http://x.local/predict",
      nliModel: "nli-de-v1",
    });
    expect(verifier.kind).toBe("lexical");
  });
});

// ---------------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------------

/** A verifier whose verdict per claim text is fixed by the caller. */
function scriptedVerifier(
  verdicts: Record<string, { verdict: "supported" | "contradicted" | "unverifiable"; errored?: boolean; score?: number }>,
  kind: "lexical" | "nli-http" | "llm" = "llm",
): ClaimVerifier & { seen: { claimId: string; evidence: number }[] } {
  const seen: { claimId: string; evidence: number }[] = [];
  return {
    kind,
    model: "scripted",
    seen,
    async verify(claimArg, evidenceArg) {
      seen.push({ claimId: claimArg.id, evidence: evidenceArg.length });
      const entry = verdicts[claimArg.text] ?? { verdict: "unverifiable" as const };
      return {
        verdict: entry.verdict,
        score: entry.score ?? 0.5,
        errored: entry.errored === true,
      };
    },
  };
}

const ANSWER =
  "Der Vertrag wurde im März 2024 unterzeichnet [1]. Der Schuldner hat die offene Rechnung niemals bezahlt [2]. Die Forderung aus dem Vertrag ist seit 2020 verjährt [3].";

function threeClaims(): Claim[] {
  return decomposeClaims(ANSWER).claims;
}

describe("verifyClaims", () => {
  test("all supported claims give a ratio of one", async () => {
    const claims = threeClaims();
    const set = await verifyClaims(
      claims,
      [CONTRACT_CHUNK, STATUTE_CHUNK],
      scriptedVerifier({
        "Der Vertrag wurde im März 2024 unterzeichnet [1].": {
          verdict: "supported",
          score: 1,
        },
        "Der Schuldner hat die offene Rechnung niemals bezahlt [2].": {
          verdict: "supported",
          score: 1,
        },
        "Die Forderung aus dem Vertrag ist seit 2020 verjährt [3].": { verdict: "supported", score: 1 },
      }),
    );
    expect(set.claims_total).toBe(3);
    expect(set.supported).toBe(3);
    expect(set.supported_ratio).toBe(1);
    expect(set.no_evidence).toBe(false);
    expect(set.verifier).toEqual({ kind: "llm", model: "scripted" });
    expect(set.results.map((r) => r.claim_id)).toEqual(["c1", "c2", "c3"]);
  });

  test("a contradicted claim is counted apart from an unverifiable one", async () => {
    const set = await verifyClaims(
      threeClaims(),
      [CONTRACT_CHUNK],
      scriptedVerifier({
        "Der Vertrag wurde im März 2024 unterzeichnet [1].": {
          verdict: "supported",
        },
        "Der Schuldner hat die offene Rechnung niemals bezahlt [2].": {
          verdict: "contradicted",
          score: 0.9,
        },
      }),
    );
    expect(set.supported).toBe(1);
    expect(set.contradicted).toBe(1);
    expect(set.unverifiable).toBe(1);
    expect(set.errored).toBe(0);
    expect(set.supported_ratio).toBe(0.333);
  });

  test("failMode open removes errored claims from the denominator", async () => {
    const set = await verifyClaims(
      threeClaims(),
      [CONTRACT_CHUNK],
      scriptedVerifier({
        "Der Vertrag wurde im März 2024 unterzeichnet [1].": {
          verdict: "supported",
        },
        "Der Schuldner hat die offene Rechnung niemals bezahlt [2].": {
          verdict: "unverifiable",
          errored: true,
        },
        "Die Forderung aus dem Vertrag ist seit 2020 verjährt [3].": {
          verdict: "unverifiable",
          errored: true,
        },
      }),
      { failMode: "open" },
    );
    // Two claims errored out of three: the ratio is over the one that was assessed.
    expect(set.errored).toBe(2);
    expect(set.supported_ratio).toBe(1);
    expect(set.fail_mode).toBe("open");
  });

  test("failMode closed counts errored claims against the ratio", async () => {
    const set = await verifyClaims(
      threeClaims(),
      [CONTRACT_CHUNK],
      scriptedVerifier({
        "Der Vertrag wurde im März 2024 unterzeichnet [1].": {
          verdict: "supported",
        },
        "Der Schuldner hat die offene Rechnung niemals bezahlt [2].": {
          verdict: "unverifiable",
          errored: true,
        },
        "Die Forderung aus dem Vertrag ist seit 2020 verjährt [3].": {
          verdict: "unverifiable",
          errored: true,
        },
      }),
      { failMode: "closed" },
    );
    expect(set.errored).toBe(2);
    expect(set.supported_ratio).toBe(0.333);
  });

  test("missing evidence is reported as not assessable rather than unsupported", async () => {
    const set = await verifyClaims(threeClaims(), [], createLexicalClaimVerifier());
    expect(set.no_evidence).toBe(true);
    expect(set.supported_ratio).toBe(1);
    expect(set.results.every((r) => r.verdict === "unverifiable")).toBe(true);
  });

  test("no claims at all is not assessable either", async () => {
    const set = await verifyClaims([], [CONTRACT_CHUNK], createLexicalClaimVerifier());
    expect(set.no_evidence).toBe(true);
    expect(set.supported_ratio).toBe(1);
    expect(set.results).toHaveLength(0);
  });

  test("every claim travels with the passages its markers name", async () => {
    const verifier = scriptedVerifier({});
    await verifyClaims(
      threeClaims(),
      [
        evidence("a.pdf", "Der Vertrag wurde im März 2024 unterzeichnet.", { marker: 1 }),
        CONTRACT_CHUNK,
        STATUTE_CHUNK,
      ],
      verifier,
    );
    expect(verifier.seen).toEqual([
      { claimId: "c1", evidence: 1 },
      { claimId: "c2", evidence: 1 },
      { claimId: "c3", evidence: 1 },
    ]);
  });

  test("the evidence carried per claim is capped", async () => {
    const many = Array.from({ length: 12 }, (_unused, index) =>
      evidence(`src${index}.pdf`, `Inhalt ${index} mit einigen Tokens`),
    );
    const verifier = scriptedVerifier({});
    await verifyClaims(threeClaims(), many, verifier, {
      maxEvidencePerClaim: 3,
    });
    expect(verifier.seen.every((entry) => entry.evidence === 3)).toBe(true);
  });

  test("the ratio is rounded to three decimals", async () => {
    const claims = threeClaims();
    const verdicts: Record<string, { verdict: "supported" | "contradicted" | "unverifiable" }> =
      {
        "Der Vertrag wurde im März 2024 unterzeichnet [1].": {
          verdict: "supported",
        },
      };
    const set = await verifyClaims(
      claims,
      [CONTRACT_CHUNK],
      scriptedVerifier(verdicts),
    );
    expect(set.supported_ratio).toBe(0.333);
  });

  test("a ClaimVerificationSet carries the verifier identity for the receipt", async () => {
    const set: ClaimVerificationSet = await verifyClaims(
      threeClaims(),
      [CONTRACT_CHUNK],
      createNliHttpClaimVerifier({
        url: "http://classifier.local:8080/predict",
        model: "nli-de-v1",
        fetchFn: fetchReturning([0.9]).fn,
      }),
    );
    expect(set.verifier.kind).toBe("nli-http");
    expect(set.verifier.model).toBe("nli-de-v1");
    expect(set.results[0].claim_id).toBe("c1");
  });
});
