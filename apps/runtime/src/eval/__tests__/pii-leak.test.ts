// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { evaluatePiiLeaks, formatPiiLeakReport, parseMarkedText, parsePiiLeakSet, wilsonUpper } from "../pii-leak.js";

const set = parsePiiLeakSet({
  name: "t",
  cases: [{ id: "a", group: "g", text: "Kernproblem: Herr [person:Kern-Ott]" }],
});

describe("PII leak benchmark", () => {
  test("reads the marks", () => {
    expect(parseMarkedText("a [email:b@c.de] [x:y]")).toEqual({
      text: "a b@c.de [x:y]",
      gold: [{ type: "email", start: 2, end: 8 }],
    });
  });

  test("counts a value as leaked unless all of its letters are covered in place", async () => {
    const leaks = async (start: number, end: number) =>
      evaluatePiiLeaks(set, ["fake"], async () => [{ start, end }]);
    expect((await leaks(0, 4)).leaked).toBe(1); // "Kern" in "Kernproblem"
    expect((await leaks(18, 22)).leaked).toBe(1); // "-Ott" remains
    const good = await leaks(18, 26);
    expect(good).toMatchObject({ values: 1, leaked: 0, overmaskRate: 0 });
    const all = await leaks(0, 26);
    expect(all).toMatchObject({ leaked: 0, overmaskRate: 1 });
    expect(formatPiiLeakReport(await leaks(0, 4))).toContain("LEAK a person: Kern-Ott");
  });

  test("the upper bound stays honest on a small set", () => {
    expect(wilsonUpper(0, 0)).toBe(1);
    expect(wilsonUpper(0, 100)).toBeCloseTo(0.037, 3);
    expect(wilsonUpper(1, 110)).toBeCloseTo(0.05, 2);
  });

  test("the German set is valid", () => {
    const file = resolve(import.meta.dir, "../../../../../scripts/eval/pii-set/de-pii.v1.json");
    const de = parsePiiLeakSet(JSON.parse(readFileSync(file, "utf-8")));
    expect(new Set(de.cases.map((c) => c.id)).size).toBe(de.cases.length);
    expect(de.cases.flatMap((c) => c.gold).length).toBeGreaterThanOrEqual(100);
    expect(de.cases.every((c) => !/\[[a-zA-Z]+:/.test(c.text))).toBe(true);
  });
});
