// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Shared rendering of an approval presentation (ADR 0044, WS05-T26).
 *
 * The stateless 2026 router builds the `input_required` approval request and
 * the stateful transports build an elicitation form from the SAME policy-rule
 * `approval` block (title, message, fields) with the SAME template rendering,
 * so a person answers the same question on every surface. Everything here is
 * pure — no I/O, no store access.
 */

import type { AuthContext } from "../auth/context.ts";
import type { ApprovalPresentation } from "../config/schema.ts";
import type { GateEffectiveRule } from "./approver-rule.ts";

export const valueAt = (
  values: Record<string, unknown>,
  path: string,
): unknown => {
  let current: unknown = values;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
};

export function render(
  template: string,
  values: Record<string, unknown>,
): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key: string) => {
    const current = valueAt(values, key);
    return current === undefined || current === null ? "" : String(current);
  });
}

export const renderValue = (
  value: unknown,
  values: Record<string, unknown>,
): unknown => {
  if (typeof value === "string") {
    const whole = value.match(/^\{\{\s*([\w.-]+)\s*\}\}$/);
    return whole ? valueAt(values, whole[1] ?? "") : render(value, values);
  }
  if (Array.isArray(value)) return value.map((item) => renderValue(item, values));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        renderValue(v, values),
      ]),
    );
  return value;
};

/** The rendered approval presentation of a gated call. */
export interface RenderedApprovalPresentation {
  title: string;
  message: string;
  /** Rendered presentation fields (`{ name, label, value }`), if configured. */
  fields?: unknown;
}

/**
 * Render the policy rule's approval presentation against the call arguments,
 * the lookup result and the verified caller identity — the exact text the
 * 2026 `input_required` request carries, reused by the elicitation form so
 * both surfaces ask the same question.
 */
export function renderApprovalPresentation(input: {
  tool: string;
  args: Record<string, unknown>;
  presentation?: ApprovalPresentation | undefined;
  lookup?: Record<string, unknown> | undefined;
  ctx: Pick<AuthContext, "subject" | "username" | "scopes" | "claims">;
}): RenderedApprovalPresentation {
  const values = {
    args: input.args,
    lookup: input.lookup ?? {},
    auth: {
      subject: input.ctx.subject,
      username: input.ctx.username,
      scopes: input.ctx.scopes,
      claims: input.ctx.claims,
    },
  };
  const presentation = input.presentation;
  return {
    title: render(
      presentation?.title ?? `Approve ${input.tool}`,
      values,
    ),
    message: render(
      presentation?.message ?? `Approve execution of '${input.tool}'?`,
      values,
    ),
    ...(presentation?.fields
      ? { fields: renderValue(presentation.fields, values) }
      : {}),
  };
}

/**
 * Build the MCP elicitation form (`elicitation/create` parameters) for a
 * pending approval (ADR 0044 decision 1). The form shows the rendered
 * presentation and asks for a single `decision` enum; the quorum state is
 * appended to the message so the person sees what their voice does — under a
 * rule other than `self` it is their own vote only, never the whole quorum
 * (ADR 0060, WS05-T26). The field name is fixed so the answer maps to exactly
 * one vote; free-form answers are never interpreted as approval.
 */
export function buildApprovalElicitationForm(input: {
  presentation: RenderedApprovalPresentation;
  rule?: GateEffectiveRule | undefined;
}): { message: string; requestedSchema: Record<string, unknown> } {
  const { title, message, fields } = input.presentation;
  const fieldLines = Array.isArray(fields)
    ? (fields as Array<{ label?: unknown; value?: unknown }>)
        .filter((f) => f && typeof f.label === "string")
        .map((f) => `- ${String(f.label)}: ${String(f.value ?? "")}`)
    : [];
  const parts = [title, message];
  if (fieldLines.length > 0) parts.push(fieldLines.join("\n"));
  const rule = input.rule;
  if (rule !== undefined) {
    const needed =
      rule.approvers === "self" || rule.approvers === "other"
        ? 1
        : rule.approvers.min;
    if (rule.approvers === "self") {
      parts.push(
        "You requested this action and may approve or deny it yourself.",
      );
    } else {
      parts.push(
        needed > 1
          ? `This approval needs ${needed} distinct approvers. Your answer counts as your own approval only — it does not complete the quorum in this session.`
          : "This approval must be granted by someone other than the requester. Your answer counts as your own approval only.",
      );
    }
  }
  return {
    message: parts.join("\n\n"),
    requestedSchema: {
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
    },
  };
}
