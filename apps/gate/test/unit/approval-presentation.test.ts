// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Pure approval presentation rendering (ADR 0044, WS05-T26): the stateless
 * router and the stateful elicitation form render the SAME policy-rule
 * presentation, and the elicitation form states what the person's own voice
 * does under each approver rule.
 */
import { describe, expect, it } from "bun:test";
import {
  buildApprovalElicitationForm,
  render,
  renderApprovalPresentation,
  renderValue,
  valueAt,
} from "../../src/mcp/approval-presentation.ts";

const ctx = { subject: "alice", username: "alice", scopes: ["tools:read"], claims: {} };

describe("approval presentation rendering", () => {
  it("resolves dotted paths and renders templates", () => {
    const values = { args: { order: { id: 7 } }, lookup: { customer: "ACME" } };
    expect(valueAt(values, "args.order.id")).toBe(7);
    expect(valueAt(values, "args.missing.deep")).toBeUndefined();
    expect(render("Order {{args.order.id}} for {{lookup.customer}}", values)).toBe(
      "Order 7 for ACME",
    );
    // Unknown placeholders render empty, never "{{...}}" leftovers.
    expect(render("A{{args.nope}}B", values)).toBe("AB");
  });

  it("renderValue maps whole-template strings to raw values", () => {
    const values = { args: { n: 42 } };
    expect(renderValue("{{args.n}}", values)).toBe(42);
    expect(renderValue("n={{args.n}}", values)).toBe("n=42");
    expect(renderValue(["{{args.n}}", { k: "{{args.n}}" }], values)).toEqual([
      42,
      { k: 42 },
    ]);
  });

  it("falls back to generic title/message without a rule presentation", () => {
    const rendered = renderApprovalPresentation({ tool: "send_invoice", args: {}, ctx });
    expect(rendered.title).toBe("Approve send_invoice");
    expect(rendered.message).toBe("Approve execution of 'send_invoice'?");
    expect(rendered.fields).toBeUndefined();
  });

  it("renders rule title, message and fields against args, lookup and auth", () => {
    const rendered = renderApprovalPresentation({
      tool: "send_invoice",
      args: { id: 7 },
      presentation: {
        title: "Rechnung {{args.id}}",
        message: "Sende an {{lookup.email}} als {{auth.username}}",
        fields: [{ name: "mail", label: "Empfänger", value: "{{lookup.email}}" }],
      },
      lookup: { email: "kunde@example.test" },
      ctx,
    });
    expect(rendered.title).toBe("Rechnung 7");
    expect(rendered.message).toBe("Sende an kunde@example.test als alice");
    expect(rendered.fields).toEqual([
      { name: "mail", label: "Empfänger", value: "kunde@example.test" },
    ]);
  });
});

describe("elicitation form builder", () => {
  const presentation = { title: "Approve send_invoice", message: "Send invoice 7?" };

  it("asks for exactly one decision enum", () => {
    const form = buildApprovalElicitationForm({ presentation });
    expect(form.requestedSchema).toEqual({
      type: "object",
      properties: {
        decision: {
          type: "string",
          title: "Decision",
          description: "Approve or deny this action.",
          enum: ["approve", "deny"],
        },
      },
      required: ["decision"],
    });
    expect(form.message).toContain("Approve send_invoice");
    expect(form.message).toContain("Send invoice 7?");
    // Without a rule there is no quorum hint.
    expect(form.message).not.toContain("approver");
  });

  it("self rule: the person may approve or deny themselves", () => {
    const form = buildApprovalElicitationForm({
      presentation,
      rule: { approvers: "self", scopes: [] },
    });
    expect(form.message).toContain(
      "You requested this action and may approve or deny it yourself.",
    );
  });

  it("other rule: own voice only, quorum elsewhere", () => {
    const form = buildApprovalElicitationForm({
      presentation,
      rule: { approvers: "other", scopes: ["approvals:resolve"] },
    });
    expect(form.message).toContain(
      "must be granted by someone other than the requester",
    );
    expect(form.message).toContain("your own approval only");
  });

  it("{min:n} rule: names the quorum size", () => {
    const form = buildApprovalElicitationForm({
      presentation,
      rule: { approvers: { min: 3 }, scopes: [] },
    });
    expect(form.message).toContain("needs 3 distinct approvers");
    expect(form.message).toContain("does not complete the quorum in this session");
  });

  it("renders presentation fields as label lines", () => {
    const form = buildApprovalElicitationForm({
      presentation: {
        ...presentation,
        fields: [{ label: "Empfänger", value: "kunde@example.test" }],
      },
    });
    expect(form.message).toContain("- Empfänger: kunde@example.test");
  });
});
