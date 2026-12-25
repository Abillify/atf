// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { render, screen } from "@testing-library/react";
import { describe, test, expect } from "vitest";
import { ApprovalRulesPanel } from "../components/ApprovalRulesPanel";
import type {
  ApprovalRuleReport,
  ApprovalRuleToolView,
} from "../types/control";

/**
 * Fixtures are deliberately generic (no customer, tenant or flow reference) so
 * the test runs without private deployment material.
 */
const entry = (over: Partial<ApprovalRuleToolView> = {}): ApprovalRuleToolView => ({
  tool: "demo-mcp/case_lookup",
  gated: false,
  rule: { approvers: "self", scopes: [] },
  fromServiceDefault: true,
  declarations: [],
  ...over,
});

const report = (entries: ApprovalRuleToolView[]): ApprovalRuleReport => ({
  serviceDefault: { approvers: "self", scopes: [] },
  globalPatterns: [],
  entries,
});

describe("ApprovalRulesPanel", () => {
  test("shows a loading note while the first report is pending", () => {
    render(<ApprovalRulesPanel report={null} isLoading={true} />);
    expect(screen.getByText("Loading approval rules…")).toBeInTheDocument();
  });

  test("explains a 501 instead of an empty table", () => {
    render(<ApprovalRulesPanel report={null} available={false} />);
    expect(
      screen.getByText("This runtime does not expose the approval rule report."),
    ).toBeInTheDocument();
  });

  test("shows an empty state when no tools are known", () => {
    render(<ApprovalRulesPanel report={report([])} />);
    expect(
      screen.getByText("No tools are known to this runtime."),
    ).toBeInTheDocument();
  });

  test("renders the service default and one row per tool", () => {
    render(
      <ApprovalRulesPanel
        report={report([
          entry(),
          entry({
            tool: "billing/refund",
            gated: true,
            rule: { approvers: { min: 2 }, scopes: ["approvals:write"] },
            fromServiceDefault: false,
            declarations: [
              {
                origin: "node",
                path: "billing-flow/refund",
                pattern: "billing/refund",
                rule: { approvers: { min: 2 }, scopes: [] },
              },
            ],
          }),
          entry({
            tool: "crm/send_email",
            gated: true,
            // A bare "requires approval" carries no rule of its own, so the
            // service default decides it — the marker has to say so.
            fromServiceDefault: true,
            declarations: [
              { origin: "global", path: "APPROVAL_REQUIRE_TOOLS", pattern: "crm/*" },
            ],
          }),
        ])}
      />,
    );
    expect(screen.getByText("Service default: self")).toBeInTheDocument();
    expect(screen.getByText("demo-mcp/case_lookup")).toBeInTheDocument();
    expect(screen.getByText("billing/refund")).toBeInTheDocument();
    // The gated row shows its effective rule and where it was declared.
    expect(screen.getByText("min 2")).toBeInTheDocument();
    expect(screen.getByText("approvals:write")).toBeInTheDocument();
    expect(screen.getByText("billing-flow/refund")).toBeInTheDocument();
    // The ungated row says so.
    expect(screen.getByText("not gated")).toBeInTheDocument();
    // A gated call with no rule of its own is marked as default-decided.
    expect(screen.getByText("crm/send_email")).toBeInTheDocument();
    expect(screen.getByText("service default")).toBeInTheDocument();
  });

  test("an error is surfaced next to the title", () => {
    render(<ApprovalRulesPanel report={null} error="HTTP 500" />);
    expect(screen.getByRole("alert")).toHaveTextContent("HTTP 500");
  });
});
