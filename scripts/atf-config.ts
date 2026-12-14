#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * atf-config — compile a deployment manifest into service configuration.
 *
 * `atf.yaml` is the declared source of a deployment (ADR 0065); the services
 * keep reading plain environment files. This tool is the compiler between the
 * two: it validates the manifest (structure plus cross-service consistency),
 * renders one env file per service deterministically, and reports what it did
 * — every `overrides` entry and every assumption is listed, so a reviewer can
 * see the whole escape-hatch surface of a deployment in one output.
 *
 * Usage:
 *   bun run scripts/atf-config.ts render --manifest atf.yaml --out deploy-out/
 *
 * Output: `runtime.env`, `search.env`, `extract.env`, `gate-<name>.env` and a
 * `gate-<name>.config.yaml` fragment per Gate under `--out`. Rendering is
 * deterministic — the same manifest always produces byte-identical files, so
 * a rendered tree can be committed and diffed.
 *
 * Exit codes: 0 = rendered, 1 = invalid manifest or write error, 2 = usage.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  formatEnvFile,
  parseManifest,
  parseYamlSubset,
  renderDeployment,
  type RenderedDeployment,
} from "../packages/deployment-manifest/src/index.ts";

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

const USAGE = `atf-config — compile a deployment manifest (atf.yaml) into service configuration

Usage:
  bun run scripts/atf-config.ts render --manifest <atf.yaml> --out <dir>

Options:
  --manifest <file>   the deployment manifest to compile (required)
  --out <dir>         directory to write the rendered files into (required;
                      created when missing)
  --help, -h          show this help

Writes, relative to --out:
  runtime.env, search.env, extract.env, gate-<name>.env
  gate-<name>.config.yaml   (per Gate, merge into that Gate's config dir)

Exit codes: 0 = rendered, 1 = invalid manifest or write error, 2 = usage.`;

interface RenderOptions {
  manifest: string;
  out: string;
}

/** Parse `render` subcommand arguments. Returns null (and prints) on usage error. */
export function parseArgs(argv: string[]): RenderOptions | null {
  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h" || command === undefined) {
    console.log(USAGE);
    return null;
  }
  if (command !== "render") {
    console.error(`Unknown command "${command}".\n\n${USAGE}`);
    return null;
  }
  let manifest: string | undefined;
  let out: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] ?? "";
    const value = rest[i + 1];
    if (flag === "--manifest" || flag === "--out") {
      if (value === undefined) {
        console.error(`${flag} requires a value.`);
        return null;
      }
      if (flag === "--manifest") manifest = value;
      else out = value;
      i++;
      continue;
    }
    if (flag === "--help" || flag === "-h") {
      console.log(USAGE);
      return null;
    }
    console.error(`Unknown option "${flag}".\n\n${USAGE}`);
    return null;
  }
  if (manifest === undefined || out === undefined) {
    console.error(`render requires --manifest and --out.\n\n${USAGE}`);
    return null;
  }
  return { manifest, out };
}

/**
 * Render a manifest source string and write the files. Returns the rendered
 * deployment so callers (and tests) can inspect the report without reading
 * the output directory back.
 */
export function renderToFilesystem(
  manifestSource: string,
  outDir: string,
): RenderedDeployment {
  const manifest = parseManifest(parseYamlSubset(manifestSource));
  const deployment = renderDeployment(manifest);
  mkdirSync(outDir, { recursive: true });
  for (const env of deployment.env) {
    writeFileSync(path.join(outDir, env.fileName), formatEnvFile(env), "utf8");
  }
  for (const fragment of deployment.gateFragments) {
    writeFileSync(path.join(outDir, fragment.fileName), fragment.yaml, "utf8");
  }
  return deployment;
}

/** Human-readable summary of what the render did (ADR 0065 §5 visibility). */
export function formatSummary(deployment: RenderedDeployment): string {
  const lines: string[] = [];
  lines.push(`Rendered ${deployment.env.length} env file(s):`);
  for (const env of deployment.env) lines.push(`  ${env.fileName}`);
  for (const fragment of deployment.gateFragments) lines.push(`  ${fragment.fileName}`);
  if (deployment.report.overrides.length > 0) {
    lines.push(
      `Overrides (escape hatch, review each): ${deployment.report.overrides.join(", ")}`,
    );
  }
  for (const note of deployment.report.notes) lines.push(`Note: ${note}`);
  return `${lines.join("\n")}\n`;
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));
  if (options === null) return EXIT_USAGE;
  let source: string;
  try {
    source = readFileSync(options.manifest, "utf8");
  } catch {
    console.error(`Cannot read manifest: ${options.manifest}`);
    return EXIT_FAIL;
  }
  try {
    const deployment = renderToFilesystem(source, options.out);
    process.stdout.write(formatSummary(deployment));
    return EXIT_OK;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EXIT_FAIL;
  }
}

if (import.meta.main) {
  process.exit(main());
}
