// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Preload for `bun test` (`[test] preload` in a workspace's bunfig.toml). */
import { afterAll } from "bun:test";
import { useTestTempDir } from "./temp-dir.ts";

// In a preload, afterAll runs once, after the last test file.
afterAll(useTestTempDir());
