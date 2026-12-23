// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * CLI of the PII leak benchmark (`src/eval/pii-leak-run.ts`)
 *
 *   bun run eval:pii-leaks [-- --set <file>] [--max-leaks 3] [--max-overmask 0.05] [--json]
 *
 * It runs the detectors the service would run: PII_DETECTORS, PII_NER_MODEL,
 * PII_NER_CONFIDENCE, PII_NER_CACHE_DIR and PII_REMOTE_* apply as they do there.
 * A failing detector fails the run. Exit 1 = over a limit, 2 = bad input.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildPiiDetectorFactory } from "../bootstrap/persistence.js";
import { loadConfig } from "../config/load.js";
import type { Logger } from "../observability/logger.js";
import { evaluatePiiLeaks, formatPiiLeakReport, parsePiiLeakSet } from "./pii-leak.js";

const DEFAULT_SET = resolve(import.meta.dir, "../../../../scripts/eval/pii-set/de-pii.v1.json");

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      set: { type: "string", default: DEFAULT_SET },
      "max-leaks": { type: "string" },
      "max-overmask": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const limit = (name: "max-leaks" | "max-overmask"): number => {
    const value = Number(values[name] ?? Number.POSITIVE_INFINITY);
    if (Number.isNaN(value) || value < 0) throw new Error(`--${name} needs a number`);
    return value;
  };
  const maxLeaks = limit("max-leaks");
  const maxOvermask = limit("max-overmask");
  const set = parsePiiLeakSet(JSON.parse(readFileSync(values.set, "utf-8")));

  const complain = (message: string, fields?: unknown): void => {
    process.stderr.write(`${message} ${fields === undefined ? "" : JSON.stringify(fields)}\n`);
  };
  const quiet = (): void => {};
  const logger = { debug: quiet, info: quiet, warn: complain, error: complain } as unknown as Logger;
  const config = {
    ...loadConfig(),
    piiDetectorFailMode: "closed" as const,
    piiDetectorTimeoutMs: 600_000, // the first call loads the model
  };
  const names = config.piiDetectors ?? ["regex"];
  const registry = buildPiiDetectorFactory(config, logger)(names);
  const report = await evaluatePiiLeaks(set, registry.listDetectors(), (text) => registry.detect(text));
  process.stdout.write(`${values.json ? JSON.stringify(report, null, 2) : formatPiiLeakReport(report)}\n`);

  if (report.leaked > maxLeaks || report.overmaskRate > maxOvermask) {
    process.stderr.write(
      `Over the limit: at most ${maxLeaks} leaked values and an overmask rate of ${maxOvermask}.\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  });
}
