// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Mapping-completeness test (ADR 0065).
 *
 * `packages/deployment-manifest/src/render.ts` is the manifest → environment
 * mapping table. This test renders a manifest that exercises every mapping
 * path and asserts that each generated variable exists in the owning service's
 * section of the generated configuration reference (`docs/CONFIGURATION.md`,
 * parsed with `config-inventory`'s parser). A generator that invents a
 * variable no service reads — or renames one without updating the reference —
 * fails here instead of at a customer's first deployment.
 *
 * Two documented rules, not exemptions from checking:
 *   - `NAME_FILE` (ADR 0040): a rendered `NAME_FILE` is valid when the
 *     reference lists `NAME`; the file pointer is the reference's own
 *     convention, not a separate variable.
 *   - `ATF_PROFILE` on a Gate: the platform-wide profile variable is resolved
 *     by `@atf/security-kit` before any service reads its own config, so it is
 *     documented in the reference's prose (under `MCPGATE_ENV`) rather than as
 *     a Gate config-schema row. It is still checked to exist in the document.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  parseManifest,
  parseYamlSubset,
  renderDeployment,
  type RenderTarget,
} from "../packages/deployment-manifest/src/index.ts";
import { parseReference } from "./config-inventory.ts";

const REFERENCE_PATH = new URL("../docs/CONFIGURATION.md", import.meta.url);
const referenceMarkdown = readFileSync(REFERENCE_PATH, "utf8");
const referenceRows = parseReference(referenceMarkdown);

/** Render target → CONFIGURATION.md section heading. */
const SECTION: Record<RenderTarget, string> = {
  runtime: "Runtime",
  search: "Search",
  extract: "Extract",
  gate: "Gate",
};

function referenceHas(section: string, name: string): boolean {
  return referenceRows.some((r) => r.service === section && r.name === name);
}

/**
 * A rendered variable is covered when the section lists it directly, or — for
 * ADR 0040 file pointers — lists the base name it points to.
 */
function variableIsDeclared(section: string, name: string): boolean {
  if (referenceHas(section, name)) return true;
  if (name.endsWith("_FILE")) return referenceHas(section, name.slice(0, -"_FILE".length));
  return false;
}

/**
 * A manifest touching every mapping path: multi-tenancy, preset, all identity
 * fields, all service URLs, native TLS, all three secret keys (as `file:`
 * pointers), providers with an `env:` API key, a Gate with a config dir, and
 * the enabled knowledge view.
 */
const FULL_MANIFEST = [
  "apiVersion: atf.dev/v1alpha1",
  "profile: production",
  "preset: regulated-multitenant",
  "tenancy:",
  "  mode: multi",
  "  issuerTenants:",
  '    "https://idp.example/": ["acme", "globex"]',
  "identity:",
  "  oidcIssuer: https://idp.example/",
  "  audiences:",
  "    runtime: atf-runtime",
  "    search: atf-search",
  "    crm: atf-crm-txn",
  "tls:",
  "  mode: native",
  "  certFile: /etc/tls/tls.crt",
  "  keyFile: /etc/tls/tls.key",
  "  clientCaFile: /etc/tls/client-ca.pem",
  "providers:",
  "  - name: gpu",
  "    protocol: openai",
  "    url: http://gpu.example.test:8000/v1",
  "    apiKey: env:GPU_API_KEY",
  "keys:",
  "  evidence: file:/run/secrets/evidence.pem",
  "  receipts: file:/run/secrets/receipts.pem",
  "  transaction: file:/run/secrets/transaction.key",
  "services:",
  "  runtime:",
  "    url: https://atf.example.com",
  "  search:",
  "    url: https://search.example.com",
  "  extract:",
  "    url: https://extract.example.com",
  "  gate:",
  "    - name: crm",
  "      url: https://crm.example.com",
  "      transactionAudience: atf-crm-txn",
  "      configDir: /etc/mcpgate/crm",
  "knowledgeView:",
  "  enabled: true",
].join("\n");

const deployment = renderDeployment(parseManifest(parseYamlSubset(FULL_MANIFEST)));

describe("manifest → environment mapping (ADR 0065)", () => {
  it("the fixture renders every mapping path", () => {
    // Guard the guard: if a path stops rendering, the coverage test below
    // would silently shrink. These are the variables the full manifest must
    // produce, per target.
    const varsByFile = new Map(deployment.env.map((e) => [e.fileName, Object.keys(e.vars)]));
    expect(varsByFile.get("runtime.env")).toContain("JWT_ISSUER_TENANTS");
    expect(varsByFile.get("runtime.env")).toContain("PROVIDERS");
    expect(varsByFile.get("runtime.env")).toContain("PEER_HEALTH_URLS");
    expect(varsByFile.get("runtime.env")).toContain("EVIDENCE_SIGNING_KEY_FILE");
    expect(varsByFile.get("search.env")).toContain("API_OIDC_ISSUERS");
    expect(varsByFile.get("search.env")).toContain("TLS_CLIENT_CA_FILE");
    expect(varsByFile.get("extract.env")).toContain("CONVERTER_MODE");
    expect(varsByFile.get("gate-crm.env")).toContain("MCPGATE_TRANSACTION_JWKS_URI");
    expect(varsByFile.get("gate-crm.env")).toContain("MCPGATE_CONFIG_DIR");
    expect(varsByFile.get("runtime.env")).toContain("KNOWLEDGE_SEARCH_URL");
    expect(varsByFile.get("runtime.env")).toContain("KNOWLEDGE_EXTRACT_AUDIENCE");
    expect(varsByFile.get("search.env")).toContain("OPERATOR_READ_ENABLED");
    expect(varsByFile.get("search.env")).toContain("TRANSACTION_ISSUER");
    expect(varsByFile.get("extract.env")).toContain("TRANSACTION_JWKS_URI");
    expect(varsByFile.get("extract.env")).toContain("TRANSACTION_AUDIENCE");
  });

  it("every generated variable exists in the owning service's reference section", () => {
    const uncovered: string[] = [];
    for (const env of deployment.env) {
      const section = SECTION[env.target];
      for (const name of Object.keys(env.vars)) {
        if (variableIsDeclared(section, name)) continue;
        if (env.target === "gate" && name === "ATF_PROFILE") {
          // Platform-wide variable: must at least appear in the document.
          if (referenceMarkdown.includes("`ATF_PROFILE`")) continue;
        }
        uncovered.push(`${env.fileName}: ${name}`);
      }
    }
    expect(uncovered).toEqual([]);
  });

  it("every Gate YAML fragment key exists in the Gate YAML reference", () => {
    // The YAML section uses a 4-column table (Key | Type | Default |
    // Description) and is not part of parseReference's service sections.
    const yamlSection = referenceMarkdown.slice(
      referenceMarkdown.indexOf("## Gate configuration file (YAML)"),
    );
    const declaredKeys = new Set(
      [...yamlSection.matchAll(/^\|\s*`([a-zA-Z0-9.[\]_]+)`\s*\|/gm)].map((m) => m[1]),
    );
    expect(deployment.gateFragments.length).toBe(1);
    const fragment = deployment.gateFragments[0];
    if (fragment === undefined) throw new Error("expected one gate fragment");
    const keys: string[] = [];
    const stack: string[] = [];
    for (const line of fragment.yaml.split("\n")) {
      if (line.startsWith("#") || line.trim() === "") continue;
      const match = /^( *)([a-zA-Z0-9]+):/.exec(line);
      if (match === null) continue;
      const depth = (match[1] ?? "").length / 2;
      stack.length = depth;
      stack.push(match[2] ?? "");
      keys.push(stack.join("."));
    }
    const missing = keys.filter((k) => !declaredKeys.has(k));
    expect(missing).toEqual([]);
    // The fragment must actually carry the auth block, or the test above is vacuous.
    expect(keys).toContain("auth.oauth.issuer");
    expect(keys).toContain("auth.oauth.audience");
    expect(keys).toContain("tenantIsolation.enabled");
  });
});
