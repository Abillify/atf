// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for `scripts/atf-config.ts`: argument parsing, end-to-end rendering
 * into a temp directory, and the summary output. The manifest fixtures are
 * synthetic (example.com / .test only).
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatSummary, parseArgs, renderToFilesystem } from "./atf-config.ts";

const MANIFEST = [
  "apiVersion: atf.dev/v1alpha1",
  "profile: production",
  "preset: regulated-multitenant",
  "tenancy:",
  "  mode: multi",
  "  issuerTenants:",
  '    "https://idp.example/": ["acme"]',
  "identity:",
  "  oidcIssuer: https://idp.example/",
  "  audiences:",
  "    runtime: atf-runtime",
  "    crm: atf-crm-txn",
  "services:",
  "  runtime:",
  "    url: https://atf.example.com",
  "  gate:",
  "    - name: crm",
  "      url: https://crm.example.com",
  "      transactionAudience: atf-crm-txn",
  "  search:",
  "    url: https://search.example.com",
  "  extract:",
  "    url: https://extract.example.com",
  "keys:",
  "  evidence: file:/run/secrets/evidence.pem",
].join("\n");

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "atf-config-test-"));
}

describe("parseArgs", () => {
  it("accepts a complete render invocation", () => {
    expect(parseArgs(["render", "--manifest", "atf.yaml", "--out", "out/"])).toEqual({
      manifest: "atf.yaml",
      out: "out/",
    });
  });

  it("rejects an unknown command", () => {
    expect(parseArgs(["frobnicate"])).toBeNull();
  });

  it("rejects a missing --out", () => {
    expect(parseArgs(["render", "--manifest", "atf.yaml"])).toBeNull();
  });

  it("rejects an unknown option", () => {
    expect(parseArgs(["render", "--manifest", "a", "--out", "o", "--wat"])).toBeNull();
  });
});

describe("renderToFilesystem", () => {
  it("writes one env file per service plus the gate files", () => {
    const dir = tempDir();
    try {
      const deployment = renderToFilesystem(MANIFEST, dir);
      expect(deployment.env.map((e) => e.fileName).sort()).toEqual([
        "extract.env",
        "gate-crm.env",
        "runtime.env",
        "search.env",
      ]);
      const runtime = readFileSync(path.join(dir, "runtime.env"), "utf8");
      expect(runtime).toContain("ATF_PROFILE=production");
      expect(runtime).toContain("EVIDENCE_SIGNING_KEY_FILE=/run/secrets/evidence.pem");
      expect(runtime.startsWith("# Generated from atf.yaml")).toBe(true);
      const gateFragment = readFileSync(path.join(dir, "gate-crm.config.yaml"), "utf8");
      expect(gateFragment).toContain("audience: atf-crm-txn");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is deterministic: rendering twice into fresh dirs yields identical bytes", () => {
    const a = tempDir();
    const b = tempDir();
    try {
      renderToFilesystem(MANIFEST, a);
      renderToFilesystem(MANIFEST, b);
      for (const file of ["runtime.env", "search.env", "extract.env", "gate-crm.env"]) {
        expect(readFileSync(path.join(a, file), "utf8")).toBe(
          readFileSync(path.join(b, file), "utf8"),
        );
      }
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  it("refuses an inconsistent manifest instead of writing files", () => {
    const dir = tempDir();
    try {
      const broken = MANIFEST.replace(
        "transactionAudience: atf-crm-txn",
        "transactionAudience: atf-missing",
      );
      expect(() => renderToFilesystem(broken, dir)).toThrow(/atf-missing/);
      expect(() => readFileSync(path.join(dir, "runtime.env"), "utf8")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("formatSummary", () => {
  it("lists files and surfaces overrides", () => {
    const dir = tempDir();
    try {
      const withOverride = `${MANIFEST}\noverrides:\n  runtime:\n    EMBEDDING_CACHE_TTL_SECONDS: "600"\n`;
      const deployment = renderToFilesystem(withOverride, dir);
      const summary = formatSummary(deployment);
      expect(summary).toContain("runtime.env");
      expect(summary).toContain("runtime.EMBEDDING_CACHE_TTL_SECONDS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
