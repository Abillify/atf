// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Documentation links for governance posture checks (WS10-T07).
 *
 * Every check id reported by `GET /monitoring/posture` has a dedicated
 * section in `docs/CAPABILITIES.md` (heading `#### Check: <id>`), so the
 * per-check documentation URL is derived from the id — no lookup table that
 * could drift when checks are added. `check:links` does not fetch absolute
 * URLs, so this stays network-independent in CI.
 */

/** Base URL of the capabilities documentation on the default branch. */
export const POSTURE_DOCS_BASE_URL =
  "https://github.com/Abillify/atf/blob/main/docs/CAPABILITIES.md";

/** Documentation URL for one posture check id (e.g. `evidence_key`). */
export function postureCheckDocUrl(id: string): string {
  return `${POSTURE_DOCS_BASE_URL}#check-${id}`;
}
