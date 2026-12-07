// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
  createProvenanceRegistry,
  extractEntities,
  MIN_KEY_LENGTH,
  normalizeValue,
  originOfArgument,
} from "../registry.js";
import { labelFor } from "../labels.js";

const UNTRUSTED = labelFor("untrusted", ["retrieval/kb"]);
const TRUSTED = labelFor("trusted", ["user"]);

describe("provenance registry — normalization", () => {
  test("normalizeValue trims, collapses whitespace, casefolds", () => {
    expect(normalizeValue("  Hello   \tWORLD \n")).toBe("hello world");
  });

  test("a value registered with odd spacing is found by its clean form", () => {
    const r = createProvenanceRegistry();
    r.register("  Betrag   1200,50 EUR ", UNTRUSTED);
    expect(r.originOf("betrag 1200,50 eur").origin).toBe("untrusted");
  });

  test("strings below the minimum length are never keyed", () => {
    const r = createProvenanceRegistry();
    r.register("yes", UNTRUSTED);
    expect("yes".length).toBeLessThan(MIN_KEY_LENGTH);
    expect(r.size).toBe(0);
    expect(r.originOf("yes").origin).toBe("unknown");
  });

  test("an unknown value is `unknown`, never trusted", () => {
    const r = createProvenanceRegistry();
    r.register("irgendwas anderes", TRUSTED);
    expect(r.originOf("vollkommen fremder text").origin).toBe("unknown");
  });
});

describe("provenance registry — entities", () => {
  test("extractEntities finds e-mail, IBAN, phone and URL", () => {
    const entities = extractEntities(
      "Bitte an max.beispiel@firma.de ueberweisen, IBAN DE89370400440532013000, " +
        "Tel +49 30 12345678, Details unter https://example.com/a/b?x=1 ok.",
    );
    expect(entities).toContain("max.beispiel@firma.de");
    expect(entities).toContain("de89370400440532013000");
    expect(entities.some((e) => e.includes("https://example.com/a/b"))).toBe(true);
    expect(entities.some((e) => e.includes("12345678"))).toBe(true);
  });

  test("an argument CONTAINING an untrusted entity is untrusted", () => {
    const r = createProvenanceRegistry();
    // A retrieved document carries the recipient address.
    r.register(
      "Laut Anhang lautet der Empfaenger max.beispiel@firma.de",
      UNTRUSTED,
    );
    // The model passes only the address into the tool argument.
    const info = r.originOf("max.beispiel@firma.de");
    expect(info.origin).toBe("untrusted");
    expect(info.sources).toEqual(["retrieval/kb"]);
  });

  test("a URL entity survives surrounding prose in the argument", () => {
    const r = createProvenanceRegistry();
    r.register("Link aus dem Dokument: https://example.com/x/y", UNTRUSTED);
    expect(r.originOf("https://example.com/x/y").origin).toBe("untrusted");
  });

  test("an entity seen only in trusted input is trusted", () => {
    const r = createProvenanceRegistry();
    r.register("Bitte sende an kunde@user-mail.de", TRUSTED);
    expect(r.originOf("kunde@user-mail.de").origin).toBe("trusted");
  });

  test("the same entity in trusted AND untrusted input goes untrusted", () => {
    const r = createProvenanceRegistry();
    r.register("sende an shared@firma.de", TRUSTED);
    r.register("gefunden: shared@firma.de", UNTRUSTED);
    expect(r.originOf("shared@firma.de").origin).toBe("untrusted");
  });
});

describe("provenance registry — re-registration and caps", () => {
  test("re-registering a known value may only worsen its trust", () => {
    const r = createProvenanceRegistry();
    r.register("irgendein wert", TRUSTED);
    expect(r.originOf("irgendein wert").origin).toBe("trusted");
    r.register("irgendein wert", UNTRUSTED);
    expect(r.originOf("irgendein wert").origin).toBe("untrusted");
    r.register("irgendein wert", TRUSTED);
    expect(r.originOf("irgendein wert").origin).toBe("untrusted");
  });

  test("values above the maximum length are not registered", () => {
    const r = createProvenanceRegistry({ maxValueLength: 32 });
    r.register("x".repeat(33), UNTRUSTED);
    expect(r.size).toBe(0);
  });

  test("the oldest value evicts when the entry cap is hit", () => {
    const r = createProvenanceRegistry({ maxEntries: 2 });
    r.register("erster wert", UNTRUSTED);
    r.register("zweiter wert", UNTRUSTED);
    r.register("dritter wert", UNTRUSTED);
    expect(r.size).toBe(2);
    expect(r.originOf("erster wert").origin).toBe("unknown");
    expect(r.originOf("dritter wert").origin).toBe("untrusted");
  });
});

describe("provenance registry — structured arguments", () => {
  test("originOfArgument sees strings nested in objects and arrays", () => {
    const r = createProvenanceRegistry();
    r.register("empfaenger ist shared@firma.de", UNTRUSTED);
    const info = originOfArgument(r, {
      to: "shared@firma.de",
      cc: ["andere@firma.de"],
      amount: 10,
    });
    expect(info.origin).toBe("untrusted");
  });

  test("originOfArgument keeps trusted when no string is untrusted", () => {
    const r = createProvenanceRegistry();
    // The user's own turn is the registered (trusted) value; the model passes
    // it through unchanged.
    r.register("bitte 50 eur", TRUSTED);
    const info = originOfArgument(r, { note: "bitte 50 eur", n: 1 });
    expect(info.origin).toBe("trusted");
  });

  test("originOfArgument on unknown content is unknown", () => {
    const r = createProvenanceRegistry();
    expect(originOfArgument(r, { anything: "fremder inhalt" }).origin).toBe(
      "unknown",
    );
  });
});
