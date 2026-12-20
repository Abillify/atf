// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `validate` on template instances (ADR 0075, WS21-T11): the CLI mirrors the
 * loader — a flow file with `extends` is expanded against
 * `<flowsDir>/templates/` before validation, so the release gate over a flows
 * directory checks what the runtime would register. A failed expansion is the
 * instance file's error, never a stack trace and never a silent pass.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateFlowFile } from "../cli.js";
import { clearTemplateRegistryCache } from "../../src/graph/flow-parser/template-registry.js";

let tmpDir: string | undefined;

function dir(): string {
  if (tmpDir === undefined) throw new Error("expected a temp dir");
  return tmpDir;
}

afterEach(() => {
  if (tmpDir !== undefined) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
  clearTemplateRegistryCache();
});

const TEMPLATE = {
  template: {
    id: "research-assistant",
    version: "1.0.0",
    params: {
      collection: { type: "string", required: true },
      tone: { type: "string", default: "neutral" },
    },
  },
  flow: {
    name: "Research Assistant",
    nodes: [
      { id: "retrieve", type: "retrieval", config: { collection: "{{params.collection}}" } },
      { id: "answer", type: "llm", systemPrompt: "Tone: {{params.tone}}" },
    ],
    edges: [{ source: "retrieve", target: "answer" }],
  },
};

function writeFixture(instance: Record<string, unknown>): string {
  mkdirSync(join(dir(), "templates"), { recursive: true });
  writeFileSync(join(dir(), "templates", "research.template.json"), JSON.stringify(TEMPLATE));
  const filePath = join(dir(), "instance.json");
  writeFileSync(filePath, JSON.stringify(instance));
  return filePath;
}

describe("validate on template instances", () => {
  test("an instance with extends validates as its expanded flow", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cli-validate-tpl-"));
    const filePath = writeFixture({
      id: "acme-research",
      name: "ACME Research",
      metadata: { version: "1.0.0" },
      extends: { template: "research-assistant@^1.0", params: { collection: "acme_handbook" } },
    });

    const report = validateFlowFile(filePath);

    expect(report.valid).toBe(true);
    // The expansion, not the stub: the template's two nodes are what validate.
    expect(report.meta.nodeCount).toBe(2);
    expect(report.meta.edgeCount).toBe(1);
  });

  test("a patch on an expanded node validates", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cli-validate-tpl-"));
    const filePath = writeFixture({
      id: "globex-research",
      name: "Globex Research",
      metadata: { version: "1.0.0" },
      extends: { template: "research-assistant@^1.0", params: { collection: "globex_policies" } },
      patches: { retrieve: { config: { minScore: 0.45 } } },
    });

    expect(validateFlowFile(filePath).valid).toBe(true);
  });

  test("an unknown template id fails the instance with a named error", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cli-validate-tpl-"));
    const filePath = writeFixture({
      id: "broken",
      name: "Broken",
      metadata: { version: "1.0.0" },
      extends: { template: "nope@^1.0" },
    });

    const report = validateFlowFile(filePath);

    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.message.includes('template "nope" not found'))).toBe(true);
  });

  test("an unknown parameter fails the instance", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cli-validate-tpl-"));
    const filePath = writeFixture({
      id: "broken",
      name: "Broken",
      metadata: { version: "1.0.0" },
      extends: {
        template: "research-assistant@^1.0",
        params: { collection: "docs", unknown_param: "x" },
      },
    });

    const report = validateFlowFile(filePath);

    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.message.includes("unknown_param"))).toBe(true);
  });

  test("a missing required parameter fails the instance", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cli-validate-tpl-"));
    const filePath = writeFixture({
      id: "broken",
      name: "Broken",
      metadata: { version: "1.0.0" },
      extends: { template: "research-assistant@^1.0" },
    });

    const report = validateFlowFile(filePath);

    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.message.includes("collection"))).toBe(true);
  });

  test("a patch for an unknown node fails the instance", () => {
    tmpDir = mkdtempSync(join(tmpdir(), "cli-validate-tpl-"));
    const filePath = writeFixture({
      id: "broken",
      name: "Broken",
      metadata: { version: "1.0.0" },
      extends: { template: "research-assistant@^1.0", params: { collection: "docs" } },
      patches: { ghost: { label: "No such node" } },
    });

    const report = validateFlowFile(filePath);

    expect(report.valid).toBe(false);
    expect(report.errors.some((e) => e.message.includes("ghost"))).toBe(true);
  });
});
