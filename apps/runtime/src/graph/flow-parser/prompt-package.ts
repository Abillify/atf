// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Versioned prompt packages (ADR 0075, WS21-T17) — the pure half: the
 * `package.yaml` schema, the `#[[pkg:<name>@<range>/<file>]]` marker, and the
 * path rules for files inside a package.
 *
 * Prompt files under `prompts/` are unversioned: a flow that includes
 * `#[[file:prompts/x.md]]` silently follows whatever that file currently says,
 * which makes a shared prompt library impossible to roll out per version. A
 * package fixes one or more prompt files under a name and a SemVer version
 * (`flows/prompts/<name>/package.yaml`, or `<name>@<version>/` when several
 * versions sit side by side), and an include names a version RANGE that
 * resolves to the highest matching package — the same resolution rule flow
 * templates use (ADR 0075 decision 5).
 *
 * Unlike `#[[file:…]]`, which warns and substitutes an empty string when the
 * file is missing, a package include fails the flow LOAD: a package is an
 * explicit, versioned dependency, and silently dropping its content would
 * change a prompt without any signal (fail-closed). The errors travel as
 * `FlowIncludeError` through the existing load-failure ledger.
 *
 * I/O lives in `prompt-package-registry.ts`; this module stays pure so the
 * grammar and the traversal rules are testable without a file system.
 */

import { z } from "zod";
import { RELEASE_SEMVER_RE } from "../../eval/flow-release.js";
// `TEMPLATE_ID_RE` comes from the leaf module `template-id.ts`, not from
// `template.ts`: this module is used by `normalize.ts`, which `template.ts`
// itself imports — reading the regex off `template.ts` at schema-definition
// time hits a temporal-dead-zone error when an entry point evaluates
// `prompt-package.ts` first. `resolveTemplateVersion` is only called at
// runtime (never during module evaluation), so that import is cycle-safe.
import { TEMPLATE_ID_RE } from "./template-id.js";
import { resolveTemplateVersion } from "./template.js";

/** Marker for a package include: `#[[pkg:<name>@<range>/<file>]]`. */
export const PKG_INCLUDE_RE = /#\[\[pkg:([^\]]+)\]\]/g;

/**
 * Grammar of the marker body: `<name>@<range>/<file>`. The name follows the
 * template-id grammar; the range is the same closed SemVer subset `extends`
 * accepts; the file is a `/`-separated relative path inside the package.
 */
const PKG_REF_RE = /^([^/@]+)@([^/]+)\/(.+)$/;

/**
 * Package file names the registry reads as manifests, in priority order
 * (YAML first, so a directory carrying both forms stays deterministic).
 */
export const PACKAGE_MANIFEST_FILE_NAMES = [
  "package.yaml",
  "package.yml",
  "package.json",
] as const;

/**
 * Manifest of one prompt package. `name` must equal the directory name —
 * a mismatch would let a package masquerade under another name and silently
 * hijack includes written for it.
 */
export const PromptPackageManifestSchema = z
  .object({
    name: z
      .string()
      .regex(
        TEMPLATE_ID_RE,
        "package name must match the template-id grammar (lowercase, dot/dash/underscore)",
      ),
    version: z
      .string()
      .regex(RELEASE_SEMVER_RE, "package version must be a SemVer version"),
    description: z.string().optional(),
  })
  .strict();

export type PromptPackageManifest = z.infer<typeof PromptPackageManifestSchema>;

/** A parsed manifest plus the absolute directory it was read from. */
export interface PromptPackageSource {
  manifest: PromptPackageManifest;
  /** Absolute path of the package directory, for file reads and errors. */
  dir: string;
}

/** A parsed `#[[pkg:…]]` reference. */
export interface PkgRef {
  name: string;
  range: string;
  /** File path inside the package, as authored. */
  file: string;
}

export type PkgRefResult = PkgRef | { error: string };

/**
 * Parses the body of a `#[[pkg:<name>@<range>/<file>]]` marker. Every failure
 * names the whole marker so the flow author sees what was written.
 */
export function parsePkgRef(body: string): PkgRefResult {
  const trimmed = body.trim();
  const m = PKG_REF_RE.exec(trimmed);
  if (m === null) {
    return {
      error: `invalid prompt package include "#[[pkg:${body}]]" — expected "#[[pkg:<name>@<version-range>/<file>]]"`,
    };
  }
  const name = m[1] as string;
  const range = m[2] as string;
  const file = m[3] as string;
  if (!TEMPLATE_ID_RE.test(name)) {
    return {
      error: `invalid prompt package name "${name}" in "#[[pkg:${body}]]"`,
    };
  }
  if (file.startsWith("/") || file.split("/").includes("..")) {
    return {
      error: `prompt package file "${file}" must stay inside the package (no absolute path, no "..")`,
    };
  }
  return { name, range, file };
}

/**
 * Resolve a package include to the absolute path of its file: pick the
 * highest package version matching the range, then join the file path inside
 * that package's directory. The path is re-checked after joining (belt and
 * braces against encoded traversal) — a file outside the package is an error,
 * never a read.
 */
export function resolvePkgInclude(
  ref: PkgRef,
  availableVersions: ReadonlyMap<string, readonly string[]>,
  packageDirOf: (name: string, version: string) => PromptPackageSource | undefined,
  joinPath: (dir: string, ...parts: string[]) => string,
  normalizePath: (p: string) => string,
): { filePath: string; pkg: PromptPackageSource } | { error: string } {
  const versions = availableVersions.get(ref.name);
  if (versions === undefined) {
    const names = [...availableVersions.keys()].sort();
    return {
      error: `prompt package "${ref.name}" not found (available: ${
        names.length === 0 ? "none" : names.join(", ")
      })`,
    };
  }
  const resolved = resolveTemplateVersion(ref.range, [...versions]);
  if ("error" in resolved) {
    return {
      error: `prompt package "${ref.name}": ${resolved.error}`,
    };
  }
  const pkg = packageDirOf(ref.name, resolved.version);
  if (pkg === undefined) {
    return {
      error: `prompt package "${ref.name}@${resolved.version}" vanished during load`,
    };
  }
  const filePath = normalizePath(joinPath(pkg.dir, ...ref.file.split("/")));
  if (filePath !== pkg.dir && !filePath.startsWith(pkg.dir + "/")) {
    return {
      error: `prompt package file "${ref.file}" escapes the package "${ref.name}"`,
    };
  }
  return { filePath, pkg };
}
