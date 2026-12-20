// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Tests for `scripts/pq-sign-bench.ts` — the WS27-T11 measurement behind the
 * `docs/BENCHMARKS.md` row "hybrid post-quantum signing".
 *
 * Pins the report shape, the operation set, the published key/signature sizes
 * (FIPS 204 / RFC 9964 constants), and that every measured verification
 * succeeds. The timing itself is not asserted: a CI machine may be slower
 * than the recorded run, and ADR 0080 accepts ML-DSA-65 on the grounds that
 * these operations are off the request path — not on a latency budget.
 */

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

const script = join(import.meta.dir, "..", "pq-sign-bench.ts");

interface BenchReport {
  schema: string;
  environment: { platform: string; arch: string; bun: string; node: string };
  reps: number;
  sizes: {
    ed25519PublicKeyBytes: number;
    ed25519SignatureBytes: number;
    mlDsa65PublicKeyBytes: number;
    mlDsa65SignatureBytes: number;
  };
  measurements: Array<{
    operation: string;
    payloadBytes: number;
    medianMs: number;
    minMs: number;
    maxMs: number;
    allOk: boolean;
  }>;
  summary: Array<{ payloadBytes: number; signRatio: number; verifyRatio: number }>;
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

describe("pq-sign-bench (WS27-T11)", () => {
  test("measures every operation and payload size, all verifications ok", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-pq-bench-"));
    const outFile = join(dir, "report.json");
    try {
      const { exitCode, stderr } = await runBench("--reps", "3", "--out", outFile);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      const report = JSON.parse(
        await readFile(outFile, "utf8"),
      ) as unknown as BenchReport;
      expect(report.schema).toBe("atf.pq-sign-bench/1");
      expect(report.reps).toBe(3);
      // FIPS 204 / RFC 9964 constants the ADR publishes.
      expect(report.sizes).toEqual({
        ed25519PublicKeyBytes: 32,
        ed25519SignatureBytes: 64,
        mlDsa65PublicKeyBytes: 1952,
        mlDsa65SignatureBytes: 3309,
      });
      const operations = [
        "ed25519-sign",
        "ed25519-verify",
        "ml-dsa-65-sign",
        "ml-dsa-65-verify",
        "hybrid-sign",
        "hybrid-verify",
      ];
      const sizes = [64, 1024, 32768];
      expect(report.measurements.length).toBe(operations.length * sizes.length);
      for (const operation of operations) {
        for (const payloadBytes of sizes) {
          const m = report.measurements.find(
            (x) => x.operation === operation && x.payloadBytes === payloadBytes,
          );
          expect(m, `${operation} @ ${payloadBytes}`).toBeDefined();
          // Every measured verification must have returned true.
          expect(m?.allOk).toBe(true);
          expect(m?.medianMs).toBeGreaterThan(0);
          expect(m?.minMs).toBeLessThanOrEqual(m?.medianMs ?? 0);
          expect(m?.maxMs).toBeGreaterThanOrEqual(m?.medianMs ?? 0);
        }
      }
      // One summary row per payload size, ratios positive.
      expect(report.summary.length).toBe(sizes.length);
      for (const row of report.summary) {
        expect(row.signRatio).toBeGreaterThan(0);
        expect(row.verifyRatio).toBeGreaterThan(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("rejects a non-positive --reps (exit 2)", async () => {
    const { exitCode, stderr } = await runBench("--reps", "0");
    expect(exitCode).toBe(2);
    expect(stderr).toContain("--reps must be a positive integer");
  });
});
