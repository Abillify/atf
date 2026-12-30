// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { beforeEach, describe, expect, test } from "vitest";
import { loadPinnedRun, resetPinnedRunCleanupForTests, savePinnedRun } from "./run-samples";

describe("pinned Studio runs", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetPinnedRunCleanupForTests();
  });
  test("are kept in sessionStorage, not localStorage", () => {
    const run = { executionId: "e1" } as never;
    savePinnedRun("flow-a", run);
    expect(sessionStorage.getItem("studio.pinnedRun.flow-a")).not.toBeNull();
    expect(localStorage.getItem("studio.pinnedRun.flow-a")).toBeNull();
    expect(loadPinnedRun("flow-a")).toEqual(run);
    savePinnedRun("flow-a", null);
    expect(loadPinnedRun("flow-a")).toBeNull();
  });
  test("pins an older Control left in localStorage are removed", () => {
    localStorage.setItem("studio.pinnedRun.old", JSON.stringify({ executionId: "x" }));
    localStorage.setItem("atf.ui.studio.sidebarSection", "nodes");
    expect(loadPinnedRun("old")).toBeNull();
    expect(localStorage.getItem("studio.pinnedRun.old")).toBeNull();
    expect(localStorage.getItem("atf.ui.studio.sidebarSection")).toBe("nodes");
  });
});
