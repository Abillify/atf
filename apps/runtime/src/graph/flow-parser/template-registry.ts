// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Template file discovery for flow templates (ADR 0075) — the I/O half that
 * the pure {@link ./template.ts} module deliberately leaves out.
 *
 * The loader must resolve an instance's `extends: { template: "<id>@<range>" }`
 * against the `*.template.yaml|json` files under `<flowsDir>/templates/`.
 * Reading, parsing and hashing those files is file-system work, so it lives
 * here rather than in the pure module; the loader calls {@link loadTemplateRegistry}
 * at a single hook point and hands the result to the pure resolver.
 *
 * Caching mirrors `model-shortcuts.ts`: keyed by absolute path, invalidated on
 * mtime change, so hot-reload (WS21-T07) picks up an edited template without a
 * restart. Several versions of one template id may sit side by side as
 * separate files; the registry keeps every version and lets the pure resolver
 * pick the highest match.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { parseFlowFile } from "../../util/parse-flow-file.js";
import {
  FlowTemplateFileSchema,
  isTemplateFileName,
  selectTemplate,
  expandInstanceFlow,
  type FlowTemplateFile,
  type TemplateExpansion,
  type TemplateSource,
} from "./template.js";

/** Sub-directory of a flows dir that holds template files (never flows). */
export const TEMPLATES_DIR_NAME = "templates";

/** True for paths below `<flowsDir>/templates/` (relative to the flows dir). */
export function isTemplatePath(relToFlowsDir: string): boolean {
  return (
    relToFlowsDir === TEMPLATES_DIR_NAME ||
    relToFlowsDir.startsWith(`${TEMPLATES_DIR_NAME}${path.sep}`)
  );
}

/** A parsed template file plus the SHA-256 of its raw bytes. */
interface RegistryEntry {
  file: FlowTemplateFile;
  sha256: string;
  /** Absolute path, for error messages. */
  filePath: string;
}

/** Per-file cache entry: mtime guards staleness. */
interface FileCacheEntry {
  mtimeMs: number;
  entry: RegistryEntry | null;
}

/** Files that failed to parse, remembered so the loader reports them once. */
interface TemplateProblem {
  fileName: string;
  reason: string;
}

/**
 * The set of templates discovered under one flows directory. Pure lookups
 * ({@link available}, {@link resolve}) are separated from the file scan so the
 * loader can pass `available()` to the pure {@link selectTemplate}.
 */
export class TemplateRegistry {
  private constructor(
    private readonly entries: RegistryEntry[],
    /** Templates that failed to load, for surfacing as load failures. */
    readonly problems: TemplateProblem[],
  ) {}

  /** Build a registry from scanned entries (used by {@link loadTemplateRegistry}). */
  static build(entries: RegistryEntry[], problems: TemplateProblem[]): TemplateRegistry {
    return new TemplateRegistry(entries, problems);
  }

  static empty(): TemplateRegistry {
    return new TemplateRegistry([], []);
  }

  /** `id -> versions` for the pure resolver; sorted for stable messages. */
  available(): Map<string, string[]> {
    const byId = new Map<string, string[]>();
    for (const e of this.entries) {
      const list = byId.get(e.file.template.id);
      if (list === undefined) byId.set(e.file.template.id, [e.file.template.version]);
      else if (!list.includes(e.file.template.version)) list.push(e.file.template.version);
    }
    return byId;
  }

  /** The parsed file for one exact id+version, or undefined. */
  get(id: string, version: string): TemplateSource | undefined {
    const e = this.entries.find(
      (x) => x.file.template.id === id && x.file.template.version === version,
    );
    return e === undefined ? undefined : { file: e.file, sha256: e.sha256 };
  }

  /**
   * Resolve an instance's `extends` reference and expand it — the combined
   * entry point the loader uses. Returns `{ errors }` (never throws) for a
   * malformed `extends`, an unknown id, an unsatisfied range, a parameter
   * error, or a bad patch, so the loader records a load failure like any
   * other.
   */
  expandInstance(instanceRaw: Record<string, unknown>): TemplateExpansion {
    const ext: unknown = instanceRaw.extends;
    const ref =
      typeof ext === "object" && ext !== null && !Array.isArray(ext)
        ? (ext as Record<string, unknown>).template
        : undefined;
    if (typeof ref !== "string") {
      return {
        errors: [
          'extends.template must be "<id>@<version-range>", e.g. "research-assistant@^1.2"',
        ],
      };
    }
    const selected = selectTemplate(ref, this.available());
    if ("error" in selected) return { errors: [selected.error] };
    const source = this.get(selected.id, selected.version);
    if (source === undefined) {
      return {
        errors: [`template "${selected.id}@${selected.version}" vanished during load`],
      };
    }
    return expandInstanceFlow(source, instanceRaw);
  }
}

/** Cache keyed by absolute template path; mtime-invalidated. */
const fileCache = new Map<string, FileCacheEntry>();

function readTemplateFile(filePath: string): FileCacheEntry {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs;
  } catch {
    return { mtimeMs: -1, entry: null };
  }
  const cached = fileCache.get(filePath);
  if (cached !== undefined && cached.mtimeMs === mtimeMs) return cached;

  let entry: RegistryEntry | null = null;
  try {
    const bytes = fs.readFileSync(filePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const parsed = parseFlowFile(filePath);
    const file = FlowTemplateFileSchema.parse(parsed);
    entry = { file, sha256, filePath };
  } catch {
    // A malformed template is reported via `problems` below, not thrown here;
    // the per-file cache stores the null so we do not re-read every load.
    entry = null;
  }
  const result: FileCacheEntry = { mtimeMs, entry };
  fileCache.set(filePath, result);
  return result;
}

/**
 * Scan `<flowsDir>/templates/` (non-recursive) and build a registry. A missing
 * directory yields an empty registry — the feature is inert until a template
 * file exists. Files that fail to parse are collected in `problems` so the
 * loader can surface them as load failures rather than silently ignoring them.
 */
export function loadTemplateRegistry(flowsDir: string): TemplateRegistry {
  const dir = path.join(flowsDir, TEMPLATES_DIR_NAME);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return TemplateRegistry.empty();
  }
  const entries: RegistryEntry[] = [];
  const problems: TemplateProblem[] = [];
  for (const name of names.sort()) {
    if (!isTemplateFileName(name)) continue;
    const filePath = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const cached = readTemplateFile(filePath);
    if (cached.entry === null) {
      problems.push({
        fileName: `${TEMPLATES_DIR_NAME}/${name}`,
        reason: "not a valid flow template file (see ADR 0075)",
      });
      continue;
    }
    entries.push(cached.entry);
  }
  return TemplateRegistry.build(entries, problems);
}

/** Clears the in-memory template cache (used by tests and hot-reload). */
export function clearTemplateRegistryCache(): void {
  fileCache.clear();
}
