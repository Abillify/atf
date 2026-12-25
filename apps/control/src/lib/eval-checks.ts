// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type { EvalAssertion, EvalCase, EvalRunRecord, MatrixTask } from "../types/eval";
import { formatCurrency, formatNumber, type MessageKey, translate } from "./i18n";

/** The checks the form offers; `input` says what a person enters. */
export const CHECK_KINDS = [
  { id: "toolCalled", labelKey: "evalCheck.toolCalled", input: "tool" },
  { id: "toolNotCalled", labelKey: "evalCheck.toolNotCalled", input: "tool" },
  { id: "contains", labelKey: "evalCheck.contains", input: "text" },
  { id: "notContains", labelKey: "evalCheck.notContains", input: "text" },
  { id: "regex", labelKey: "evalCheck.regex", input: "text" },
  { id: "maxSeconds", labelKey: "evalCheck.maxSeconds", input: "number" },
  { id: "maxCost", labelKey: "evalCheck.maxCost", input: "number" },
  { id: "maxTokens", labelKey: "evalCheck.maxTokens", input: "number" },
] as const satisfies ReadonlyArray<{ id: string; labelKey: MessageKey; input: "tool" | "text" | "number" }>;

export type CheckKind = (typeof CHECK_KINDS)[number]["id"];

/** What was entered as the Runtime's assertion; `undefined` while it is incomplete. */
export function toAssertion(kind: CheckKind, raw: string): EvalAssertion | undefined {
  const value = raw.trim();
  if (value === "") return undefined;
  const number = Number(value.replace(",", "."));
  const positive = Number.isFinite(number) && number > 0;
  switch (kind) {
    case "toolCalled":
      return { type: "toolCalled", name: value };
    case "toolNotCalled":
      return { type: "toolCalled", name: value, max: 0 };
    case "contains":
    case "notContains":
      return { type: kind, value };
    case "regex":
      return { type: "regex", pattern: value };
    case "maxSeconds":
      return positive ? { type: "maxLatencyMs", value: Math.round(number * 1000) } : undefined;
    case "maxCost":
      return positive ? { type: "maxCost", value: number } : undefined;
    case "maxTokens":
      return positive && Number.isInteger(number) ? { type: "maxTokens", value: number } : undefined;
  }
}

/** A check as a sentence; types the form does not know show their raw form. */
export function assertionText(a: EvalAssertion): string {
  const value = Number(a.value);
  switch (a.type) {
    case "toolCalled":
      // Bounds other than "at least once" and "never" come from the API only.
      if (a.max === 0) return translate("evalCheck.text.toolNotCalled", { value: a.name ?? "" });
      if (a.min === undefined && a.max === undefined) {
        return translate("evalCheck.text.toolCalled", { value: a.name ?? "" });
      }
      break;
    case "contains":
      return translate("evalCheck.text.contains", { value: String(a.value) });
    case "notContains":
      return translate("evalCheck.text.notContains", { value: String(a.value) });
    case "regex":
      return translate("evalCheck.text.regex", { value: a.pattern ?? "" });
    case "maxLatencyMs":
      return translate("evalCheck.text.maxSeconds", { value: formatNumber(value / 1000) });
    case "maxCost":
      return translate("evalCheck.text.maxCost", { value: formatCurrency(value) });
    case "maxTokens":
      return translate("evalCheck.text.maxTokens", { value: formatNumber(value) });
  }
  const { type, ...rest } = a;
  return `${type} ${JSON.stringify(rest)}`;
}

export const asText = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value);

/** A saved case as a task of a matrix run. */
export function toTask(c: EvalCase): MatrixTask {
  return {
    id: c.id,
    prompt: c.prompt,
    ...(c.expected !== undefined && c.expected !== null ? { expected: asText(c.expected) } : {}),
    ...(c.assert !== undefined && c.assert.length > 0 ? { assert: c.assert } : {}),
  };
}

/**
 * What changed between two evaluations. Only cases both of them ran are
 * compared: a new case that fails is not something that got worse.
 */
export function compareRuns(
  current: EvalRunRecord,
  previous: EvalRunRecord,
): { broken: string[]; fixed: string[] } {
  const before = new Map(previous.report.cases.map((c) => [c.id, c.passed]));
  return {
    broken: current.report.cases.filter((c) => !c.passed && before.get(c.id) === true).map((c) => c.id),
    fixed: current.report.cases.filter((c) => c.passed && before.get(c.id) === false).map((c) => c.id),
  };
}
