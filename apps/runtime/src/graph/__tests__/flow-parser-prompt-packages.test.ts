// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Loader mount for versioned prompt packages (ADR 0075, WS21-T17): a flow's
 * `#[[pkg:<name>@<range>/<file>]]` marker resolves against
 * `<flowsDir>/prompts/<name>[@<version>]/`, the highest matching version wins,
 * and every failure (unknown package, unsatisfied range, missing file, path
 * escaping the package) keeps the flow from loading — fail-closed, unlike the
 * warn-and-empty behaviour of `#[[file:…]]`. A broken manifest is reported in
 * the load-failure ledger; a change under `prompts/` re-validates dependents.
 */

import { describe, test, expect, afterEach, beforeEach } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createFlowParserService } from "../flow-parser.js";
import {
  resetFlowLoadFailures,
  getFlowLoadFailures,
} from "../flow-parser/validate.js";
import { clearPromptPackageRegistryCache } from "../flow-parser/prompt-package-registry.js";

let tmpDir: string | undefined;

beforeEach(() => {
  resetFlowLoadFailures();
});

afterEach(() => {
  if (tmpDir !== undefined) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
  clearPromptPackageRegistryCache();
  resetFlowLoadFailures();
});

/** Write a package dir with a manifest and one or more files. */
function writePackage(
  dirName: string,
  manifest: { name: string; version: string; description?: string },
  files: Record<string, string>,
): void {
  const dir = path.join(tmpDir as string, "prompts", dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.yaml"),
    `name: ${manifest.name}\nversion: ${manifest.version}\n${
      manifest.description === undefined ? "" : `description: ${manifest.description}\n`
    }`,
  );
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function writeFlow(fileName: string, systemPrompt: string): void {
  fs.writeFileSync(
    path.join(tmpDir as string, fileName),
    JSON.stringify({
      id: fileName.replace(/\.json$/, ""),
      name: "Pkg Test Flow",
      nodes: [{ id: "answer", type: "llm", systemPrompt }],
      edges: [],
    }),
  );
}

function promptOf(
  service: ReturnType<typeof createFlowParserService>,
  flowId = "acme",
): string | undefined {
  const node = service
    .getRegistry()
    .get(flowId)
    ?.nodes.find((n) => n.id === "answer");
  return node === undefined
    ? undefined
    : String((node as unknown as Record<string, unknown>).systemPrompt);
}

describe("prompt package loader mount (ADR 0075 WS21-T17)", () => {
  test("a package include inlines the file content", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone", { name: "tone", version: "1.0.0" }, {
      "style.md": "Be concise.",
    });
    writeFlow("acme.json", "Answer rules:\n#[[pkg:tone@^1.0/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const prompt = promptOf(service);
    await service.stop();

    expect(prompt).toBe("Answer rules:\nBe concise.");
    expect(getFlowLoadFailures()).toEqual([]);
  });

  test("the highest matching version wins", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone@1.0.0", { name: "tone", version: "1.0.0" }, {
      "style.md": "v1",
    });
    writePackage("tone@1.4.2", { name: "tone", version: "1.4.2" }, {
      "style.md": "v1.4.2",
    });
    writeFlow("acme.json", "#[[pkg:tone@^1.0/style.md]]");
    writeFlow("globex.json", "#[[pkg:tone@~1.0/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const acme = promptOf(service, "acme");
    const globex = promptOf(service, "globex");
    await service.stop();

    expect(acme).toBe("v1.4.2");
    // `~1.0` stays below 1.1.0, so the older version is used.
    expect(globex).toBe("v1");
    expect(getFlowLoadFailures()).toEqual([]);
  });

  test("sub-directories inside a package resolve", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone", { name: "tone", version: "1.0.0" }, {
      "de/antwort.md": "Kurz antworten.",
    });
    writeFlow("acme.json", "#[[pkg:tone@^1/de/antwort.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const prompt = promptOf(service);
    await service.stop();

    expect(prompt).toBe("Kurz antworten.");
  });

  test("an unknown package fails the load, naming what exists", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone", { name: "tone", version: "1.0.0" }, { "style.md": "x" });
    writeFlow("acme.json", "#[[pkg:ghost@^1/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(flow).toBeUndefined();
    const failure = failures.find((f) => f.file === "acme.json");
    if (failure === undefined) throw new Error("expected a load failure");
    expect(failure.reason).toContain('prompt package "ghost" not found');
    expect(failure.reason).toContain("tone");
  });

  test("an unsatisfied version range fails the load", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone", { name: "tone", version: "1.0.0" }, { "style.md": "x" });
    writeFlow("acme.json", "#[[pkg:tone@^2.0/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(flow).toBeUndefined();
    const failure = failures.find((f) => f.file === "acme.json");
    if (failure === undefined) throw new Error("expected a load failure");
    expect(failure.reason).toContain("^2.0");
    expect(failure.reason).toContain("1.0.0");
  });

  test("a missing file inside the package fails the load", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone", { name: "tone", version: "1.0.0" }, { "other.md": "x" });
    writeFlow("acme.json", "#[[pkg:tone@^1/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(flow).toBeUndefined();
    const failure = failures.find((f) => f.file === "acme.json");
    if (failure === undefined) throw new Error("expected a load failure");
    expect(failure.reason).toContain("style.md");
  });

  test("a file path escaping the package fails the load", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    fs.mkdirSync(path.join(tmpDir, "prompts", "tone"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "prompts", "tone", "package.yaml"),
      "name: tone\nversion: 1.0.0\n",
    );
    fs.writeFileSync(path.join(tmpDir, "prompts", "secret.md"), "top secret");
    writeFlow("acme.json", "#[[pkg:tone@^1/../secret.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(flow).toBeUndefined();
    const failure = failures.find((f) => f.file === "acme.json");
    if (failure === undefined) throw new Error("expected a load failure");
    expect(failure.reason).toContain("inside the package");
  });

  test("a malformed manifest is a load failure for the manifest file", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    fs.mkdirSync(path.join(tmpDir, "prompts", "tone"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "prompts", "tone", "package.yaml"),
      "name: tone\n", // version missing
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const failures = getFlowLoadFailures();
    await service.stop();

    const failure = failures.find((f) => f.file === "prompts/tone/package.yaml");
    if (failure === undefined) throw new Error("expected a manifest load failure");
    expect(failure.reason).toContain("prompt package");
  });

  test("a manifest whose name does not match the directory is a failure", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    fs.mkdirSync(path.join(tmpDir, "prompts", "tone"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "prompts", "tone", "package.yaml"),
      "name: other\nversion: 1.0.0\n",
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const failures = getFlowLoadFailures();
    await service.stop();

    const failure = failures.find((f) => f.file === "prompts/tone/package.yaml");
    if (failure === undefined) throw new Error("expected a manifest load failure");
    expect(failure.reason).toContain("does not match");
  });

  // WS21-T18: every resolved package file is recorded under
  // `metadata.$promptPackageVersions` (name, resolved version, file, SHA-256
  // of the raw bytes) — the source the debug trace and the AI-BOM read.

  test("a resolved include records name, version, file and sha256", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    const content = "Be concise.";
    writePackage("tone@1.4.2", { name: "tone", version: "1.4.2" }, {
      "de/style.md": content,
    });
    writeFlow("acme.json", "#[[pkg:tone@^1/de/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme");
    await service.stop();

    if (flow === undefined) throw new Error("expected the flow to load");
    const expected = createHash("sha256").update(content).digest("hex");
    expect(
      (flow.metadata as Record<string, unknown>).$promptPackageVersions,
    ).toEqual([{ name: "tone", version: "1.4.2", file: "de/style.md", sha256: expected }]);
  });

  test("the version is the resolved one, not the range; duplicates collapse", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone@1.0.0", { name: "tone", version: "1.0.0" }, {
      "a.md": "a",
      "b.md": "b",
    });
    // Same file twice (one entry), plus a second file (sorted by file).
    writeFlow(
      "acme.json",
      "#[[pkg:tone@^1.0/a.md]] #[[pkg:tone@^1.0/a.md]] #[[pkg:tone@^1.0/b.md]]",
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme");
    await service.stop();

    if (flow === undefined) throw new Error("expected the flow to load");
    const recorded = (
      (flow.metadata as Record<string, unknown>).$promptPackageVersions as Array<{
        name: string;
        version: string;
        file: string;
      }>
    ).map(({ name, version, file }) => `${name}@${version}/${file}`);
    expect(recorded).toEqual(["tone@1.0.0/a.md", "tone@1.0.0/b.md"]);
  });

  test("a package include inside a merged sub-flow is recorded too", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone", { name: "tone", version: "2.1.0" }, {
      "style.md": "Be concise.",
    });
    fs.writeFileSync(
      path.join(tmpDir, "guard.json"),
      JSON.stringify({
        nodes: [
          { id: "guard-node", type: "llm", systemPrompt: "#[[pkg:tone@^2/style.md]]" },
        ],
        edges: [],
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "parent.json"),
      JSON.stringify({
        id: "parent",
        name: "Parent",
        metadata: { version: "1.0.0", $include: { subflows: ["guard.json"] } },
        nodes: [{ id: "router", type: "router" }],
        edges: [{ source: "router", target: "guard-node" }],
      }),
    );

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("parent");
    await service.stop();

    if (flow === undefined) throw new Error("expected the parent flow to load");
    expect(
      (flow.metadata as Record<string, unknown>).$promptPackageVersions,
    ).toEqual([
      {
        name: "tone",
        version: "2.1.0",
        file: "style.md",
        sha256: createHash("sha256").update("Be concise.").digest("hex"),
      },
    ]);
  });

  test("a failed package load records nothing — the flow never registers", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone", { name: "tone", version: "1.0.0" }, { "style.md": "x" });
    writeFlow("acme.json", "#[[pkg:tone@^9/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme");
    await service.stop();

    expect(flow).toBeUndefined();
  });

  test("loose prompt files (#[[file:…]]) keep working next to packages", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writePackage("tone", { name: "tone", version: "1.0.0" }, { "style.md": "pkg" });
    fs.mkdirSync(path.join(tmpDir, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "prompts", "loose.md"), "loose");
    writeFlow("acme.json", "#[[file:prompts/loose.md]] + #[[pkg:tone@^1/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const prompt = promptOf(service);
    await service.stop();

    expect(prompt).toBe("loose + pkg");
    expect(getFlowLoadFailures()).toEqual([]);
  });

  test("a package include without any prompts dir fails closed", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgload-"));
    writeFlow("acme.json", "#[[pkg:tone@^1/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    const flow = service.getRegistry().get("acme");
    const failures = getFlowLoadFailures();
    await service.stop();

    expect(flow).toBeUndefined();
    const failure = failures.find((f) => f.file === "acme.json");
    if (failure === undefined) throw new Error("expected a load failure");
    expect(failure.reason).toContain("not found");
  });
});

describe("prompt package hot reload (ADR 0075 WS21-T17)", () => {
  // chokidar scans the directory asynchronously after start(); a change made
  // before that scan finished is invisible to it (no "ready" hook is exposed).
  const settle = () => new Promise((r) => setTimeout(r, 1000));

  async function waitFor(check: () => boolean, ms = 8000): Promise<void> {
    const until = Date.now() + ms;
    while (!check() && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  test("editing a package file re-loads the dependent flow", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgreload-"));
    writePackage("tone", { name: "tone", version: "1.0.0" }, {
      "style.md": "Be concise.",
    });
    writeFlow("acme.json", "#[[pkg:tone@^1/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    try {
      expect(promptOf(service)).toBe("Be concise.");
      await settle();
      fs.writeFileSync(
        path.join(tmpDir, "prompts", "tone", "style.md"),
        "Be concise. (v2)",
      );
      await waitFor(() => promptOf(service) === "Be concise. (v2)");
      expect(promptOf(service)).toBe("Be concise. (v2)");
      expect(getFlowLoadFailures()).toEqual([]);
    } finally {
      await service.stop();
    }
  }, 20_000);

  test("a new package version is picked up by the range", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pkgreload-"));
    writePackage("tone@1.0.0", { name: "tone", version: "1.0.0" }, {
      "style.md": "v1",
    });
    writeFlow("acme.json", "#[[pkg:tone@^1/style.md]]");

    const service = createFlowParserService(tmpDir);
    await service.start();
    try {
      expect(promptOf(service)).toBe("v1");
      await settle();
      writePackage("tone@1.1.0", { name: "tone", version: "1.1.0" }, {
        "style.md": "v1.1",
      });
      await waitFor(() => promptOf(service) === "v1.1");
      expect(promptOf(service)).toBe("v1.1");
    } finally {
      await service.stop();
    }
  }, 20_000);
});
