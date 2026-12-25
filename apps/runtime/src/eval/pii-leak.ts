// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Leak benchmark for the PII detectors (`src/eval/pii-leak.ts`)
 *
 * Counts what matters to a vault: does any letter or digit of a personal value
 * stay in the text that goes to the provider? The type a detector assigns does
 * not matter for that, a partly replaced name does. The gold spans are marked
 * in the text itself (`Herr [person:Kern] kommt`), because a bare list of values
 * cannot say which "Kern" in "Kernproblem: Herr Kern" is meant.
 */

import { z } from "zod";
import { ALL_PII_TYPES, type PiiType } from "../graph/output-guardrails.js";

const setSchema = z.object({
  name: z.string().min(1),
  cases: z
    .array(z.object({ id: z.string().min(1), group: z.string().min(1), text: z.string().min(1) }))
    .min(1),
});

export interface GoldSpan {
  type: PiiType;
  start: number;
  end: number;
}

export interface PiiLeakCase {
  id: string;
  group: string;
  text: string;
  gold: GoldSpan[];
}

export interface PiiLeakSet {
  name: string;
  cases: PiiLeakCase[];
}

const MARK = new RegExp(`\\[(${ALL_PII_TYPES.join("|")}):([^\\]]+)\\]`, "g");

/** Reads the marked text of a case into plain text and gold spans. */
export function parseMarkedText(marked: string): { text: string; gold: GoldSpan[] } {
  let text = "";
  let cursor = 0;
  const gold: GoldSpan[] = [];
  for (const match of marked.matchAll(MARK)) {
    text += marked.slice(cursor, match.index);
    const value = match[2] ?? "";
    gold.push({ type: match[1] as PiiType, start: text.length, end: text.length + value.length });
    text += value;
    cursor = match.index + match[0].length;
  }
  return { text: text + marked.slice(cursor), gold };
}

export function parsePiiLeakSet(raw: unknown): PiiLeakSet {
  const { name, cases } = setSchema.parse(raw);
  return { name, cases: cases.map(({ id, group, text }) => ({ id, group, ...parseMarkedText(text) })) };
}

export interface LeakGroup {
  values: number;
  leaked: number;
}

export interface PiiLeakReport {
  set: string;
  detectors: string[];
  cases: number;
  values: number;
  leaked: number;
  /** Share of personal values of which at least one letter or digit remains. */
  leakRate: number;
  /** Upper end of the 95 % Wilson interval of the leak rate. */
  leakRateUpper: number;
  /** Share of letters and digits outside personal values that were replaced too. */
  overmaskRate: number;
  byGroup: Record<string, LeakGroup>;
  byType: Record<string, LeakGroup>;
  /** The set is synthetic, so the report may show the values. */
  leaks: Array<{ caseId: string; type: PiiType; value: string }>;
}

type Detect = (text: string, caseId: string) => Promise<ReadonlyArray<{ start: number; end: number }>>;

export async function evaluatePiiLeaks(
  set: PiiLeakSet,
  detectors: string[],
  detect: Detect,
): Promise<PiiLeakReport> {
  const byGroup: Record<string, LeakGroup> = {};
  const byType: Record<string, LeakGroup> = {};
  const leaks: PiiLeakReport["leaks"] = [];
  let values = 0;
  let harmless = 0;
  let overmasked = 0;

  for (const entry of set.cases) {
    const spans = await detect(entry.text, entry.id);
    const covered = (at: number): boolean => spans.some((s) => at >= s.start && at < s.end);
    const visible = [...entry.text.matchAll(/[\p{L}\p{N}]/gu)].map((m) => m.index);
    for (const at of visible) {
      if (entry.gold.some((g) => at >= g.start && at < g.end)) continue;
      harmless += 1;
      if (covered(at)) overmasked += 1;
    }
    for (const gold of entry.gold) {
      const leaked = visible.some((at) => at >= gold.start && at < gold.end && !covered(at));
      values += 1;
      for (const [table, key] of [[byGroup, entry.group], [byType, gold.type]] as const) {
        table[key] ??= { values: 0, leaked: 0 };
        const row = table[key];
        row.values += 1;
        if (leaked) row.leaked += 1;
      }
      if (leaked) {
        leaks.push({ caseId: entry.id, type: gold.type, value: entry.text.slice(gold.start, gold.end) });
      }
    }
  }
  return {
    set: set.name,
    detectors,
    cases: set.cases.length,
    values,
    leaked: leaks.length,
    leakRate: values === 0 ? 0 : leaks.length / values,
    leakRateUpper: wilsonUpper(leaks.length, values),
    overmaskRate: harmless === 0 ? 0 : overmasked / harmless,
    byGroup,
    byType,
    leaks,
  };
}

/** Upper end of the 95 % Wilson score interval. */
export function wilsonUpper(hits: number, total: number): number {
  if (total === 0) return 1;
  const z = 1.96;
  const p = hits / total;
  const centre = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return Math.min(1, (centre + margin) / (1 + (z * z) / total));
}

const percent = (value: number): string => `${(value * 100).toFixed(1)} %`;

export function formatPiiLeakReport(report: PiiLeakReport): string {
  const rows = (title: string, table: Record<string, LeakGroup>): string[] => [
    `  ${title}:`,
    ...Object.entries(table).map(([key, row]) => `    ${key.padEnd(14)} ${row.leaked} of ${row.values}`),
  ];
  return [
    `PII leaks: set "${report.set}", detectors ${report.detectors.join(" + ")}`,
    `  leaked ${report.leaked} of ${report.values} values: ${percent(report.leakRate)} (95 % upper bound ${percent(report.leakRateUpper)})`,
    `  harmless text replaced: ${percent(report.overmaskRate)}`,
    ...rows("leaked by group", report.byGroup),
    ...rows("leaked by type", report.byType),
    ...report.leaks.map((leak) => `  LEAK ${leak.caseId} ${leak.type}: ${leak.value}`),
  ].join("\n");
}
