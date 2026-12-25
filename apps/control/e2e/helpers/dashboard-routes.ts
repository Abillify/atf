// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DASHBOARD_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "src",
  "app",
  "(dashboard)",
);

/**
 * Every dashboard page, read from the app directory so a spec cannot drift
 * from the routes that actually ship (a hard-coded list kept scanning a
 * removed page — its 404 also has a <main>, so the check passed silently).
 */
export const DASHBOARD_ROUTES: string[] = readdirSync(DASHBOARD_DIR, {
  recursive: true,
  encoding: "utf8",
})
  .filter((file) => file.endsWith("/page.tsx"))
  .map((file) => `/${file.slice(0, -"/page.tsx".length)}`)
  .sort();
