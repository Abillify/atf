"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * GovernancePostureCard (WS10-T07) — governance-posture tile for the
 * /security page: weighted score (0–100), the list of failed checks and a
 * documentation link per check.
 *
 * This is the GOVERNANCE posture (`GET /monitoring/posture`,
 * compliance/posture.ts in the runtime) — deliberately separate from the
 * red-team scores the SecurityPanel on the same page shows.
 */

import type React from "react";
import type { PostureCheck, PostureReport, PostureStatus } from "../types/posture";
import { Badge, Card, CardHeader, CardTitle } from "../lib/ui";
import type { BadgeVariant } from "../lib/ui";
import { translate, formatDateTime } from "../lib/i18n";
import { postureCheckDocUrl } from "../lib/posture-doc-links";

export interface GovernancePostureCardProps {
  report: PostureReport | null;
  isLoading?: boolean;
  error?: string | null;
}

const STATUS_BADGE: Record<PostureStatus, BadgeVariant> = {
  ok: "success",
  warn: "warning",
  fail: "destructive",
};

const STATUS_LABEL_KEY: Record<
  PostureStatus,
  "posturePanel.statusOk" | "posturePanel.statusWarn" | "posturePanel.statusFail"
> = {
  ok: "posturePanel.statusOk",
  warn: "posturePanel.statusWarn",
  fail: "posturePanel.statusFail",
};

/** Failed checks first, then warnings — the operator's work list. */
function failingChecks(checks: PostureCheck[]): PostureCheck[] {
  return checks.filter((c) => c.status !== "ok");
}

export function GovernancePostureCard({
  report,
  isLoading = false,
  error = null,
}: GovernancePostureCardProps): React.JSX.Element {
  const failing = report ? failingChecks(report.checks) : [];
  return (
    <Card data-testid="governance-posture-card">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>{translate("governancePosture.title")}</CardTitle>
        {report && (
          <Badge variant={STATUS_BADGE[report.status]}>
            {translate(STATUS_LABEL_KEY[report.status])}
          </Badge>
        )}
      </CardHeader>

      {error && <p className="mb-3 text-xs text-danger">{error}</p>}

      {isLoading && report === null ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {translate("governancePosture.loading")}
        </p>
      ) : report === null ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          {translate("governancePosture.empty")}
        </p>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
            <div>
              <p className="text-3xl font-semibold tabular-nums text-foreground">
                {report.score}
                <span className="text-base font-normal text-muted-foreground">
                  /100
                </span>
              </p>
              <p className="text-xs text-muted-foreground">
                {translate("governancePosture.scoreLabel")}
              </p>
            </div>
            <p className="text-xs text-muted-foreground">
              {translate("posturePanel.profile", {
                value: report.operationalProfile,
              })}
            </p>
            {report.generatedAt && (
              <p className="text-xs text-muted-foreground">
                {translate("posturePanel.generatedAt", {
                  value: formatDateTime(report.generatedAt),
                })}
              </p>
            )}
          </div>

          {failing.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {translate("governancePosture.allPassing")}
            </p>
          ) : (
            <ul className="space-y-2">
              {failing.map((check) => (
                <li
                  key={`${check.id}`}
                  className="flex flex-wrap items-start gap-2 rounded-md border border-border/60 px-3 py-2"
                >
                  <Badge variant={STATUS_BADGE[check.status]}>
                    {translate(STATUS_LABEL_KEY[check.status])}
                  </Badge>
                  <span className="font-mono text-xs text-foreground">
                    {check.id}
                  </span>
                  <span className="min-w-40 flex-1 text-xs text-muted-foreground">
                    {check.message}
                  </span>
                  <a
                    href={postureCheckDocUrl(check.id)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-primary underline"
                  >
                    {translate("governancePosture.docLink", {
                      check: check.id,
                    })}
                  </a>
                </li>
              ))}
            </ul>
          )}

          <p className="text-xs text-muted-foreground">
            <a
              href="/posture"
              className="text-primary underline"
            >
              {translate("governancePosture.allChecksLink")}
            </a>
          </p>
        </div>
      )}
    </Card>
  );
}
