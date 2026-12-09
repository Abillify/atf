// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** TOOL_AUTHZ_ENGINE (ADR 0051): native by default, cedar on request, nothing else. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../index.js";
import { createToolAuthzLoader, TOOL_AUTHZ_FILE } from "../../graph/tool-authz-loader.js";

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

function engineFor(value: string | undefined): unknown {
  if (value === undefined) delete process.env["TOOL_AUTHZ_ENGINE"];
  else process.env["TOOL_AUTHZ_ENGINE"] = value;
  return (loadConfig() as { toolAuthzEngine?: string }).toolAuthzEngine;
}

describe("TOOL_AUTHZ_ENGINE", () => {
  test("unset and native leave the key undefined", () => {
    expect(engineFor(undefined)).toBeUndefined();
    expect(engineFor("")).toBeUndefined();
    expect(engineFor("native")).toBeUndefined();
    expect(engineFor(" NATIVE ")).toBeUndefined();
  });
  test("cedar selects Cedar", () => {
    expect(engineFor("cedar")).toBe("cedar");
    expect(engineFor("Cedar")).toBe("cedar");
  });
  test("anything else is a startup error", () => {
    // loadConfig exits the process on invalid input, so it runs in a child.
    const configModule = path.resolve(import.meta.dir, "../index.js");
    const child = Bun.spawnSync(["bun", "-e", `import { loadConfig } from ${JSON.stringify(configModule)}; loadConfig();`], {
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", TOOL_AUTHZ_ENGINE: "opa" },
      stderr: "pipe",
    });
    expect(child.exitCode).not.toBe(0);
    expect(child.stderr.toString()).toContain("TOOL_AUTHZ_ENGINE");
  });
});

describe("the loader with the cedar engine", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-cedar-loader-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const policy = { defaultAction: "allow", rules: [{ id: "no-refund", tool: "billing/refund", constraints: { amount: { max: 100 } }, action: "deny" }] };
  const call = (l: ReturnType<typeof createToolAuthzLoader>, amount: number) =>
    l.engine.evaluate("billing/refund", { amount }, { ssoToken: "t", executionId: "e" });

  test("decides through Cedar and picks up a changed file on reload", () => {
    fs.writeFileSync(path.join(dir, TOOL_AUTHZ_FILE), JSON.stringify(policy));
    const loader = createToolAuthzLoader(dir, undefined, { engine: "cedar" });
    expect(loader.hasPolicy).toBe(true);
    expect(call(loader, 500).allowed).toBe(false);
    expect(call(loader, 50).allowed).toBe(true);
    fs.writeFileSync(path.join(dir, TOOL_AUTHZ_FILE), JSON.stringify({ ...policy, rules: [{ ...policy.rules[0], constraints: { amount: { max: 1000 } } }] }));
    loader.reload();
    expect(call(loader, 500).allowed).toBe(true);
    expect(call(loader, 5000).allowed).toBe(false);
  });

  test("a policy Cedar cannot express denies everything and marks the policy stale", () => {
    fs.writeFileSync(path.join(dir, TOOL_AUTHZ_FILE), JSON.stringify({ ...policy, rules: [{ ...policy.rules[0], constraints: { amount: { max: 1.00001 } } }] }));
    const loader = createToolAuthzLoader(dir, undefined, { engine: "cedar" });
    expect(loader.policyStale).toBe(true);
    expect(call(loader, 1).allowed).toBe(false);
  });
});
