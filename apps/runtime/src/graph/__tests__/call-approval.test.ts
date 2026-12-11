// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { createApprovalGate, type PendingApproval } from "../approval-gate.js";
import { approvalForCall, type ApprovalNotice } from "../call-approval.js";

function setup(notices: () => Array<ApprovalNotice | undefined>) {
  const base = createApprovalGate({ enabled: true, timeoutMs: 5000 });
  if (base === undefined) throw new Error("gate expected");
  const cards: PendingApproval[] = [];
  const notify = (p: PendingApproval): void => {
    cards.push(p);
    void base.resolve(p.id, { approved: true, by: "u" });
  };
  const call = approvalForCall(notices);
  return { gate: call.gate(base), call, cards, notify };
}
const req = { executionId: "e", nodeId: "n", tool: "bank/pay", args: { amount: 1 } };
const taint = { title: "T", message: "tainted" };
const origin = { title: "A", message: "untrusted argument" };

describe("approvalForCall", () => {
  test("one card carries every reason and answers all of them", async () => {
    const { gate, call, cards, notify } = setup(() => [origin, taint]);
    for (const extra of [origin, taint, {}]) {
      expect((await gate.request({ ...req, ...extra }, notify)).approved).toBe(true);
    }
    expect(cards).toHaveLength(1);
    expect(cards[0]?.message).toBe("untrusted argument\n\ntainted");
    expect(call.approvalId()).toBe(cards[0]?.id);
  });

  test("other arguments, or a reason nobody read, need a new card", async () => {
    const { gate, cards, notify } = setup(() => []);
    await gate.request(req, notify);
    await gate.request({ ...req, ...taint }, notify);
    await gate.request({ ...req, args: { amount: 2 } }, notify);
    expect(cards).toHaveLength(3);
  });

  test("a change to the arguments after the approval is noticed", async () => {
    const { gate, cards, notify } = setup(() => []);
    const args = { amount: 1 };
    await gate.request({ ...req, args }, notify);
    args.amount = 1000;
    await gate.request({ ...req, args }, notify);
    expect(cards).toHaveLength(2);
  });
});
