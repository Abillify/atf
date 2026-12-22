// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Long texts in the NER detector. The model reads 512 tokens and the library
 * drops the rest without an error, so names late in a text stayed in clear
 * text even with PII_DETECTOR_FAIL_MODE=closed.
 */

import { describe, expect, test } from "bun:test";
import { detectInWindows, type NerPipeline, type NerToken } from "../pii-detector-ner.js";

const FILLER = "Der Vorgang wurde geprüft und liegt vollständig vor. ";
const filler = (chars: number): string =>
  FILLER.repeat(Math.ceil(chars / FILLER.length)).slice(0, chars - 1) + " ";

/**
 * Stands in for the model: tags known words and, like the real one, never sees
 * more than 510 tokens. One token per character is the worst case.
 */
function fakeModel(names: Record<string, string>) {
  const seen: string[] = [];
  const pipe: NerPipeline = async (input) => {
    const text = input.slice(0, 510);
    seen.push(input);
    const tokens: NerToken[] = [];
    let previous = "";
    for (const [index, word] of (text.match(/[\p{L}]+/gu) ?? []).entries()) {
      const type = names[word];
      if (type !== undefined) {
        const entity = `${previous === type ? "I" : "B"}-${type}`;
        tokens.push({ entity, score: 0.99, index, word, start: null, end: null });
      }
      previous = type ?? "";
    }
    return tokens;
  };
  return { pipe, seen };
}

const ERIKA = { Erika: "PER", Mustermann: "PER" };

describe("NER detector on long texts", () => {
  test("a short text is read in one call", async () => {
    const { pipe, seen } = fakeModel(ERIKA);
    const matches = await detectInWindows(pipe, "Frau Erika Mustermann", 0.75);
    expect(matches).toEqual([
      { type: "person", value: "Erika Mustermann", start: 5, end: 21 },
    ]);
    expect(seen).toHaveLength(1);
    expect(await detectInWindows(pipe, "", 0.75)).toEqual([]);
  });

  test("finds a name exactly once at any position", async () => {
    const name = "Erika Mustermann";
    for (let before = 1; before < 1_400; before += 7) {
      const { pipe } = fakeModel(ERIKA);
      const text = `${filler(before)}${name} ${filler(900)}`;
      const start = text.indexOf(name);
      expect(await detectInWindows(pipe, text, 0.75)).toEqual([
        { type: "person", value: name, start, end: start + name.length },
      ]);
    }
  });

  test("reads every character, also without any whitespace", async () => {
    // Numbers make every position unique, so a window can be located again.
    const numbers = Array.from({ length: 1_600 }, (_, i) => String(10_000 + i));
    for (const text of [numbers.join(" "), numbers.join("-")]) {
      const { pipe, seen } = fakeModel({});
      await detectInWindows(pipe, text, 0.75);
      expect(Math.max(...seen.map((s) => s.length))).toBeLessThanOrEqual(500);
      let covered = 0;
      for (const part of seen) {
        const at = text.indexOf(part);
        expect(at).toBeGreaterThanOrEqual(0);
        expect(at).toBeLessThanOrEqual(covered);
        covered = Math.max(covered, at + part.length);
      }
      expect(covered).toBe(text.length);
    }
  });

  test("keeps repeated names and the type filter", async () => {
    const { pipe } = fakeModel({ ...ERIKA, Leipzig: "LOC" });
    const text = `Erika ${filler(1_200)}Leipzig ${filler(1_200)}Erika`;
    const all = await detectInWindows(pipe, text, 0.75);
    expect(all.map((m) => m.value)).toEqual(["Erika", "Leipzig", "Erika"]);
    expect(all.every((m) => text.slice(m.start, m.end) === m.value)).toBe(true);
    const places = await detectInWindows(pipe, text, 0.75, ["location"]);
    expect(places.map((m) => m.value)).toEqual(["Leipzig"]);
  });

  test("a failing window fails the whole call", async () => {
    let calls = 0;
    const pipe: NerPipeline = async () => {
      calls += 1;
      if (calls === 3) throw new Error("inference failed");
      return [];
    };
    await expect(detectInWindows(pipe, filler(3_000), 0.75)).rejects.toThrow(
      "inference failed",
    );
  });
});
