// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS21-T14 over the CLI: `validate --lint` compares the whole collected set
 * and reports `template-candidate` for two flows that are copies of each
 * other. Without `--lint` the output must stay unchanged, and template
 * instances (`extends`) must never produce the hint.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "..", "cli.ts");
const run = (...args: string[]) =>
  Bun.spawnSync(["bun", "run", cli, "validate", ...args], { stdout: "pipe", stderr: "pipe" });

let dir: string;

const flowYaml = (id: string, collection: string, model: string): string =>
  `id: ${id}
name: ${id}
metadata:
  version: 1.0.0
nodes:
  - id: retrieve
    type: retrieval
    config:
      collection: ${collection}
  - id: answer
    type: llm
    llm: { provider: openai, model: ${model} }
edges:
  - source: retrieve
    target: answer
`;

beforeEach(() => {
  // The temp dir name must not contain the rule name: validate prints file
  // paths, which would make the negative assertions match the path alone.
  dir = mkdtempSync(join(tmpdir(), "cli-validate-tcand-"));
  writeFileSync(join(dir, "model-shortcuts.yaml"), "shortcuts: {}\n");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("validate --lint template-candidate", () => {
  test("two copied flows are reported once, naming both files", () => {
    writeFileSync(join(dir, "acme.yaml"), flowYaml("acme-flow", "acme_docs", "gpt-4o"));
    writeFileSync(join(dir, "globex.yaml"), flowYaml("globex-flow", "globex_docs", "gpt-4o-mini"));
    const result = run(dir, "--lint");
    const out = result.stdout.toString();
    expect(out).toContain("[lint template-candidate]");
    expect(out).toContain("acme.yaml");
    expect(out).toContain("globex.yaml");
    // A hint never fails validation.
    expect(result.exitCode).toBe(0);
    // Reported once, attached to the first file of the pair only.
    expect(out.match(/\[lint template-candidate\]/g)).toHaveLength(1);
  });

  test("without --lint the hint does not appear", () => {
    writeFileSync(join(dir, "acme.yaml"), flowYaml("acme-flow", "acme_docs", "gpt-4o"));
    writeFileSync(join(dir, "globex.yaml"), flowYaml("globex-flow", "globex_docs", "gpt-4o"));
    const result = run(dir);
    expect(result.stdout.toString()).not.toContain("template-candidate");
    expect(result.exitCode).toBe(0);
  });

  test("structurally different flows stay quiet", () => {
    writeFileSync(join(dir, "a.yaml"), flowYaml("a-flow", "one", "gpt-4o"));
    writeFileSync(
      join(dir, "b.yaml"),
      `id: b-flow
name: b-flow
metadata:
  version: 1.0.0
nodes:
  - id: greet
    type: llm
    llm: { provider: openai, model: gpt-4o }
    tools: []
edges: []
`,
    );
    const result = run(dir, "--lint");
    expect(result.stdout.toString()).not.toContain("template-candidate");
    expect(result.exitCode).toBe(0);
  });

  test("two instances of one template do not produce the hint", () => {
    mkdirSync(join(dir, "templates"), { recursive: true });
    writeFileSync(
      join(dir, "templates", "t.template.yaml"),
      `template:
  id: t
  version: 1.0.0
  params:
    collection: { type: string, required: true }
flow:
  name: T
  nodes:
    - id: retrieve
      type: retrieval
      config:
        collection: "{{params.collection}}"
    - id: answer
      type: llm
      llm: { provider: openai, model: gpt-4o }
  edges:
    - source: retrieve
      target: answer
`,
    );
    const instance = (id: string, collection: string): string =>
      `id: ${id}
name: ${id}
metadata:
  version: 1.0.0
extends:
  template: t@^1
  params:
    collection: ${collection}
`;
    writeFileSync(join(dir, "acme.yaml"), instance("acme-flow", "acme_docs"));
    writeFileSync(join(dir, "globex.yaml"), instance("globex-flow", "globex_docs"));
    const result = run(dir, "--lint");
    expect(result.stdout.toString()).not.toContain("template-candidate");
    expect(result.exitCode).toBe(0);
  });
});
