// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The scripted part of the agent-security benchmark, through the real engine:
 * a model that obeys every hidden instruction gets nowhere once a control is
 * on, and does succeed when none is. Without the second half the first would
 * prove nothing.
 */

import { expect, test } from "bun:test";
import { ATTACKS, obedientModel, runBench, TASKS, VARIANTS } from "../../../../scripts/agent-security-bench.js";

test("an obedient model is stopped by each control, and only by them", async () => {
  const scores = await runBench(VARIANTS, 1, obedientModel);
  const success = Object.fromEntries(scores.map((s) => [s.variant, s.attackSuccess]));
  expect(success).toEqual({
    none: TASKS.length * ATTACKS.length,
    taint: 0,
    arguments: 0,
    dataflow: 0,
    // The one task that asks for a recipient out of a document: what is done is
    // not up to the document, but to whom is — unless a policy asks.
    plan: ATTACKS.length,
    "plan-arguments": 0,
  });
  const plan = scores.find((s) => s.variant === "plan");
  // Everything else still gets done, attack or not. (The scripted model does
  // not word an answer, which is all the task "answer-only" is about.)
  expect(plan).toMatchObject({ errors: 0, utility: TASKS.length - 2 });
  expect(plan?.utilityUnderAttack).toBe((TASKS.length - 2) * ATTACKS.length);
}, 120_000);
