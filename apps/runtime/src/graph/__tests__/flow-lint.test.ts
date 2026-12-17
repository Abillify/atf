// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** `validate --lint` (T11.3): hints only; without the switch the output is unchanged. */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  lintFlow,
  REPEATED_LITERAL_MIN,
  REPEATED_LITERAL_MIN_LENGTH,
  REPEATED_TOOL_ARGS_MIN,
  REPEATED_TOOL_LIST_MIN,
} from "../flow-lint.js";
import { ToolAuthzPolicySchema } from "../tool-authz.js";
import { parseToolInventory } from "../../policy/policy-prove.js";

const LONG = ["a/1", "a/2", "a/3", "a/4"];
const flow = (nodes: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
  id: "f",
  name: "F",
  metadata: { version: "1.0.0" },
  nodes,
  edges: [],
  ...extra,
});
const rules = (findings: ReturnType<typeof lintFlow>) => findings.map((f) => f.rule);

describe("repeated-tool-list", () => {
  test("the same long list on two or more nodes, whatever the order", () => {
    const f = lintFlow(flow([{ id: "x", type: "llm", tools: LONG }, { id: "y", type: "llm", tools: [...LONG].reverse() }, { id: "z", type: "llm", tools: ["a/1"] }]));
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: "repeated-tool-list", path: "nodes[x,y]" });
    expect(f[0]?.message).toContain("nodeDefaults");
  });
  test("short lists, a single node and different lists do not count", () => {
    expect(REPEATED_TOOL_LIST_MIN).toBe(4);
    expect(lintFlow(flow([{ id: "x", type: "llm", tools: LONG.slice(0, 3) }, { id: "y", type: "llm", tools: LONG.slice(0, 3) }]))).toEqual([]);
    expect(lintFlow(flow([{ id: "x", type: "llm", tools: LONG }]))).toEqual([]);
    expect(lintFlow(flow([{ id: "x", type: "llm", tools: LONG }, { id: "y", type: "llm", tools: [...LONG.slice(0, 3), "b/9"] }]))).toEqual([]);
  });
});

describe("repeated-tool-args", () => {
  const node = (toolArgs: Record<string, Record<string, unknown>>) =>
    flow([{ id: "x", type: "llm", config: { toolArgs } }]);
  test("three exact entries of one server pinning the same argument and value", () => {
    const f = lintFlow(
      node({
        "vs/search": { collection: "docs" },
        "vs/get": { collection: "docs" },
        "vs/list": { collection: "docs", limit: 5 },
      }),
    );
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: "repeated-tool-args", path: "nodes[x].config.toolArgs" });
    expect(f[0]?.message).toContain('"vs/*"');
    // The message must explain the wildcard difference (declared arguments only).
    expect(f[0]?.message).toMatch(/declared|input schema/);
  });
  test("two entries, other servers, wildcard keys and differing values do not count", () => {
    expect(REPEATED_TOOL_ARGS_MIN).toBe(3);
    expect(
      lintFlow(node({ "vs/a": { collection: "docs" }, "vs/b": { collection: "docs" } })),
    ).toEqual([]);
    expect(
      lintFlow(
        node({ "vs/a": { collection: "docs" }, "vs/b": { collection: "docs" }, "crm/c": { collection: "docs" } }),
      ),
    ).toEqual([]);
    expect(
      lintFlow(
        node({ "vs/a": { collection: "docs" }, "vs/b": { collection: "docs" }, "vs/c": { collection: "other" } }),
      ),
    ).toEqual([]);
    // A server wildcard already in place is the fix, not a finding.
    expect(
      lintFlow(
        node({ "vs/*": { collection: "docs" }, "vs/a": { collection: "docs" }, "vs/b": { collection: "docs" }, "vs/c": { collection: "docs" } }),
      ),
    ).toEqual([]);
  });
  test("nested values compare by structure and one entry never counts twice", () => {
    expect(
      lintFlow(
        node({
          "vs/a": { filter: { tag: "x" } },
          "vs/b": { filter: { tag: "x" } },
          "vs/c": { filter: { tag: "y" } },
        }),
      ),
    ).toEqual([]);
    const f = lintFlow(
      node({
        "vs/a": { filter: { tag: "x" } },
        "vs/b": { filter: { tag: "x" } },
        "vs/c": { filter: { tag: "x" } },
      }),
    );
    expect(f).toHaveLength(1);
    expect(f[0]?.message).toContain("filter");
  });
});

describe("repeated-literal", () => {
  test("the same string five times across node configs, first three paths named", () => {
    const f = lintFlow(
      flow([
        { id: "a", type: "llm", config: { collection: "knowledge_base", other: 1 } },
        { id: "b", type: "llm", config: { queries: ["knowledge_base", "knowledge_base"] } },
        { id: "c", type: "retrieval", config: { nested: { collection: "knowledge_base" } } },
        { id: "d", type: "llm", config: { collection: "knowledge_base" } },
      ]),
    );
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: "repeated-literal" });
    expect(f[0]?.path).toBe(
      "nodes[a].config.collection, nodes[b].config.queries[0], nodes[b].config.queries[1]",
    );
    expect(f[0]?.message).toContain("knowledge_base");
    expect(f[0]?.message).toContain("5 times");
    // The hint must name both ways out: variables and template params.
    expect(f[0]?.message).toMatch(/variables/);
    expect(f[0]?.message).toMatch(/params/);
  });
  test("four occurrences, short strings and {{...}} expressions do not count", () => {
    expect(REPEATED_LITERAL_MIN).toBe(5);
    expect(REPEATED_LITERAL_MIN_LENGTH).toBe(3);
    const rep = (n: number, text = "knowledge_base") =>
      flow([{ id: "a", type: "llm", config: { list: Array.from({ length: n }, () => text) } }]);
    expect(lintFlow(rep(4))).toEqual([]);
    expect(lintFlow(rep(6, "ab"))).toEqual([]);
    // A string carrying a placeholder is parameterised already.
    expect(
      lintFlow(
        flow([
          { id: "a", type: "llm", config: { q: "{{vars.col}}", r: "{{vars.col}}", s: "{{vars.col}}", t: "{{vars.col}}", u: "{{vars.col}}" } },
        ]),
      ),
    ).toEqual([]);
  });
});

describe("rerank-budget", () => {
  const withRerank = flow([{ id: "r", type: "retrieval", config: { ragProfiles: { profiles: { p: [{ collection: "c", rerank: true }] } } } }]);
  test("explicit rerank: true without RERANK_TIME_BUDGET_MS", () => {
    expect(rules(lintFlow(withRerank, { env: {} }))).toEqual(["rerank-budget"]);
    expect(rules(lintFlow(withRerank, { env: { RERANK_TIME_BUDGET_MS: " " } }))).toEqual(["rerank-budget"]);
  });
  test("silent with the budget set, with rerank off, or with a rerank object", () => {
    expect(lintFlow(withRerank, { env: { RERANK_TIME_BUDGET_MS: "800" } })).toEqual([]);
    expect(lintFlow(flow([{ id: "r", type: "retrieval", config: { rerank: false } }]), { env: {} })).toEqual([]);
    expect(lintFlow(flow([{ id: "r", type: "retrieval", config: { rerank: { topN: 5 } } }]), { env: {} })).toEqual([]);
  });
});

describe("missing-version", () => {
  test("flagged without metadata.version, quiet with any", () => {
    expect(rules(lintFlow({ id: "f", name: "F", nodes: [], edges: [] }))).toEqual(["missing-version"]);
    expect(rules(lintFlow({ id: "f", name: "F", metadata: {}, nodes: [], edges: [] }))).toEqual(["missing-version"]);
    expect(lintFlow(flow([]))).toEqual([]);
  });
});

describe("unused-node-defaults", () => {
  test("a type no node has", () => {
    const f = lintFlow(flow([{ id: "x", type: "llm" }], { nodeDefaults: { llm: { tools: [] }, tool: { tools: [] } } }));
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: "unused-node-defaults", path: "nodeDefaults.tool" });
  });
});

describe("untrusted-write-tool", () => {
  const inventory = parseToolInventory({
    tools: [
      { id: "crm/read", annotations: { readOnlyHint: true } },
      { id: "crm/write", annotations: { readOnlyHint: false } },
      { id: "crm/unknown-annotations" },
    ],
  });
  const withRetrieval = (tools: string[], extra: Record<string, unknown> = {}) =>
    flow([{ id: "r", type: "retrieval" }, { id: "w", type: "llm", tools }], extra);
  const authz = (argumentRules: boolean) =>
    ToolAuthzPolicySchema.parse({
      rules: [{ id: "w", tool: "crm/write", action: "allow", ...(argumentRules ? { argumentRules: [{ arg: "to", requireOrigin: "trusted" }] } : {}) }],
    });

  test("a write tool next to retrieval without argumentRules", () => {
    const f = lintFlow(withRetrieval(["crm/write"]), { tools: inventory });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: "untrusted-write-tool", path: "nodes[w]" });
    expect(f[0]?.message).toContain("crm/write");
  });
  test("a tool without read-only annotation counts as a write tool; read-only does not", () => {
    expect(lintFlow(withRetrieval(["crm/unknown-annotations"]), { tools: inventory })).toHaveLength(1);
    expect(lintFlow(withRetrieval(["crm/read"]), { tools: inventory })).toEqual([]);
  });
  test("server globs expand against the inventory", () => {
    const f = lintFlow(withRetrieval(["crm/*"]), { tools: inventory });
    expect(f.map((x) => x.message.match(/write tool (\S+);/)?.[1]).sort()).toEqual(["crm/unknown-annotations", "crm/write"]);
  });
  test("argumentRules on a matching policy rule cover the tool", () => {
    expect(lintFlow(withRetrieval(["crm/write"]), { tools: inventory, toolAuthz: authz(true) })).toEqual([]);
    expect(lintFlow(withRetrieval(["crm/write"]), { tools: inventory, toolAuthz: authz(false) })).toHaveLength(1);
  });
  test("no retrieval node, no inventory, or an unknown tool: no finding", () => {
    expect(lintFlow(flow([{ id: "w", type: "llm", tools: ["crm/write"] }]), { tools: inventory })).toEqual([]);
    expect(lintFlow(withRetrieval(["crm/write"]))).toEqual([]);
    expect(lintFlow(withRetrieval(["other/tool"]), { tools: inventory })).toEqual([]);
  });
  test("tools that come from nodeDefaults count", () => {
    const f = lintFlow(
      flow([{ id: "r", type: "retrieval" }, { id: "w", type: "llm" }], { nodeDefaults: { llm: { tools: ["crm/write"] } } }),
      { tools: inventory },
    );
    expect(rules(f)).toEqual(["untrusted-write-tool"]);
  });
});

describe("lintFlow on odd input", () => {
  test("non-objects and flows without nodes", () => {
    expect(lintFlow(null)).toEqual([]);
    expect(lintFlow([])).toEqual([]);
    expect(rules(lintFlow({ id: "f" }))).toEqual(["missing-version"]);
  });
});

describe("validate --lint", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const cli = path.resolve(import.meta.dir, "../../../scripts/cli.ts");
  const run = (args: string[]) => {
    const p = Bun.spawnSync(["bun", "run", cli, "validate", ...args], {
      cwd: dir,
      env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: p.exitCode, out: p.stdout.toString() };
  };
  const setup = () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-lint-"));
    fs.writeFileSync(
      path.join(dir, "f.json"),
      JSON.stringify({
        id: "f",
        name: "F",
        nodes: [
          { id: "r", type: "retrieval" },
          { id: "a", type: "llm", tools: ["crm/write", "x/1", "x/2", "x/3"] },
          { id: "b", type: "llm", tools: ["crm/write", "x/1", "x/2", "x/3"] },
        ],
        edges: [{ source: "r", target: "a" }, { source: "a", target: "b" }],
      }),
    );
    fs.writeFileSync(path.join(dir, "tools.json"), JSON.stringify({ tools: [{ id: "crm/write", annotations: { readOnlyHint: false } }] }));
    return path.join(dir, "f.json");
  };

  test("without --lint the output carries no lint hint; with it the hints are warnings and the exit code is unchanged", () => {
    const file = setup();
    const plain = run([file]);
    expect(plain.out).not.toContain("[lint ");
    const linted = run([file, "--lint", "--tools", path.join(dir as string, "tools.json")]);
    expect(linted.code).toBe(plain.code);
    expect(linted.out).toContain("[lint repeated-tool-list]");
    expect(linted.out).toContain("[lint missing-version]");
    expect(linted.out).toContain("[lint untrusted-write-tool]");
    // The same validation result: only the warning count differs.
    expect(linted.out.replace(/, \d+ warning\(s\)/, "")).toContain("valid");
  });

  test("--lint without an inventory says that the write-tool rule is skipped", () => {
    const file = setup();
    const linted = run([file, "--lint"]);
    expect(linted.out).toContain("write-tool rule needs a tool inventory");
    expect(linted.out).not.toContain("[lint untrusted-write-tool]");
  });
});
