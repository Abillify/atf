// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { manifestSchema, parseManifest, validateManifest } from "../src/manifest.ts";

/** The smallest manifest that parses: profile plus the apiVersion. */
function minimal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { apiVersion: "atf.dev/v1alpha1", profile: "dev", ...overrides };
}

describe("manifestSchema", () => {
  test("accepts the minimal manifest and applies defaults", () => {
    const parsed = manifestSchema.parse(minimal());
    expect(parsed.tenancy.mode).toBe("single");
    expect(parsed.services.runtime.replicas).toBe(1);
    expect(parsed.services.extract.converter).toBe("local");
    expect(parsed.tls.mode).toBe("terminated-by-proxy");
    expect(parsed.providers).toEqual([]);
    expect(parsed.overrides).toEqual({});
  });

  test("rejects an unknown apiVersion", () => {
    expect(() => manifestSchema.parse({ apiVersion: "atf.dev/v1", profile: "dev" })).toThrow();
  });

  test("rejects an unknown profile or preset", () => {
    expect(() => manifestSchema.parse(minimal({ profile: "prod" }))).toThrow();
    expect(() => manifestSchema.parse(minimal({ preset: "paranoid" }))).toThrow();
  });

  test("secret references must be file: or env:, never literals", () => {
    expect(() => manifestSchema.parse(minimal({ keys: { evidence: "abc123" } }))).toThrow();
    expect(() => manifestSchema.parse(minimal({ keys: { evidence: "file:/run/secrets/e" } }))).not.toThrow();
    expect(() => manifestSchema.parse(minimal({ keys: { evidence: "env:EVIDENCE_KEY" } }))).not.toThrow();
    // env: must look like a variable name
    expect(() => manifestSchema.parse(minimal({ keys: { evidence: "env:lower case" } }))).toThrow();
  });

  test("urls must not end in a slash", () => {
    expect(() =>
      manifestSchema.parse(minimal({ services: { runtime: { url: "https://x.example.com/" } } })),
    ).toThrow();
  });

  test("duplicate provider and gate names are rejected", () => {
    expect(() =>
      parseManifest(
        minimal({
          providers: [
            { name: "llm", protocol: "openai" },
            { name: "llm", protocol: "ollama" },
          ],
        }),
      ),
    ).toThrow(/duplicate provider name "llm"/);
    expect(() =>
      parseManifest(
        minimal({
          services: { gate: [{ name: "crm" }, { name: "crm" }] },
        }),
      ),
    ).toThrow(/duplicate gate name "crm"/);
  });
});

describe("validateManifest", () => {
  test("an enabled knowledge view needs the transaction key and all three URLs", () => {
    const manifest = manifestSchema.parse(minimal({ knowledgeView: { enabled: true } }));
    const issue = validateManifest(manifest).find((i) => i.path === "knowledgeView");
    expect(issue?.message).toBe(
      "knowledgeView.enabled requires keys.transaction, services.runtime.url, services.search.url, services.extract.url",
    );
    expect(manifestSchema.parse(minimal({})).knowledgeView.enabled).toBe(false);
  });
  test("multi-tenancy with an RLS-disabling override is an issue", () => {
    const manifest = manifestSchema.parse(
      minimal({
        tenancy: { mode: "multi" },
        overrides: { runtime: { TENANT_RLS_ENABLED: "false" } },
      }),
    );
    const issues = validateManifest(manifest);
    expect(issues.some((i) => i.path === "overrides.runtime")).toBe(true);
  });

  test("multi-tenancy without overrides is consistent", () => {
    const manifest = manifestSchema.parse(minimal({ tenancy: { mode: "multi" } }));
    expect(validateManifest(manifest)).toEqual([]);
  });

  test("multi-tenancy with an RLS-disabling Search override is an issue", () => {
    // The rule covers both services that enforce RLS, not just the Runtime.
    const manifest = manifestSchema.parse(
      minimal({
        tenancy: { mode: "multi" },
        overrides: { search: { TENANT_ISOLATION_ENABLED: "false" } },
      }),
    );
    const issues = validateManifest(manifest);
    expect(issues.some((i) => i.path === "overrides.search" && /Search/.test(i.message))).toBe(
      true,
    );
  });

  test("native TLS requires cert and key", () => {
    const manifest = manifestSchema.parse(minimal({ tls: { mode: "native" } }));
    const issues = validateManifest(manifest);
    expect(issues.some((i) => i.path === "tls" && /certFile and keyFile/.test(i.message))).toBe(true);
    const fixed = manifestSchema.parse(
      minimal({ tls: { mode: "native", certFile: "/e/c.pem", keyFile: "/e/k.pem" } }),
    );
    expect(validateManifest(fixed)).toEqual([]);
  });

  test("production accepts every tls.mode the schema allows — there is no 'none'", () => {
    // Assumption: `profile: production` ⇒ `tls.mode ≠ none` is
    // enforced by the enum itself; `terminated-by-proxy` relies on the proxy
    // holding the certificate, which the manifest cannot see. A production
    // manifest is therefore never rejected for TLS alone — only a `native`
    // one missing its keypair is (tested above).
    for (const mode of ["terminated-by-proxy", "native", "spiffe"]) {
      const doc = minimal({
        profile: "production",
        tls: { mode, certFile: "/e/c.pem", keyFile: "/e/k.pem" },
      });
      expect(validateManifest(manifestSchema.parse(doc))).toEqual([]);
    }
    expect(() =>
      manifestSchema.parse(minimal({ profile: "production", tls: { mode: "none" } })),
    ).toThrow();
  });

  test("a gate audience inside identity.audiences is consistent", () => {
    const manifest = manifestSchema.parse(
      minimal({
        identity: { audiences: { crm: "atf-crm-txn" } },
        services: { gate: [{ name: "crm", transactionAudience: "atf-crm-txn" }] },
      }),
    );
    expect(validateManifest(manifest)).toEqual([]);
  });

  test("a gate audience outside identity.audiences is an issue", () => {
    const manifest = manifestSchema.parse(
      minimal({
        identity: { audiences: { runtime: "atf-runtime" } },
        services: { gate: [{ name: "crm", transactionAudience: "atf-crm-txn" }] },
      }),
    );
    const issues = validateManifest(manifest);
    expect(issues.some((i) => /not an entry of identity.audiences/.test(i.message))).toBe(true);
  });

  test("parseManifest reports structural and consistency problems together", () => {
    expect(() => parseManifest({ apiVersion: "nope" })).toThrow(/invalid deployment manifest/);
    expect(() =>
      parseManifest(
        minimal({
          tls: { mode: "native" },
          services: { gate: [{ name: "crm", transactionAudience: "x" }] },
        }),
      ),
    ).toThrow(/deployment manifest is inconsistent/);
  });
});
