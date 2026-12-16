// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MANIFEST_API_VERSION, manifestSchema } from "../src/manifest.ts";

const schemaPath = fileURLToPath(new URL("../schema.json", import.meta.url));

function regenerate(): string {
  const jsonSchema = z.toJSONSchema(manifestSchema, {
    target: "draft-2020-12",
    io: "input",
    unrepresentable: "any",
  });
  return `${JSON.stringify(jsonSchema, null, 2)}\n`;
}

describe("schema.json", () => {
  test("is checked in and matches the Zod schema exactly", async () => {
    const checkedIn = Bun.file(schemaPath);
    expect(checkedIn.size).toBeGreaterThan(0);
    // Same serialisation as scripts/generate-schema.ts — if this fails, the
    // generator was not re-run (`bun run schema`).
    expect(await checkedIn.text()).toBe(regenerate());
  });

  test("declares the manifest apiVersion constant", async () => {
    const schema = (await Bun.file(schemaPath).json()) as {
      properties: { apiVersion: { const: string } };
    };
    expect(schema.properties.apiVersion.const).toBe(MANIFEST_API_VERSION);
  });

  test("keeps the secret-reference pattern visible for editors", async () => {
    const raw = await Bun.file(schemaPath).text();
    // A literal secret must be flagged by editor validation, not only by the
    // generator — the pattern has to survive into the JSON Schema.
    expect(raw).toContain("file:\\\\S+|env:[A-Z_][A-Z0-9_]*");
  });
});
