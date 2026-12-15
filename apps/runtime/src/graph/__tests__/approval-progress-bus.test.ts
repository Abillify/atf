// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the per-execution approval progress bus (ADR 0060, WS05-T16).
 *
 * The bus routes partial-quorum events from the (process-wide) approval gate
 * to the SSE stream owning the execution. It must fan out to every emitter
 * of an execution, drop events for unknown executions, survive a throwing
 * emitter, and release registrations idempotently.
 */
import { describe, expect, test } from "bun:test";
import {
  createApprovalProgressBus,
  type ApprovalProgressEmitter,
} from "../approval-progress-bus.js";
import type { PendingApproval } from "../approval-gate.js";

function pending(executionId: string): PendingApproval {
  return {
    id: "ap-1",
    executionId,
    nodeId: "n1",
    tool: "erp/update_record",
    args: {},
    requestedAt: new Date().toISOString(),
  };
}

const summary = { received: 1, needed: 2 };

describe("approvalProgressBus", () => {
  test("routes an event to the emitters of the pending approval's execution", () => {
    const bus = createApprovalProgressBus();
    const seen: Array<{ id: string; received: number }> = [];
    const emit: ApprovalProgressEmitter = (p, s) =>
      seen.push({ id: p.id, received: s.received });
    bus.register("exec-1", emit);

    bus.emit(pending("exec-1"), summary);
    expect(seen).toEqual([{ id: "ap-1", received: 1 }]);
  });

  test("an event for another execution never reaches this emitter", () => {
    const bus = createApprovalProgressBus();
    let calls = 0;
    bus.register("exec-1", () => {
      calls += 1;
    });
    bus.emit(pending("exec-other"), summary);
    expect(calls).toBe(0);
  });

  test("fan-out: every emitter of the execution is notified", () => {
    const bus = createApprovalProgressBus();
    let a = 0;
    let b = 0;
    bus.register("exec-1", () => {
      a += 1;
    });
    bus.register("exec-1", () => {
      b += 1;
    });
    bus.emit(pending("exec-1"), summary);
    expect([a, b]).toEqual([1, 1]);
  });

  test("unregister stops delivery and is idempotent", () => {
    const bus = createApprovalProgressBus();
    let calls = 0;
    const off = bus.register("exec-1", () => {
      calls += 1;
    });
    bus.emit(pending("exec-1"), summary);
    expect(calls).toBe(1);
    off();
    off();
    bus.emit(pending("exec-1"), summary);
    expect(calls).toBe(1);
  });

  test("a throwing emitter neither blocks the others nor the vote", () => {
    const bus = createApprovalProgressBus();
    let survivor = 0;
    bus.register("exec-1", () => {
      throw new Error("dead stream");
    });
    bus.register("exec-1", () => {
      survivor += 1;
    });
    expect(() => bus.emit(pending("exec-1"), summary)).not.toThrow();
    expect(survivor).toBe(1);
  });

  test("leak guard: registrations beyond the cap are refused", () => {
    const bus = createApprovalProgressBus(2);
    let calls = 0;
    bus.register("exec-1", () => {
      calls += 1;
    });
    bus.register("exec-1", () => {
      calls += 1;
    });
    // Third registration refused — the returned off() is a no-op.
    const off = bus.register("exec-1", () => {
      calls += 1;
    });
    off();
    bus.emit(pending("exec-1"), summary);
    expect(calls).toBe(2);
  });
});
