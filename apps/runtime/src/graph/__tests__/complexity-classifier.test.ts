// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the rule-based request complexity classifier
 * (`src/graph/complexity-classifier.ts`, T14.3). Everything is deterministic:
 * the same text always yields the same level, score and signals.
 */

import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import {
  COMPLEXITY_MAX_SCAN_CHARS,
  DEFAULT_COMPLEXITY_TIERS,
  classifyComplexity,
  complexityTargetTier,
  lastUserMessageFeatures,
} from "../complexity-classifier.js";

const level = (text: string, extra: { hasTools?: boolean; hasImages?: boolean } = {}) =>
  classifyComplexity({ text, ...extra }).level;

describe("level by request", () => {
  const simple: Array<[string, string]> = [
    ["English greeting", "Hi, how are you?"],
    ["German greeting", "Hallo, wie geht's?"],
    ["thanks", "Danke, das hat geholfen."],
    ["lookup", "What time is it in Berlin?"],
    ["German FAQ", "Wie lange ist die Rückgabefrist für Bestellungen?"],
    ["short summary", "Fasse mir bitte diesen Absatz kurz zusammen: Die Sitzung wurde um 10 Uhr eröffnet."],
    // Everyday words that merely resemble rule stems must not fire.
    ["return policy (code-ish words in prose)", "What's your return policy for class A imports?"],
    ["approve is not prove", "Please approve my request for leave."],
    ["planet is not plan", "Tell me about the planet Mars."],
    ["SQL-looking sentence alone", "SELECT name FROM users WHERE id = 3; kannst du das erklären?"],
  ];
  for (const [name, text] of simple) {
    test(`simple: ${name}`, () => {
      expect(level(text)).toBe("simple");
    });
  }

  test("medium: a code snippet with a question", () => {
    const text =
      "Why does this fail?\n```js\nconst x = await fetch(url);\nreturn x.json();\n```";
    expect(level(text)).toBe("medium");
  });

  test("medium: a long document body", () => {
    expect(level("Bitte lies den folgenden Text. " + "Lorem ipsum dolor sit amet. ".repeat(60))).toBe(
      "medium",
    );
  });

  const complex: Array<[string, string]> = [
    ["English analysis", "Analyze the trade-offs between a monolith and microservices for our billing system."],
    ["German analysis", "Analysiere die Vor- und Nachteile von Microservices im Vergleich zu einem Monolithen."],
    ["German planning", "Plane die Migration unserer Datenbank und bewerte die Risiken."],
    ["a single proof request", "Prove that the square root of 2 is irrational."],
    [
      "pasted stack trace",
      "Error:\nTypeError: x is undefined\n    at foo (a.js:3:5)\nWas ist da los? Warum? Wie fixe ich das? Was noch?",
    ],
  ];
  for (const [name, text] of complex) {
    test(`complex: ${name}`, () => {
      expect(level(text)).toBe("complex");
    });
  }

  test("reasoning: two reasoning words (German)", () => {
    expect(
      level("Beweise, dass die Wurzel aus 2 irrational ist, und zwar Schritt für Schritt."),
    ).toBe("reasoning");
  });

  test("reasoning: proof plus step-by-step (English)", () => {
    expect(level("Prove the theorem step by step.")).toBe("reasoning");
  });
});

describe("signals", () => {
  test("tools and images each add a point", () => {
    const base = classifyComplexity({ text: "Hi" });
    expect(classifyComplexity({ text: "Hi", hasTools: true }).score).toBe(base.score + 1);
    expect(classifyComplexity({ text: "Hi", hasImages: true }).score).toBe(base.score + 1);
    expect(classifyComplexity({ text: "Hi", hasTools: true, hasImages: true }).level).toBe(
      "medium",
    );
  });

  test("length points step at 200, 800 and 3000 characters", () => {
    const pts = (n: number) => classifyComplexity({ text: "a".repeat(n) }).score;
    expect([pts(199), pts(200), pts(799), pts(800), pts(2999), pts(3000)]).toEqual([
      0, 1, 1, 2, 2, 3,
    ]);
  });

  test("question marks: 1 → 0, 2–3 → 1, 4+ → 2 points", () => {
    const pts = (n: number) =>
      classifyComplexity({ text: "ok?".repeat(n) }).signals.questions;
    expect([pts(1), pts(3), pts(5)]).toEqual([1, 3, 5]);
    const score = (n: number) => classifyComplexity({ text: "x?".repeat(n) }).score;
    expect([score(1), score(2), score(4)]).toEqual([0, 1, 2]);
  });

  test("analysis points are capped at 4, reasoning at 8", () => {
    const manyAnalysis = classifyComplexity({
      text: "analyze compare evaluate trade-offs architecture strategy refactor optimize",
    });
    expect(manyAnalysis.signals.analysis.length).toBeGreaterThan(2);
    expect(manyAnalysis.score).toBe(4);
    const manyReasoning = classifyComplexity({
      text: "prove derive theorem step by step puzzle equation",
    });
    expect(manyReasoning.signals.reasoning.length).toBeGreaterThan(2);
    expect(manyReasoning.score).toBe(8);
  });

  test("a code fence, a stack trace or two code markers count as code", () => {
    expect(classifyComplexity({ text: "```\nx\n```" }).signals.code).toBe(true);
    expect(
      classifyComplexity({ text: "Traceback (most recent call last):\n  File x" }).signals.code,
    ).toBe(true);
    expect(
      classifyComplexity({ text: "const a = (b) => b;\nSELECT x FROM y WHERE z" }).signals.code,
    ).toBe(true);
    expect(classifyComplexity({ text: "the return policy" }).signals.code).toBe(false);
  });

  test("the result carries counts and rule ids, never the request text", () => {
    const secret = "Kundennummer 4711 Analyse bitte";
    const result = classifyComplexity({ text: secret });
    expect(result.signals.analysis).toEqual(["analyse"]);
    expect(JSON.stringify(result)).not.toContain("4711");
    expect(JSON.stringify(result)).not.toContain("Kundennummer");
  });

  test("is deterministic", () => {
    const text = "Analysiere bitte die Architektur und beweise die Aussage Schritt für Schritt.";
    const first = classifyComplexity({ text });
    for (let i = 0; i < 20; i += 1) {
      expect(classifyComplexity({ text })).toEqual(first);
    }
  });

  test("only the first COMPLEXITY_MAX_SCAN_CHARS are scanned, the length is the real one", () => {
    const text = `${"a ".repeat(COMPLEXITY_MAX_SCAN_CHARS)}prove it`;
    const result = classifyComplexity({ text });
    expect(result.signals.chars).toBe(text.length);
    expect(result.signals.reasoning).toEqual([]);
  });

  test("is fast enough to run on every request", () => {
    const text = "Analyze the trade-offs between a monolith and microservices.\n".repeat(20);
    const start = performance.now();
    for (let i = 0; i < 500; i += 1) classifyComplexity({ text });
    // Generous bound (≈ 2 ms per call) so a loaded CI machine does not flake.
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("keyword overrides", () => {
  test("a matching keyword replaces the computed level", () => {
    const result = classifyComplexity({ text: "Hallo, bitte eine Vertragsprüfung" }, {
      complex: ["Vertragsprüfung"],
    });
    expect(result.level).toBe("complex");
    expect(result.override).toEqual({ level: "complex", keyword: "Vertragsprüfung" });
  });

  test("it can lower the level as well", () => {
    const result = classifyComplexity(
      { text: "Analysiere und vergleiche das, aber nur ein Smalltalk-Thema" },
      { simple: ["smalltalk-thema"] },
    );
    expect(result.level).toBe("simple");
  });

  test("the highest level among matching keywords wins", () => {
    const result = classifyComplexity(
      { text: "quick check, but also a formal proof please" },
      { simple: ["quick check"], reasoning: ["formal proof"] },
    );
    expect(result.level).toBe("reasoning");
  });

  test("matching ignores case and respects word boundaries", () => {
    expect(
      classifyComplexity({ text: "Contract REVIEW needed" }, { complex: ["contract review"] }).level,
    ).toBe("complex");
    // "review" inside "previewing" must not match.
    expect(
      classifyComplexity({ text: "previewing the page" }, { complex: ["review"] }).override,
    ).toBeUndefined();
  });

  test("regex metacharacters in a keyword are literal", () => {
    // As a regex, "a.c" would match "abc".
    expect(
      classifyComplexity({ text: "the abc case" }, { complex: ["a.c"] }).override,
    ).toBeUndefined();
    expect(
      classifyComplexity({ text: "the a.c case" }, { complex: ["a.c"] }).level,
    ).toBe("complex");
    // An unescaped "c++" would not even compile as a pattern; literally it
    // matches the text and does not throw.
    expect(
      classifyComplexity({ text: "what is c++?" }, { complex: ["c++"] }).level,
    ).toBe("complex");
  });

  test("without keywords nothing is overridden", () => {
    expect(classifyComplexity({ text: "Hi" }).override).toBeUndefined();
  });
});

describe("tier table", () => {
  test("defaults map simple..reasoning to 1..4", () => {
    expect(DEFAULT_COMPLEXITY_TIERS).toEqual({ simple: 1, medium: 2, complex: 3, reasoning: 4 });
    expect(complexityTargetTier(undefined, "complex")).toBe(3);
  });

  test("a configured table overrides per level and keeps the other defaults", () => {
    const config = { tiers: { reasoning: 3, simple: 2 } };
    expect(complexityTargetTier(config, "reasoning")).toBe(3);
    expect(complexityTargetTier(config, "simple")).toBe(2);
    expect(complexityTargetTier(config, "medium")).toBe(2);
  });
});

describe("lastUserMessageFeatures", () => {
  const msg = (m: unknown): ModelMessage => m as ModelMessage;

  test("reads a plain string message", () => {
    expect(lastUserMessageFeatures([msg({ role: "user", content: "hello" })])).toEqual({
      text: "hello",
      hasImages: false,
    });
  });

  test("joins text parts and detects image and image-file parts", () => {
    const parts = lastUserMessageFeatures([
      msg({
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", image: "x" },
          { type: "text", text: "here" },
        ],
      }),
    ]);
    expect(parts).toEqual({ text: "look\nhere", hasImages: true });
    expect(
      lastUserMessageFeatures([
        msg({
          role: "user",
          content: [{ type: "file", data: "x", mediaType: "image/png" }],
        }),
      ]).hasImages,
    ).toBe(true);
    expect(
      lastUserMessageFeatures([
        msg({
          role: "user",
          content: [{ type: "file", data: "x", mediaType: "application/pdf" }],
        }),
      ]).hasImages,
    ).toBe(false);
  });

  test("uses the LAST user message and ignores assistant and tool turns after it", () => {
    const features = lastUserMessageFeatures([
      msg({ role: "user", content: "first" }),
      msg({ role: "assistant", content: "answer" }),
      msg({ role: "user", content: "second" }),
      msg({ role: "assistant", content: "another" }),
    ]);
    expect(features.text).toBe("second");
  });

  test("no user message gives empty text", () => {
    expect(lastUserMessageFeatures([])).toEqual({ text: "", hasImages: false });
    expect(
      lastUserMessageFeatures([msg({ role: "assistant", content: "x" })]),
    ).toEqual({ text: "", hasImages: false });
  });
});
