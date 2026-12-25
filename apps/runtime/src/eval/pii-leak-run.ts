// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * CLI of the PII leak benchmark (`src/eval/pii-leak-run.ts`)
 *
 *   bun run eval:pii-leaks [-- --set <file>] [--max-leaks 3] [--max-overmask 0.05] [--json]
 *
 *   bun run eval:pii-leaks -- --context [--max-missed-names 5] [--max-lookalikes 5] [--json]
 *
 * `--context` measures tool results and retrieved text through the vault
 * (`PII_VAULT_SCOPE=messages+context`); its limits apply to each form.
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
import { FlowPiiDetectorResolver } from "../graph/pii-detector.js";
import { createPiiVault, InMemoryPiiVaultStore } from "../graph/pii-vault.js";
import type { Logger } from "../observability/logger.js";
import { evaluatePiiContext, formatPiiContextReport, parsePiiContextSet } from "./pii-context-leak.js";
import { evaluatePiiLeaks, formatPiiLeakReport, parsePiiLeakSet } from "./pii-leak.js";

const SETS = resolve(import.meta.dir, "../../../../scripts/eval/pii-set");
const DEFAULT_SET = resolve(SETS, "de-pii.v1.json");
const CONTEXT_SET = resolve(SETS, "de-pii-context.v1.json");

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      set: { type: "string" },
      context: { type: "boolean", default: false },
      "max-missed-names": { type: "string" },
      "max-lookalikes": { type: "string" },
      "max-leaks": { type: "string" },
      "max-overmask": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const limit = (name: "max-leaks" | "max-overmask" | "max-missed-names" | "max-lookalikes"): number => {
    const value = Number(values[name] ?? Number.POSITIVE_INFINITY);
    if (Number.isNaN(value) || value < 0) throw new Error(`--${name} needs a number`);
    return value;
  };
  const maxLeaks = limit("max-leaks");
  const maxOvermask = limit("max-overmask");
  const maxMissed = limit("max-missed-names");
  const maxLookalikes = limit("max-lookalikes");
  const file = values.set ?? (values.context ? CONTEXT_SET : DEFAULT_SET);
  const raw: unknown = JSON.parse(readFileSync(file, "utf-8"));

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

  if (values.context) {
    const vault = createPiiVault(new InMemoryPiiVaultStore(), { enabled: true, coversContext: true });
    if (vault === undefined) throw new Error("no vault");
    vault.setDetectorResolver(
      new FlowPiiDetectorResolver({ factory: () => registry, globalNames: names, flowLookup: () => undefined }),
    );
    const report = await evaluatePiiContext(parsePiiContextSet(raw), registry.listDetectors(), vault, "eval");
    process.stdout.write(`${values.json ? JSON.stringify(report, null, 2) : formatPiiContextReport(report)}\n`);
    for (const [form, r] of Object.entries(report)) {
      if (r.missedNames.hits <= maxMissed && r.replacedLookalikes.hits <= maxLookalikes) continue;
      process.stderr.write(
        `Over the limit for ${form}: at most ${maxMissed} missed names and ${maxLookalikes} replaced look-alikes.\n`,
      );
      process.exitCode = 1;
    }
    return;
  }

  const set = parsePiiLeakSet(raw);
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
