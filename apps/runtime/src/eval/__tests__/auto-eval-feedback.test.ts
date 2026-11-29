// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * End-user feedback in the auto-eval dataset and the optimizer goal: rejected
 * answers become "must improve" cases (counter-example, never the reference),
 * rated cases are preferred, and user explanations steer the generator.
 */
import { describe, expect, it } from "bun:test";
import { buildAutoEvalDataset, snapshotToCase, verdictOf } from "../auto-eval.js";
import { composeOptimizationGoal } from "../../graph/flow-optimizer.js";
import type { ExecutionSnapshot } from "../../graph/replay.js";
import type { ExecutionFeedback } from "../../feedback/execution-feedback.js";

function snap(executionId: string, createdAt: string, content = executionId): ExecutionSnapshot {
  return {
    executionId,
    flowId: "abiliware",
    messages: [{ role: "user", content }],
    responseText: `Antwort ${executionId} mit genug Text`,
    createdAt,
  };
}

function fb(executionId: string, rating: "up" | "down", extra: Partial<ExecutionFeedback> = {}): ExecutionFeedback {
  return {
    tenantId: "t",
    executionId,
    flowId: "abiliware",
    userId: "u",
    rating,
    reasons: [],
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    ...extra,
  };
}

describe("verdictOf", () => {
  it("a single negative vote wins over positive ones and carries reasons/comments", () => {
    const v = verdictOf([fb("e", "up"), fb("e", "down", { reasons: ["wrong_data"], comment: "Zahl falsch" })]);
    expect(v).toEqual({ rating: "down", votes: 1, reasons: ["wrong_data"], comments: ["Zahl falsch"] });
    expect(verdictOf(undefined)).toBeUndefined();
  });
});

describe("snapshotToCase with a negative verdict", () => {
  it("uses the rejected answer as counter-example, not as reference, and keeps the user's words", () => {
    const c = snapshotToCase(snap("e1", "2026-11-01T00:00:00Z"), { judgeCriteria: "Base criteria." }, {
      rating: "down",
      votes: 2,
      reasons: ["wrong_data", "incomplete"],
      comments: ["Es sind 5 Belege, nicht 3."],
    });
    expect(c?.expected).toBeUndefined();
    expect(c?.assert).toHaveLength(1);
    const a = c?.assert?.[0];
    expect(a?.type).toBe("llmJudge");
    const criteria = a?.type === "llmJudge" ? a.criteria : "";
    expect(criteria).toContain("Base criteria.");
    expect(criteria).toContain("rated NOT HELPFUL by 2 user(s)");
    expect(criteria).toContain("wrong or invented data/numbers");
    expect(criteria).toContain("Es sind 5 Belege, nicht 3.");
    expect(criteria).toContain("do NOT reward similarity");
    expect(c?.metadata).toMatchObject({ userRating: "down", rejectedResponse: "Antwort e1 mit genug Text" });
  });

  it("keeps even an empty rejected answer (that may be the complaint)", () => {
    const s = { ...snap("e2", "2026-11-01T00:00:00Z"), responseText: "" };
    expect(snapshotToCase(s, { minResponseChars: 10 })).toBeUndefined();
    expect(snapshotToCase(s, { minResponseChars: 10 }, { rating: "down", votes: 1, reasons: [], comments: [] })).toBeDefined();
  });
});

describe("buildAutoEvalDataset with feedback", () => {
  const snaps = [
    snap("new-unrated", "2026-11-29T00:00:00Z"),
    snap("old-down", "2026-11-01T00:00:00Z"),
    snap("mid-up", "2026-11-15T00:00:00Z"),
  ];
  const feedback = new Map([
    ["old-down", [fb("old-down", "down", { comment: "falsch" })]],
    ["mid-up", [fb("mid-up", "up")]],
  ]);

  it("orders rejected → confirmed → unrated so a bounded dataset keeps rated cases", () => {
    const ds = buildAutoEvalDataset(snaps, { feedback, maxCases: 2 });
    expect(ds.cases.map((c) => c.id)).toEqual(["auto-old-down", "auto-mid-up"]);
    expect(ds.cases[1]?.metadata?.userRating).toBe("up");
  });

  it("ratedOnly drops unrated snapshots; without feedback the order stays newest-first", () => {
    expect(buildAutoEvalDataset(snaps, { feedback, ratedOnly: true }).cases).toHaveLength(2);
    expect(buildAutoEvalDataset(snaps).cases[0]?.id).toBe("auto-new-unrated");
  });

  it("a rejected duplicate wins de-duplication over an unrated copy of the same conversation", () => {
    const dup = [snap("a", "2026-11-29T00:00:00Z", "same"), snap("b", "2026-11-01T00:00:00Z", "same")];
    const ds = buildAutoEvalDataset(dup, { feedback: new Map([["b", [fb("b", "down")]]]) });
    expect(ds.cases.map((c) => c.id)).toEqual(["auto-b"]);
  });
});

describe("composeOptimizationGoal", () => {
  it("appends the users' complaints to the generator goal", () => {
    const ds = buildAutoEvalDataset([snap("x", "2026-11-01T00:00:00Z")], {
      feedback: new Map([["x", [fb("x", "down", { reasons: ["too_long"], comment: "Bitte kürzer antworten" })]]]),
    });
    const goal = composeOptimizationGoal("Be accurate.", ds.cases, new Map([["x", []]]));
    expect(goal).toContain("Be accurate.");
    expect(goal).toContain("End users rejected 1");
    expect(goal).toContain("too_long (1)");
    expect(goal).toContain('User: "Bitte kürzer antworten"');
  });

  it("leaves the goal unchanged without feedback or rejected cases", () => {
    expect(composeOptimizationGoal("g", [], undefined)).toBe("g");
    expect(composeOptimizationGoal(undefined, [{ metadata: { userRating: "up" } }], new Map())).toBeUndefined();
  });
});
