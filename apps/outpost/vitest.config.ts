// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    globalSetup: ["../../scripts/test-temp-dir/vitest-global-setup.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
