// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Rocket.Chat approval notifications (WS05-T25, ADR 0060).
 *
 * A durable assistant run that waits on a tool approval surfaces the pending
 * decision in the Rocket.Chat room the run came from. The notification is a
 * pure function of the approval event so it stays testable and language-safe:
 * every string comes from the approval message catalog
 * (`../graph/approval-messages.ts`), same as the in-chat widget.
 *
 * Link semantics follow T10: a one-click decide link carries a capability
 * token, and a capability token satisfies the rule `self` ONLY. Under `other`
 * or `{ min: n }` the notification therefore must not present the approve
 * link as a working path — it tells the reviewer to sign in in Control
 * instead, while the deny link stays usable (denials are fail-closed and
 * never gated on the rule, see `denialEligible`).
 */

import type { ApprovalMessages } from "../graph/approval-messages.js";
import { formatMessage } from "../graph/approval-messages.js";
import type { ApprovalRequiredRule } from "../types/openai.js";

/** Inputs of {@link renderApprovalNotification}. */
export interface ApprovalNotificationInput {
  /** Catalog for the deployment locale (`approvalMessages(locale)`). */
  messages: ApprovalMessages;
  /** Tool the approval guards; rendered with the catalog fallback when empty. */
  tool: string;
  /** Approvals the rule needs in total (>= 1). */
  needed: number;
  /** Distinct eligible approvals recorded so far (>= 0). */
  received: number;
  /**
   * Effective approver rule. Absent means the deployment resolved no rule,
   * which is the service default `self` everywhere else — the links then
   * work as one-click decisions.
   */
  rule?: ApprovalRequiredRule;
  /** One-click approve URL, only when `APPROVAL_BASE_URL` is configured. */
  approveUrl?: string;
  /** One-click deny URL (same condition). */
  denyUrl?: string;
}

/** Whether the effective rule is plain `self` (a link can satisfy it). */
function ruleIsSelf(rule: ApprovalRequiredRule | undefined): boolean {
  // Absent rule = service default, which is `self` (see run-tool-callbacks
  // and the gate). Anything stricter needs a verified sign-in to approve.
  return rule === undefined || rule.approvers === "self";
}

/**
 * Render the Rocket.Chat notification for a pending (or partially approved)
 * tool approval. One message per approval, edited in place as the quorum
 * moves — the outbox upserts by approval id.
 */
export function renderApprovalNotification(
  input: ApprovalNotificationInput,
): string {
  const msg = input.messages;
  const toolLabel = input.tool.trim().length > 0 ? input.tool : msg.unnamedTool;
  const lines: string[] = [];
  lines.push(`⏳ **${msg.approvalRequired}:** \`${toolLabel}\``);
  if (input.needed > 1 || input.received > 0) {
    lines.push(
      "",
      `**${msg.approvalProgressHeading}**`,
      "",
      formatMessage(msg.approvalProgressNote, {
        tool: `\`${toolLabel}\``,
        received: String(input.received),
        needed: String(input.needed),
      }),
    );
  }
  if (ruleIsSelf(input.rule)) {
    // T10: under `self` the capability link is a complete decision path.
    const links: string[] = [];
    if (input.approveUrl !== undefined)
      links.push(`✅ [${msg.approve}](${input.approveUrl})`);
    if (input.denyUrl !== undefined)
      links.push(`🚫 [${msg.deny}](${input.denyUrl})`);
    if (links.length > 0) {
      lines.push("", links.join(" | "));
      lines.push("", msg.approvalSelfLinkNote);
    }
  } else {
    // T10: a link cannot satisfy `other` / `{ min: n }` — approving needs a
    // verified sign-in in Control. Deny stays possible from the room.
    lines.push("", `🔒 **${msg.signInRequired}**`);
    lines.push("", msg.signInRequiredNote);
    if (input.denyUrl !== undefined) {
      lines.push("", `🚫 [${msg.deny}](${input.denyUrl})`);
    }
  }
  return lines.join("\n");
}
