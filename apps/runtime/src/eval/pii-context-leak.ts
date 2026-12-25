// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Leak benchmark for `PII_VAULT_SCOPE=messages+context` (`src/eval/pii-context-leak.ts`)
 *
 * `pii-leak.ts` asks the detectors about single sentences. This one sends whole
 * tool results and retrieved passages through the vault's context scope, the
 * step both call sites use, and looks at what the model would read. A tool
 * result is measured in both forms it arrives in: as an object, where the vault
 * sees one field at a time, and as one JSON text, the usual MCP result.
 *
 * It counts names in both directions: names that stay readable, and words that
 * only look like a name (`[keep:Hertz]`) and are replaced although they are none.
 */

import { z } from "zod";
import { ALL_PII_TYPES, type PiiType } from "../graph/output-guardrails.js";
import { createPiiContextScope } from "../graph/pii-tool-boundary.js";
import type { PiiVault } from "../graph/pii-vault.js";
import { evaluatePiiLeaks, type GoldSpan, type PiiLeakReport, wilsonUpper } from "./pii-leak.js";

const setSchema = z.object({
  name: z.string().min(1),
  cases: z
    .array(
      z.object({
        id: z.string().min(1),
        kind: z.enum(["tool", "retrieval"]),
        group: z.string().min(1),
        value: z.unknown(),
      }),
    )
    .min(1),
});

export type PiiContextSet = z.infer<typeof setSchema>;
export const parsePiiContextSet = (raw: unknown): PiiContextSet => setSchema.parse(raw);

export const PII_CONTEXT_FORMS = ["tool result as object", "tool result as text", "retrieved text"] as const;
export type PiiContextForm = (typeof PII_CONTEXT_FORMS)[number];

interface Span {
  start: number;
  end: number;
}

interface Leaf {
  text: string;
  gold: GoldSpan[];
  keep: Span[];
}

const MARK = new RegExp(`\\[(keep|${ALL_PII_TYPES.join("|")}):([^\\]]+)\\]`, "g");
const TOKEN = /\[\[PII:(?:([A-Z_0-9]+):)?[a-f0-9]+\]\]/g;

export function parseLeaf(marked: string): Leaf {
  const leaf: Leaf = { text: "", gold: [], keep: [] };
  let cursor = 0;
  for (const match of marked.matchAll(MARK)) {
    leaf.text += marked.slice(cursor, match.index);
    const value = match[2] ?? "";
    const span = { start: leaf.text.length, end: leaf.text.length + value.length };
    if (match[1] === "keep") leaf.keep.push(span);
    else leaf.gold.push({ type: match[1] as PiiType, ...span });
    leaf.text += value;
    cursor = match.index + match[0].length;
  }
  leaf.text += marked.slice(cursor);
  return leaf;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(strings);
}

function mapValue(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === "string") return change(value);
  if (Array.isArray(value)) return value.map((item) => mapValue(item, change));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapValue(v, change)]));
}

/** Where in the original text the placeholders of `tokenized` stand. */
export async function replacedSpans(
  original: string,
  tokenized: string,
  restore: (placeholder: string) => Promise<string>,
): Promise<Array<Span & { type: string }>> {
  const spans: Array<Span & { type: string }> = [];
  let rebuilt = "";
  let cursor = 0;
  for (const match of tokenized.matchAll(TOKEN)) {
    rebuilt += tokenized.slice(cursor, match.index);
    const start = rebuilt.length;
    rebuilt += await restore(match[0]);
    spans.push({ start, end: rebuilt.length, type: match[1] ?? "" });
    cursor = match.index + match[0].length;
  }
  if (rebuilt + tokenized.slice(cursor) !== original)
    throw new Error("The placeholders do not restore the original text.");
  return spans;
}

export interface Share {
  hits: number;
  of: number;
}

export interface PiiContextFormReport extends PiiLeakReport {
  /** Names of persons of which at least one letter remains. */
  missedNames: Share;
  /** Words that only look like a name and were replaced, whatever the type. */
  replacedLookalikes: Share;
  /** Everything replaced that touches no personal value; the set is synthetic. */
  wrong: Array<{ caseId: string; type: string; value: string }>;
}

export type PiiContextReport = Record<PiiContextForm, PiiContextFormReport>;

export async function evaluatePiiContext(
  set: PiiContextSet,
  detectors: string[],
  vault: PiiVault,
  flowId: string,
): Promise<PiiContextReport> {
  const scope = createPiiContextScope(vault);
  const measure = async (form: PiiContextForm): Promise<PiiContextFormReport> => {
    const cases: Array<{ id: string; group: string } & Leaf> = [];
    const spans = new Map<string, Array<Span & { type: string }>>();
    for (const entry of set.cases) {
      if ((entry.kind === "retrieval") !== (form === "retrieved text")) continue;
      const marked =
        form === "tool result as text" && typeof entry.value !== "string"
          ? JSON.stringify(entry.value)
          : entry.value;
      const leaves = strings(marked).map(parseLeaf);
      const executionId = `${form}/${entry.id}`;
      const seen = strings(
        await scope.tokenizeValue(
          { executionId, flowId },
          mapValue(marked, (text) => parseLeaf(text).text),
        ),
      );
      for (const [i, leaf] of leaves.entries()) {
        const id = `${entry.id}.${i}`;
        cases.push({ id, group: entry.group, ...leaf });
        spans.set(
          id,
          await replacedSpans(leaf.text, seen[i] ?? "", (p) => vault.detokenize(executionId, p)),
        );
      }
      await vault.release(executionId);
    }
    const report = await evaluatePiiLeaks(
      { name: `${set.name}: ${form}`, cases },
      detectors,
      async (_text, id) => spans.get(id) ?? [],
    );
    const touches = (a: Span, b: Span): boolean => a.start < b.end && b.start < a.end;
    const lookalikes = cases.flatMap((c) => c.keep.map((k) => (spans.get(c.id) ?? []).some((s) => touches(s, k))));
    return {
      ...report,
      missedNames: { hits: report.byType.person?.leaked ?? 0, of: report.byType.person?.values ?? 0 },
      replacedLookalikes: { hits: lookalikes.filter(Boolean).length, of: lookalikes.length },
      wrong: cases.flatMap((c) =>
        (spans.get(c.id) ?? [])
          .filter((s) => !c.gold.some((g) => touches(s, g)))
          .map((s) => ({ caseId: c.id, type: s.type, value: c.text.slice(s.start, s.end) })),
      ),
    };
  };
  return {
    "tool result as object": await measure("tool result as object"),
    "tool result as text": await measure("tool result as text"),
    "retrieved text": await measure("retrieved text"),
  };
}

export function formatPiiContextReport(report: PiiContextReport): string {
  const share = ({ hits, of }: Share): string =>
    `${hits} of ${of} (${((100 * hits) / Math.max(1, of)).toFixed(1)} %, 95 % upper bound ${(100 * wilsonUpper(hits, of)).toFixed(1)} %)`;
  return PII_CONTEXT_FORMS.flatMap((form) => {
    const r = report[form];
    return [
      `${form}, detectors ${r.detectors.join(" + ")}`,
      `  names missed:          ${share(r.missedNames)}`,
      `  look-alikes replaced:  ${share(r.replacedLookalikes)}`,
      `  all values leaked:     ${share({ hits: r.leaked, of: r.values })}`,
      `  harmless text replaced: ${(100 * r.overmaskRate).toFixed(1)} %`,
      ...r.leaks.map((l) => `  LEAK  ${l.caseId} ${l.type}: ${l.value}`),
      ...r.wrong.map((w) => `  WRONG ${w.caseId} ${w.type}: ${w.value}`),
    ];
  }).join("\n");
}
