// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Prompt package discovery for versioned prompt packages (ADR 0075, WS21-T17)
 * — the I/O half that the pure {@link ./prompt-package.ts} module leaves out.
 *
 * A package lives under `<flowsDir>/prompts/` as a directory with a
 * `package.yaml` manifest: either `prompts/<name>/` (one version) or
 * `prompts/<name>@<version>/` (several versions side by side, the layout the
 * plan prescribes for co-existing releases). The scan is one level deep and
 * mirrors `template-registry.ts`: per-directory mtime cache so hot-reload
 * picks up an edited package, malformed manifests collected as `problems`
 * rather than thrown, and a missing `prompts/` directory yielding an empty
 * registry — the feature stays inert until a package exists.
 *
 * Loose prompt files (`prompts/x.md`, included via `#[[file:…]]`) are
 * unaffected: only directories carrying a manifest are packages.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parseFlowFile } from "../../util/parse-flow-file.js";
import {
  PACKAGE_MANIFEST_FILE_NAMES,
  PromptPackageManifestSchema,
  type PromptPackageManifest,
  type PromptPackageSource,
} from "./prompt-package.js";

/** Sub-directory of a flows dir that holds prompt files and packages. */
export const PROMPTS_DIR_NAME = "prompts";

/** A discovered package: manifest, directory, and the name the dir declares. */
interface RegistryEntry {
  manifest: PromptPackageManifest;
  dir: string;
}

/** Per-directory cache entry: the manifest file's mtime guards staleness. */
interface DirCacheEntry {
  mtimeMs: number;
  entry: RegistryEntry | null;
}

/** A package directory that failed to load, for the load-failure ledger. */
export interface PromptPackageProblem {
  fileName: string;
  reason: string;
}

/**
 * The set of prompt packages under one flows directory. Lookups are pure
 * over the scanned map; only {@link loadPromptPackageRegistry} touches disk.
 */
export class PromptPackageRegistry {
  private constructor(
    /** `name -> version -> entry`, insertion-ordered per name. */
    private readonly byName: Map<string, Map<string, RegistryEntry>>,
    /** Package dirs that failed to load, surfaced as load failures. */
    readonly problems: PromptPackageProblem[],
  ) {}

  static build(
    entries: RegistryEntry[],
    problems: PromptPackageProblem[],
  ): PromptPackageRegistry {
    const byName = new Map<string, Map<string, RegistryEntry>>();
    for (const e of entries) {
      let versions = byName.get(e.manifest.name);
      if (versions === undefined) {
        versions = new Map<string, RegistryEntry>();
        byName.set(e.manifest.name, versions);
      }
      // Two directories claiming name@version: the first (alphabetically
      // earliest) wins deterministically; the duplicate is ignored rather
      // than making every flow that includes the package fail to load.
      if (!versions.has(e.manifest.version)) versions.set(e.manifest.version, e);
    }
    return new PromptPackageRegistry(byName, problems);
  }

  static empty(): PromptPackageRegistry {
    return new PromptPackageRegistry(new Map(), []);
  }

  /** `name -> versions` for the pure resolver; sorted for stable messages. */
  available(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const [name, versions] of this.byName) {
      out.set(name, [...versions.keys()]);
    }
    return out;
  }

  /** The package for one exact name+version, or undefined. */
  get(name: string, version: string): PromptPackageSource | undefined {
    const e = this.byName.get(name)?.get(version);
    return e === undefined ? undefined : { manifest: e.manifest, dir: e.dir };
  }
}

/** Cache keyed by absolute package dir; mtime-invalidated. */
const dirCache = new Map<string, DirCacheEntry>();

function manifestPath(dir: string): string | undefined {
  for (const name of PACKAGE_MANIFEST_FILE_NAMES) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // not present — try the next candidate
    }
  }
  return undefined;
}

/**
 * Read one package directory. The directory name decides the expected name:
 * `<name>/` or `<name>@<version>/`; the manifest must agree (a mismatch is a
 * problem, not a silent rename). Returns `null` for a directory that is not a
 * package (no manifest) — that is a loose prompt folder, not an error.
 */
function readPackageDir(dir: string, dirName: string): DirCacheEntry {
  const mp = manifestPath(dir);
  if (mp === undefined) return { mtimeMs: -1, entry: null };
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(mp).mtimeMs;
  } catch {
    return { mtimeMs: -1, entry: null };
  }
  const cached = dirCache.get(dir);
  if (cached !== undefined && cached.mtimeMs === mtimeMs) return cached;

  let entry: RegistryEntry | null = null;
  try {
    const parsed = parseFlowFile(mp);
    const manifest = PromptPackageManifestSchema.parse(parsed);
    const [expectedName, expectedVersion] = dirName.split("@");
    if (manifest.name !== expectedName) {
      throw new Error(
        `package name "${manifest.name}" does not match directory "${dirName}"`,
      );
    }
    if (expectedVersion !== undefined && manifest.version !== expectedVersion) {
      throw new Error(
        `package version "${manifest.version}" does not match directory version "${expectedVersion}"`,
      );
    }
    entry = { manifest, dir };
  } catch {
    // Malformed manifests are reported via `problems` by the scanner; the
    // cache stores null so a broken file is not re-read on every load.
    entry = null;
  }
  const result: DirCacheEntry = { mtimeMs, entry };
  dirCache.set(dir, result);
  return result;
}

/**
 * Scan `<flowsDir>/prompts/` (one level) for package directories. A directory
 * without a manifest is a loose prompt folder (skipped silently); a directory
 * with a broken manifest or a name mismatch becomes a `problem`. A missing
 * `prompts/` directory yields an empty registry.
 */
export function loadPromptPackageRegistry(flowsDir: string): PromptPackageRegistry {
  const dir = path.join(flowsDir, PROMPTS_DIR_NAME);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return PromptPackageRegistry.empty();
  }
  const entries: RegistryEntry[] = [];
  const problems: PromptPackageProblem[] = [];
  for (const name of names.sort()) {
    const child = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(child);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const cached = readPackageDir(child, name);
    if (cached.entry === null) {
      if (manifestPath(child) !== undefined) {
        problems.push({
          fileName: `${PROMPTS_DIR_NAME}/${name}/package.yaml`,
          reason:
            "not a valid prompt package (manifest unreadable, or name/version does not match the directory — see ADR 0075)",
        });
      }
      continue;
    }
    entries.push(cached.entry);
  }
  return PromptPackageRegistry.build(entries, problems);
}

/** Clears the in-memory package cache (used by tests and hot-reload). */
export function clearPromptPackageRegistryCache(): void {
  dirCache.clear();
}
