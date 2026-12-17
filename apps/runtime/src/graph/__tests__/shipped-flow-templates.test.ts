// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The shipped template example (ADR 0075, WS21-T11): the files under
 * `deploy/examples/flows/` load through the real parser service — the two
 * instances register as fully expanded flows, the template file itself never
 * registers, and the template file validates against the published
 * `flow-template.schema.json` (the root-file schema walk in
 * `json-schema-export.test.ts` does not recurse into `templates/`).
 *
 * The provider registry gets the synthetic `quickstart` instance the CI gate
 * and `deploy/examples/compose.yaml` configure, so `07-model-echo` and
 * `08-first-assistant` load the same way here as in the release pipeline.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { z } from "zod";
import { createFlowParserService } from "../flow-parser.js";
import { getFlowLoadFailures, resetFlowLoadFailures } from "../flow-parser/validate.js";
import { clearTemplateRegistryCache } from "../flow-parser/template-registry.js";
import { buildFlowTemplateJsonSchema } from "../flow-parser/json-schema-export.js";
import { templateProvenanceOf } from "../flow-revision.js";
import { setProviderRegistry } from "../../config/providers.js";

const EXAMPLES_DIR = path.join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "deploy",
  "examples",
  "flows",
);

beforeEach(() => {
  resetFlowLoadFailures();
  setProviderRegistry([
    { name: "quickstart", protocol: "openai", url: "http://model-mock:8080/v1", local: true },
  ]);
});

afterEach(() => {
  setProviderRegistry(undefined);
  clearTemplateRegistryCache();
  resetFlowLoadFailures();
});

describe("shipped template example (deploy/examples/flows)", () => {
  test("both instances load expanded, the template never registers", async () => {
    const service = createFlowParserService(EXAMPLES_DIR);
    await service.start();
    try {
      expect(getFlowLoadFailures()).toEqual([]);

      const acme = service.getRegistry().get("acme-research");
      if (acme === undefined) throw new Error("acme-research did not load");
      expect(acme.name).toBe("ACME Research Assistant");
      expect(acme.nodes).toHaveLength(2);
      const acmeRetrieve = acme.nodes.find((n) => n.id === "retrieve");
      if (acmeRetrieve === undefined) throw new Error("missing retrieve node");
      // Whole-value placeholders keep their type: top_k stays an integer default.
      expect(acmeRetrieve.config).toMatchObject({ collection: "acme_handbook", topK: 6 });
      const acmeAnswer = acme.nodes.find((n) => n.id === "answer");
      if (acmeAnswer === undefined) throw new Error("missing answer node");
      expect(acmeAnswer.systemPrompt).toContain("Tone: neutral");

      const globex = service.getRegistry().get("globex-research");
      if (globex === undefined) throw new Error("globex-research did not load");
      const globexRetrieve = globex.nodes.find((n) => n.id === "retrieve");
      if (globexRetrieve === undefined) throw new Error("missing retrieve node");
      // The instance's `patches` deep-merged into the expanded node.
      expect(globexRetrieve.config).toMatchObject({
        collection: "globex_policies",
        minScore: 0.45,
      });
      const globexAnswer = globex.nodes.find((n) => n.id === "answer");
      if (globexAnswer === undefined) throw new Error("missing answer node");
      expect(globexAnswer.systemPrompt).toContain("Tone: formal");

      // Provenance points at the shipped template file (WS21-T08).
      const provenance = templateProvenanceOf(acme);
      if (provenance === undefined) throw new Error("missing template provenance");
      expect(provenance.id).toBe("research-assistant");
      expect(provenance.version).toBe("1.0.0");
      const templateBytes = fs.readFileSync(
        path.join(EXAMPLES_DIR, "templates", "research-assistant.template.yaml"),
      );
      expect(provenance.sha256).toBe(createHash("sha256").update(templateBytes).digest("hex"));

      // The template is an expansion source, never a flow of its own.
      expect(service.getRegistry().get("research-assistant")).toBeUndefined();
    } finally {
      await service.stop();
    }
  });

  test("every shipped template file validates against flow-template.schema.json", () => {
    const templateDir = path.join(EXAMPLES_DIR, "templates");
    const files = fs.readdirSync(templateDir).filter((f) => f.endsWith(".template.yaml"));
    expect(files.length).toBeGreaterThan(0);
    const schema = buildFlowTemplateJsonSchema();
    // biome-ignore lint/suspicious/noExplicitAny: raw JSON Schema traversal in tests
    const validator = z.fromJSONSchema(schema as never) as z.ZodType<any>;
    for (const file of files) {
      const parsed = parse(fs.readFileSync(path.join(templateDir, file), "utf8"));
      expect({ file, issues: validator.safeParse(parsed).success }).toEqual({
        file,
        issues: true,
      });
    }
  });
});
