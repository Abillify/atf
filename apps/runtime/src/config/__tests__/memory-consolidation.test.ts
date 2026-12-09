// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** MEMORY_CONSOLIDATION (ADR 0052): off by default, on on request, nothing else. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { loadConfig } from "../index.js";

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

function modeFor(value: string | undefined): unknown {
  if (value === undefined) delete process.env["MEMORY_CONSOLIDATION"];
  else process.env["MEMORY_CONSOLIDATION"] = value;
  return (loadConfig() as { memoryConsolidation?: string }).memoryConsolidation;
}

describe("MEMORY_CONSOLIDATION", () => {
  test("unset and off leave the key undefined", () => {
    expect(modeFor(undefined)).toBeUndefined();
    expect(modeFor("")).toBeUndefined();
    expect(modeFor("off")).toBeUndefined();
    expect(modeFor(" OFF ")).toBeUndefined();
  });
  test("on enables it", () => {
    expect(modeFor("on")).toBe("on");
    expect(modeFor("On")).toBe("on");
  });
  test("anything else is a startup error", () => {
    const configModule = path.resolve(import.meta.dir, "../index.js");
    const child = Bun.spawnSync(["bun", "-e", `import { loadConfig } from ${JSON.stringify(configModule)}; loadConfig();`], {
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", MEMORY_CONSOLIDATION: "maybe" },
      stderr: "pipe",
    });
    expect(child.exitCode).not.toBe(0);
    expect(child.stderr.toString()).toContain("MEMORY_CONSOLIDATION");
  });
});
