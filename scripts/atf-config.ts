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
 *   bun run scripts/atf-config.ts render --manifest atf.yaml --format helm --out helm-out/
 *   bun run scripts/atf-config.ts render --manifest atf.yaml --format compose --out compose-out/
 *
 * Output (`--format env`, the default): `runtime.env`, `search.env`,
 * `extract.env`, `gate-<name>.env` and a `gate-<name>.config.yaml` fragment
 * per Gate under `--out`. `--format helm` writes a `values.yaml` fragment for
 * the ATF chart, `--format compose` writes `environment:` blocks matching the
 * service names of the example compose file — both are mergeable fragments,
 * not whole files, because images, volumes and ports stay a platform concern
 * the manifest does not know. Rendering is deterministic — the same manifest
 * always produces byte-identical files, so a rendered tree can be committed
 * and diffed.
 *
 * Exit codes: 0 = rendered, 1 = invalid manifest or write error, 2 = usage.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  formatCompose,
  formatEnvFile,
  formatHelmValues,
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
  bun run scripts/atf-config.ts render --manifest <atf.yaml> --out <dir> [--format <fmt>]

Options:
  --manifest <file>   the deployment manifest to compile (required)
  --out <dir>         directory to write the rendered files into (required;
                      created when missing)
  --format <fmt>      env (default) | helm | compose
  --help, -h          show this help

Writes, relative to --out:
  env:     runtime.env, search.env, extract.env, gate-<name>.env,
           gate-<name>.config.yaml (per Gate, merge into its config dir)
  helm:    values.yaml   (fragment for the ATF chart's values)
  compose: compose-environment.yaml   (environment: blocks per service)

Exit codes: 0 = rendered, 1 = invalid manifest or write error, 2 = usage.`;

const FORMATS = ["env", "helm", "compose"] as const;
export type RenderFormat = (typeof FORMATS)[number];

interface RenderOptions {
  manifest: string;
  out: string;
  format: RenderFormat;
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
  let format: RenderFormat = "env";
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] ?? "";
    const value = rest[i + 1];
    if (flag === "--manifest" || flag === "--out" || flag === "--format") {
      if (value === undefined) {
        console.error(`${flag} requires a value.`);
        return null;
      }
      if (flag === "--manifest") manifest = value;
      else if (flag === "--out") out = value;
      else {
        if (!FORMATS.includes(value as RenderFormat)) {
          console.error(`Unknown --format "${value}" (expected: ${FORMATS.join(", ")}).`);
          return null;
        }
        format = value as RenderFormat;
      }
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
  return { manifest, out, format };
}

/**
 * Render a manifest source string and write the files for one format. Returns
 * the rendered deployment and the file names actually written, so callers
 * (and tests) can inspect the report without reading the output directory
 * back.
 */
export interface RenderResult {
  deployment: RenderedDeployment;
  /** File names written under the output directory, in write order. */
  written: string[];
}

export function renderToFilesystem(
  manifestSource: string,
  outDir: string,
  format: RenderFormat = "env",
): RenderResult {
  const manifest = parseManifest(parseYamlSubset(manifestSource));
  const deployment = renderDeployment(manifest);
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  const write = (fileName: string, content: string): void => {
    writeFileSync(path.join(outDir, fileName), content, "utf8");
    written.push(fileName);
  };
  if (format === "helm") {
    write("values.yaml", formatHelmValues(manifest, deployment));
    return { deployment, written };
  }
  if (format === "compose") {
    write("compose-environment.yaml", formatCompose(manifest, deployment));
    return { deployment, written };
  }
  for (const env of deployment.env) write(env.fileName, formatEnvFile(env));
  for (const fragment of deployment.gateFragments) write(fragment.fileName, fragment.yaml);
  return { deployment, written };
}

/** Human-readable summary of what the render did (ADR 0065 §5 visibility). */
export function formatSummary(result: RenderResult): string {
  const lines: string[] = [`Wrote ${result.written.length} file(s):`];
  for (const fileName of result.written) lines.push(`  ${fileName}`);
  if (result.deployment.report.overrides.length > 0) {
    lines.push(
      `Overrides (escape hatch, review each): ${result.deployment.report.overrides.join(", ")}`,
    );
  }
  for (const note of result.deployment.report.notes) lines.push(`Note: ${note}`);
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
    const result = renderToFilesystem(source, options.out, options.format);
    process.stdout.write(formatSummary(result));
    return EXIT_OK;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EXIT_FAIL;
  }
}

if (import.meta.main) {
  process.exit(main());
}
