// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Generates `schema.json` — the JSON Schema for `atf.yaml` — from the Zod
 * schema itself, so editor validation can never drift from the runtime schema.
 *
 *   bun run schema          # write schema.json
 *   bun run schema:check    # fail if schema.json is out of date
 *
 * The schema describes the *input* document (`io: "input"`): fields with
 * defaults are optional in a manifest even though the parsed object always
 * has them. Cross-service consistency rules (`validateManifest`) are not
 * expressible in JSON Schema and are deliberately absent here — an editor
 * flags shape, the generator refuses contradictions.
 */
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { manifestSchema } from "../src/manifest.ts";

const outPath = resolve(import.meta.dir, "..", "schema.json");
const checkOnly = process.argv.includes("--check");

const jsonSchema = z.toJSONSchema(manifestSchema, {
  target: "draft-2020-12",
  io: "input",
  unrepresentable: "any",
});

// Deterministic: fixed serialisation, trailing newline, no timestamps.
const rendered = `${JSON.stringify(jsonSchema, null, 2)}\n`;

if (checkOnly) {
  let current = "";
  try {
    current = await readFile(outPath, "utf8");
  } catch {
    current = "";
  }
  if (current !== rendered) {
    console.error(
      `schema.json is out of date — run 'bun run schema' (in packages/deployment-manifest).`,
    );
    process.exit(1);
  }
  console.log("schema.json is up to date.");
} else {
  await writeFile(outPath, rendered);
  console.log(`Wrote ${outPath}`);
}
