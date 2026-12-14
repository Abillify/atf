// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { approvalMessages } from "../../graph/approval-messages.js";
import { renderApprovalNotification } from "../rocketchat-approval.js";

const en = approvalMessages("en");
const de = approvalMessages("de");

const APPROVE_URL =
  "https://control.example.test/monitoring/approvals/appr-1/decide?decision=approved&token=abc";
const DENY_URL =
  "https://control.example.test/monitoring/approvals/appr-1/decide?decision=denied&token=abc";

describe("renderApprovalNotification", () => {
  test("rule self (explicit): both one-click links and the self note", () => {
    const text = renderApprovalNotification({
      messages: en,
      tool: "payments/refund",
      needed: 1,
      received: 0,
      rule: { approvers: "self", scopes: [] },
      approveUrl: APPROVE_URL,
      denyUrl: DENY_URL,
    });
    expect(text).toContain(en.approvalRequired);
    expect(text).toContain("`payments/refund`");
    expect(text).toContain(`[${en.approve}](${APPROVE_URL})`);
    expect(text).toContain(`[${en.deny}](${DENY_URL})`);
    expect(text).toContain(en.approvalSelfLinkNote);
    // T10: under `self` there is no reason to talk about signing in.
    expect(text).not.toContain(en.signInRequired);
  });

  test("absent rule behaves like the service default `self`", () => {
    const text = renderApprovalNotification({
      messages: en,
      tool: "payments/refund",
      needed: 1,
      received: 0,
      approveUrl: APPROVE_URL,
      denyUrl: DENY_URL,
    });
    expect(text).toContain(`[${en.approve}](${APPROVE_URL})`);
    expect(text).toContain(en.approvalSelfLinkNote);
    expect(text).not.toContain(en.signInRequired);
  });

  test("rule other: no approve link, sign-in wording, deny stays (T10)", () => {
    const text = renderApprovalNotification({
      messages: en,
      tool: "payments/refund",
      needed: 1,
      received: 0,
      rule: { approvers: "other", scopes: ["approvals:write"] },
      approveUrl: APPROVE_URL,
      denyUrl: DENY_URL,
    });
    // A capability link cannot satisfy `other` — offering approve here would
    // promise a decision path that the gate refuses with 403.
    expect(text).not.toContain(APPROVE_URL);
    expect(text).toContain(en.signInRequired);
    expect(text).toContain(en.signInRequiredNote);
    // Deny is fail-closed and rule-independent: the link stays usable.
    expect(text).toContain(`[${en.deny}](${DENY_URL})`);
  });

  test("rule {min:n}: quorum line, sign-in wording, deny stays", () => {
    const text = renderApprovalNotification({
      messages: en,
      tool: "payments/refund",
      needed: 2,
      received: 1,
      rule: { approvers: { min: 2 }, scopes: [] },
      approveUrl: APPROVE_URL,
      denyUrl: DENY_URL,
    });
    expect(text).toContain("1 of 2");
    expect(text).toContain(en.approvalProgressHeading ?? "Approval progress");
    expect(text).not.toContain(APPROVE_URL);
    expect(text).toContain(en.signInRequired);
    expect(text).toContain(`[${en.deny}](${DENY_URL})`);
  });

  test("partial quorum under self renders the progress line with links", () => {
    const text = renderApprovalNotification({
      messages: en,
      tool: "reports/send",
      needed: 3,
      received: 2,
      rule: { approvers: "self", scopes: [] },
      approveUrl: APPROVE_URL,
      denyUrl: DENY_URL,
    });
    expect(text).toContain("2 of 3");
    expect(text).toContain(`[${en.approve}](${APPROVE_URL})`);
  });

  test("no URLs configured: plain pending text without links", () => {
    const text = renderApprovalNotification({
      messages: en,
      tool: "payments/refund",
      needed: 1,
      received: 0,
    });
    expect(text).toContain(en.approvalRequired);
    expect(text).not.toContain("](");
    expect(text).not.toContain(en.approvalSelfLinkNote);
  });

  test("empty tool falls back to the catalog label", () => {
    const text = renderApprovalNotification({
      messages: en,
      tool: "   ",
      needed: 1,
      received: 0,
    });
    expect(text).toContain(en.unnamedTool);
  });

  test("German locale renders the German catalog", () => {
    const text = renderApprovalNotification({
      messages: de,
      tool: "payments/refund",
      needed: 2,
      received: 1,
      rule: { approvers: { min: 2 }, scopes: [] },
      denyUrl: DENY_URL,
    });
    expect(text).toContain(de.approvalRequired);
    expect(text).toContain("von 2 Freigaben");
    expect(text).toContain(de.signInRequired);
    expect(text).toContain(`[${de.deny}](${DENY_URL})`);
    expect(text).not.toContain(en.signInRequired);
  });

  test("single-approval pending omits the progress line", () => {
    const text = renderApprovalNotification({
      messages: en,
      tool: "payments/refund",
      needed: 1,
      received: 0,
    });
    // "0 of 1" would be noise for the plain one-approver case.
    expect(text).not.toContain("0 of 1");
  });
});
