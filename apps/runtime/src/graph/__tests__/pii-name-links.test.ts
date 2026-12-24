// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Names written differently in the conversation and in a tool result: the model
 * learns which placeholders may be the same person, and never a part of a name.
 */
import { describe, expect, test } from "bun:test";
import { type FlowPiiDetectorResolver, PiiDetectorRegistry } from "../pii-detector.js";
import { linkNames, nameLinkNote, nameWords } from "../pii-name-links.js";
import { createPiiContextScope } from "../pii-tool-boundary.js";
import { createPiiVault, InMemoryPiiVaultStore, type PiiVault } from "../pii-vault.js";

const p = (value: string) => ({ value, placeholder: `<${value}>` });
const found = (asked: string, names: string[]) =>
  linkNames([p(asked)], names.map(p)).flatMap((link) => link.found);

describe("linkNames", () => {
  test("a part of a name finds the full names that contain it", () => {
    const names = ["Hans Müller", "Eva Müller-Lüdenscheidt", "Anna Schmidt"];
    expect(found("Müller", names)).toEqual(["<Hans Müller>", "<Eva Müller-Lüdenscheidt>"]);
  });

  test("order, case, umlauts and accents do not matter", () => {
    expect(found("Artur Krüger", ["KRUEGER, Artur"])).toEqual(["<KRUEGER, Artur>"]);
    expect(found("José", ["Jose Garcia"])).toEqual(["<Jose Garcia>"]);
  });

  test("a full name finds its short form", () => {
    expect(found("Hans Müller", ["Müller"])).toEqual(["<Müller>"]);
  });

  test("a shared word, a word inside a word or an initial is no match", () => {
    expect(found("Hans Müller", ["Hans Schmidt"])).toEqual([]);
    expect(found("Mai", ["Anna Maier"])).toEqual([]);
    expect(nameWords("H. Müller")).toEqual(new Set(["mueller"]));
    expect(found("H.", ["H. Müller"])).toEqual([]);
  });

  test("the same placeholder is not linked to itself, and no link means no note", () => {
    expect(linkNames([p("Müller")], [p("Müller")])).toEqual([]);
    expect(nameLinkNote([])).toBeUndefined();
  });
});

describe("the vault", () => {
  const NAMES = ["Hans Müller", "Eva Müller", "Anna Schmidt", "Krueger Artur", "Artur Weber", "Müller", "Schmidt", "Artur"];

  /** A vault whose detector knows {@link NAMES}, longest first. */
  function vault(coversContext = true): PiiVault {
    const registry = new PiiDetectorRegistry().add({
      name: "names",
      priority: 20,
      detect: async (text) => {
        const hits: Array<{ start: number; end: number; value: string; type: "person" }> = [];
        for (const m of text.matchAll(new RegExp(NAMES.join("|"), "g"))) {
          hits.push({ start: m.index, end: m.index + m[0].length, value: m[0], type: "person" });
        }
        return hits;
      },
    });
    const v = createPiiVault(new InMemoryPiiVaultStore(), {
      enabled: true,
      coversContext,
      detectorResolver: { resolve: () => ({ registry }) } as unknown as FlowPiiDetectorResolver,
    });
    if (v === undefined) throw new Error("vault expected");
    return v;
  }

  const ctx = { executionId: "e", ssoToken: "", userName: "Krueger Artur", claims: { given_name: "Artur" } };

  async function read(v: PiiVault, question: string, result: unknown): Promise<{ asked: string; out: unknown }> {
    v.beginRun("f", ctx);
    const asked = await v.tokenize("e", undefined, question, "f");
    v.conversationRead("e");
    const scope = createPiiContextScope(v);
    const tokenized = await scope.tokenizeValue({ ...ctx, flowId: "f" }, result);
    return { asked, out: scope.withNameNote(ctx, tokenized) };
  }

  const list = [{ type: "text", text: JSON.stringify(["Hans Müller", "Eva Müller", "Anna Schmidt", "Artur Weber"]) }];
  const token = (text: string): string => /\[\[PII:PERSON:[a-f0-9]{16}\]\]/.exec(text)?.[0] ?? "";

  test("one match is named; the data stays as it was and no name is readable", async () => {
    const v = vault();
    const { asked, out } = await read(v, "Urlaub von Schmidt?", list);
    const parts = out as Array<{ text: string }>;
    expect(parts).toHaveLength(2);
    const names = JSON.parse(parts[0]?.text ?? "") as string[];
    expect(parts[1]?.text).toContain(`${token(asked)} matches ${names[2]}`);
    for (const word of ["Schmidt", "Müller", "Anna", "Artur"]) expect(JSON.stringify(out)).not.toContain(word);
    expect(await v.detokenize("e", names[2] ?? "")).toBe("Anna Schmidt");
  });

  test("several matches: all are listed and the model has to ask", async () => {
    const { out } = await read(vault(), "Urlaub von Müller?", list);
    const note = (out as Array<{ text: string }>)[1]?.text ?? "";
    expect(note).toContain("matches 2 people");
    expect(note).toContain("Ask the user which one is meant.");
  });

  test("the caller's first name alone links nobody unless the user wrote it", async () => {
    expect((await read(vault(), "Trag für mich Urlaub ein", list)).out).toHaveLength(1);
    expect((await read(vault(), "Trag für Artur Urlaub ein", list)).out).toHaveLength(2);
  });

  test("plain text gets the note as well, other shapes stay untouched", async () => {
    expect((await read(vault(), "Schmidt?", "Gefunden: Anna Schmidt")).out).toContain("[Privacy placeholders]");
    const row = { owner: "Anna Schmidt" };
    expect(Object.keys((await read(vault(), "Schmidt?", row)).out as object)).toEqual(["owner"]);
  });

  test("nothing is kept after the run, and nothing is linked in the narrow scope", async () => {
    const v = vault();
    const { out } = await read(v, "Schmidt?", list);
    const text = (out as Array<{ text: string }>)[0]?.text ?? "";
    expect(v.nameNote("e", text)).toBeDefined();
    await v.release("e");
    expect(v.nameNote("e", text)).toBeUndefined();
    expect((await read(vault(false), "Schmidt?", list)).out).toHaveLength(1);
  });
});
