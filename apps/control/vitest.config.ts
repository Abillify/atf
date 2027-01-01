// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { defineConfig } from "vitest/config";

/** Public browser-like test environment for Control UI tests. */
export default defineConfig({
  test: {
    globals: true,
    environment: "jsdom",
    globalSetup: ["../../scripts/test-temp-dir/vitest-global-setup.ts"],
    setupFiles: ["./src/test-setup.ts"],
    // The Playwright specs under e2e/ run exclusively via `test:e2e`
    // (playwright test). Vitest must not collect them, otherwise the import of
    // @playwright/test fails.
    exclude: ["**/node_modules/**", "**/dist/**", "**/.next/**", "e2e/**"],
    // Req 9.11: enforce coverage thresholds so regressions fail every
    // `bun run test` (coverage is enabled by default). The lines threshold
    // sits just below the measured line coverage (about 76 %); statements,
    // branches and functions keep their earlier floors.
    coverage: {
      enabled: true,
      provider: "v8",
      reporter: ["text-summary", "lcov"],
      include: ["src/**"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/*.test.tsx",
        "src/__tests__/**",
        "src/test-setup.ts",
      ],
      thresholds: {
        statements: 50,
        branches: 45,
        functions: 45,
        lines: 75,
      },
    },
  },
});
