// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { parseManifest } from "../src/manifest.ts";
import { formatCompose, formatHelmValues } from "../src/format.ts";
import { atfProfileValue, formatEnvFile, renderDeployment } from "../src/render.ts";

const MULTI_PROD = {
  apiVersion: "atf.dev/v1alpha1",
  profile: "production",
  preset: "regulated-multitenant",
  tenancy: {
    mode: "multi",
    issuerTenants: { "https://idp.example/": ["acme", "globus"] },
  },
  identity: {
    oidcIssuer: "https://idp.example/",
    audiences: { runtime: "atf-runtime", crm: "atf-crm-txn" },
  },
  services: {
    runtime: { url: "https://atf.example.com", replicas: 3 },
    gate: [{ name: "crm", url: "https://crm.example.com", transactionAudience: "atf-crm-txn" }],
    search: { url: "https://search.example.com" },
    extract: { url: "https://extract.example.com", converter: "isolated" },
  },
  tls: { mode: "terminated-by-proxy" },
  keys: {
    evidence: "file:/run/secrets/evidence.pem",
    receipts: "file:/run/secrets/receipts.pem",
    transaction: "env:ATF_TXN_KEY",
  },
  providers: [{ name: "gpu", protocol: "openai", url: "https://llm.example.com/v1", apiKey: "env:LLM_KEY" }],
};

function render(doc: Record<string, unknown>) {
  return renderDeployment(parseManifest(doc));
}

describe("renderDeployment", () => {
  const deployment = render(MULTI_PROD);
  const byFile = new Map(deployment.env.map((e) => [e.fileName, e]));

  test("renders one env file per service plus each gate", () => {
    expect([...byFile.keys()].sort()).toEqual([
      "extract.env",
      "gate-crm.env",
      "runtime.env",
      "search.env",
    ]);
  });

  test("runtime carries profile, preset, RLS and issuer binding", () => {
    const runtime = byFile.get("runtime.env")?.vars ?? {};
    expect(runtime.ATF_PROFILE).toBe("production");
    expect(runtime.ATF_PRESET).toBe("regulated-multitenant");
    expect(runtime.TENANT_ISOLATION_ENABLED).toBe("true");
    expect(runtime.TENANT_RLS_ENABLED).toBe("true");
    expect(runtime.TENANT_RLS_REQUIRED).toBe("true");
    expect(JSON.parse(runtime.JWT_ISSUER_TENANTS ?? "")).toEqual({
      "https://idp.example/": ["acme", "globus"],
    });
    expect(runtime.OIDC_ISSUER).toBe("https://idp.example/");
    expect(runtime.OIDC_AUDIENCE).toBe("atf-runtime");
    expect(runtime.PUBLIC_URL).toBe("https://atf.example.com");
  });

  test("peer health urls cover gate, search and extract on /health", () => {
    const runtime = byFile.get("runtime.env")?.vars ?? {};
    expect(runtime.PEER_HEALTH_URLS).toBe(
      "https://crm.example.com/health,https://search.example.com/health,https://extract.example.com/health",
    );
  });

  test("gate audiences map on the runtime and land on the gate", () => {
    const runtime = byFile.get("runtime.env")?.vars ?? {};
    expect(JSON.parse(runtime.AGENT_TRANSACTION_AUDIENCES ?? "")).toEqual({
      crm: "atf-crm-txn",
    });
    const gate = byFile.get("gate-crm.env")?.vars ?? {};
    expect(gate.MCPGATE_TRANSACTION_AUDIENCE).toBe("atf-crm-txn");
    expect(gate.TRUST_PROXY).toBe("true");
  });

  test("file: keys become NAME_FILE pointers, env: keys are comments only", () => {
    const runtime = byFile.get("runtime.env")?.vars ?? {};
    expect(runtime.EVIDENCE_SIGNING_KEY_FILE).toBe("/run/secrets/evidence.pem");
    expect(runtime.RECEIPT_SIGNING_KEY_FILE).toBe("/run/secrets/receipts.pem");
    expect(runtime.AGENT_TRANSACTION_SECRET).toBeUndefined();
    expect(runtime.AGENT_TRANSACTION_SECRET_FILE).toBeUndefined();
    expect(
      (byFile.get("runtime.env")?.comments ?? []).some((c) => c.includes("env:ATF_TXN_KEY")),
    ).toBe(true);
    // The gate verifies with the same transaction key — env: stays a comment there too.
    const gate = byFile.get("gate-crm.env")?.vars ?? {};
    expect(gate.MCPGATE_TRANSACTION_HS256_SECRET).toBeUndefined();
  });

  // biome-ignore lint/suspicious/noTemplateCurlyInString: test title quotes the ${VAR} interpolation syntax
  test("providers render as PROVIDERS JSON with ${VAR} key references", () => {
    const runtime = byFile.get("runtime.env")?.vars ?? {};
    const providers = JSON.parse(runtime.PROVIDERS ?? "[]");
    expect(providers).toEqual([
      {
        name: "gpu",
        protocol: "openai",
        url: "https://llm.example.com/v1",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the rendered value is a literal ${VAR} reference
        apiKey: "${LLM_KEY}",
      },
    ]);
  });

  test("search gets RLS, issuer array and converter url; extract gets search url", () => {
    const search = byFile.get("search.env")?.vars ?? {};
    expect(search.TENANT_ISOLATION_ENABLED).toBe("true");
    expect(JSON.parse(search.API_OIDC_ISSUERS ?? "[]")).toEqual([
      { issuer: "https://idp.example/", audience: "atf-runtime" },
    ]);
    expect(search.CONVERTER_URL).toBe("https://extract.example.com");
    const extract = byFile.get("extract.env")?.vars ?? {};
    expect(extract.SEARCH_URL).toBe("https://search.example.com");
    expect(extract.CONVERTER_MODE).toBe("isolated");
  });

  test("single-tenant dev renders no RLS variables", () => {
    const deployment = render({ apiVersion: "atf.dev/v1alpha1", profile: "dev" });
    const runtime = deployment.env.find((e) => e.fileName === "runtime.env")?.vars ?? {};
    expect(runtime.TENANT_ISOLATION_ENABLED).toBeUndefined();
    expect(runtime.ATF_PROFILE).toBe("development");
  });

  test("overrides pass through and are reported", () => {
    const deployment = render({
      ...MULTI_PROD,
      overrides: { runtime: { RETRIEVAL_CACHE_TTL_MS: "60000" } },
    });
    const runtime = deployment.env.find((e) => e.fileName === "runtime.env")?.vars ?? {};
    expect(runtime.RETRIEVAL_CACHE_TTL_MS).toBe("60000");
    expect(deployment.report.overrides).toEqual(["runtime.RETRIEVAL_CACHE_TTL_MS"]);
    // ADR 0065 §5 / the posture score: the record reaches the Runtime too (names only)
    // so the posture check `manifest_overrides` can lower the score.
    expect(runtime.ATF_MANIFEST_OVERRIDES).toBe("runtime.RETRIEVAL_CACHE_TTL_MS");
  });

  test("no overrides means no ATF_MANIFEST_OVERRIDES record", () => {
    const deployment = render(MULTI_PROD);
    const runtime = deployment.env.find((e) => e.fileName === "runtime.env")?.vars ?? {};
    expect(runtime.ATF_MANIFEST_OVERRIDES).toBeUndefined();
  });

  test("gate overrides without a declared gate are noted, not dropped silently", () => {
    const doc = structuredClone(MULTI_PROD);
    delete (doc.services as Record<string, unknown>).gate;
    const deployment = render({ ...doc, overrides: { gate: { MCPGATE_LOG_JSON: "1" } } });
    expect(
      deployment.report.notes.some((n) => n.includes("overrides.gate ignored")),
    ).toBe(true);
    expect(deployment.report.overrides).toEqual([]);
  });

  test("rendering is deterministic: same manifest, byte-identical files", () => {
    const a = deployment.env.map(formatEnvFile).join("\n---\n");
    const b = render(MULTI_PROD).env.map(formatEnvFile).join("\n---\n");
    expect(a).toBe(b);
  });

  test("env files sort variables and carry the generated header", () => {
    const text = formatEnvFile(byFile.get("runtime.env") ?? deployment.env[0]);
    expect(text.startsWith("# Generated from atf.yaml")).toBe(true);
    const varLines = text.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l));
    const names = varLines.map((l) => l.split("=")[0]);
    expect(names).toEqual([...names].sort());
  });

  test("every variable sits on its own line and round-trips through a KEY=VALUE parser", () => {
    // Regression: joining the sections themselves (instead of their lines)
    // collapsed the whole file into one comma-separated line, which a dotenv
    // parser reads as a single bogus variable.
    const env = byFile.get("runtime.env") ?? deployment.env[0];
    const text = formatEnvFile(env);
    const varLines = text.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l));
    expect(varLines).toHaveLength(Object.keys(env.vars).length);
    for (const line of varLines) {
      const name = line.slice(0, line.indexOf("="));
      expect(env.vars[name]).toBeDefined();
    }
    // The header comment and the variables are separate lines.
    expect(text.split("\n")[0]).toBe(
      "# Generated from atf.yaml by atf-config — do not edit; regenerate instead.",
    );
    expect(text).toContain("\nATF_PROFILE=production\n");
  });

  test("a gate YAML fragment is rendered for oauth + proxy + isolation", () => {
    const fragment = deployment.gateFragments.find((f) => f.gateName === "crm");
    expect(fragment?.yaml).toContain("mode: oauth");
    expect(fragment?.yaml).toContain("issuer: https://idp.example/");
    expect(fragment?.yaml).toContain("audience: atf-crm-txn");
    expect(fragment?.yaml).toContain("trustProxy: true");
    expect(fragment?.yaml).toContain("tenantIsolation:");
  });

  test("native TLS renders TLS_*_FILE for search and extract, not runtime", () => {
    const deployment = render({
      ...MULTI_PROD,
      tls: { mode: "native", certFile: "/e/c.pem", keyFile: "/e/k.pem" },
    });
    const search = deployment.env.find((e) => e.fileName === "search.env")?.vars ?? {};
    expect(search.TLS_CERT_FILE).toBe("/e/c.pem");
    expect(search.TLS_KEY_FILE).toBe("/e/k.pem");
    expect(search.TRUST_PROXY).toBeUndefined();
    const runtime = deployment.env.find((e) => e.fileName === "runtime.env")?.vars ?? {};
    expect(runtime.TLS_CERT_FILE).toBeUndefined();
  });

  test("a file: provider apiKey is rejected with the PROVIDERS_FILE hint", () => {
    expect(() =>
      render({
        ...MULTI_PROD,
        providers: [{ name: "gpu", protocol: "openai", apiKey: "file:/run/secrets/llm" }],
      }),
    ).toThrow(/PROVIDERS_FILE/);
  });
});

describe("formatHelmValues / formatCompose", () => {
  const manifest = parseManifest(MULTI_PROD);
  const deployment = renderDeployment(manifest);

  test("helm fragment sets global.profile and per-service extraEnv", () => {
    const helm = formatHelmValues(manifest, deployment);
    expect(helm).toContain("global:\n  profile: 'production'");
    expect(helm).toContain("runtime:\n  extraEnv:");
    expect(helm).toContain("- name: ATF_PRESET\n      value: 'regulated-multitenant'");
    expect(helm).toContain("gate-crm:");
  });

  test("compose fragment emits environment blocks per service", () => {
    const compose = formatCompose(manifest, deployment);
    expect(compose).toContain("runtime:\n    environment:");
    expect(compose).toContain("ATF_PROFILE: production");
    expect(compose).toContain("gate-crm:");
  });

  test("atfProfileValue maps the manifest vocabulary", () => {
    expect(atfProfileValue("dev")).toBe("development");
    expect(atfProfileValue("staging")).toBe("staging");
    expect(atfProfileValue("production")).toBe("production");
  });
});

describe("transaction key", () => {
  test("renders an EdDSA signing key for the Runtime and the JWKS URL for Gates", () => {
    const manifest = parseManifest({
      apiVersion: "atf.dev/v1alpha1",
      profile: "production",
      services: { runtime: { url: "https://atf.example.com" }, gate: [{ name: "crm", configDir: "/config" }] },
      keys: { transaction: "file:/run/secrets/transaction.pem" },
    });
    const rendered = renderDeployment(manifest);
    const runtime = rendered.env.find((e) => e.target === "runtime")?.vars ?? {};
    const gate = rendered.env.find((e) => e.gateName === "crm")?.vars ?? {};
    expect(runtime.TRANSACTION_SIGNING_KEY_FILE).toBe("/run/secrets/transaction.pem");
    expect(runtime.AGENT_TRANSACTION_SECRET_FILE).toBeUndefined();
    expect(gate.MCPGATE_TRANSACTION_JWKS_URI).toBe("https://atf.example.com/.well-known/atf-transaction-jwks.json");
    expect(gate.MCPGATE_TRANSACTION_HS256_SECRET_FILE).toBeUndefined();
  });
});
describe("knowledge view (ADR 0037)", () => {
  const urls = {
    runtime: { url: "https://atf.example.com" },
    search: { url: "https://search.example.com" },
    extract: { url: "https://extract.example.com" },
  };
  function envOf(rendered: ReturnType<typeof renderDeployment>, target: string) {
    return rendered.env.find((e) => e.target === target)?.vars ?? {};
  }
  test("is disabled by default: Search and Extract refuse operator-read tokens", () => {
    const rendered = renderDeployment(
      parseManifest({ apiVersion: "atf.dev/v1alpha1", profile: "production", services: urls }),
    );
    expect(envOf(rendered, "search").OPERATOR_READ_ENABLED).toBe("false");
    expect(envOf(rendered, "extract").OPERATOR_READ_ENABLED).toBe("false");
    expect(envOf(rendered, "runtime").KNOWLEDGE_SEARCH_URL).toBeUndefined();
    expect(envOf(rendered, "search").TRANSACTION_JWKS_URI).toBeUndefined();
  });
  test("enabled, wires the Runtime proxy and both verifiers with matching issuer and audience", () => {
    const rendered = renderDeployment(
      parseManifest({
        apiVersion: "atf.dev/v1alpha1",
        profile: "production",
        services: urls,
        keys: { transaction: "file:/run/secrets/transaction.pem" },
        knowledgeView: { enabled: true },
      }),
    );
    const jwks = "https://atf.example.com/.well-known/atf-transaction-jwks.json";
    expect(envOf(rendered, "runtime")).toMatchObject({
      KNOWLEDGE_SEARCH_URL: "https://search.example.com",
      KNOWLEDGE_EXTRACT_URL: "https://extract.example.com",
      KNOWLEDGE_SEARCH_AUDIENCE: "vectorsearch",
      KNOWLEDGE_EXTRACT_AUDIENCE: "extract",
      EGRESS_ALLOW_PRIVATE_HOSTS: "search.example.com,extract.example.com",
    });
    expect(envOf(rendered, "search")).toMatchObject({
      OPERATOR_READ_ENABLED: "true",
      TRANSACTION_JWKS_URI: jwks,
      TRANSACTION_ISSUER: "aiperator",
      TRANSACTION_AUDIENCE: "vectorsearch",
    });
    expect(envOf(rendered, "extract")).toMatchObject({
      OPERATOR_READ_ENABLED: "true",
      TRANSACTION_JWKS_URI: jwks,
      TRANSACTION_ISSUER: "aiperator",
      TRANSACTION_AUDIENCE: "extract",
    });
  });
  test("follows issuer and audience overrides so the pairs keep matching", () => {
    const rendered = renderDeployment(
      parseManifest({
        apiVersion: "atf.dev/v1alpha1",
        profile: "production",
        services: urls,
        keys: { transaction: "file:/run/secrets/transaction.pem" },
        knowledgeView: { enabled: true },
        overrides: {
          runtime: { AGENT_TRANSACTION_ISSUER: "atf-runtime-a" },
          search: { TRANSACTION_AUDIENCE: "search-a" },
        },
      }),
    );
    expect(envOf(rendered, "runtime").KNOWLEDGE_SEARCH_AUDIENCE).toBe("search-a");
    expect(envOf(rendered, "search").TRANSACTION_ISSUER).toBe("atf-runtime-a");
    expect(envOf(rendered, "extract").TRANSACTION_ISSUER).toBe("atf-runtime-a");
  });

  test("passes egress overrides through verbatim and names the knowledge hosts they leave out", () => {
    const rendered = renderDeployment(
      parseManifest({
        apiVersion: "atf.dev/v1alpha1",
        profile: "production",
        services: urls,
        keys: { transaction: "file:/run/secrets/transaction.pem" },
        knowledgeView: { enabled: true },
        overrides: {
          runtime: {
            EGRESS_ALLOW_PRIVATE_HOSTS: "search.example.com",
            EGRESS_ALLOWED_HOSTS: "llm.example.org,.example.com",
          },
        },
      }),
    );
    expect(envOf(rendered, "runtime").EGRESS_ALLOW_PRIVATE_HOSTS).toBe("search.example.com");
    const notes = rendered.report.notes.filter((n) => n.startsWith("knowledgeView:"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("EGRESS_ALLOW_PRIVATE_HOSTS does not list extract.example.com");
    const blocked = renderDeployment(
      parseManifest({
        apiVersion: "atf.dev/v1alpha1",
        profile: "production",
        services: urls,
        keys: { transaction: "file:/run/secrets/transaction.pem" },
        knowledgeView: { enabled: true },
        overrides: { runtime: { EGRESS_ALLOWED_HOSTS: "llm.example.org" } },
      }),
    );
    expect(blocked.report.notes).toContainEqual(
      expect.stringContaining("EGRESS_ALLOWED_HOSTS does not allow search.example.com, extract.example.com"),
    );
  });
});
