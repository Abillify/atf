// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `nodeDefaults`: per-node-type defaults of a flow. Every node of the type
 * starts from the defaults and its own fields win (objects merge, arrays and
 * scalars replace, `null` drops the default key). `$include.patches` cannot do
 * this: it names single included nodes, never "all llm nodes".
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createFlowParserService, materializeFlowSource } from "../flow-parser.js";
import { applyNodeDefaults } from "../flow-parser/normalize.js";
import { resetFlowLoadFailures, validateFlowDefinition } from "../flow-parser/validate.js";

let tmpDir: string | undefined;
afterEach(() => {
  if (tmpDir !== undefined) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = undefined;
  resetFlowLoadFailures();
});

type Loose = Record<string, unknown>;

function workspace(flow: Loose, extra?: (dir: string) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-defaults-"));
  extra?.(dir);
  fs.writeFileSync(path.join(dir, "f.json"), JSON.stringify(flow));
  return dir;
}

async function load(dir: string, id = "f") {
  const service = createFlowParserService(dir);
  await service.start();
  const flow = service.getRegistry().get(id);
  const source = service.getRegistry().getSource?.(id);
  await service.stop();
  return { flow, source };
}

const TOOLS = ["vectorsearch/search", "vectorsearch/get", "docs/read"];
const baseFlow = (): Loose => ({
  id: "f",
  name: "F",
  nodeDefaults: {
    llm: { tools: TOOLS, config: { maxToolSteps: 3, toolArgs: { "docs/read": { limit: 5 } } }, systemPrompt: "Default prompt" },
  },
  nodes: [
    { id: "a", type: "llm" },
    { id: "b", type: "llm", tools: ["only/one"], config: { maxToolSteps: 8 } },
    { id: "c", type: "llm", systemPrompt: "Own prompt", config: { toolArgs: null } },
    { id: "r", type: "router" },
  ],
  edges: [
    { source: "a", target: "b" },
    { source: "b", target: "c" },
    { source: "c", target: "r" },
  ],
});

const byId = (nodes: ReadonlyArray<{ id: string }> | undefined, id: string) =>
  nodes?.find((n) => n.id === id) as Loose | undefined;

describe("applyNodeDefaults", () => {
  test("node wins: scalars and arrays replace, objects merge, null drops, other types untouched", () => {
    const raw = baseFlow();
    expect(applyNodeDefaults(raw)).toBeUndefined();
    expect("nodeDefaults" in raw).toBe(false);
    const nodes = raw.nodes as Loose[];
    expect(nodes[0]).toMatchObject({ id: "a", type: "llm", tools: TOOLS, systemPrompt: "Default prompt", config: { maxToolSteps: 3, toolArgs: { "docs/read": { limit: 5 } } } });
    expect(nodes[1]).toMatchObject({ tools: ["only/one"], config: { maxToolSteps: 8, toolArgs: { "docs/read": { limit: 5 } } } });
    expect(nodes[2]).toMatchObject({ systemPrompt: "Own prompt", config: { maxToolSteps: 3 } });
    expect(nodes[2]?.config).not.toHaveProperty("toolArgs");
    expect(nodes[3]).toEqual({ id: "r", type: "router" });
  });

  test("a second call is a no-op, and the defaults are not shared between nodes", () => {
    const raw = baseFlow();
    applyNodeDefaults(raw);
    const snapshot = structuredClone(raw);
    expect(applyNodeDefaults(raw)).toBeUndefined();
    expect(raw).toEqual(snapshot);
    const nodes = raw.nodes as Loose[];
    const first = nodes[0] as Loose;
    (first.tools as string[]).push("x/y");
    expect(nodes[3]).toEqual({ id: "r", type: "router" });
    expect(nodes[1]?.config).toMatchObject({ maxToolSteps: 8 });
  });

  test("a flow without nodeDefaults is untouched", () => {
    const raw: Loose = { id: "f", name: "F", nodes: [{ id: "a", type: "llm" }], edges: [] };
    const before = structuredClone(raw);
    expect(applyNodeDefaults(raw)).toBeUndefined();
    expect(raw).toEqual(before);
  });

  test("rejects malformed defaults", () => {
    expect(applyNodeDefaults({ nodeDefaults: [] })).toContain("must map node types");
    expect(applyNodeDefaults({ nodeDefaults: { llm: "x" } })).toContain("nodeDefaults.llm must be an object");
    expect(applyNodeDefaults({ nodeDefaults: { llm: { id: "z" } } })).toContain('must not set "id"');
    expect(applyNodeDefaults({ nodeDefaults: { llm: { type: "tool" } } })).toContain('must not set "type"');
    expect(applyNodeDefaults({ nodeDefaults: { " ": {} } })).toContain("empty node type");
  });

  test("a type no node has is ignored", () => {
    const raw: Loose = { nodeDefaults: { tool: { tools: ["a/b"] } }, nodes: [{ id: "a", type: "llm" }] };
    applyNodeDefaults(raw);
    expect(raw.nodes).toEqual([{ id: "a", type: "llm" }]);
  });
});

describe("validation and loading", () => {
  test("validateFlowDefinition expands the defaults, does not mutate its input, and rejects bad ones", () => {
    const raw = baseFlow();
    const result = validateFlowDefinition(raw);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(byId(result.data.nodes, "a")).toMatchObject({ tools: TOOLS });
      expect("nodeDefaults" in result.data).toBe(false);
    }
    expect("nodeDefaults" in raw).toBe(true);
    const bad = validateFlowDefinition({ ...baseFlow(), nodeDefaults: { llm: { id: "x" } } });
    expect(bad.success).toBe(false);
  });

  test("a loaded flow carries the effective nodes; the source form keeps the authoring shape", async () => {
    tmpDir = workspace(baseFlow());
    const { flow, source } = await load(tmpDir);
    expect(flow).toBeDefined();
    expect(byId(flow?.nodes, "a")).toMatchObject({ tools: TOOLS, systemPrompt: "Default prompt" });
    expect(byId(flow?.nodes, "b")).toMatchObject({ tools: ["only/one"] });
    expect(flow && "nodeDefaults" in flow).toBe(false);
    const src = source?.definition as Loose;
    expect(src.nodeDefaults).toBeDefined();
    expect(byId(src.nodes as Array<{ id: string }>, "a")).toEqual({ id: "a", type: "llm" });
  });

  test("materializing the source form gives the same nodes as loading the file", async () => {
    tmpDir = workspace(baseFlow());
    const { flow, source } = await load(tmpDir);
    const result = materializeFlowSource(source?.definition, tmpDir, "f.json");
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.nodes).toEqual(flow?.nodes ?? []);
  });

  test("nodes merged in from a sub-flow get the defaults too", async () => {
    tmpDir = workspace(
      {
        id: "f",
        name: "F",
        nodeDefaults: { llm: { config: { maxToolSteps: 5 } } },
        metadata: { $include: { subflows: ["subflows/s.json"] } },
        nodes: [{ id: "r", type: "router" }],
        edges: [{ source: "r", target: "sub" }],
      },
      (dir) => {
        fs.mkdirSync(path.join(dir, "subflows"));
        fs.writeFileSync(
          path.join(dir, "subflows", "s.json"),
          JSON.stringify({ nodes: [{ id: "sub", type: "llm" }], edges: [] }),
        );
      },
    );
    const { flow } = await load(tmpDir);
    expect(byId(flow?.nodes, "sub")).toMatchObject({ config: { maxToolSteps: 5 } });
  });

  test("prompt includes inside the defaults resolve; variables stay placeholders, as on a node written directly", async () => {
    tmpDir = workspace(
      {
        id: "f",
        name: "F",
        variables: { who: "Ada" },
        nodeDefaults: { llm: { systemPrompt: "Hi {{vars.who}}. #[[file:prompts/base.md]]" } },
        nodes: [{ id: "a", type: "llm" }],
        edges: [],
      },
      (dir) => {
        fs.mkdirSync(path.join(dir, "prompts"));
        fs.writeFileSync(path.join(dir, "prompts", "base.md"), "BASE RULES");
      },
    );
    const { flow } = await load(tmpDir);
    const prompt = byId(flow?.nodes, "a")?.systemPrompt;
    // The registered form keeps `{{vars.*}}` overridable per request, exactly
    // as for a prompt written on the node itself.
    expect(prompt).toBe("Hi {{vars.who}}. BASE RULES");
  });

  test("a model shortcut inside the defaults is expanded on every node of the type", async () => {
    tmpDir = workspace(
      {
        id: "f",
        name: "F",
        nodeDefaults: { llm: { llm: { shortcut: "fast" } } },
        nodes: [
          { id: "a", type: "llm" },
          { id: "b", type: "llm", llm: { parameters: { maxTokens: 64 } } },
        ],
        edges: [{ source: "a", target: "b" }],
      },
      (dir) => {
        fs.writeFileSync(
          path.join(dir, "model-shortcuts.yaml"),
          [
            "engines:",
            "  local: { provider: openai }",
            "modelPresets:",
            "  small: { model: example/small }",
            "shortcuts:",
            "  fast: { engine: local, model: small }",
            "",
          ].join("\n"),
        );
      },
    );
    const { flow } = await load(tmpDir);
    expect(flow).toBeDefined();
    expect(byId(flow?.nodes, "a")?.llm).toMatchObject({ provider: "openai", model: "example/small" });
    expect(byId(flow?.nodes, "b")?.llm).toMatchObject({ provider: "openai", model: "example/small", parameters: { maxTokens: 64 } });
    expect(byId(flow?.nodes, "a")?.llm).not.toHaveProperty("shortcut");
  });

  test("a flow whose defaults are malformed does not load", async () => {
    tmpDir = workspace({ ...baseFlow(), nodeDefaults: { llm: { type: "tool" } } });
    const { flow } = await load(tmpDir);
    expect(flow).toBeUndefined();
  });

  test("a flow without nodeDefaults loads exactly as before", async () => {
    const plain = baseFlow();
    delete plain.nodeDefaults;
    tmpDir = workspace(plain);
    const { flow } = await load(tmpDir);
    expect(byId(flow?.nodes, "a")).toEqual({ id: "a", type: "llm" });
  });
});
