// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for per-control status change detection
 * (`src/compliance/control-status.ts`, ADR 0078 decision 7, WS24-T14).
 *
 * Covers WS24-T16 as well: a status change produces exactly one audit event,
 * an unchanged round produces none.
 */

import { describe, expect, test } from "bun:test";
import {
  CONTROL_STATUS_ACTOR,
  CONTROL_STATUS_CHANGED_ACTION,
  ControlStatusTracker,
  controlStatuses,
  observeControlStatuses,
} from "../control-status.js";
import { InMemoryAuditLog } from "../../observability/audit-log.js";
import { createMetrics } from "../../observability/metrics.js";
import type { PostureCheck, PostureReport } from "../posture.js";
import type {
  OscalFrameworkSource,
  OscalRequirementInput,
} from "../oscal/component-definition.js";

function check(id: string, status: "ok" | "warn" | "fail"): PostureCheck {
  return { id, area: "evidence", status, message: `${id} is ${status}`, weight: 3 };
}

function report(checks: PostureCheck[]): PostureReport {
  return {
    generatedAt: "2026-02-01T12:00:00.000Z",
    operationalProfile: "production",
    preset: null,
    status: checks.some((c) => c.status === "fail")
      ? "fail"
      : checks.some((c) => c.status === "warn")
        ? "warn"
        : "ok",
    score: 100,
    summary: { ok: checks.length, warn: 0, fail: 0 },
    checks,
    productionGate: { fatal: [], warnings: [] },
  };
}

const art12: OscalRequirementInput = {
  control_id: "eu-ai-act-art-12",
  status: "partial",
  description: "record keeping",
  posture_checks: ["receipts"],
  capabilities: [],
  evidence: [],
};
const art10: OscalRequirementInput = {
  control_id: "eu-ai-act-art-10",
  status: "partial",
  description: "transparency",
  posture_checks: ["disclosure"],
  capabilities: [],
  evidence: [],
};
const art99: OscalRequirementInput = {
  control_id: "eu-ai-act-art-99",
  status: "not-applicable",
  description: "organisational process, outside the software",
  posture_checks: [],
  capabilities: [],
  evidence: [],
};
const euAiAct: OscalFrameworkSource = {
  framework: "eu-ai-act",
  title: "EU AI Act",
  version: "1",
  description: "test catalog",
  requirements: [art12, art10, art99],
};
const sources: OscalFrameworkSource[] = [euAiAct];

describe("control status derivation", () => {
  test("all assigned checks ok → satisfied; fail/warn → not-satisfied; none → not-applicable", () => {
    const statuses = controlStatuses(
      report([check("receipts", "ok"), check("disclosure", "warn")]),
      sources,
    );
    expect(statuses.get("eu-ai-act\u0000eu-ai-act-art-12")).toBe("satisfied");
    // warn is fail-closed: weakened is not proven (same rule as the export).
    expect(statuses.get("eu-ai-act\u0000eu-ai-act-art-10")).toBe("not-satisfied");
    expect(statuses.get("eu-ai-act\u0000eu-ai-act-art-99")).toBe("not-applicable");
  });

  test("a missing assigned check counts against the control (fail-closed)", () => {
    const statuses = controlStatuses(report([]), sources);
    expect(statuses.get("eu-ai-act\u0000eu-ai-act-art-12")).toBe("not-satisfied");
  });
});

describe("control status tracker", () => {
  test("first round is the baseline: no changes even from nothing to satisfied", () => {
    const tracker = new ControlStatusTracker();
    const changes = tracker.observe(report([check("receipts", "ok"), check("disclosure", "ok")]), sources);
    expect(changes).toEqual([]);
  });

  test("status change → exactly one change entry with old and new status", () => {
    const tracker = new ControlStatusTracker();
    tracker.observe(report([check("receipts", "ok"), check("disclosure", "ok")]), sources);
    const changes = tracker.observe(report([check("receipts", "fail"), check("disclosure", "ok")]), sources);
    expect(changes).toEqual([
      {
        framework: "eu-ai-act",
        control: "eu-ai-act-art-12",
        from: "satisfied",
        to: "not-satisfied",
      },
    ]);
  });

  test("same status in the next round → no changes (WS24-T16)", () => {
    const tracker = new ControlStatusTracker();
    const r = report([check("receipts", "fail"), check("disclosure", "ok")]);
    tracker.observe(r, sources);
    expect(tracker.observe(r, sources)).toEqual([]);
    expect(tracker.observe(r, sources)).toEqual([]);
  });

  test("appearing/disappearing controls update silently, without an event", () => {
    const tracker = new ControlStatusTracker();
    tracker.observe(report([check("receipts", "ok"), check("disclosure", "ok")]), sources);
    // The disclosure check disappears from the report: art-10 flips
    // satisfied → not-satisfied (fail-closed), which IS a change; art-12 stays.
    const changes = tracker.observe(report([check("receipts", "ok")]), sources);
    expect(changes).toEqual([
      {
        framework: "eu-ai-act",
        control: "eu-ai-act-art-10",
        from: "satisfied",
        to: "not-satisfied",
      },
    ]);
    // A control removed entirely: no event, the series just stops.
    const shrunk: OscalFrameworkSource = { ...euAiAct, requirements: [art12] };
    const changes2 = tracker.observe(report([check("receipts", "ok")]), [shrunk]);
    expect(changes2).toEqual([]);
  });

  test("series: applicable controls only, 1/0; empty before the first round", () => {
    const tracker = new ControlStatusTracker();
    expect(tracker.series()).toEqual([]);
    tracker.observe(report([check("receipts", "ok"), check("disclosure", "fail")]), sources);
    const series = tracker.series();
    expect(series).toHaveLength(2); // art-99 is not-applicable → no series
    expect(series).toContainEqual({ framework: "eu-ai-act", control: "eu-ai-act-art-12", satisfied: true });
    expect(series).toContainEqual({ framework: "eu-ai-act", control: "eu-ai-act-art-10", satisfied: false });
  });
});

describe("observeControlStatuses (audit wiring)", () => {
  test("one audit entry per transition, none for unchanged rounds (WS24-T16)", async () => {
    const auditLog = new InMemoryAuditLog();
    const tracker = new ControlStatusTracker();
    const options = {
      tracker,
      sources: () => sources,
      auditLog,
    };
    const ok = report([check("receipts", "ok"), check("disclosure", "ok")]);
    // Baseline round: nothing recorded.
    expect(observeControlStatuses(ok, options)).toEqual([]);
    // Transition round: exactly one event.
    const failing = report([check("receipts", "fail"), check("disclosure", "ok")]);
    const changes = observeControlStatuses(failing, options);
    expect(changes).toHaveLength(1);
    // Same failing state again: still exactly one event total.
    observeControlStatuses(failing, options);
    const entries = await auditLog.list({ actionPrefix: "compliance." });
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(entry?.action).toBe(CONTROL_STATUS_CHANGED_ACTION);
    expect(entry?.actor).toBe(CONTROL_STATUS_ACTOR);
    expect(entry?.target).toBe("eu-ai-act:eu-ai-act-art-12");
    expect(entry?.details).toMatchObject({
      framework: "eu-ai-act",
      control: "eu-ai-act-art-12",
      from: "satisfied",
      to: "not-satisfied",
    });
  });

  test("without an audit log, transitions still reach onChange", () => {
    const tracker = new ControlStatusTracker();
    const seen: string[] = [];
    observeControlStatuses(report([check("receipts", "ok"), check("disclosure", "ok")]), {
      tracker,
      sources: () => sources,
      onChange: (c) => seen.push(`${c.control}:${c.to}`),
    });
    observeControlStatuses(report([check("receipts", "fail"), check("disclosure", "ok")]), {
      tracker,
      sources: () => sources,
      onChange: (c) => seen.push(`${c.control}:${c.to}`),
    });
    expect(seen).toEqual(["eu-ai-act-art-12:not-satisfied"]);
  });

  test("negative: a throwing sources() propagates to the caller (monitor logs it)", () => {
    const tracker = new ControlStatusTracker();
    expect(() =>
      observeControlStatuses(report([]), {
        tracker,
        sources: () => {
          throw new Error("mapping file vanished");
        },
      }),
    ).toThrow("mapping file vanished");
    // The tracker state is untouched by the failed round: the next round
    // compares against the last GOOD state, not against a half-written one.
    const changes = observeControlStatuses(report([check("receipts", "ok"), check("disclosure", "ok")]), {
      tracker,
      sources: () => sources,
    });
    // First successful round is the baseline — the failed round did not
    // establish a state.
    expect(changes).toEqual([]);
  });
});

describe("atf_compliance_control_status gauge", () => {
  test("renders 1/0 per control, drops stale series, skips not-applicable", () => {
    const m = createMetrics(true);
    const tracker = new ControlStatusTracker();
    m.setControlStatusProbe?.(() => tracker.series());
    // Before the first round: no series at all.
    expect(m.render()).not.toContain("atf_compliance_control_status");
    tracker.observe(report([check("receipts", "ok"), check("disclosure", "fail")]), sources);
    let out = m.render();
    expect(out).toContain("# TYPE atf_compliance_control_status gauge");
    expect(out).toContain(
      'atf_compliance_control_status{control="eu-ai-act-art-12",framework="eu-ai-act"} 1',
    );
    expect(out).toContain(
      'atf_compliance_control_status{control="eu-ai-act-art-10",framework="eu-ai-act"} 0',
    );
    expect(out).not.toContain("eu-ai-act-art-99");
    // Control flips to satisfied: the stale 0-series is gone, not kept.
    tracker.observe(report([check("receipts", "ok"), check("disclosure", "ok")]), sources);
    out = m.render();
    expect(out).toContain(
      'atf_compliance_control_status{control="eu-ai-act-art-10",framework="eu-ai-act"} 1',
    );
    expect(out).not.toContain(
      'atf_compliance_control_status{control="eu-ai-act-art-10",framework="eu-ai-act"} 0',
    );
  });
});
