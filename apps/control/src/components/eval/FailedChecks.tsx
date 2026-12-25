"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { assertionText } from "../../lib/eval-checks";
import type { EvalAssertionResult } from "../../types/eval";

/** The checks a run did not pass, with the reason the Runtime gives. */
export function FailedChecks({ results = [] }: { results?: EvalAssertionResult[] }): React.JSX.Element | null {
  const failed = results.filter((r) => !r.passed);
  if (failed.length === 0) return null;
  return (
    <ul className="space-y-0.5 text-xs text-danger">
      {failed.map((r) => (
        <li key={assertionText(r.assertion)} className="break-words">
          ✗ {assertionText(r.assertion)}
          {r.detail !== undefined && ` (${r.detail})`}
        </li>
      ))}
    </ul>
  );
}
