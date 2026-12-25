// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for PLUGINS_SANDBOX=true: plugin code runs in the Worker only, and a
 * plugin the Worker cannot load is skipped instead of run in this process.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FlowNode } from "../../types/flow.js";
import type { AgentState } from "../graph-engine.js";
import { loadHandlerPlugins, type PluginLoadResult } from "../handler-loader.js";
import { NodeHandlerRegistry } from "../node-handler-registry.js";

const RUNTIME_DIR = path.resolve(import.meta.dir, "../../..");
const host = globalThis as Record<string, unknown>;

let dir: string;
let registry: NodeHandlerRegistry;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-plugin-sandbox-"));
  registry = new NodeHandlerRegistry();
  host.__pluginRanInHost = undefined;
  process.env.SANDBOX_TEST_SECRET = "host-secret";
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete host.__pluginRanInHost;
  delete process.env.SANDBOX_TEST_SECRET;
});

/** Writes a plugin that leaves a mark in whichever global scope runs it. */
const writePlugin = (name: string, body: string): void => {
  fs.writeFileSync(path.join(dir, name), `globalThis.__pluginRanInHost = true;\n${body}`, "utf8");
};

const load = (sandboxTimeoutMs = 5_000): Promise<PluginLoadResult> =>
  loadHandlerPlugins(registry, dir, undefined, { allowlist: ["*"], sandbox: true, sandboxTimeoutMs });

const call = async (type: string): Promise<Record<string, unknown>> => {
  const reg = registry.get(type);
  if (reg === undefined) throw new Error(`${type} is not registered`);
  const node = { id: "n1", type } as unknown as FlowNode;
  const handler = reg.factory(node, { nodeMap: new Map([[node.id, node]]) } as never);
  return (await handler({} as AgentState)) as Record<string, unknown>;
};

describe("plugin sandbox", () => {
  test("runs plugin code in the worker only, without the host environment", async () => {
    writePlugin(
      "probe.mjs",
      `const make = (type) => ({ type, emitsLifecycle: true, factory: (node) => async () => ({
         type: node.type, secret: process.env.SANDBOX_TEST_SECRET ?? null }) });
       export const nodeTypes = [make("one"), make("two")];`,
    );
    expect(await load()).toEqual({ loaded: ["one", "two"], failed: [] });
    expect(host.__pluginRanInHost).toBeUndefined();
    expect(await call("one")).toEqual({ type: "one", secret: null });
    expect(await call("two")).toEqual({ type: "two", secret: null });
  });

  const rejected: [string, string, RegExp][] = [
    ["throws while loading", `throw new Error("boom");`, /boom/],
    ["never finishes loading", "await new Promise(() => {});", /timed out/],
    ["blocks its thread", "while (true) {}", /timed out/],
    ["only exports register()", "export function register() {}", /no nodeType/],
  ];
  for (const [label, body, reason] of rejected) {
    test(`skips a plugin that ${label}, without running it in the host`, async () => {
      writePlugin("bad.mjs", body);
      const result = await load(1_000);
      expect(result.loaded).toEqual([]);
      expect(result.failed.join()).toMatch(reason);
      expect(host.__pluginRanInHost).toBeUndefined();
    });
  }

  test("skips the plugin when there is no Worker API", async () => {
    writePlugin("ok.mjs", `export const nodeType = { type: "ok", emitsLifecycle: true, factory: () => () => ({}) };`);
    const original = host.Worker;
    host.Worker = undefined;
    try {
      const result = await load();
      expect(result.loaded).toEqual([]);
      expect(result.failed.join()).toMatch(/Worker API not available/);
      expect(host.__pluginRanInHost).toBeUndefined();
    } finally {
      host.Worker = original;
    }
  });

  test("a handler error reaches the caller", async () => {
    writePlugin(
      "err.mjs",
      `export default { type: "err", emitsLifecycle: true, factory: () => () => { throw new Error("handler boom"); } };`,
    );
    await load();
    // Not `expect().rejects`: it holds up the worker's messages in Bun 1.4.
    const error = await call("err").catch((err: unknown) => err);
    expect(String(error)).toContain("handler boom");
  });

  // The bundle once lacked the worker, so every plugin ran in the host.
  test("the build script bundles the worker where the bundled loader finds it", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, "package.json"), "utf8")) as {
      scripts: { build: string };
    };
    expect(pkg.scripts.build).toContain("./src/graph/plugin-sandbox-worker.ts");

    writePlugin(
      "probe.mjs",
      `export const nodeType = { type: "probe", emitsLifecycle: true, factory: () => async () => ({
         secret: process.env.SANDBOX_TEST_SECRET ?? null }) };`,
    );
    const src = path.join(dir, "src");
    fs.mkdirSync(path.join(src, "graph"), { recursive: true });
    const loader = JSON.stringify(path.join(RUNTIME_DIR, "src/graph/handler-loader.ts"));
    const worker = JSON.stringify(path.join(RUNTIME_DIR, "src/graph/plugin-sandbox-worker.ts"));
    fs.writeFileSync(path.join(src, "graph/plugin-sandbox-worker.ts"), `import ${worker};`);
    fs.writeFileSync(
      path.join(src, "index.ts"),
      `import { loadHandlerPlugins } from ${loader};
       const regs = [];
       const result = await loadHandlerPlugins({ register: (r) => regs.push(r) }, process.argv[2], undefined,
         { allowlist: ["*"], sandbox: true, sandboxTimeoutMs: 5000 });
       const patch = await regs[0]?.factory({ id: "n", type: "probe" })({});
       console.log(JSON.stringify({ result, patch, inHost: globalThis.__pluginRanInHost ?? false }));
       process.exit(0);`,
    );
    const out = path.join(dir, "dist");
    const build = Bun.spawnSync([
      process.execPath, "build", path.join(src, "index.ts"), path.join(src, "graph/plugin-sandbox-worker.ts"),
      "--outdir", out, "--target", "bun",
    ]);
    expect(build.exitCode).toBe(0);
    const run = Bun.spawnSync([process.execPath, path.join(out, "index.js"), dir], { env: { ...process.env } });
    expect(JSON.parse(run.stdout.toString())).toEqual({
      result: { loaded: ["probe"], failed: [] },
      patch: { secret: null },
      inHost: false,
    });
  });
});
