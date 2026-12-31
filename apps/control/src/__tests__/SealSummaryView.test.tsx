// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";
import type { SealResult } from "@atf/answer-seal";
import { SealSummaryView } from "../components/ReceiptsPanel";

const verified: SealResult = {
  verdict: "verified",
  signatureValid: true,
  answerMatches: null,
  kid: "k1",
  summary: {
    receiptId: "r1",
    executionId: "e1",
    flowId: "f",
    flowVersion: "1.0.0",
    status: "completed",
    finishedAt: "2026-12-30T10:00:00Z",
    models: ["m"],
    sources: [{ collection: "handbook", retrieved: 3, chunkIds: ["a", "b"] }],
    piiTokenized: 2,
    piiByType: { email: 2 },
    approvals: [{ tool: "crm/send_email", approved: false, approver: null, timedOut: true }],
    toolCalls: 1,
    policyHashes: {},
    groundedRatio: 0.5,
  },
};

describe("SealSummaryView", () => {
  test("shows sources, pseudonymised values, approvals and grounding of a verified receipt", () => {
    render(<SealSummaryView seal={verified} />);
    const box = screen.getByTestId("answer-seal");
    expect(box.textContent).toContain("handbook");
    expect(box.textContent).toContain("2 passages");
    expect(box.textContent).toContain("email 2");
    expect(box.textContent).toContain("crm/send_email");
    expect(box.textContent).toContain("50 %");
  });
  test("an invalid receipt shows no content", () => {
    render(<SealSummaryView seal={{ verdict: "invalid", signatureValid: false, answerMatches: null, kid: null, error: "signature does not verify" }} />);
    const box = screen.getByTestId("answer-seal");
    expect(box.textContent).toContain("signature does not verify");
    expect(box.textContent).not.toContain("handbook");
  });
});
