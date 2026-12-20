// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Loader mount for flow templates (ADR 0075, WS21-T06): a flow file with
 * `extends` is expanded against its template before the existing pipeline,
 * `templates/` files are never registered as flows, and a broken template or
 * a failed expansion lands in the load-failure ledger instead of throwing.
 */

import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createFlowParserService } from "../flow-parser.js";
import { resetFlowLoadFailures, getFlowLoadFailures } from "../flow-parser/validate.js";
import { clearTemplateRegistryCache } from "../flow-parser/template-registry.js";
import { computeFlowDigest, templateProvenanceOf } from "../flow-revision.js";

let tmpDir: string | undefined;

beforeEach(() => {
  resetFlowLoadFailures();
});

afterEach(() => {
  if (tmpDir !== undefined) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
  clearTemplateRegistryCache();
  resetFlowLoadFailures();
});

function writeTemplate(
  name: string,
  body: Record<string, unknown>,
): void {
  fs.mkdirSync(path.join(tmpDir as string, "templates"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir as string, "templates", name), JSON.stringify(body));
}

const RESEARCH_TEMPLATE = {
  template: {
    id: "research-assistant",
    version: "1.2.0",
    params: {
      tone: { type: "string", default: "neutral" },
    },
  },
  flow: {
    name: "Research Assistant",
    nodes: [{ id: "research", type: "llm", systemPrompt: "Tone: {{params.tone}}" }],
    edges: [],
  },
};

describe("flow-template loader mount (ADR 0075)", () => {
  test("an instance with extends registers under its own id, expanded", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tpl-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    fs.writeFileSync(
      path.join(tmpDir, "acme.json"),
      JSON.stringify({
        id: "acme-research",
        extends: { template: "research-assistant@^1.0", params: { tone: "formal" } },
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme-research");
    await service.stop();

    if (flow === undefined) throw new Error("expected the instance flow to load");
    expect(flow.name).toBe("Research Assistant");
    const node = flow.nodes.find((n) => n.id === "research");
    if (node === undefined) throw new Error("expected the template node");
    expect((node as unknown as Record<string, unknown>).systemPrompt).toBe(
      "Tone: formal",
    );
    // `extends` is consumed and never reaches the registered flow.
    expect(
      (flow as unknown as Record<string, unknown>).extends,
    ).toBeUndefined();
  });

  test("template files are never registered as flows", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tpl-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    // A template file placed directly in the flows root is also not a flow.
    fs.writeFileSync(
      path.join(tmpDir, "orphan.template.json"),
      JSON.stringify(RESEARCH_TEMPLATE),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const ids = service.getRegistry().list().map((f) => f.id);
    await service.stop();

    expect(ids).toEqual([]);
  });

  test("an unknown template id fails the load naming id and available ids", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tpl-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    fs.writeFileSync(
      path.join(tmpDir, "broken.json"),
      JSON.stringify({
        id: "broken",
        extends: { template: "nope@^1.0" },
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("broken");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(flow).toBeUndefined();
    const failure = failures.find((f) => f.file === "broken.json");
    if (failure === undefined) throw new Error("expected a load failure for broken.json");
    expect(failure.reason).toContain('template "nope" not found');
    expect(failure.reason).toContain("research-assistant");
  });

  test("a parameter type error fails the instance load", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tpl-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    fs.writeFileSync(
      path.join(tmpDir, "badparam.json"),
      JSON.stringify({
        id: "badparam",
        extends: { template: "research-assistant@^1.0", params: { tone: 42 } },
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("badparam");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(flow).toBeUndefined();
    const failure = failures.find((f) => f.file === "badparam.json");
    if (failure === undefined) throw new Error("expected a load failure for badparam.json");
    expect(failure.reason).toContain("params.tone");
  });

  test("a patch for an unknown node fails the instance load", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tpl-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    fs.writeFileSync(
      path.join(tmpDir, "badpatch.json"),
      JSON.stringify({
        id: "badpatch",
        extends: { template: "research-assistant@^1.0" },
        patches: { ghost: { label: "x" } },
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("badpatch");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(flow).toBeUndefined();
    const failure = failures.find((f) => f.file === "badpatch.json");
    if (failure === undefined) throw new Error("expected a load failure for badpatch.json");
    expect(failure.reason).toContain("patch targets unknown node ghost");
  });

  test("a malformed template file is reported, valid flows still load", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tpl-"));
    writeTemplate("broken.template.json", { template: { id: "BROKEN" } });
    fs.writeFileSync(
      path.join(tmpDir, "plain.json"),
      JSON.stringify({
        id: "plain",
        name: "Plain",
        nodes: [{ id: "n", type: "llm" }],
        edges: [],
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const plain = service.getRegistry().get("plain");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(plain).toBeDefined();
    const failure = failures.find((f) => f.file === "templates/broken.template.json");
    if (failure === undefined) throw new Error("expected a load failure for the template");
    expect(failure.reason).toContain("not a valid flow template file");
  });

  test("instance fields overlay the template (id, metadata, nodeDefaults)", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tpl-"));
    writeTemplate("research.template.json", {
      ...RESEARCH_TEMPLATE,
      flow: {
        ...RESEARCH_TEMPLATE.flow,
        metadata: { team: "core", owner: "template" },
      },
    });
    fs.writeFileSync(
      path.join(tmpDir, "globex.json"),
      JSON.stringify({
        id: "globex-research",
        name: "Globex Research",
        extends: { template: "research-assistant@^1.0" },
        metadata: { owner: "globex" },
        patches: { research: { label: "Globex Recherche" } },
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("globex-research");
    await service.stop();

    if (flow === undefined) throw new Error("expected the instance flow to load");
    // The instance's own name wins over the template's.
    expect(flow.name).toBe("Globex Research");
    // Metadata merges per key, instance wins.
    expect(flow.metadata?.team).toBe("core");
    expect(flow.metadata?.owner).toBe("globex");
    // The patch applies to the expanded node.
    const node = flow.nodes.find((n) => n.id === "research");
    if (node === undefined) throw new Error("expected the template node");
    expect(node.label).toBe("Globex Recherche");
  });

  test("an expanded instance records template provenance in its metadata", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tplprov-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    fs.writeFileSync(
      path.join(tmpDir, "acme.json"),
      JSON.stringify({
        id: "acme-research",
        extends: { template: "research-assistant@^1.0" },
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme-research");
    await service.stop();

    if (flow === undefined) throw new Error("expected the instance flow to load");
    // The loader records id/version/sha256 of the template it expanded from.
    const provenance = templateProvenanceOf(flow);
    expect(provenance?.id).toBe("research-assistant");
    expect(provenance?.version).toBe("1.2.0");
    // sha256 is over the template file's raw bytes.
    const bytes = fs.readFileSync(
      path.join(tmpDir, "templates", "research.template.json"),
    );
    const expected = createHash("sha256").update(bytes).digest("hex");
    expect(provenance?.sha256).toBe(expected);
  });

  test("provenance is excluded from the flow digest (ADR 0075 decision 7)", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tpldigest-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    fs.writeFileSync(
      path.join(tmpDir, "acme.json"),
      JSON.stringify({
        id: "acme-research",
        extends: { template: "research-assistant@^1.0" },
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme-research");
    await service.stop();
    if (flow === undefined) throw new Error("expected the instance flow to load");

    // The digest is over the expanded definition; the provenance bookkeeping
    // key must not change it — an identical expansion without the key hashes
    // the same, so two servers agree regardless of provenance recording.
    const withProvenance = computeFlowDigest(flow);
    const stripped = structuredClone(flow);
    delete (stripped.metadata as Record<string, unknown>)["$templateProvenance"];
    expect(computeFlowDigest(stripped)).toBe(withProvenance);
    // A behavioural change (a node prompt) DOES change the digest.
    const changed = structuredClone(flow);
    (changed.nodes[0] as unknown as Record<string, unknown>).systemPrompt =
      "different";
    expect(computeFlowDigest(changed)).not.toBe(withProvenance);
  });
});

// ---------------------------------------------------------------------------
// WS21-T07: hot reload. A changed template re-validates every flow that
// extends it; a broken or removed template keeps the dependent flow on its
// last good revision and reports the error in the load-failure ledger —
// mirroring how broken include files behave (flow-load-failures.test.ts).
// ---------------------------------------------------------------------------

describe("flow-template hot reload (ADR 0075)", () => {
  // chokidar scans the directory asynchronously after start(); a change made
  // before that scan finished is invisible to it (no "ready" hook is exposed).
  const settle = () => new Promise((r) => setTimeout(r, 1000));

  async function waitFor(check: () => boolean, ms = 8000): Promise<void> {
    const until = Date.now() + ms;
    while (!check() && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  type Service = ReturnType<typeof createFlowParserService>;

  function writeInstance(): void {
    fs.writeFileSync(
      path.join(tmpDir as string, "acme.json"),
      JSON.stringify({
        id: "acme-research",
        extends: { template: "research-assistant@^1.0" },
      }),
    );
  }

  function promptOf(service: Service): string | undefined {
    const node = service
      .getRegistry()
      .get("acme-research")
      ?.nodes.find((n) => n.id === "research");
    return node === undefined
      ? undefined
      : String((node as unknown as Record<string, unknown>).systemPrompt);
  }

  const TEMPLATE_V2 = {
    template: {
      id: "research-assistant",
      version: "1.2.1",
      params: { tone: { type: "string", default: "neutral" } },
    },
    flow: {
      name: "Research Assistant",
      nodes: [
        { id: "research", type: "llm", systemPrompt: "Tone: {{params.tone}} (v2)" },
      ],
      edges: [],
    },
  };

  test("editing a template re-loads the dependent flow", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tplreload-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    writeInstance();

    const service = createFlowParserService(tmpDir);
    await service.start();
    try {
      expect(promptOf(service)).toBe("Tone: neutral");
      await settle();
      writeTemplate("research.template.json", TEMPLATE_V2);
      await waitFor(() => promptOf(service) === "Tone: neutral (v2)");
      expect(promptOf(service)).toBe("Tone: neutral (v2)");
      expect(getFlowLoadFailures()).toEqual([]);
    } finally {
      await service.stop();
    }
  }, 20_000);

  test("a broken template keeps the last good revision and reports the error", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tplreload-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    writeInstance();

    const service = createFlowParserService(tmpDir);
    await service.start();
    try {
      expect(promptOf(service)).toBe("Tone: neutral");
      await settle();
      // Not a valid template file: the registry drops it, the instance can no
      // longer expand — but the registered flow must NOT disappear.
      writeTemplate("research.template.json", { template: { id: "BROKEN" } });
      await waitFor(() =>
        getFlowLoadFailures().some((f) => f.file === "acme.json"),
      );
      expect(service.getRegistry().get("acme-research")).toBeDefined();
      expect(promptOf(service)).toBe("Tone: neutral");
      const failure = getFlowLoadFailures().find((f) => f.file === "acme.json");
      expect(failure?.reason).toContain("research-assistant");

      // Fixing the template clears both failures and re-expands the flow.
      writeTemplate("research.template.json", TEMPLATE_V2);
      await waitFor(() => getFlowLoadFailures().length === 0);
      expect(promptOf(service)).toBe("Tone: neutral (v2)");
    } finally {
      await service.stop();
    }
  }, 25_000);

  test("deleting a template keeps the dependent flow and reports the error", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowparser-tplreload-"));
    writeTemplate("research.template.json", RESEARCH_TEMPLATE);
    writeInstance();

    const service = createFlowParserService(tmpDir);
    await service.start();
    try {
      expect(promptOf(service)).toBe("Tone: neutral");
      await settle();
      fs.rmSync(path.join(tmpDir, "templates", "research.template.json"));
      await waitFor(() =>
        getFlowLoadFailures().some((f) => f.file === "acme.json"),
      );
      // The instance flow stays on its last good revision — a template is
      // never a flow, so deleting it must never drop a registered flow.
      expect(service.getRegistry().get("acme-research")).toBeDefined();
      expect(promptOf(service)).toBe("Tone: neutral");
    } finally {
      await service.stop();
    }
  }, 20_000);
});
