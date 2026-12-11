// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tool-name repair for hallucinated prefixes (bench drift 2026-12).
 *
 * The observed production drift: the model calls `crmx__get_record`
 * where the bound tool is `crm__get_record` — suffix correct, prefix
 * garbled. Without a repair the SDK dies with AI_MissingToolResultsError and
 * every retry repeats the typo. These tests pin the acceptance boundary:
 * unambiguous typos repair, ambiguous or unrelated names never do.
 */

import { describe, expect, test } from "bun:test";
import { NoSuchToolError } from "ai";
import { normalizeToolName, repairToolName } from "../tool-call-repair.js";

const CANDIDATES = [
  "crm__get_record",
  "crm__search_records",
  "crm__list_records",
  "ask_clarification",
  "build_report",
];

describe("normalizeToolName", () => {
  test("lowercases and strips separators", () => {
    expect(normalizeToolName("Crm__Get_Record")).toBe(
      "crmgetrecord",
    );
    expect(normalizeToolName("a-b:c/d")).toBe("abcd");
  });
});

describe("repairToolName", () => {
  test("exact match passes through", () => {
    expect(repairToolName("crm__get_record", CANDIDATES)).toBe(
      "crm__get_record",
    );
  });

  test("repairs the observed garbled-prefix drift", () => {
    expect(repairToolName("crmx__get_record", CANDIDATES)).toBe(
      "crm__get_record",
    );
    expect(repairToolName("crm__serch_records", CANDIDATES)).toBe(
      "crm__search_records",
    );
  });

  test("repairs case/punctuation drift", () => {
    expect(repairToolName("Crm-Get-Record", CANDIDATES)).toBe(
      "crm__get_record",
    );
  });

  test("repairs a dropped prefix when the suffix is unique", () => {
    expect(repairToolName("get_record", CANDIDATES)).toBe(
      "crm__get_record",
    );
  });

  test("repairs a typo inside the suffix (fuzzy, distance <= 2)", () => {
    expect(repairToolName("crm__get_recrod", CANDIDATES)).toBe(
      "crm__get_record",
    );
  });

  test("never guesses when the suffix is ambiguous", () => {
    // `*_record` suffix matches get_record and (normalized) search/list too?
    // No — suffixes differ. Use a genuinely ambiguous hallucination:
    const ambiguous = ["ns1__do_it", "ns2__do_it"];
    expect(repairToolName("ns3__do_it", ambiguous)).toBeUndefined();
    expect(repairToolName("do_it", ambiguous)).toBeUndefined();
  });

  test("unrelated names are not repaired", () => {
    expect(repairToolName("delete_everything", CANDIDATES)).toBeUndefined();
    expect(repairToolName("", CANDIDATES)).toBeUndefined();
    expect(repairToolName("anything", [])).toBeUndefined();
  });

  test("beyond the fuzzy threshold nothing matches", () => {
    // distance("getrecord", "buildreport") > 2
    expect(repairToolName("getrecord", ["build_report"])).toBeUndefined();
  });
});

describe("NoSuchToolError integration", () => {
  test("repairToolName consumes the error's toolName field", () => {
    const err = new NoSuchToolError({
      toolName: "crmx__get_record",
      availableTools: CANDIDATES,
    });
    expect(NoSuchToolError.isInstance(err)).toBe(true);
    expect(repairToolName(err.toolName, CANDIDATES)).toBe(
      "crm__get_record",
    );
  });
});
