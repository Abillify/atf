// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** `globalSetup` for Vitest: workers inherit TMPDIR, the return value is the teardown. */
export { useTestTempDir as default } from "./temp-dir.ts";
