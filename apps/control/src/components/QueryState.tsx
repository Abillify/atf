"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { translate } from "../lib/i18n";
import { Button, Skeleton } from "../lib/ui";

/**
 * Loading and error state of a page's main query (UI-STYLE-GUIDE.md §9). Data
 * already on screen stays there when a refresh fails; the error is shown above.
 */
export function QueryState<T>({
  query,
  children,
}: {
  query: UseQueryResult<T, Error>;
  children: (data: T) => React.ReactNode;
}): React.JSX.Element {
  return (
    <>
      {query.error && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger-border bg-danger-soft p-4 text-sm text-danger"
        >
          <span>{translate("queryState.failed", { message: query.error.message })}</span>
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            {translate("queryState.retry")}
          </Button>
        </div>
      )}
      {query.data !== undefined
        ? children(query.data)
        : !query.error && (
            <div role="status" aria-busy="true" aria-label={translate("queryState.loading")} className="space-y-3">
              <Skeleton height="h-20" />
              <Skeleton height="h-40" />
            </div>
          )}
    </>
  );
}
