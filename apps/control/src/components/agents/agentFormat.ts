// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { formatNumber } from "../../lib/i18n";

/** "700 ms", "2.4 s"; a dash when nothing was measured. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "–";
  return ms < 1000
    ? `${formatNumber(ms)} ms`
    : `${formatNumber(ms / 1000, { maximumFractionDigits: 1 })} s`;
}
