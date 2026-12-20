// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the flow-template write guard (ADR 0075 decision 8) on
 * POST/PUT /flows/write.
 *
 * An instance file (one with `extends`) keeps its own YAML on disk: the Studio
 * loads and submits the expanded source form, and a naive save would flatten
 * the expansion into the instance and destroy the `extends` reference. The
 * guard refuses node/edge changes with 409 ("edit the template or add a
 * patch") while the instance's own metadata, variables, nodeDefaults,
 * extends.params and patches stay editable.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { parse as parseYaml } from "yaml";
import { createFlowsRouter } from "../flows.js";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import { createOperatorAuthorizer } from "../../middleware/operator-rbac.js";
import { clearTemplateRegistryCache } from "../../graph/flow-parser/template-registry.js";

function emptyRegistry(): FlowRegistry {
  return { get: () => undefined, list: () => [] };
}

function buildApp(flowsDir: string) {
  const operatorAuth = createOperatorAuthorizer({ authRequired: false });
  const a = new Hono();
  a.route(
    "/",
    createFlowsRouter({
      fileRegistry: emptyRegistry(),
      operatorAuth,
      authRequired: false,
      flowsDir,
    }),
  );
  return a;
}

function writeRequest(body: unknown): RequestInit & { headers: Record<string, string> } {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

const TEMPLATE = `template:
  id: research
  version: 1.0.0
  params:
    topic:
      type: string
      required: true
flow:
  name: Research template
  metadata:
    owner: template-team
  nodes:
    - id: router
      type: router
    - id: guard-node
      type: tool
  edges:
    - source: router
      target: guard-node
`;

const INSTANCE = `id: instance
name: My instance
extends:
  template: research@^1
  params:
    topic: invoices
patches:
  guard-node:
    name: Patched guard
metadata:
  version: "1.0"
`;

/** The expanded source form the Studio would submit for INSTANCE above. */
function canvasForm(overrides: Record<string, unknown> = {}) {
  return {
    id: "instance",
    name: "My instance",
    nodes: [
      { id: "router", type: "router" },
      { id: "guard-node", type: "tool", name: "Patched guard" },
    ],
    edges: [{ source: "router", target: "guard-node" }],
    metadata: { owner: "template-team", version: "1.0" },
    ...overrides,
  };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flows-write-template-"));
  fs.mkdirSync(path.join(tmpDir, "templates"));
  fs.writeFileSync(path.join(tmpDir, "templates", "research.template.yaml"), TEMPLATE);
  fs.writeFileSync(path.join(tmpDir, "instance.yaml"), INSTANCE);
  clearTemplateRegistryCache();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  clearTemplateRegistryCache();
});

function readInstanceFile(): Record<string, unknown> {
  return parseYaml(fs.readFileSync(path.join(tmpDir, "instance.yaml"), "utf-8")) as Record<
    string,
    unknown
  >;
}

describe("POST /flows/write — flow-template instance guard (ADR 0075 d-8)", () => {
  test("a canvas write that changes a template-origin node is refused with 409", async () => {
    const app = buildApp(tmpDir);
    const tampered = canvasForm({
      nodes: [
        { id: "router", type: "router" },
        { id: "guard-node", type: "tool", name: "Studio edit" },
      ],
    });
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: tampered }),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string; type: string } };
    expect(body.error.message).toContain("edit the template or add a patch");
    expect(body.error.type).toBe("conflict_error");
    // The file on disk is untouched.
    expect(fs.readFileSync(path.join(tmpDir, "instance.yaml"), "utf-8")).toBe(INSTANCE);
  });

  test("a canvas write that adds a node is refused with 409", async () => {
    const app = buildApp(tmpDir);
    const withExtra = canvasForm({
      nodes: [
        { id: "router", type: "router" },
        { id: "guard-node", type: "tool", name: "Patched guard" },
        { id: "extra", type: "router" },
      ],
    });
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: withExtra }),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("edit the template or add a patch");
  });

  test("a canvas write that removes a node is refused with 409", async () => {
    const app = buildApp(tmpDir);
    const withoutNode = canvasForm({
      nodes: [{ id: "router", type: "router" }],
      edges: [],
    });
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: withoutNode }),
    );
    expect(res.status).toBe(409);
  });

  test("a canvas write that only edits metadata succeeds and keeps extends, patches and no nodes", async () => {
    const app = buildApp(tmpDir);
    const edited = canvasForm({
      metadata: { owner: "template-team", version: "1.0", description: "mine now" },
    });
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: edited }),
    );
    expect(res.status).toBe(200);
    const file = readInstanceFile();
    // The instance form survives: extends and patches stay, nothing expanded.
    expect(file.extends).toEqual({ template: "research@^1", params: { topic: "invoices" } });
    expect(file.patches).toEqual({ "guard-node": { name: "Patched guard" } });
    expect(file.nodes).toBeUndefined();
    expect(file.edges).toBeUndefined();
    // The edited metadata landed; the template-only key `owner` was not
    // flattened into the instance.
    expect(file.metadata).toEqual({ version: "1.0", description: "mine now" });
  });

  test("a canvas write that edits the instance name succeeds without flattening", async () => {
    const app = buildApp(tmpDir);
    const edited = canvasForm({ name: "Renamed instance" });
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: edited }),
    );
    expect(res.status).toBe(200);
    const file = readInstanceFile();
    expect(file.name).toBe("Renamed instance");
    expect(file.nodes).toBeUndefined();
    expect(file.extends).toBeDefined();
  });

  test("an instance-form write with new params and patches succeeds and is stored", async () => {
    const app = buildApp(tmpDir);
    const instanceForm = {
      id: "instance",
      name: "My instance",
      extends: { template: "research@^1", params: { topic: "payouts" } },
      patches: { "guard-node": { name: "Re-patched" } },
      metadata: { version: "1.1" },
    };
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: instanceForm }),
    );
    expect(res.status).toBe(200);
    const file = readInstanceFile();
    expect(file.extends).toEqual({ template: "research@^1", params: { topic: "payouts" } });
    expect(file.patches).toEqual({ "guard-node": { name: "Re-patched" } });
    expect(file.metadata).toEqual({ version: "1.1" });
  });

  test("an instance-form write whose expansion fails is rejected with 400", async () => {
    const app = buildApp(tmpDir);
    const broken = {
      id: "instance",
      name: "My instance",
      extends: { template: "research@^1", params: {} },
      metadata: { version: "1.0" },
    };
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: broken }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("does not expand against its template");
    // Nothing was written.
    expect(fs.readFileSync(path.join(tmpDir, "instance.yaml"), "utf-8")).toBe(INSTANCE);
  });

  test("a write over an instance whose template vanished is refused with 409", async () => {
    fs.rmSync(path.join(tmpDir, "templates", "research.template.yaml"));
    clearTemplateRegistryCache();
    const app = buildApp(tmpDir);
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: canvasForm() }),
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain("template cannot be resolved");
  });

  test("a write over a flow without extends is unaffected", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "plain.yaml"),
      `id: plain
name: Plain
nodes:
  - id: router
    type: router
`,
    );
    const app = buildApp(tmpDir);
    const res = await app.request(
      "/flows/write",
      writeRequest({
        id: "plain",
        format: "yaml",
        definition: {
          id: "plain",
          name: "Plain renamed",
          nodes: [{ id: "router", type: "router" }],
          edges: [],
        },
      }),
    );
    expect(res.status).toBe(200);
    const file = parseYaml(fs.readFileSync(path.join(tmpDir, "plain.yaml"), "utf-8")) as {
      name: string;
    };
    expect(file.name).toBe("Plain renamed");
  });

  test("runtime bookkeeping keys from the canvas never reach the instance file", async () => {
    const app = buildApp(tmpDir);
    const edited = canvasForm({
      metadata: {
        owner: "template-team",
        version: "1.0",
        $templateProvenance: { id: "research", version: "1.0.0", sha256: "a".repeat(64) },
        $includeOrigins: { "guard-node": "subflows/x.yaml" },
        $promptPackageVersions: [
          { name: "tone", version: "1.0.0", file: "style.md", sha256: "b".repeat(64) },
        ],
      },
    });
    const res = await app.request(
      "/flows/write",
      writeRequest({ id: "instance", format: "yaml", definition: edited }),
    );
    expect(res.status).toBe(200);
    const raw = fs.readFileSync(path.join(tmpDir, "instance.yaml"), "utf-8");
    expect(raw).not.toContain("$templateProvenance");
    expect(raw).not.toContain("$includeOrigins");
    expect(raw).not.toContain("$promptPackageVersions");
  });
});
