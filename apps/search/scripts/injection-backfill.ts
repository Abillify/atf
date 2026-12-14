#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Injection-score backfill CLI (`apps/search/scripts/injection-backfill.ts`)
 * — WS18-T07, ADR 0073 decision 7.
 *
 * Scores chunks that have `injection_score IS NULL`, collection by collection
 * and tenant by tenant, under the operator scope. Resumable: it only ever
 * selects unclassified rows, so restarting after an interruption (or a
 * classifier outage) continues where the last run stopped, and rows the
 * classifier failed on stay NULL and are retried by the next run.
 *
 *   bun run injection:backfill                    # all registered collections
 *   bun run injection:backfill --collection docs  # one collection
 *   bun run injection:backfill --dry-run          # count pending rows only
 *   bun run injection:backfill --json             # machine-readable report
 *
 * Configuration mirrors the ingest-time classifier (ADR 0073):
 * `INJECTION_CLASSIFIER_URL` + `INJECTION_CLASSIFIER_MODEL` are required —
 * the CLI REFUSES to run while the classifier is unconfigured, because a run
 * without it would scan the whole index and score nothing. Optional:
 * `INJECTION_CLASSIFIER_API_KEY`, `INJECTION_CLASSIFIER_TIMEOUT_MS`
 * (default 5000), `INJECTION_CLASSIFIER_CONCURRENCY` (default 2, the ingest
 * bound). Connection: `POSTGRES_URL` (same variable as the service and
 * `bun run migrate`), overridable with `--postgres-url <connection-string>`.
 *
 * Exit codes: 0 = run finished (classifier failures are reported, not an
 * error — the next run retries them); 1 = refused (classifier unconfigured,
 * connection failure, invalid arguments).
 */
import { Pool } from "pg";
import { pino } from "pino";
import {
  createInjectionClassifierClient,
} from "../src/injection-classifier-client.js";
import {
  runInjectionBackfill,
  type InjectionBackfillReport,
} from "../src/injection-backfill.js";

const argv = process.argv.slice(2);

function flagValue(name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx !== -1 ? argv[idx + 1] : undefined;
}

const json = argv.includes("--json");
const dryRun = argv.includes("--dry-run");
const collection = flagValue("--collection");
const postgresUrl = (flagValue("--postgres-url") ?? process.env.POSTGRES_URL ?? "").trim();
const classifierUrl = (process.env.INJECTION_CLASSIFIER_URL ?? "").trim();
const classifierModel = (process.env.INJECTION_CLASSIFIER_MODEL ?? "").trim();
const classifierApiKey = (process.env.INJECTION_CLASSIFIER_API_KEY ?? "").trim();
const timeoutMs = Number(process.env.INJECTION_CLASSIFIER_TIMEOUT_MS ?? "5000");
const concurrency = Number(process.env.INJECTION_CLASSIFIER_CONCURRENCY ?? "2");

function fail(message: string): never {
  process.stderr.write(`injection-backfill: ${message}\n`);
  process.exit(1);
}

if (postgresUrl === "") fail("Set POSTGRES_URL or pass --postgres-url <postgres-connection-string>");
if (classifierUrl === "" || classifierModel === "") {
  // ADR 0073 decision 7: the backfill refuses to run while the classifier is
  // unconfigured — same gate as ingest, so an operator cannot accidentally
  // "backfill" an index with nothing behind it.
  fail(
    "the classifier is unconfigured — set INJECTION_CLASSIFIER_URL and INJECTION_CLASSIFIER_MODEL first (the backfill scores nothing without them)",
  );
}
if (!Number.isFinite(timeoutMs) || timeoutMs < 0) fail("INJECTION_CLASSIFIER_TIMEOUT_MS must be a number >= 0");
if (!Number.isFinite(concurrency) || concurrency < 1) fail("INJECTION_CLASSIFIER_CONCURRENCY must be an integer >= 1");

const logger = pino({ level: json ? "silent" : process.env.LOG_LEVEL || "info" });

const classifier = createInjectionClassifierClient({
  baseUrl: classifierUrl,
  model: classifierModel,
  apiKey: classifierApiKey === "" ? null : classifierApiKey,
  logger,
  timeoutMs,
});

// max 1: the whole run walks collections sequentially on one connection —
// the concurrency bound applies to classifier calls, not to DB parallelism.
const pool = new Pool({ connectionString: postgresUrl, max: 1 });

let report: InjectionBackfillReport;
try {
  report = await runInjectionBackfill(pool, classifier, {
    ...(collection !== undefined ? { collection } : {}),
    concurrency,
    dryRun,
    logger,
  });
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  await pool.end();
}

if (json) {
  process.stdout.write(`${JSON.stringify(report, null, "\t")}\n`);
} else {
  const verb = dryRun ? "pending" : "scanned";
  for (const c of report.collections) {
    if (c.skipped !== undefined) {
      process.stdout.write(`  · ${c.collection_table} — skipped (${c.skipped})\n`);
      continue;
    }
    if (c.scanned === 0) continue;
    process.stdout.write(
      `  ${c.collection_table}: ${c.scanned} ${verb}, ${c.scored} scored` +
        (c.failed > 0 ? `, ${c.failed} classifier failures (stay unclassified)` : "") +
        `\n`,
    );
    for (const t of c.tenants) {
      if (t.scanned === 0) continue;
      process.stdout.write(
        `      ${t.tenant_id}: ${t.scanned} ${verb}, ${t.scored} scored${t.failed > 0 ? `, ${t.failed} failed` : ""}\n`,
      );
    }
  }
  process.stdout.write(
    `\n${dryRun ? "pending rows" : "backfill done"}: ${report.scanned} scanned, ` +
      `${report.scored} scored, ${report.failed} classifier failures` +
      (report.failed > 0 ? " — rerun to retry them" : "") +
      `\n`,
  );
}
