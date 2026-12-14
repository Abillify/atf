// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Alternative render targets (`src/format.ts`)
 *
 * The env files are the canonical output; Helm and Compose are projections of
 * the same mapping (WS09-T06/T07) so an operator on either platform gets the
 * declared deployment without maintaining a second copy of the variables.
 * Both emit fragments — mergeable pieces, not whole files — because the chart
 * and the compose file carry platform concerns (images, volumes, ports) the
 * manifest deliberately does not know.
 *
 * Deterministic like the env output: sorted variables, stable JSON.
 */

import type { Manifest } from "./manifest.ts";
import { atfProfileValue } from "./render.ts";
import type { RenderedDeployment, RenderedEnv } from "./render.ts";

const FRAGMENT_HEADER = "# Generated from atf.yaml by atf-config — do not edit; regenerate instead.";

/** YAML single-quote a scalar, doubling embedded quotes. */
function yamlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function envName(env: RenderedEnv): string {
  return env.gateName !== undefined ? `gate-${env.gateName}` : env.target;
}

/**
 * Helm `values.yaml` fragment. Shape follows `deploy/helm/atf/values.yaml`:
 * `global.profile` carries the operational profile platform-wide, and each
 * service block gets an `extraEnv` list with the rendered variables (the
 * chart merges extraEnv into the container). Values are quoted so a `${VAR}`
 * reference survives Helm templating untouched.
 */
export function formatHelmValues(manifest: Manifest, deployment: RenderedDeployment): string {
  const lines: string[] = [FRAGMENT_HEADER, "global:", `  profile: ${yamlQuote(atfProfileValue(manifest.profile))}`];
  for (const env of deployment.env) {
    const names = Object.keys(env.vars).sort();
    if (names.length === 0) continue;
    lines.push(`${envName(env)}:`, "  extraEnv:");
    for (const name of names) {
      lines.push(
        `    - name: ${name}`,
        `      value: ${yamlQuote(env.vars[name] ?? "")}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Docker Compose fragment: `environment:` blocks per service, matching the
 * service names in `deploy/examples/compose.yaml` (runtime, search, extract,
 * gate-<name>). `${VAR}` references are emitted unquoted so Compose expands
 * them from the shell/`.env`, exactly like the example file does.
 */
export function formatCompose(_manifest: Manifest, deployment: RenderedDeployment): string {
  const blocks: string[] = [FRAGMENT_HEADER];
  for (const env of deployment.env) {
    const names = Object.keys(env.vars).sort();
    const body = names.map((name) => `      ${name}: ${env.vars[name] ?? '""'}`);
    blocks.push(`${envName(env)}:\n    environment:`);
    if (body.length > 0) blocks.push(body.join("\n"));
  }
  return `${blocks.join("\n")}\n`;
}
