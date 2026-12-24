// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { translate } from "../lib/i18n";
import { Skeleton } from "../lib/ui";

/** Route loading state in the shape of a `PageShell` page. */
export function PageSkeleton(): React.JSX.Element {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={translate("queryState.loading")}
      className="mx-auto w-full max-w-screen-2xl space-y-6 p-4 sm:p-6"
    >
      <Skeleton width="w-56" height="h-7" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} height="h-24" />
        ))}
      </div>
      <Skeleton height="h-64" />
    </div>
  );
}
