// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Tests for `eval/attribution-ticket.ts` (ADR 0079, WS25-T09).
 *
 * Pins: the Markdown shape (class sections by frequency, node counts,
 * evidence bullets, execution ids, WS-26 suggestion), the honest "no
 * suggestion" line for classes without fields, and the fail-closed PII scan —
 * a canary hidden in an evidence detail must refuse the render, never leak.
 */

import { describe, expect, it } from "bun:test";
import { OPTIMIZABLE_FIELDS } from "../../graph/field-search.js";
import {
  CLASS_OPTIMIZABLE_FIELDS,
  FAILURE_CLASSES,
} from "../failure-attribution.js";
import {
  renderAttributionTicket,
  type TicketExecution,
} from "../attribution-ticket.js";

const at = (nodeId: string, signal: string, detail: string) => ({ nodeId, signal, detail });

function row(
  executionId: string,
  klass: TicketExecution["class"],
  evidence: TicketExecution["evidence"] = [],
  ruleId = `${klass}/test-rule`,
): TicketExecution {
  return { executionId, class: klass, ruleId, evidence };
}

describe("renderAttributionTicket", () => {
  it("renders class sections ordered by frequency with nodes, evidence and ids", () => {
    const text = renderAttributionTicket({
      flowId: "my-flow",
      tracesScanned: 42,
      since: "2026-10-20T00:00:00Z",
      generatedAt: "2026-10-21T08:00:00Z",
      executions: [
        row("e1", "tool_loop", [at("agent", "tool_loop_blocked", "guard fired")]),
        row("e2", "tool_loop", [at("agent", "identical_tool_call_repeated", "crm/lookup called 4x")]),
        row("e3", "tool_error", [at("fetch", "tool_execution_failed", "details: {\"tool\":\"crm/fetch\"}")]),
      ],
    });
    expect(text).toContain("# Failure attribution: my-flow");
    expect(text).toContain("Generated: 2026-10-21T08:00:00Z");
    expect(text).toContain("Traces scanned: 42");
    expect(text).toContain("Since: 2026-10-20T00:00:00Z");
    // tool_loop first (2 of 3 = 67%).
    expect(text.indexOf("## tool_loop")).toBeLessThan(text.indexOf("## tool_error"));
    expect(text).toContain("## tool_loop — 2 executions (67% of candidates)");
    expect(text).toContain("## tool_error — 1 execution (33% of candidates)");
    expect(text).toContain("Rules: `tool_loop/test-rule`");
    expect(text).toContain("Affected nodes: `agent` (2)");
    expect(text).toContain("- `tool_loop_blocked` on node `agent` — guard fired _(execution e1)_");
    expect(text).toContain("Execution ids: `e1`, `e2`");
    expect(text).toContain(
      "Suggestion (WS-26 field search): tune `toolLoopGuard.churnWarnAt`, `toolLoopGuard.churnBlockAt`, `maxToolSteps` on the affected nodes.",
    );
    expect(text).toContain("never message content");
  });

  it("says honestly when no optimizer field addresses the class", () => {
    const text = renderAttributionTicket({
      flowId: "my-flow",
      generatedAt: "2026-10-21T08:00:00Z",
      executions: [row("e1", "policy_block", [at("guard", "tool_denied_by_policy", "denied")])],
    });
    expect(text).toContain("no optimizer field addresses this class");
    expect(text).not.toContain("tune `");
  });

  it("feedback-only attribution reports no nodes without inventing one", () => {
    const text = renderAttributionTicket({
      flowId: "my-flow",
      generatedAt: "2026-10-21T08:00:00Z",
      executions: [row("e1", "intent_mismatch", [{ signal: "feedback_reason", detail: "not_understood" }])],
    });
    expect(text).toContain("Affected nodes: none reported (feedback-only attribution).");
  });

  it("an empty window renders a ticket that says so", () => {
    const text = renderAttributionTicket({
      flowId: "my-flow",
      generatedAt: "2026-10-21T08:00:00Z",
      executions: [],
    });
    expect(text).toContain("No attributed failures in the current debug-trace window.");
  });

  it("onlyClass restricts the ticket to one class", () => {
    const text = renderAttributionTicket({
      flowId: "my-flow",
      generatedAt: "2026-10-21T08:00:00Z",
      onlyClass: "tool_loop",
      executions: [row("e1", "tool_loop"), row("e2", "tool_error")],
    });
    expect(text).toContain("## tool_loop");
    expect(text).not.toContain("## tool_error");
  });

  it("caps evidence bullets and execution ids instead of dumping", () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      row(`e${i}`, "tool_loop", [at("agent", "tool_loop_blocked", `detail ${i}`)]),
    );
    const text = renderAttributionTicket({
      flowId: "my-flow",
      generatedAt: "2026-10-21T08:00:00Z",
      executions: many,
    });
    expect(text).toContain("_(+5 more)_"); // 25 - 20 ids
    expect(text).toContain("_(+15 more)_"); // 25 - 10 evidence bullets
    expect(text).not.toContain("`e24`");
  });

  it("refuses a render whose evidence detail carries the canary secret", () => {
    // The ticket never reads messages — but a diagnostic detail could quote
    // tool output. The deterministic scan must refuse, not redact.
    expect(() =>
      renderAttributionTicket({
        flowId: "my-flow",
        generatedAt: "2026-10-21T08:00:00Z",
        executions: [
          row("e1", "tool_error", [
            at("fetch", "tool_execution_failed", 'details: {"error":"leaked sk-secretcanary1234567890ab"}'),
          ]),
        ],
      }),
    ).toThrow(/personal data \(secret\)/);
  });

  it("refuses a render whose evidence detail carries an email", () => {
    expect(() =>
      renderAttributionTicket({
        flowId: "my-flow",
        generatedAt: "2026-10-21T08:00:00Z",
        executions: [row("e1", "unknown", [{ signal: "x", detail: "contact jane@example.com" }])],
      }),
    ).toThrow(/personal data \(email\)/);
  });
});

describe("CLASS_OPTIMIZABLE_FIELDS (WS25-T10)", () => {
  it("names only fields the optimizer whitelist knows", () => {
    const known = new Set(OPTIMIZABLE_FIELDS.map((f) => f.key));
    for (const [klass, fields] of Object.entries(CLASS_OPTIMIZABLE_FIELDS)) {
      for (const field of fields ?? []) {
        expect(known.has(field)).toBe(true);
        void klass;
      }
    }
  });

  it("maps exactly the three knob-addressable classes of the plan", () => {
    expect(Object.keys(CLASS_OPTIMIZABLE_FIELDS).sort()).toEqual([
      "context_truncation",
      "retrieval_miss",
      "tool_loop",
    ]);
    expect(CLASS_OPTIMIZABLE_FIELDS.tool_loop).toContain("maxToolSteps");
    expect(CLASS_OPTIMIZABLE_FIELDS.context_truncation).toContain("historyCompression.thresholdRatio");
    expect(CLASS_OPTIMIZABLE_FIELDS.retrieval_miss).toEqual(["topK"]);
    for (const klass of FAILURE_CLASSES) {
      if (klass === "tool_loop" || klass === "context_truncation" || klass === "retrieval_miss") continue;
      expect(CLASS_OPTIMIZABLE_FIELDS[klass]).toBeUndefined();
    }
  });
});
