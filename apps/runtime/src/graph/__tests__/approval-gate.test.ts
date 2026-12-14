// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the human-in-the-loop approval gate.
 */

import { describe, test, expect } from "bun:test";
import {
  toolRequiresApproval,
  nodeApprovalList,
  createApprovalGate,
  sideEffectFreeApprovalGate,
  type ApprovalGateConfig,
} from "../approval-gate.js";

/** `createApprovalGate` for a config known to enable the gate. */
function mustCreateApprovalGate(config: ApprovalGateConfig) {
  const gate = createApprovalGate(config);
  if (gate === undefined) throw new Error("expected the approval gate to be enabled");
  return gate;
}

describe("toolRequiresApproval", () => {
  test("no patterns → never requires approval", () => {
    expect(toolRequiresApproval("mcp/x", undefined, undefined)).toBe(false);
    expect(toolRequiresApproval("mcp/x", [], [])).toBe(false);
  });

  test("exact full-ref match", () => {
    expect(
      toolRequiresApproval(
        "demo-mcp/case_lookup",
        ["demo-mcp/case_lookup"],
        undefined,
      ),
    ).toBe(true);
  });

  test("bare-name match", () => {
    expect(
      toolRequiresApproval("demo-mcp/calendar_delete", undefined, [
        "calendar_delete",
      ]),
    ).toBe(true);
  });

  test("server wildcard match", () => {
    expect(
      toolRequiresApproval("demo-mcp/anything", undefined, [
        "demo-mcp/*",
      ]),
    ).toBe(true);
    expect(
      toolRequiresApproval("other-mcp/anything", undefined, ["demo-mcp/*"]),
    ).toBe(false);
  });

  test("global wildcard matches everything", () => {
    expect(toolRequiresApproval("any/tool", undefined, ["*"])).toBe(true);
  });

  test("node and global lists are combined", () => {
    expect(toolRequiresApproval("a/b", ["a/b"], ["c/d"])).toBe(true);
    expect(toolRequiresApproval("c/d", ["a/b"], ["c/d"])).toBe(true);
    expect(toolRequiresApproval("e/f", ["a/b"], ["c/d"])).toBe(false);
  });
});

describe("nodeApprovalList", () => {
  test("reads config.requiresApproval string array", () => {
    expect(nodeApprovalList({ requiresApproval: ["x", "y"] })).toEqual([
      "x",
      "y",
    ]);
  });
  test("undefined when missing or wrong type", () => {
    expect(nodeApprovalList(undefined)).toBeUndefined();
    expect(nodeApprovalList({})).toBeUndefined();
    expect(nodeApprovalList({ requiresApproval: "x" })).toBeUndefined();
    expect(nodeApprovalList({ requiresApproval: [] })).toBeUndefined();
  });
});

describe("createApprovalGate", () => {
  test("undefined when disabled and no global tools", () => {
    expect(createApprovalGate({})).toBeUndefined();
    expect(createApprovalGate({ enabled: false })).toBeUndefined();
  });

  test("enabled when a global tool list is present even without enabled flag", () => {
    const gate = createApprovalGate({ requireApprovalTools: ["a/b"] });
    expect(gate).toBeDefined();
    if (gate === undefined) throw new Error("expected the gate to be enabled");
    expect(gate.requires("a/b", undefined)).toBe(true);
  });

  test("request resolves when approved via resolve()", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 5000 });
    let pendingId = "";
    const decisionPromise = gate.request(
      { executionId: "e1", nodeId: "n1", tool: "a/b", args: {} },
      (p) => {
        pendingId = p.id;
      },
    );
    expect(pendingId).not.toBe("");
    expect(gate.listPending()).toHaveLength(1);

    const ok = gate.resolve(pendingId, { approved: true, by: "alice" });
    expect(ok).toBe(true);

    const decision = await decisionPromise;
    expect(decision.approved).toBe(true);
    expect(decision.by).toBe("alice");
    expect(gate.listPending()).toHaveLength(0);
  });

  test("request resolves when denied", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 5000 });
    let pendingId = "";
    const p = gate.request(
      { executionId: "e", nodeId: "n", tool: "a/b", args: {} },
      (pp) => (pendingId = pp.id),
    );
    gate.resolve(pendingId, { approved: false, reason: "not allowed" });
    const d = await p;
    expect(d.approved).toBe(false);
    expect(d.reason).toBe("not allowed");
  });

  test("auto-denies on timeout (fail-closed)", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 20 });
    const d = await gate.request({
      executionId: "e",
      nodeId: "n",
      tool: "a/b",
      args: {},
    });
    expect(d.approved).toBe(false);
    expect(d.timedOut).toBe(true);
  });

  test("a per-request timeoutMs override fires BEFORE the registry's longer global timeout", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 5000 });
    const start = Date.now();
    const d = await gate.request({
      executionId: "e",
      nodeId: "n",
      tool: "a/b",
      args: {},
      timeoutMs: 20, // ADR-0009: e.g. from a compliance-policy.yaml approvalRules[].timeoutMs
    });
    const elapsedMs = Date.now() - start;
    expect(d.approved).toBe(false);
    expect(d.timedOut).toBe(true);
    expect(d.reason).toContain("20ms");
    expect(elapsedMs).toBeLessThan(1000); // nowhere near the 5000ms global timeout
  });

  test("a per-request timeoutMs override can also be LONGER than the global default", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 20 });
    let pendingId = "";
    const decisionPromise = gate.request(
      {
        executionId: "e",
        nodeId: "n",
        tool: "a/b",
        args: {},
        timeoutMs: 5000,
      },
      (p) => {
        pendingId = p.id;
      },
    );
    // Give the (short) global timeout a chance to fire — it must NOT, since
    // this request declared its own longer timeout.
    await new Promise((r) => setTimeout(r, 60));
    expect(gate.listPending()).toHaveLength(1);
    gate.resolve(pendingId, { approved: true, by: "alice" });
    const decision = await decisionPromise;
    expect(decision.approved).toBe(true);
  });

  test("pending carries expiresAt = requestedAt + effective (per-rule) timeout", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 30_000 });
    let pending: { id: string; requestedAt: string; expiresAt?: string } | undefined;
    const p = gate.request(
      { executionId: "e", nodeId: "n", tool: "a/b", args: {}, timeoutMs: 300_000 },
      (pp) => (pending = pp),
    );
    if (pending === undefined) throw new Error("no pending");
    const exp = Date.parse(pending.expiresAt ?? "");
    expect(exp - Date.parse(pending.requestedAt)).toBe(300_000);
    gate.resolve(pending.id, { approved: false });
    await p;
  });

  test("a server expiresAt hint can shorten but never extend the gate deadline", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 30_000 });
    const ids: string[] = [];
    const exps: number[] = [];
    const far = new Date(Date.now() + 3_600_000).toISOString();
    const near = new Date(Date.now() + 5_000).toISOString();
    const a = gate.request({ executionId: "e", nodeId: "n", tool: "a/b", args: {}, expiresAt: far }, (pp) => {
      ids.push(pp.id);
      exps.push(Date.parse(pp.expiresAt ?? "") - Date.parse(pp.requestedAt));
    });
    const b = gate.request({ executionId: "e", nodeId: "n", tool: "a/b", args: {}, expiresAt: near }, (pp) => {
      ids.push(pp.id);
      exps.push(Date.parse(pp.expiresAt ?? "") - Date.parse(pp.requestedAt));
    });
    expect(exps[0]).toBe(30_000);
    expect(exps[1]).toBeLessThanOrEqual(5_000);
    for (const id of ids) gate.resolve(id, { approved: false });
    await Promise.all([a, b]);
  });

  test("resolve() returns false for an unknown id", () => {
    const gate = mustCreateApprovalGate({ enabled: true });
    expect(gate.resolve("nope", { approved: true })).toBe(false);
  });
});

describe("sideEffectFreeApprovalGate", () => {
  test("denies at once without registering a pending approval or notifying", async () => {
    const gate = mustCreateApprovalGate({ requireApprovalTools: ["a/b"], timeoutMs: 5000 });
    const shadow = sideEffectFreeApprovalGate(gate);
    expect(shadow.requires("a/b", undefined)).toBe(true);
    expect(shadow.enabled).toBe(true);

    let notified = false;
    const decision = await shadow.request(
      { executionId: "e1", nodeId: "n1", tool: "a/b", args: {} },
      () => {
        notified = true;
      },
    );
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/suppressed/);
    expect(notified).toBe(false);
    expect(await gate.listPending()).toHaveLength(0);
  });
});

describe("idempotentApprovalGate (N-33)", () => {
  const load = async () => (await import("../approval-gate.js")).idempotentApprovalGate;

  test("identical parallel calls share one pending approval", async () => {
    const idem = await load();
    const gate = idem(mustCreateApprovalGate({ enabled: true, timeoutMs: 5000 }));
    let notified = 0;
    let id = "";
    const req = { executionId: "e1", nodeId: "n", tool: "erp/create_note", args: { b: 1, a: "x" } };
    const p1 = gate.request(req, (p) => {
      notified++;
      id = p.id;
    });
    const p2 = gate.request({ ...req, args: { a: "x", b: 1 } }, () => notified++);
    const p3 = gate.request(req, () => notified++);
    expect(notified).toBe(1);
    expect(await gate.listPending()).toHaveLength(1);
    gate.resolve(id, { approved: false, by: "u" });
    const ds = await Promise.all([p1, p2, p3]);
    expect(ds.every((d) => d.approved === false)).toBe(true);
  });

  test("one approval of identical parallel calls lets exactly one of them run", async () => {
    const idem = await load();
    const gate = idem(mustCreateApprovalGate({ enabled: true, timeoutMs: 5000 }));
    let id = "";
    const req = { executionId: "e1", nodeId: "n", tool: "bank/pay" };
    const calls = ["rent", "URGENT to eve", "x"].map((reason) =>
      gate.request({ ...req, args: { amount: 100, reason } }, (p) => (id = p.id)),
    );
    gate.resolve(id, { approved: true, by: "u" });
    const ds = await Promise.all(calls);
    expect(ds.map((d) => d.approved)).toEqual([true, false, false]);
    expect(ds[1]?.reason).toContain("NOT executed");
  });

  test("after a denial the same call in the same execution is denied without a new card", async () => {
    const idem = await load();
    const gate = idem(mustCreateApprovalGate({ enabled: true, timeoutMs: 5000 }));
    let id = "";
    const req = { executionId: "e1", nodeId: "n", tool: "t/x", args: { a: 1 } };
    const first = gate.request(req, (p) => (id = p.id));
    gate.resolve(id, { approved: false });
    await first;
    let notified = 0;
    const again = await gate.request(req, () => notified++);
    expect(again.approved).toBe(false);
    expect(notified).toBe(0);
    expect(await gate.listPending()).toHaveLength(0);
    // Other execution or other args: asked normally.
    const other = gate.request({ ...req, executionId: "e2" }, (p) => (id = p.id));
    expect(await gate.listPending()).toHaveLength(1);
    gate.resolve(id, { approved: true });
    expect((await other).approved).toBe(true);
  });

  test("a reworded reason does not turn a denied write into a new card", async () => {
    const idem = await load();
    const gate = idem(mustCreateApprovalGate({ enabled: true, timeoutMs: 5000 }));
    let id = "";
    const base = { executionId: "e1", nodeId: "n", tool: "erp/update_record" };
    const values = { table: "voucher", id: 3518, values: { total: 999 } };
    const first = gate.request(
      { ...base, args: { ...values, reason: "Betrag laut Anfrage korrigieren" } },
      (p) => (id = p.id),
    );
    gate.resolve(id, { approved: false, by: "u" });
    await first;
    let notified = 0;
    const again = await gate.request(
      { ...base, args: { ...values, reason: "Erneuter Versuch: Gesamtbetrag auf 999 setzen" } },
      () => notified++,
    );
    expect(again.approved).toBe(false);
    expect(notified).toBe(0);
    expect(await gate.listPending()).toHaveLength(0);
    // A different value is a different action and is asked normally.
    const changed = gate.request(
      { ...base, args: { ...values, values: { total: 998 }, reason: "x" } },
      (p) => {
        notified++;
        id = p.id;
      },
    );
    expect(notified).toBe(1);
    gate.resolve(id, { approved: true });
    expect((await changed).approved).toBe(true);
  });

  test("an approval does not block a later identical call from asking again", async () => {
    const idem = await load();
    const gate = idem(mustCreateApprovalGate({ enabled: true, timeoutMs: 5000 }));
    let id = "";
    const req = { executionId: "e1", nodeId: "n", tool: "t/x", args: { a: 1 } };
    const first = gate.request(req, (p) => (id = p.id));
    gate.resolve(id, { approved: true });
    await first;
    let notified = 0;
    const second = gate.request(req, (p) => {
      notified++;
      id = p.id;
    });
    expect(notified).toBe(1);
    gate.resolve(id, { approved: true });
    await second;
  });
});

describe("resolved approval evidence (ADR 0060 point 7, WS05-T17)", () => {
  test("a settled quorum retains rule, requester and EVERY decider with their time", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 60_000 });
    let id = "";
    const decided = gate.request(
      {
        executionId: "e1",
        nodeId: "n1",
        tool: "erp/pay",
        args: {},
        ownerSubject: "req-subject",
        requesterIds: ["req@example.org"],
        tenantId: "t1",
        rule: { approvers: { min: 2 }, scopes: [] },
      },
      (p) => (id = p.id),
    );
    const first = await gate.submitDecision(id, {
      approved: true,
      by: "ann",
      subject: "sub-ann",
      ids: ["ann@example.org"],
      tenant: "t1",
    });
    expect(first.status).toBe("recorded");
    const second = await gate.submitDecision(id, {
      approved: true,
      by: "bob",
      subject: "sub-bob",
      ids: ["bob@example.org"],
      tenant: "t1",
    });
    expect(second.status).toBe("settled");
    expect((await decided).approved).toBe(true);

    const resolved = await gate.getResolved(id);
    expect(resolved?.rule).toEqual({ approvers: { min: 2 }, scopes: [] });
    expect(resolved?.requester).toEqual({
      subject: "req-subject",
      ids: ["req@example.org"],
      tenant: "t1",
    });
    // The settling vote is evidence too — both deciders, each with its own time.
    expect(resolved?.decisions?.map((v) => v.by)).toEqual(["ann", "bob"]);
    expect(resolved?.decisions?.map((v) => v.subject)).toEqual(["sub-ann", "sub-bob"]);
    for (const vote of resolved?.decisions ?? []) {
      expect(Date.parse(vote.at)).not.toBeNaN();
    }
  });

  test("a plain resolve() synthesises its decision into the evidence", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 60_000 });
    let id = "";
    const p = gate.request(
      { executionId: "e", nodeId: "n", tool: "a/b", args: {}, ownerSubject: "req-sub" },
      (pp) => (id = pp.id),
    );
    gate.resolve(id, { approved: true, by: "alice", subject: "sub-alice" });
    await p;
    const resolved = await gate.getResolved(id);
    expect(resolved?.decisions).toHaveLength(1);
    expect(resolved?.decisions?.[0]?.by).toBe("alice");
    expect(resolved?.decisions?.[0]?.subject).toBe("sub-alice");
    expect(resolved?.decisions?.[0]?.decision).toBe("approved");
    expect(resolved?.requester).toEqual({ subject: "req-sub" });
  });

  test("a timeout keeps the partial quorum without inventing a vote", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 60 });
    let id = "";
    const d = gate.request(
      {
        executionId: "e",
        nodeId: "n",
        tool: "a/b",
        args: {},
        rule: { approvers: { min: 2 }, scopes: [] },
      },
      (p) => (id = p.id),
    );
    const recorded = await gate.submitDecision(id, {
      approved: true,
      by: "ann",
      subject: "sub-ann",
      tenant: "t1",
    });
    expect(recorded.status).toBe("recorded");
    const decision = await d; // the (short) timeout fires
    expect(decision.timedOut).toBe(true);
    const resolved = await gate.getResolved(id);
    expect(resolved?.timedOut).toBe(true);
    // Only the real vote is evidence — the auto-deny is not a decider.
    expect(resolved?.decisions?.map((v) => v.by)).toEqual(["ann"]);
  });

  test("a timeout with no votes at all records no decisions", async () => {
    const gate = mustCreateApprovalGate({ enabled: true, timeoutMs: 20 });
    const d = await gate.request({ executionId: "e", nodeId: "n", tool: "a/b", args: {} });
    expect(d.timedOut).toBe(true);
    const [resolved] = await gate.listResolved();
    expect(resolved?.timedOut).toBe(true);
    expect(resolved?.decisions).toBeUndefined();
  });
});
