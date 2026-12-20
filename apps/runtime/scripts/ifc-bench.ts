// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Information-flow analysis benchmark (WS23-T16, ADR 0077): how long does the
 * static IFC proof take for every shipped example flow. The target is under
 * one second per flow; the analysis runs at flow load, so a slow proof would
 * slow every deployment down.
 *
 * The flow set is exactly what `compliance/__tests__/ifc-example-flows.test.ts`
 * walks: the live flow files of `deploy/examples/flows/` plus its `cookbook/`,
 * with the same reserved/example/template skips. The deployment inputs are the
 * BARE scenario of that test — no tool inventory (every tool counts as egress,
 * fail safe), no approval list, no PII vault — which is also what
 * `flows prove-flow` computes with an empty environment.
 *
 * Only `proveFlow()` is timed. Loading and digesting each file happens once
 * before the timing loop, so the numbers describe the analysis, not the disk.
 * Each flow is analysed `--reps` times after one warm-up; the first call and
 * the median, minimum and maximum over the timed calls are reported.
 *
 * Usage:
 *   bun run scripts/ifc-bench.ts [--reps 20] [--out <file.json>]
 *
 * Without `--out` the JSON goes to stdout. `docs/BENCHMARKS.md` publishes the
 * numbers and names the committed raw file.
 */

import { parseArgs } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";

import { setProviderRegistry } from "../src/config/providers.js";
import {
  isExampleFile,
  isReservedFlowBase,
  resolveFlowFile,
} from "../src/graph/flow-parser/loader.js";
import { clearTemplateRegistryCache } from "../src/graph/flow-parser/template-registry.js";
import { isTemplateFileName } from "../src/graph/flow-parser/template.js";
import { computeFlowDigest } from "../src/graph/flow-revision.js";
import { proveFlow } from "../src/compliance/ifc/prove-flow.js";
import { isFlowFileExtension } from "../src/util/parse-flow-file.js";

const EXAMPLES_DIR = path.join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "deploy",
  "examples",
  "flows",
);
const COOKBOOK_DIR = path.join(EXAMPLES_DIR, "cookbook");

/** The published target of WS23-T16. */
const TARGET_MS_PER_FLOW = 1000;

/** The live-flow files of one flows directory — what the loader scans. */
function flowFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((file) => {
      const ext = path.extname(file).toLowerCase();
      if (!isFlowFileExtension(ext)) return false;
      const base = path.basename(file, ext);
      return (
        !isReservedFlowBase(base) &&
        !isExampleFile(base) &&
        !isTemplateFileName(file)
      );
    })
    .sort();
}

interface FlowMeasurement {
  flowId: string;
  file: string;
  nodes: number;
  verdict: string;
  /** Wall time of the first `proveFlow()` call for this flow, ms. */
  firstMs: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
}

function measure(
  dir: string,
  label: string,
  reps: number,
): FlowMeasurement[] {
  const results: FlowMeasurement[] = [];
  for (const file of flowFiles(dir)) {
    const filePath = path.join(dir, file);
    const flow = resolveFlowFile(filePath);
    const flowDigest = computeFlowDigest(flow);
    const prove = () =>
      proveFlow({
        flow,
        flowDigest,
        // BARE deployment: no tool inventory, no gating list, no PII vault.
        tools: [],
        globalApprovalPatterns: [],
        piiVault: { enabled: false, detokenizeTools: [] },
        createdAt: "2026-12-19T00:00:00.000Z",
      });
    prove(); // warm-up: module loading and caches must not land in the numbers
    const firstStart = performance.now();
    const first = prove();
    const firstMs = performance.now() - firstStart;
    const samples: number[] = [];
    for (let i = 0; i < reps; i += 1) {
      const start = performance.now();
      prove();
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    results.push({
      flowId: flow.id,
      file: `${label}/${file}`,
      nodes: flow.nodes.length,
      verdict: first.verdict,
      firstMs: Number(firstMs.toFixed(3)),
      medianMs: Number(samples[Math.floor(samples.length / 2)].toFixed(3)),
      minMs: Number(samples[0].toFixed(3)),
      maxMs: Number(samples[samples.length - 1].toFixed(3)),
    });
  }
  return results;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      reps: { type: "string", default: "20" },
      out: { type: "string" },
    },
  });
  const reps = Number.parseInt(values.reps ?? "20", 10);
  if (!Number.isFinite(reps) || reps < 1) {
    console.error(`--reps must be a positive integer, got: ${values.reps}`);
    return 2;
  }
  if (!fs.existsSync(EXAMPLES_DIR)) {
    console.error(`Example flows directory not found: ${EXAMPLES_DIR}`);
    return 2;
  }

  // Same synthetic provider instance the example-flows test and CI use, so
  // named-provider flows resolve without a live endpoint.
  clearTemplateRegistryCache();
  setProviderRegistry([
    {
      name: "quickstart",
      protocol: "openai",
      url: "http://model-mock:8080/v1",
      local: true,
    },
  ]);

  const flows = [...measure(EXAMPLES_DIR, "flows", reps), ...measure(COOKBOOK_DIR, "cookbook", reps)];
  if (flows.length === 0) {
    console.error(`No flow files found under ${EXAMPLES_DIR}`);
    return 2;
  }
  const overTarget = flows.filter((f) => f.medianMs > TARGET_MS_PER_FLOW);
  const report = {
    schema: "atf.ifc-bench/1",
    generatedAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      bun: Bun.version,
      node: process.version,
    },
    scenario:
      "BARE deployment: no tool inventory (every tool is egress), no approval " +
      "list, no PII vault. Only proveFlow() is timed; loading and digesting " +
      "happen once before the timing loop.",
    reps,
    targetMsPerFlow: TARGET_MS_PER_FLOW,
    flows,
    summary: {
      flowCount: flows.length,
      slowestFlow: flows.reduce((a, b) => (b.medianMs > a.medianMs ? b : a)).file,
      slowestMedianMs: Math.max(...flows.map((f) => f.medianMs)),
      totalMedianMs: Number(
        flows.reduce((sum, f) => sum + f.medianMs, 0).toFixed(3),
      ),
      allUnderTarget: overTarget.length === 0,
    },
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out !== undefined && values.out !== "") {
    fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    fs.writeFileSync(values.out, json, "utf8");
    console.log(
      `Wrote ${flows.length} flow measurements to ${values.out} ` +
        `(slowest median ${report.summary.slowestMedianMs} ms, ` +
        `target ${TARGET_MS_PER_FLOW} ms: ` +
        `${report.summary.allUnderTarget ? "met" : "MISSED"})`,
    );
  } else {
    process.stdout.write(json);
  }
  return overTarget.length === 0 ? 0 : 1;
}

process.exit(await main());
