// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Versioned prompt packages (ADR 0075, WS21-T17): the pure reference grammar
 * (`parsePkgRef`) and the resolution rules (highest matching version, no
 * traversal out of the package). The loader integration lives in
 * `flow-parser-prompt-packages.test.ts`.
 */

import { describe, test, expect } from "bun:test";
import * as path from "node:path";
import {
  parsePkgRef,
  resolvePkgInclude,
  type PromptPackageSource,
} from "../flow-parser/prompt-package.js";

describe("parsePkgRef (ADR 0075 WS21-T17)", () => {
  test("parses name, range and file", () => {
    const r = parsePkgRef("tone-guide@^1.2/style.md");
    if ("error" in r) throw new Error(r.error);
    expect(r).toEqual({ name: "tone-guide", range: "^1.2", file: "style.md" });
  });

  test("allows sub-directories inside the package", () => {
    const r = parsePkgRef("tone-guide@1.0.0/de/answer.md");
    if ("error" in r) throw new Error(r.error);
    expect(r.file).toBe("de/answer.md");
  });

  test("rejects a missing range", () => {
    const r = parsePkgRef("tone-guide/style.md");
    expect("error" in r).toBe(true);
  });

  test("rejects a missing file", () => {
    const r = parsePkgRef("tone-guide@^1.2");
    expect("error" in r).toBe(true);
  });

  test("rejects an absolute file path", () => {
    const r = parsePkgRef("tone-guide@^1.2//etc/passwd");
    expect("error" in r).toBe(true);
  });

  test("rejects a file escaping the package with ..", () => {
    const r = parsePkgRef("tone-guide@^1.2/../secret.md");
    expect("error" in r).toBe(true);
  });

  test("rejects an invalid package name", () => {
    const r = parsePkgRef("Tone Guide@^1.2/style.md");
    expect("error" in r).toBe(true);
  });
});

const PKGS: PromptPackageSource[] = [
  { manifest: { name: "tone", version: "1.2.0" }, dir: "/flows/prompts/tone" },
  {
    manifest: { name: "tone", version: "1.9.1" },
    dir: "/flows/prompts/tone@1.9.1",
  },
];

const VERSIONS = new Map<string, readonly string[]>([
  ["tone", ["1.2.0", "1.9.1"]],
]);

function resolve(file: string, range = "^1.0") {
  return resolvePkgInclude(
    { name: "tone", range, file },
    VERSIONS,
    (name, version) => PKGS.find((p) => p.manifest.name === name && p.manifest.version === version),
    (dir, ...parts) => path.posix.resolve(dir, ...parts),
    (p) => path.posix.normalize(p),
  );
}

describe("resolvePkgInclude (ADR 0075 WS21-T17)", () => {
  test("picks the highest version matching the range", () => {
    const r = resolve("style.md", "^1.2");
    if ("error" in r) throw new Error(r.error);
    expect(r.pkg.manifest.version).toBe("1.9.1");
    expect(r.filePath).toBe("/flows/prompts/tone@1.9.1/style.md");
  });

  test("an exact range pins the version", () => {
    const r = resolve("style.md", "1.2.0");
    if ("error" in r) throw new Error(r.error);
    expect(r.pkg.manifest.version).toBe("1.2.0");
  });

  test("an unsatisfied range names range and available versions", () => {
    const r = resolve("style.md", "^2.0");
    if (!("error" in r)) throw new Error("expected an error");
    expect(r.error).toContain("^2.0");
    expect(r.error).toContain("1.2.0");
    expect(r.error).toContain("1.9.1");
  });

  test("an unknown package names what exists", () => {
    const r = resolvePkgInclude(
      { name: "ghost", range: "^1.0", file: "a.md" },
      VERSIONS,
      () => undefined,
      path.posix.resolve,
      path.posix.normalize,
    );
    if (!("error" in r)) throw new Error("expected an error");
    expect(r.error).toContain('prompt package "ghost" not found');
    expect(r.error).toContain("tone");
  });

  test("a normalized escape is rejected even past the grammar check", () => {
    // Bypass parsePkgRef to exercise the belt-and-braces join check directly.
    const r = resolvePkgInclude(
      { name: "tone", range: "^1.0", file: "x/../../secret.md" },
      VERSIONS,
      (name, version) =>
        PKGS.find((p) => p.manifest.name === name && p.manifest.version === version),
      (dir, ...parts) => path.posix.resolve(dir, ...parts),
      (p) => path.posix.normalize(p),
    );
    if (!("error" in r)) throw new Error("expected an error");
    expect(r.error).toContain("escapes the package");
  });
});
