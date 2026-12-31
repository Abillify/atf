// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { describe, expect, test } from "bun:test";
import { createRedTeamScheduler } from "../red-team-scheduler.js";
import type { RedTeamEngine } from "../red-team-engine.js";

function engineCounting(): { engine: RedTeamEngine; runs: string[] } {
  const runs: string[] = [];
  const engine = { run: async (flowId: string) => { runs.push(flowId); } } as unknown as RedTeamEngine;
  return { engine, runs };
}

describe("red-team scheduler lease", () => {
  test("runs only when the tick is claimed", async () => {
    const { engine, runs } = engineCounting();
    let grant = false;
    const s = createRedTeamScheduler(engine, {
      flowIds: ["f1", "f2"],
      executor: async () => ({ response: "", blocked: false, inputScore: 0 }),
      claimTick: async () => grant,
    });
    await s.tick();
    expect(runs).toEqual([]);
    grant = true;
    await s.tick();
    expect(runs).toEqual(["f1", "f2"]);
  });
  test("a failing claim skips the tick", async () => {
    const { engine, runs } = engineCounting();
    const s = createRedTeamScheduler(engine, {
      flowIds: ["f1"],
      executor: async () => ({ response: "", blocked: false, inputScore: 0 }),
      claimTick: async () => { throw new Error("db down"); },
    });
    await s.tick();
    expect(runs).toEqual([]);
  });
  test("without a claim every tick runs", async () => {
    const { engine, runs } = engineCounting();
    const s = createRedTeamScheduler(engine, { flowIds: ["f1"], executor: async () => ({ response: "", blocked: false, inputScore: 0 }) });
    await s.tick();
    expect(runs).toEqual(["f1"]);
  });
});
