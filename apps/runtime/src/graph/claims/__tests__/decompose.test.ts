// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for claim decomposition (T3.2, ADR-0046).
 *
 * Every fixture asserts the span invariant: a claim must be the verbatim slice
 * `answer.slice(...char_span)`, because that is what makes a grounding verdict
 * checkable against the answer the user actually received.
 */

import { describe, test, expect } from "bun:test";
import {
  decomposeClaims,
  decomposeClaimsWithLlm,
  type Claim,
} from "../decompose.js";

/** The invariant every claim must satisfy, checked for all claims at once. */
function expectVerbatimSlices(
  answer: string,
  claims: readonly Claim[],
  min = 1,
): void {
  expect(claims.length).toBeGreaterThanOrEqual(min);
  for (const claim of claims) {
    const [start, end] = claim.char_span;
    expect(Number.isInteger(start)).toBe(true);
    expect(Number.isInteger(end)).toBe(true);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeLessThanOrEqual(answer.length);
    expect(answer.slice(start, end)).toBe(claim.text);
  }
}

describe("decomposeClaims — deterministic", () => {
  test("splits English sentences and numbers ids c1..cN in document order", () => {
    const answer =
      "The contract was signed in March 2024. The debtor never paid the outstanding invoice.";
    const { claims, decomposer } = decomposeClaims(answer);
    expect(decomposer).toBe("deterministic");
    expect(claims.map((c) => c.id)).toEqual(["c1", "c2"]);
    expect(claims.map((c) => c.text)).toEqual([
      "The contract was signed in March 2024.",
      "The debtor never paid the outstanding invoice.",
    ]);
    expect(claims[0].char_span).toEqual([0, 38]);
    expectVerbatimSlices(answer, claims);
  });

  test("splits German sentences with umlauts and legal terms", () => {
    const answer =
      "Der Mahnbescheid wurde am ersten Januar zugestellt. Der Schuldner hat innerhalb der Frist keinen Widerspruch erhoben.";
    const { claims } = decomposeClaims(answer);
    expect(claims.map((c) => c.text)).toEqual([
      "Der Mahnbescheid wurde am ersten Januar zugestellt.",
      "Der Schuldner hat innerhalb der Frist keinen Widerspruch erhoben.",
    ]);
    expectVerbatimSlices(answer, claims);
  });

  test("keeps spans exact across paragraphs separated by blank lines", () => {
    const answer =
      "Erster Absatz mit einer Aussage.\n\nZweiter Absatz mit anderer Aussage!\n\nDer dritte Teil folgt sogleich?";
    const { claims } = decomposeClaims(answer);
    expect(claims.map((c) => c.text)).toEqual([
      "Erster Absatz mit einer Aussage.",
      "Zweiter Absatz mit anderer Aussage!",
      "Der dritte Teil folgt sogleich?",
    ]);
    expectVerbatimSlices(answer, claims);
  });

  test("collects the [n] markers of each claim, deduplicated and ascending", () => {
    const answer =
      "Die Forderung beträgt 500 Euro [3]. Die Forderung wurde zweimal schriftlich angemahnt [1][2][1].";
    const { claims } = decomposeClaims(answer);
    expect(claims.map((c) => c.citation_markers)).toEqual([[3], [1, 2]]);
    expectVerbatimSlices(answer, claims);
  });

  test("a claim without any marker carries an empty marker list", () => {
    const answer = "Eine Aussage ganz ohne Beleg in dieser langen Antwort.";
    const { claims } = decomposeClaims(answer);
    expect(claims).toHaveLength(1);
    expect(claims[0].citation_markers).toEqual([]);
  });

  test("list items become one claim each, with their own markers", () => {
    const answer = [
      "Es gelten die folgenden vier Punkte:",
      "",
      "- Die Frist beträgt zwei Wochen [1].",
      "- Der Betrag ist verzinst ab Rechtshängigkeit [2].",
      "  und zwar mit fünf Prozent pro Jahr [2].",
      "- Ein Widerspruch ist nach § 338 ZPO zulässig [3].",
    ].join("\n");
    const { claims } = decomposeClaims(answer);
    expect(claims.map((c) => c.text)).toEqual([
      "Es gelten die folgenden vier Punkte:",
      "Die Frist beträgt zwei Wochen [1].",
      "Der Betrag ist verzinst ab Rechtshängigkeit [2].",
      "und zwar mit fünf Prozent pro Jahr [2].",
      "Ein Widerspruch ist nach § 338 ZPO zulässig [3].",
    ]);
    expect(claims.map((c) => c.citation_markers)).toEqual([
      [],
      [1],
      [2],
      [2],
      [3],
    ]);
    expectVerbatimSlices(answer, claims);
  });

  test("ordered lists split per item and drop the enumerator", () => {
    const answer =
      "1. Erste prüfbare Aussage hier [1].\n2. Zweite prüfbare Aussage dort [2].";
    const { claims } = decomposeClaims(answer);
    expect(claims.map((c) => c.text)).toEqual([
      "Erste prüfbare Aussage hier [1].",
      "Zweite prüfbare Aussage dort [2].",
    ]);
    expectVerbatimSlices(answer, claims);
  });

  test("splits a semicolon enumeration into one claim per assertion", () => {
    const answer =
      "Der Antrag ist nach § 253 ZPO zulässig; die Berufungsfrist läuft am dreißigsten November ab; die gesamten Kosten trägt der unterlegene Antragsgegner.";
    const { claims } = decomposeClaims(answer);
    expect(claims.map((c) => c.text)).toEqual([
      "Der Antrag ist nach § 253 ZPO zulässig",
      "die Berufungsfrist läuft am dreißigsten November ab",
      "die gesamten Kosten trägt der unterlegene Antragsgegner.",
    ]);
    expectVerbatimSlices(answer, claims);
  });

  test("does not split when a piece would lose its assertion", () => {
    // "Hinweis:" alone carries no assertion, so the sentence stays whole
    // rather than dropping the label or fragmenting the statement.
    const answer =
      "Hinweis: die gesetzliche Frist von zwei Wochen ist in dieser Sache bereits abgelaufen.";
    const { claims } = decomposeClaims(answer);
    expect(claims).toHaveLength(1);
    expect(claims[0].text).toBe(answer);
  });

  test("does not split a comma chain into fragments", () => {
    const answer =
      "Die Klage ist zulässig, begründet und hinsichtlich der Kosten durchdrungen.";
    const { claims } = decomposeClaims(answer);
    expect(claims).toHaveLength(1);
    expect(claims[0].text).toBe(answer);
  });

  test("drops headings, fenced code and the sources section", () => {
    const answer = [
      "# Zusammenfassung",
      "",
      "Die Klage hat nach alledem Erfolg [1].",
      "",
      "```",
      "const x = 1; // keine Aussage [9]",
      "```",
      "",
      "## Quellen",
      "",
      "- [1] Akte A-1; Ref: doc-1",
      "- [2] Anlage B; Ref: doc-2",
    ].join("\n");
    const { claims } = decomposeClaims(answer);
    expect(claims.map((c) => c.text)).toEqual([
      "Die Klage hat nach alledem Erfolg [1].",
    ]);
    expectVerbatimSlices(answer, claims);
  });

  test("a custom sources heading is honoured", () => {
    const answer =
      "Eine Aussage mit ganz prüfbarem Inhalt [1].\n\n## References\n\n- Doc one beschreibt den zugrunde liegenden Vertrag";
    expect(decomposeClaims(answer).claims).toHaveLength(2);
    const custom = decomposeClaims(answer, { sourcesHeading: "## References" });
    expect(custom.claims.map((c) => c.text)).toEqual([
      "Eine Aussage mit ganz prüfbarem Inhalt [1].",
    ]);
    expectVerbatimSlices(answer, custom.claims);
  });

  test("drops trivial segments below minContentTokens", () => {
    const answer =
      "Klar doch.\n\nEine substantive Aussage mit mehreren Wörtern [1].";
    const { claims } = decomposeClaims(answer);
    expect(claims.map((c) => c.text)).toEqual([
      "Eine substantive Aussage mit mehreren Wörtern [1].",
    ]);
    expectVerbatimSlices(answer, claims);
  });

  test("minContentTokens is configurable", () => {
    const answer = "Short claim here. Another short claim here.";
    expect(decomposeClaims(answer).claims).toHaveLength(1);
    const relaxed = decomposeClaims(answer, { minContentTokens: 2 });
    expect(relaxed.claims).toHaveLength(2);
    expectVerbatimSlices(answer, relaxed.claims);
  });

  test("an empty or contentless answer yields no claims", () => {
    expect(decomposeClaims("").claims).toEqual([]);
    expect(decomposeClaims("   \n\n  ").claims).toEqual([]);
    expect(decomposeClaims("## Nur eine Überschrift").claims).toEqual([]);
  });

  test("markers inside fenced code are never attributed to a claim", () => {
    const answer = [
      "Eine Aussage mit einem echten Beleg [1].",
      "",
      "```",
      "[7] code only",
      "```",
    ].join("\n");
    const { claims } = decomposeClaims(answer);
    expect(claims).toHaveLength(1);
    expect(claims[0].citation_markers).toEqual([1]);
  });

  test("inline code and bracketed units survive in the claim text", () => {
    const answer =
      "Die Frist beträgt `2` Wochen [1] und 3 [Tage] bleiben zusätzlich.";
    const { claims } = decomposeClaims(answer);
    expect(claims).toHaveLength(1);
    expect(claims[0].text).toBe(answer);
    expect(claims[0].citation_markers).toEqual([1]);
  });
});

describe("decomposeClaimsWithLlm", () => {
  /** Minimal LanguageModel returning one JSON object, as the judge tests do. */
  function fakeDecomposerModel(
    obj: unknown,
    options: { throws?: Error } = {},
  ): import("ai").LanguageModel {
    return {
      specificationVersion: "v3",
      provider: "fake",
      modelId: "fake-decomposer",
      doGenerate: async () => {
        if (options.throws !== undefined) throw options.throws;
        return {
          content: [{ type: "text" as const, text: JSON.stringify(obj) }],
          finishReason: { unified: "stop" as const, raw: "stop" },
          usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          warnings: [],
        };
      },
      doStream: async () => {
        throw new Error("not used");
      },
    } as unknown as import("ai").LanguageModel;
  }

  // One run-on sentence asserting two things plus a second sentence: the
  // deterministic pass keeps the comma chain together, the LLM may split it.
  const answer =
    "Der Vertrag wurde im März 2024 unterzeichnet [1], der Schuldner hat die " +
    "offene Rechnung niemals bezahlt [2]. Die Forderung ist seit 2020 verjährt [3].";

  test("the deterministic pass keeps a comma chain as one claim", () => {
    const { claims } = decomposeClaims(answer);
    expect(claims).toHaveLength(2);
    expect(claims[0].citation_markers).toEqual([1, 2]);
  });

  test("accepts a verbatim split and re-derives ids, spans and markers", async () => {
    const model = fakeDecomposerModel({
      claims: [
        "Der Vertrag wurde im März 2024 unterzeichnet [1]",
        "der Schuldner hat die offene Rechnung niemals bezahlt [2].",
        "Die Forderung ist seit 2020 verjährt [3].",
      ],
    });
    const result = await decomposeClaimsWithLlm(answer, model);
    expect(result.decomposer).toBe("llm");
    expect(result.fallback_reason).toBeUndefined();
    expect(result.claims.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
    expect(result.claims.map((c) => c.citation_markers)).toEqual([
      [1],
      [2],
      [3],
    ]);
    expectVerbatimSlices(answer, result.claims);
  });

  test("resolves a claim the model copied with collapsed whitespace", async () => {
    const multiline =
      "Erste Aussage enthält einen prüfbaren Inhalt [1].\n\n" +
      "Zweite Aussage enthält weiteren prüfbaren Inhalt [2].";
    const model = fakeDecomposerModel({
      claims: [
        "Erste Aussage enthält einen prüfbaren Inhalt [1].",
        "Zweite  Aussage  enthält  weiteren  prüfbaren  Inhalt [2].",
      ],
    });
    const result = await decomposeClaimsWithLlm(multiline, model);
    expect(result.decomposer).toBe("llm");
    expect(result.claims[1].text).toBe(
      "Zweite Aussage enthält weiteren prüfbaren Inhalt [2].",
    );
    expectVerbatimSlices(multiline, result.claims);
  });

  test("falls back when a claim is rephrased and cannot be located", async () => {
    const model = fakeDecomposerModel({
      claims: [
        "Der Vertrag wurde im Jahr 2024 unterschrieben [1]",
        "der Schuldner hat die offene Rechnung niemals bezahlt [2].",
        "Die Forderung ist seit 2020 verjährt [3].",
      ],
    });
    const result = await decomposeClaimsWithLlm(answer, model);
    expect(result.decomposer).toBe("deterministic");
    expect(result.fallback_reason).toContain("not found verbatim");
    expectVerbatimSlices(answer, result.claims);
  });

  test("falls back when claims overlap", async () => {
    const model = fakeDecomposerModel({
      claims: [
        "Der Vertrag wurde im März 2024 unterzeichnet [1], der Schuldner hat die offene Rechnung niemals bezahlt [2].",
        "der Schuldner hat die offene Rechnung niemals bezahlt [2].",
        "Die Forderung ist seit 2020 verjährt [3].",
      ],
    });
    const result = await decomposeClaimsWithLlm(answer, model);
    expect(result.decomposer).toBe("deterministic");
    expect(result.fallback_reason).toContain("overlapping");
  });

  test("falls back when claims are out of order", async () => {
    const model = fakeDecomposerModel({
      claims: [
        "Die Forderung ist seit 2020 verjährt [3].",
        "Der Vertrag wurde im März 2024 unterzeichnet [1]",
        "der Schuldner hat die offene Rechnung niemals bezahlt [2].",
      ],
    });
    const result = await decomposeClaimsWithLlm(answer, model);
    expect(result.decomposer).toBe("deterministic");
    expect(result.fallback_reason).toContain("out of order");
  });

  test("falls back when the model drops a citation marker", async () => {
    const model = fakeDecomposerModel({
      claims: [
        "Der Vertrag wurde im März 2024 unterzeichnet",
        "der Schuldner hat die offene Rechnung niemals bezahlt [2].",
        "Die Forderung ist seit 2020 verjährt [3].",
      ],
    });
    const result = await decomposeClaimsWithLlm(answer, model);
    expect(result.decomposer).toBe("deterministic");
    expect(result.fallback_reason).toContain("citation markers");
  });

  test("a model that adds a marker changes the text and is rejected as non-verbatim", async () => {
    // An invented marker necessarily alters the copied text, so the verbatim
    // rule catches it before the marker-set check ever runs.
    const model = fakeDecomposerModel({
      claims: [
        "Der Vertrag wurde im März 2024 unterzeichnet [1][9]",
        "der Schuldner hat die offene Rechnung niemals bezahlt [2].",
        "Die Forderung ist seit 2020 verjährt [3].",
      ],
    });
    const result = await decomposeClaimsWithLlm(answer, model);
    expect(result.decomposer).toBe("deterministic");
    expect(result.fallback_reason).toContain("not found verbatim");
  });

  test("falls back when the decomposer call fails", async () => {
    const model = fakeDecomposerModel(null, {
      throws: new Error("provider unavailable"),
    });
    const result = await decomposeClaimsWithLlm(answer, model);
    expect(result.decomposer).toBe("deterministic");
    expect(result.fallback_reason).toContain("provider unavailable");
    expectVerbatimSlices(answer, result.claims);
  });

  test("falls back when a returned claim carries no assertion", async () => {
    const trivial =
      "Klar doch.\n\nDer Vertrag wurde im März 2024 unterzeichnet [1]. " +
      "Der Schuldner hat die Rechnung niemals bezahlt [2].";
    const model = fakeDecomposerModel({
      claims: [
        "Klar doch.",
        "Der Vertrag wurde im März 2024 unterzeichnet [1]. Der Schuldner hat die Rechnung niemals bezahlt [2].",
      ],
    });
    const result = await decomposeClaimsWithLlm(trivial, model);
    expect(result.decomposer).toBe("deterministic");
    expect(result.fallback_reason).toContain("carries no assertion");
  });
});
