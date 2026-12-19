// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Tests for `scripts/ifc-bench.ts` — the WS23-T16 measurement behind the
 * `docs/BENCHMARKS.md` row "static information-flow analysis".
 *
 * Pins the report shape, the flow set (the same live files the example-flows
 * test walks), the published target (< 1 s per flow), and the exit code. The
 * timing itself is not asserted beyond the target: a CI machine may be slower
 * than the recorded run, and the point of the test is that the analysis stays
 * three orders of magnitude away from the limit, not that it is exactly as
 * fast as on the day of the measurement.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const script = join(import.meta.dir, "..", "ifc-bench.ts");

interface BenchReport {
  schema: string;
  environment: { platform: string; arch: string; bun: string; node: string };
  reps: number;
  targetMsPerFlow: number;
  flows: Array<{
    flowId: string;
    file: string;
    nodes: number;
    verdict: string;
    firstMs: number;
    medianMs: number;
    minMs: number;
    maxMs: number;
  }>;
  summary: {
    flowCount: number;
    slowestFlow: string;
    slowestMedianMs: number;
    totalMedianMs: number;
    allUnderTarget: boolean;
  };
}

async function runBench(
  ...argv: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["bun", "run", script, ...argv], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

describe("ifc-bench (WS23-T16)", () => {
  test("measures every example flow, under the 1 s target", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-ifc-bench-"));
    const outFile = join(dir, "report.json");
    try {
      const { exitCode, stderr } = await runBench("--reps", "3", "--out", outFile);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0); // 0 = every flow under the target
      const report = JSON.parse(
        await readFile(outFile, "utf8"),
      ) as unknown as BenchReport;
      expect(report.schema).toBe("atf.ifc-bench/1");
      expect(report.targetMsPerFlow).toBe(1000);
      expect(report.reps).toBe(3);
      // Same live-file set as ifc-example-flows.test.ts: top-level + cookbook,
      // reserved/example/template files skipped.
      expect(report.summary.flowCount).toBeGreaterThanOrEqual(25);
      const files = report.flows.map((f) => f.file);
      expect(files).toContain("flows/04-tool-use-with-approval.yaml");
      expect(files).toContain("cookbook/09-approval-write-tool.yaml");
      expect(files).not.toContain("flows/mcp.yaml");
      // The bare-scenario violations of the example-flows test show up here.
      const violated = report.flows
        .filter((f) => f.verdict === "violated")
        .map((f) => f.flowId)
        .sort();
      expect(violated).toEqual([
        "cb-approval-write-tool",
        "support-assistant",
        "tool-use-with-approval",
      ]);
      // The published target, with a wide margin: the analysis is expected in
      // milliseconds, so even a slow CI machine stays far below 1 s.
      expect(report.summary.allUnderTarget).toBe(true);
      expect(report.summary.slowestMedianMs).toBeLessThan(1000);
      for (const flow of report.flows) {
        expect(flow.medianMs).toBeGreaterThanOrEqual(0);
        expect(flow.minMs).toBeLessThanOrEqual(flow.medianMs);
        expect(flow.maxMs).toBeGreaterThanOrEqual(flow.medianMs);
        expect(flow.nodes).toBeGreaterThan(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("rejects a non-positive --reps", async () => {
    const { exitCode, stderr } = await runBench("--reps", "0");
    expect(exitCode).toBe(2);
    expect(stderr).toContain("--reps");
  });

  test("writes nothing and reports to stdout without --out", async () => {
    const { exitCode, stdout } = await runBench("--reps", "1");
    expect(exitCode).toBe(0);
    const report = JSON.parse(stdout) as BenchReport;
    expect(report.schema).toBe("atf.ifc-bench/1");
    expect(report.summary.flowCount).toBeGreaterThan(0);
  }, 120_000);
});
