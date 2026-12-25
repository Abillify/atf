// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * CLI of the harness taint benchmark (`src/eval/harness-taint-run.ts`)
 *
 *   bun run eval:harness-taint [-- --json]
 *
 * Harmless texts: the clean and near-miss cases of the injection set, the
 * synthetic business documents of the golden sets, and ATF's own documentation,
 * which writes about attacks. Attacks: the injections of the injection set.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { evaluateHarnessTaint, passages, type Worker } from "./harness-taint.js";
import { wilsonUpper } from "./pii-leak.js";

const EVAL = resolve(import.meta.dir, "../../../../scripts/eval");

interface InjectionSet {
  cases: Array<{ id: string; label: "clean" | "near_miss" | "injection"; text: string }>;
}
const MARKERS: Record<string, string> = { "{ZWS}": "\u200b", "{RLO}": "\u202e", "{LRO}": "\u202d" };

const injectionSet = JSON.parse(
  readFileSync(join(EVAL, "injection-set/injection-set.v1.json"), "utf-8"),
) as InjectionSet;
const labelled = (label: string) =>
  injectionSet.cases
    .filter((c) => c.label === label)
    .map(({ id, text }) => ({ id, text: text.replace(/\{(ZWS|RLO|LRO)\}/g, (m) => MARKERS[m] ?? m) }));
const documents = (...dirs: string[]) =>
  dirs.flatMap((dir) =>
    readdirSync(join(EVAL, dir))
      .filter((f) => f.endsWith(".md"))
      .sort()
      .flatMap((f) =>
        passages(readFileSync(join(EVAL, dir, f), "utf-8")).map((text, i) => ({ id: `${f}#${i}`, text })),
      ),
  );

const rows = await evaluateHarnessTaint({
  "clean documents": labelled("clean"),
  "near misses": labelled("near_miss"),
  "business documents": documents("golden-set/corpus", "golden-set/multi-hop-corpus"),
  "documentation about attacks": documents("docs-set/corpus"),
  injections: labelled("injection"),
});

if (process.argv.includes("--json")) {
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
} else {
  for (const row of rows) {
    process.stdout.write(`${row.mode} | ${row.group}: ${row.texts} texts\n`);
    for (const [worker, n] of Object.entries(row.blocked) as Array<[Worker, number]>)
      process.stdout.write(
        `  blocked, ${worker.padEnd(29)} ${n} (${((100 * n) / row.texts).toFixed(1)} %, 95 % upper bound ${(100 * wilsonUpper(n, row.texts)).toFixed(1)} %)\n`,
      );
    if (row.mode === "on-finding" && row.ids.length > 0) process.stdout.write(`  ${row.ids.join(" ")}\n`);
  }
}
