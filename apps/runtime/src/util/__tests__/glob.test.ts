// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { expect, test } from "bun:test";
import { globMatches } from "../glob.js";

test.each([
  ["crm/delete_*", "crm/delete_case", true],
  ["crm/delete_*", "crm/read_case", false],
  ["*/delete_*", "crm/delete_case", true],
  ["*/delete_*", "crm/undelete_case", false],
  ["*_admin", "crm/x_admin", true],
  ["a*b*c", "a-b-c", true],
  ["a*b*c", "a-c-b", false],
  ["ab*ba", "aba", false],
  ["a*bc*c", "abc", false],
  ["*", "", true],
  ["a**b", "ab", true],
  ["a.c", "abc", false],
  ["a.*", "abc", false],
  ["a*c", "a\nc", true],
])("%s / %s", (pattern, value, expected) => {
  expect(globMatches(pattern, value)).toBe(expected);
});

test("many stars stay fast", () => {
  const start = performance.now();
  expect(globMatches("*a".repeat(500) + "b", "a".repeat(50_000))).toBe(false);
  expect(performance.now() - start).toBeLessThan(500);
});
