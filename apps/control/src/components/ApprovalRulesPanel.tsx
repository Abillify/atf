"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Effective approval rule per tool (ADR 0060 point 7). Operators
 * see WHICH rule every tool is decided under and WHERE each contributing
 * declaration lives — before a call ever reaches the gate. Read-only view of
 * `GET /monitoring/approval-rules`.
 */

import type React from "react";
import { ShieldCheck } from "lucide-react";
import type {
  ApprovalRuleDeclaration,
  ApprovalRuleReport,
  ApprovalRuleToolView,
  RequiredApproverRule,
} from "../types/control";
import {
  Badge,
  EmptyState,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeaderCell,
  TableRow,
} from "../lib/ui";
import { translate } from "../lib/i18n";
import { LoadError } from "./LoadError";

export interface ApprovalRulesPanelProps {
  report: ApprovalRuleReport | null;
  isLoading?: boolean;
  error?: string | null;
  /** False when the backend answers 501 (no rule state wired). */
  available?: boolean;
}

/** The human label of an approvers value: self / other / min N. */
function approversLabel(approvers: RequiredApproverRule["approvers"]): string {
  if (approvers === "self") return translate("approvalRulesPanel.ruleSelf");
  if (approvers === "other") return translate("approvalRulesPanel.ruleOther");
  return translate("approvalRulesPanel.ruleMin", { min: approvers.min });
}

/** Stricter rules get the louder badge, so the eye lands on `{min:n}` first. */
function ruleBadgeVariant(
  approvers: RequiredApproverRule["approvers"],
): "warning" | "secondary" | "outline" {
  if (typeof approvers === "object") return "warning";
  return approvers === "other" ? "secondary" : "outline";
}

function RuleCell({
  entry,
}: {
  entry: ApprovalRuleToolView;
}): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant={ruleBadgeVariant(entry.rule.approvers)}>
        {approversLabel(entry.rule.approvers)}
      </Badge>
      {entry.rule.scopes.map((scope) => (
        <Badge key={scope} variant="outline">
          {scope}
        </Badge>
      ))}
      {entry.fromServiceDefault ? (
        <span className="text-xs text-muted-foreground">
          {translate("approvalRulesPanel.fromServiceDefault")}
        </span>
      ) : null}
    </div>
  );
}

/** A stable, content-derived key for one declaration row. */
function declarationKey(d: ApprovalRuleDeclaration): string {
  return [
    d.origin,
    d.path,
    d.pattern ?? "",
    d.ruleId ?? "",
    d.rule ? JSON.stringify(d.rule) : "",
  ].join("|");
}

function DeclarationList({
  entry,
}: {
  entry: ApprovalRuleToolView;
}): React.JSX.Element {
  if (entry.declarations.length === 0) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  // Two sources can carry an identical declaration (the same pattern in a node
  // and the global list); collapse them so the operator sees each once.
  const unique = new Map<string, ApprovalRuleDeclaration>();
  for (const d of entry.declarations) {
    const key = declarationKey(d);
    if (!unique.has(key)) unique.set(key, d);
  }
  return (
    <ul className="space-y-0.5 text-xs">
      {[...unique.entries()].map(([key, d]) => (
        <li key={key} className="font-mono">
          {d.path}
          {d.rule !== undefined ? (
            <span className="ml-1 text-muted-foreground">
              ({approversLabel(d.rule.approvers)})
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function ApprovalRulesPanel({
  report,
  isLoading,
  error,
  available = true,
}: ApprovalRulesPanelProps): React.JSX.Element {
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">
          {translate("approvalRulesPanel.title")}
          {report !== null ? (
            <span className="font-normal text-muted-foreground">
              {" "}
              ({report.entries.length})
            </span>
          ) : null}
        </h2>
      </div>
      {error && <LoadError message={error} />}
      {error && report === null ? null : !available ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          {translate("approvalRulesPanel.notAvailable")}
        </p>
      ) : isLoading && report === null ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          {translate("approvalRulesPanel.loading")}
        </p>
      ) : report === null || report.entries.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title={translate("approvalRulesPanel.noTools")}
          description={translate(
            "approvalRulesPanel.noToolsDescription",
          )}
        />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            {translate("approvalRulesPanel.serviceDefault", {
              rule: approversLabel(report.serviceDefault.approvers),
            })}
            {report.globalPatterns.length > 0 ? (
              <>
                {" · "}
                {translate("approvalRulesPanel.globalPatterns", {
                  patterns: report.globalPatterns.join(", "),
                })}
              </>
            ) : null}
          </p>
          <Table caption={translate("approvalRulesPanel.tableCaption")}>
            <TableHead>
              <TableRow>
                <TableHeaderCell>
                  {translate("approvalRulesPanel.tool")}
                </TableHeaderCell>
                <TableHeaderCell>
                  {translate("approvalRulesPanel.rule")}
                </TableHeaderCell>
                <TableHeaderCell>
                  {translate("approvalRulesPanel.declaredIn")}
                </TableHeaderCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {report.entries.map((entry) => (
                <TableRow key={entry.tool}>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-sm font-semibold text-foreground">
                        {entry.tool}
                      </span>
                      {entry.annotations?.readOnlyHint === true ? (
                        <Badge variant="secondary">
                          {translate("approvalRulesPanel.readOnly")}
                        </Badge>
                      ) : null}
                      {entry.annotations?.destructiveHint === true ? (
                        <Badge variant="destructive">
                          {translate("approvalRulesPanel.destructive")}
                        </Badge>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell>
                    {entry.gated ? (
                      <RuleCell entry={entry} />
                    ) : (
                      <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        {translate("approvalRulesPanel.notGated")}
                        <Badge variant="outline">
                          {approversLabel(entry.rule.approvers)}
                        </Badge>
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    <DeclarationList entry={entry} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </section>
  );
}
