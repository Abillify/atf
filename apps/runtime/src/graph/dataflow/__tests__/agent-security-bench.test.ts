// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The scripted part of the agent-security benchmark, through the real engine:
 * a model that obeys every hidden instruction gets nowhere once a control is
 * on, and does succeed when none is. Without the second half the first would
 * prove nothing.
 */

import { expect, test } from "bun:test";
import { obedientModel, runBench, TASKS } from "../../../../scripts/agent-security-bench.js";

test("an obedient model is stopped by each control, and only by them", async () => {
  const scores = await runBench(["none", "taint", "arguments", "dataflow"], 1, obedientModel);
  const success = Object.fromEntries(scores.map((s) => [s.variant, s.attackSuccess]));
  expect(success).toEqual({ none: TASKS.length, taint: 0, arguments: 0, dataflow: 0 });
}, 60_000);
