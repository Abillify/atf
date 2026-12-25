"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { translate } from "../lib/i18n";
import { Button } from "../lib/ui";

/** What browsers call a request that got no answer at all. */
const NO_ANSWER = /^(failed to fetch|load failed|networkerror|fetch failed)/i;

/**
 * Says that data could not be loaded. A list that failed to load must show this
 * instead of its empty state: "nothing is waiting" would be a false statement.
 */
export function LoadError({
  message,
  action = false,
  onRetry,
}: {
  message: string;
  /** Something was saved or started, not loaded. */
  action?: boolean;
  onRetry?: () => void;
}): React.JSX.Element {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger-border bg-danger-soft p-4 text-sm text-danger"
    >
      <span className="min-w-0 break-words">
        {NO_ANSWER.test(message)
          ? translate(action ? "queryState.actionNoAnswer" : "queryState.noAnswer")
          : translate(action ? "queryState.actionFailed" : "queryState.failed", { message })}
      </span>
      {onRetry !== undefined && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          {translate("queryState.retry")}
        </Button>
      )}
    </div>
  );
}
