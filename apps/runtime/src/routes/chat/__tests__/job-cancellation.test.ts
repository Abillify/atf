// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the in-process job cancellation registry (T14.13): registration,
 * abort signalling, and the "unregister only removes your own entry" rule
 * that keeps a retried attempt's controller alive.
 */

import { describe, expect, it } from "bun:test";
import {
  abortJobAttempt,
  hasJobAbortController,
  registerJobAbortController,
} from "../job-cancellation.js";

describe("job-cancellation registry", () => {
  it("abortJobAttempt signals a registered controller and reports true", () => {
    const controller = new AbortController();
    const unregister = registerJobAbortController("job-a1", controller);
    expect(hasJobAbortController("job-a1")).toBe(true);
    expect(abortJobAttempt("job-a1")).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBeInstanceOf(Error);
    unregister();
    expect(hasJobAbortController("job-a1")).toBe(false);
  });

  it("returns false for a job this process does not run", () => {
    expect(abortJobAttempt("job-unknown")).toBe(false);
    expect(hasJobAbortController("job-unknown")).toBe(false);
  });

  it("unregister only removes its own registration (retry keeps the newer one)", () => {
    const first = new AbortController();
    const second = new AbortController();
    const unregisterFirst = registerJobAbortController("job-a2", first);
    const unregisterSecond = registerJobAbortController("job-a2", second);
    // The stale attempt's cleanup must not drop the retried attempt.
    unregisterFirst();
    expect(hasJobAbortController("job-a2")).toBe(true);
    expect(abortJobAttempt("job-a2")).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(first.signal.aborted).toBe(false);
    unregisterSecond();
    expect(hasJobAbortController("job-a2")).toBe(false);
  });
});
