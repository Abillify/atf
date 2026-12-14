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

  test("native TLS requires cert and key", () => {
    const manifest = manifestSchema.parse(minimal({ tls: { mode: "native" } }));
    const issues = validateManifest(manifest);
    expect(issues.some((i) => i.path === "tls" && /certFile and keyFile/.test(i.message))).toBe(true);
    const fixed = manifestSchema.parse(
      minimal({ tls: { mode: "native", certFile: "/e/c.pem", keyFile: "/e/k.pem" } }),
    );
    expect(validateManifest(fixed)).toEqual([]);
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
