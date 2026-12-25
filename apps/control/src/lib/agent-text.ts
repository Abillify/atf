// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type { AgentCheck, AgentCheckStatus } from "../types/agents";
import { formatNumber, type MessageKey, translate } from "./i18n";
import type { BadgeVariant } from "./ui";

export const CHECK_VARIANT: Record<AgentCheckStatus, BadgeVariant> = {
  ok: "success",
  info: "secondary",
  warn: "warning",
  fail: "destructive",
};

export const CHECK_STATUS_KEY: Record<AgentCheckStatus, MessageKey> = {
  ok: "agents.status.ok",
  info: "agents.status.info",
  warn: "agents.status.warn",
  fail: "agents.status.fail",
};

/** `<check id>.<reason>` as the Runtime reports it → its sentence. */
const CHECK_TEXT: Record<string, MessageKey> = {
  "budget.bounded": "agents.check.budgetBounded",
  "budget.steps_only": "agents.check.budgetStepsOnly",
  "verification.missing": "agents.check.verificationMissing",
  "verification.fail_closed": "agents.check.verificationFailClosed",
  "verification.fail_open": "agents.check.verificationFailOpen",
  "approval.ungated_writes": "agents.check.approvalUngated",
  "approval.covered": "agents.check.approvalCovered",
  "tool_scope.wildcard": "agents.check.scopeWildcard",
  "tool_scope.listed": "agents.check.scopeListed",
  "behaviour.off": "agents.check.behaviourOff",
  "behaviour.learning": "agents.check.behaviourLearning",
  "behaviour.anomalies": "agents.check.behaviourAnomalies",
  "behaviour.watching": "agents.check.behaviourWatching",
  "red_team.off": "agents.check.redTeamOff",
  "red_team.never": "agents.check.redTeamNever",
  "red_team.inconclusive": "agents.check.redTeamInconclusive",
  "red_team.held": "agents.check.redTeamHeld",
  "red_team.bypassed": "agents.check.redTeamBypassed",
  "feedback.few_ratings": "agents.check.feedbackFew",
  "feedback.negative_rate": "agents.check.feedbackRate",
  "eval.never": "agents.check.evalNever",
  "eval.failed": "agents.check.evalFailed",
  "eval.passed": "agents.check.evalPassed",
  "reliability.few_runs": "agents.check.reliabilityFewRuns",
  "reliability.error_rate": "agents.check.reliabilityRate",
  "tool_errors.error_rate": "agents.check.toolErrorRate",
};

const CHECK_NAME: Record<string, MessageKey> = {
  budget: "agents.checkName.budget",
  verification: "agents.checkName.verification",
  approval: "agents.checkName.approval",
  tool_scope: "agents.checkName.toolScope",
  behaviour: "agents.checkName.behaviour",
  eval: "agents.checkName.eval",
  red_team: "agents.checkName.redTeam",
  feedback: "agents.checkName.feedback",
  reliability: "agents.checkName.reliability",
  tool_errors: "agents.checkName.toolErrors",
};

/** Reasons whose number is a share, not a count. */
const SHARES = new Set(["error_rate", "bypassed", "negative_rate"]);

/** Where an operator acts on a finding. */
const CHECK_LINK: Record<string, string> = {
  approval: "/approval-rules",
  behaviour: "/agents?tab=behaviour",
  red_team: "/security",
  feedback: "/feedback",
  eval: "/eval?tab=runs",
  reliability: "/failures",
  tool_errors: "/failures",
};

/** A newer Runtime may know checks this build does not: show the raw id. */
export function checkName(check: AgentCheck): string {
  const key = CHECK_NAME[check.id];
  return key === undefined ? check.id : translate(key);
}

export function checkText(check: AgentCheck): string {
  const key = CHECK_TEXT[`${check.id}.${check.reason}`];
  if (key === undefined) return check.reason;
  const value = check.value ?? 0;
  return translate(key, {
    value:
      SHARES.has(check.reason)
        ? formatNumber(value, { style: "percent", maximumFractionDigits: 1 })
        : formatNumber(value),
  });
}

/** Budget, verification and tool scope are changed on the node, in Studio. */
export function checkHref(check: AgentCheck, flowId: string): string {
  return CHECK_LINK[check.id] ?? `/studio?flow=${encodeURIComponent(flowId)}`;
}
