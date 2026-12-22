// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * From the model's tokens to character positions, without a model. The real one
 * is covered by `eval:pii-leaks`: its native backend crashes Bun's test runner.
 */

import { describe, expect, test } from "bun:test";
import {
  alignTokens,
  labelTokens,
  NerAlignmentError,
  nerTokensToMatches,
  parseNerModels,
  type NerToken,
} from "../pii-detector-ner.js";

/** Tokens from "word" (label O) or ["word", label, score]. */
const tokens = (...list: Array<string | [string, string, number?]>): NerToken[] =>
  list.map((item) =>
    typeof item === "string"
      ? { word: item, entity: "O", score: 0.99 }
      : { word: item[0], entity: item[1], score: item[2] ?? 0.99 },
  );

/** The text as the provider would see it. */
function masked(text: string, list: NerToken[], confidence = 0.75): string {
  let out = text;
  for (const m of nerTokensToMatches(list, text, confidence).reverse()) {
    expect(text.slice(m.start, m.end)).toBe(m.value);
    out = `${out.slice(0, m.start)}<${m.type}>${out.slice(m.end)}`;
  }
  return out;
}

const positions = (text: string, ...words: string[]): Array<string | undefined> =>
  alignTokens(tokens(...words), text).map((s) => s && text.slice(s.start, s.end));

describe("names inside other words", () => {
  test("replaces the name and not the word that contains it", () => {
    expect(
      masked("Maximal zwei Tage für Max.", tokens("Maxim", "##al", "zwei", "Tage", "für", ["Max", "B-PER"], ".")),
    ).toBe("Maximal zwei Tage für <person>.");
    expect(
      masked("Im Winter kam Frau Winter.", tokens("Im", "Winter", "kam", "Frau", ["Winter", "B-PER"], ".")),
    ).toBe("Im Winter kam Frau <person>.");
  });

  test("replaces the whole word when the model is sure of one piece only", () => {
    expect(
      masked("Herr Krapotschnig ruft", tokens("Herr", ["Kra", "B-PER"], ["##pot", "I-PER", 0.3], ["##schnig", "O"], "ruft")),
    ).toBe("Herr <person> ruft");
  });
});

describe("entities", () => {
  test("joins B- and I- tokens and splits at a new B-", () => {
    expect(
      masked("Anna Schmidt Uwe Groß Bonn", tokens(["Anna", "B-PER"], ["Schmidt", "I-PER"], ["Uwe", "B-PER"], ["Groß", "I-PER"], ["Bonn", "B-LOC"])),
    ).toBe("<person> <person> <location>");
    expect(
      masked("Anna Schmidt, Uwe", tokens(["▁Anna", "B-private"], ["▁Schmidt", "B-PERSON_NAME"], [",", "E-PERSON_NAME"], ["▁Uwe", "S-PERSON_NAME"])),
    ).toBe("Anna <person> <person>");
  });

  test("leaves out uncertain tokens, other labels and unwanted types", () => {
    const text = "Müller nutzt BERT in Berlin";
    const list = tokens(["Müller", "B-PER", 0.4], "nutzt", ["BERT", "B-MISC"], "in", ["Berlin", "B-LOC"]);
    expect(masked(text, list)).toBe("Müller nutzt BERT in <location>");
    expect(nerTokensToMatches(list, text, 0.1, ["person"]).map((m) => m.value)).toEqual(["Müller"]);
  });

  test("two entities in one word become one", () => {
    expect(masked("BerlinMitte", tokens(["Berlin", "B-LOC"], ["##Mitte", "B-ORG"]))).toBe("<location>");
  });
});

describe("alignment", () => {
  test("an unknown word is covered, not dropped", () => {
    expect(masked("Herr Ⅷﬁn, bitte", tokens("Herr", ["[UNK]", "B-PER"], ",", "bitte"))).toBe("Herr <person>, bitte");
    expect(positions("a 😀 [UNK] ﬁ", "a", "[UNK]", "[UNK]", "[UNK]")).toEqual(["a", "😀", "[UNK]", "ﬁ"]);
    expect(positions("ﬁ-漢", "[UNK]", "[UNK]", "[UNK]")).toEqual(["ﬁ", "-", "漢"]);
  });

  test("SentencePiece: space signs, unknown characters and bytes", () => {
    expect(positions("a 𓀀 b", "▁a", "▁", "<0xF0>", "<0x93>", "▁b")).toEqual(["a", undefined, "𓀀", "𓀀", "b"]);
    expect(positions("a 𓀀", "▁a", "▁", "<unk>")).toEqual(["a", undefined, "𓀀"]);
    expect(positions("##x <unk> ▁y", "▁##", "x", "▁", "<unk>", "▁▁", "y")).toEqual(["##", "x", undefined, "<unk>", undefined, "y"]);
  });

  test("accents, case and invisible characters do not matter", () => {
    expect(positions("Mu\u0308l\u00adler\u200b ruft", "muller", "ruft")).toEqual(["Mu\u0308l\u00adler", "ruft"]);
    expect(positions("\u0301 ﬁ x", "\u0301", "[UNK]", "x")).toEqual([undefined, "ﬁ", "x"]);
  });

  test("tokens that do not fit are an error without any text in it", () => {
    for (const words of [["Anna"], ["Anna", "Meier"], ["Anna", "Schmidt", "x"], ["Schmidt"]]) {
      let error: unknown;
      try {
        alignTokens(tokens(...words), "Anna Schmidt");
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(NerAlignmentError);
      expect(String(error)).not.toMatch(/Anna|Schmidt|Meier/);
    }
  });
});

describe("model output", () => {
  const tokenizer = Object.assign((text: string) => text, {
    tokenize: () => ["[CLS]", "Anna", "[UNK]", "[SEP]"],
  });
  const model = (dims: number[], data: number[]) =>
    Object.assign(async () => ({ logits: { dims, data } }), {
      config: { id2label: { "0": "O", "1": "B-PER" } },
    });

  test("labels every token, the unknown one too", async () => {
    const pipe = labelTokens({ tokenizer, model: model([1, 4, 2], [9, 0, 0, 9, 1, 1, 9, 0]) });
    const list = await pipe("Anna ﬁ");
    expect(list.map((t) => [t.word, t.entity])).toEqual([["Anna", "B-PER"], ["[UNK]", "O"]]);
    expect(list[0]?.score).toBeGreaterThan(0.99);
    expect(list[1]?.score).toBeCloseTo(0.5);
  });

  test("a cut-off or broken output is an error", async () => {
    await expect(labelTokens({ tokenizer, model: model([1, 3, 2], [0, 0, 0, 0, 0, 0]) })("x")).rejects.toThrow(NerAlignmentError);
    await expect(labelTokens({ tokenizer, model: model([1, 4, 2], [Number.NaN]) })("x")).rejects.toThrow("no usable scores");
  });
});

test("PII_NER_MODEL lists models with their weights", () => {
  expect(parseNerModels()).toEqual([{}]);
  expect(parseNerModels(" , ")).toEqual([{}]);
  expect(parseNerModels("a/b, /m/c:q8")).toEqual([{ model: "a/b" }, { model: "/m/c", dtype: "q8" }]);
});
