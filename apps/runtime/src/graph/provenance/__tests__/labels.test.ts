// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
  join,
  labelFor,
  labeled,
  MAX_LABEL_SOURCES,
  TRUSTED_LABEL,
} from "../labels.js";

describe("provenance labels — lattice", () => {
  test("trusted joined with trusted stays trusted, sources merge", () => {
    const a = labelFor("trusted", ["user"]);
    const b = labelFor("trusted", ["system"]);
    const j = join(a, b);
    expect(j.trust).toBe("trusted");
    expect(j.sources).toEqual(["user", "system"]);
  });

  test("untrusted wins in every join", () => {
    const untrusted = labelFor("untrusted", ["retrieval/kb"]);
    expect(join(TRUSTED_LABEL, untrusted).trust).toBe("untrusted");
    expect(join(untrusted, TRUSTED_LABEL).trust).toBe("untrusted");
    expect(join(untrusted, untrusted).trust).toBe("untrusted");
  });

  test("join keeps the sources of both sides", () => {
    const j = join(
      labelFor("trusted", ["user"]),
      labelFor("untrusted", ["gate/orders"]),
    );
    expect(j.trust).toBe("untrusted");
    expect(j.sources).toEqual(["user", "gate/orders"]);
  });

  test("join is associative over trust and idempotent over sources", () => {
    const a = labelFor("trusted", ["user"]);
    const b = labelFor("untrusted", ["gate/x"]);
    const c = labelFor("untrusted", ["gate/x"]);
    expect(join(join(a, b), c)).toEqual(join(a, join(b, c)));
    expect(join(b, c).sources).toEqual(["gate/x"]);
  });
});

describe("provenance labels — construction", () => {
  test("labelFor deduplicates sources", () => {
    expect(labelFor("untrusted", ["a", "b", "a"]).sources).toEqual(["a", "b"]);
  });

  test("labelFor caps the source list", () => {
    const many = Array.from({ length: MAX_LABEL_SOURCES + 5 }, (_, i) => `s${i}`);
    const label = labelFor("untrusted", many);
    expect(label.sources.length).toBe(MAX_LABEL_SOURCES);
    expect(label.trust).toBe("untrusted");
  });

  test("TRUSTED_LABEL carries no sources", () => {
    expect(TRUSTED_LABEL.trust).toBe("trusted");
    expect(TRUSTED_LABEL.sources).toEqual([]);
  });

  test("labeled pairs a value with its label", () => {
    const lv = labeled("hello", TRUSTED_LABEL);
    expect(lv.value).toBe("hello");
    expect(lv.label).toBe(TRUSTED_LABEL);
  });
});
