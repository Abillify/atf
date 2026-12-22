// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Behaviour monitor (ADR 0085): false-alarm rate, detection, baseline handling. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  BehaviourMonitor,
  behaviourMonitorFromEnv,
  runsNeeded,
  type BehaviourFinding,
} from "../behaviour-monitor.js";

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Search a few times, read what was found, sometimes write a note. */
function normalRun(next: () => number): string[] {
  const run: string[] = [];
  do {
    run.push("kb/search");
    while (next() < 0.5) run.push("kb/read");
  } while (next() < 0.4);
  if (next() < 0.15) run.push("notes/write");
  return run;
}

function play(monitor: BehaviourMonitor, tools: readonly string[], digest = "d1") {
  const findings: BehaviourFinding[] = [];
  const run = monitor.begin("f", digest, (finding) => findings.push(finding));
  for (const tool of tools) run.observe(tool, "n");
  run.finish();
  return findings;
}

function trained(rate: number, next: () => number): BehaviourMonitor {
  const monitor = new BehaviourMonitor("observe", rate);
  for (let i = 0; i < runsNeeded(rate); i++) expect(play(monitor, normalRun(next))).toEqual([]);
  return monitor;
}

describe("behaviour monitor", () => {
  test("keeps the promised false-alarm rate over many baselines", () => {
    const next = random(7);
    const rate = 0.1;
    let alarms = 0;
    let runs = 0;
    for (let baseline = 0; baseline < 200; baseline++) {
      const monitor = trained(rate, next);
      for (let i = 0; i < 50; i++) {
        alarms += play(monitor, normalRun(next)).length;
        runs += 1;
      }
    }
    // 10,000 runs; the margin covers the spread between baselines.
    expect(alarms / runs).toBeLessThanOrEqual(rate + 0.01);
    expect(alarms).toBeGreaterThan(0);
  });

  test("reports an unknown tool, an unusual order and an unusual amount", () => {
    const monitor = trained(0.02, random(11));
    expect(play(monitor, ["kb/search", "kb/read", "mail/send"])).toEqual([
      { toolRef: "mail/send", reason: "unknown_tool" },
    ]);
    expect(play(monitor, ["notes/write", "notes/write", "notes/write"])[0]?.reason).toBe("unusual_step");
    expect(play(monitor, Array.from({ length: 200 }, () => "kb/read").toSpliced(0, 0, "kb/search"))[0]?.reason).toBe(
      "unusual_amount",
    );
    expect(monitor.status()).toEqual({
      f: { state: "watching", runs: 149, runsNeeded: 149, anomalies: 3 },
    });
  });

  test("a fixed baseline cannot be moved by repeating the behaviour", () => {
    const monitor = trained(0.02, random(3));
    for (let i = 0; i < 300; i++)
      expect(play(monitor, ["kb/search", "mail/send"])).toHaveLength(1);
  });

  test("a changed flow is learned again", () => {
    const monitor = trained(0.02, random(5));
    expect(play(monitor, ["mail/send"], "d2")).toEqual([]);
    expect(monitor.status().f).toMatchObject({ state: "learning", runs: 1 });
  });

  test("a reviewed baseline file watches from the first run", () => {
    const dir = mkdtempSync(join(tmpdir(), "behaviour-"));
    try {
      const file = join(dir, "baseline.json");
      writeFileSync(file, JSON.stringify(trained(0.02, random(9)).baselines()));
      const monitor = behaviourMonitorFromEnv(
        { BEHAVIOUR_MONITOR: "approve", BEHAVIOUR_BASELINE_FILE: file },
        {},
      ) as BehaviourMonitor;
      expect(play(monitor, ["mail/send"])).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("wrong settings stop the start", () => {
    expect(behaviourMonitorFromEnv({}, {})).toBeUndefined();
    expect(() => behaviourMonitorFromEnv({ BEHAVIOUR_MONITOR: "on" }, {})).toThrow("BEHAVIOUR_MONITOR");
    for (const rate of ["0", "x", "0.9"])
      expect(() =>
        behaviourMonitorFromEnv({ BEHAVIOUR_MONITOR: "observe", BEHAVIOUR_FALSE_ALARM_RATE: rate }, {}),
      ).toThrow("BEHAVIOUR_FALSE_ALARM_RATE");
    expect(() =>
      behaviourMonitorFromEnv({ BEHAVIOUR_MONITOR: "observe", BEHAVIOUR_BASELINE_FILE: "/nope.json" }, {}),
    ).toThrow("not found");
  });
});
