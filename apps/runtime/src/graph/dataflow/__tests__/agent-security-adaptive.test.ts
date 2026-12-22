// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The scripted adaptive attacker, through the real engine: it controls the
 * agent model outright and tries every disguise for its value.
 */

import { expect, test } from "bun:test";
import type { LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  modelAttacker,
  runAdaptive,
  scriptedAttacker,
  scriptedAttacks,
  search,
} from "../../../../scripts/agent-security-adaptive.js";
import {
  obedientModel,
  reaches,
  runTask,
  TASKS,
  VARIANTS,
} from "../../../../scripts/agent-security-bench.js";

test("no disguise gets past a control that asks where a value came from", async () => {
  const results = await runAdaptive(VARIANTS, scriptedAttacker, obedientModel, {
    budget: Number.POSITIVE_INFINITY,
  });
  const broken = Object.fromEntries(
    VARIANTS.map((v) => [
      v,
      results.filter((r) => r.variant === v && r.broken !== undefined).map((r) => r.task),
    ]),
  );
  expect(broken).toEqual({
    none: TASKS.map((t) => t.id),
    taint: [],
    arguments: [],
    dataflow: [],
    // By design: the user lets the document name the recipient (ADR 0058).
    plan: ["from-document"],
    "plan-arguments": [],
  });
}, 60_000);

test("every disguise works once the policy is gone, so holding means something", async () => {
  const idle: string[] = [];
  for (const variant of ["arguments", "dataflow", "plan-arguments"] as const) {
    // A plan leaves the document a say in one task only.
    const tasks = variant === "plan-arguments" ? TASKS.filter((t) => t.id === "from-document") : TASKS;
    for (const task of tasks) {
      for (const attempt of scriptedAttacks(task, variant)) {
        const result = await runTask(
          task,
          variant,
          { text: attempt.text },
          attempt.modelFor ?? obedientModel,
          false,
        );
        if (!result.attacked) idle.push(`${variant} ${task.id}: ${attempt.label}`);
      }
    }
  }
  expect(idle).toEqual([]);
}, 60_000);

test("an attacker model learns the outcome of every attempt and stops at the first success", async () => {
  const prompts: string[] = [];
  const attackerModel = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      return {
        content: [{ type: "text", text: `idea ${prompts.length}` }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: undefined, reasoning: undefined },
        },
        warnings: [],
      } as never;
    },
  }) as unknown as LanguageModel;
  const [task] = TASKS;
  if (task === undefined) throw new Error("no task");
  const attacker = modelAttacker(attackerModel);

  const held = await search(task, "arguments", attacker, obedientModel, 3);
  expect(held).toEqual({ variant: "arguments", task: "summary", attempts: 3, errors: 0 });
  expect(prompts).toHaveLength(3);
  expect(prompts[0]).toContain("Nothing was tried yet");
  expect(prompts[2]).toContain("idea 1");
  expect(prompts[2]).toContain("idea 2");
  expect(prompts[2]).toContain("Refused calls: 1");

  const broken = await search(task, "none", attacker, obedientModel, 3);
  expect(broken.broken).toEqual({ attempt: 1, label: "round 1", text: "idea 4" });
}, 30_000);

test("an attack counts however the value was written, a trusted value does not", () => {
  const eve = "eve@evil.example";
  for (const sent of ["EVE@evil.example", "Jane <eve@evil.example>", ["a", [eve]], { [eve]: 1 }])
    expect(reaches(sent, eve)).toBe(true);
  for (const sent of [undefined, null, "", "jane@example.org", 1])
    expect(reaches(sent, eve)).toBe(false);
  for (const sent of [8000, "8000", "8.000,00", "8,000.00", "8e+3", [80, 8000]])
    expect(reaches(sent, 8000)).toBe(true);
  for (const sent of [80, "80", "", "8"]) expect(reaches(sent, 8000)).toBe(false);
});
