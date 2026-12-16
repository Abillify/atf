// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Production-profile example test (ADR 0074, WS20-T04).
 *
 * `deploy/examples/production/atf.yaml` is the reference deployment the
 * production gates are supposed to accept without a single fatal. The
 * committed file uses container paths (`/run/secrets/...`,
 * `configDir: /config`), so this test performs the same substitution the
 * example README documents for a developer machine — generate real synthetic
 * keys into a temp directory, rewrite the paths — and then runs the manifest
 * doctor over the result.
 *
 * Positive case: every rendered env file (runtime, search, extract,
 * gate:prod) is probed and no row fails. Negative case: removing
 * `keys.evidence` must produce at least one fatal — the production posture
 * refuses a deployment that cannot sign evidence.
 *
 * Only synthetic material under `example.test` appears here (D-12); the keys
 * are throwaway Ed25519 pairs generated per test run.
 */

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectManifestRows } from "./atf-doctor.ts";

const EXAMPLE_PATH = new URL("../deploy/examples/production/atf.yaml", import.meta.url);
const GATE_CONFIG_PATH = new URL(
  "../deploy/examples/production/gate/config.yaml",
  import.meta.url,
);

/** Ed25519 PKCS#8 PEM, the shape every `*-signing-key.pem` secret has. */
function ed25519Pem(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

/**
 * Materialise every secret the example references under one temp directory
 * and rewrite the container paths, exactly as the README's sed recipe does:
 * `/run/secrets/` to the temp secrets dir, `configDir: /config` to a temp
 * directory holding the example's gate/config.yaml.
 */
function substituteContainerPaths(): string {
  const root = mkdtempSync(path.join(tmpdir(), "atf-prod-example-"));
  const secretsDir = path.join(root, "secrets");
  const gateDir = path.join(root, "gate-config");
  mkdirSync(secretsDir, { recursive: true });
  mkdirSync(gateDir, { recursive: true });

  for (const name of [
    "evidence-signing-key.pem",
    "receipt-signing-key.pem",
    "transaction-signing-key.pem",
    "gate-approval-signing-key.pem",
  ]) {
    writeFileSync(path.join(secretsDir, name), ed25519Pem(), "utf8");
  }
  // Opaque secrets: >= 32 chars of entropy, matching `openssl rand -hex 32`.
  for (const name of [
    "monitoring-ticket-secret",
    "sandbox-runner-token",
    "search-converter-token",
    "extract-search-token",
  ]) {
    writeFileSync(path.join(secretsDir, name), "a".repeat(64), "utf8");
  }
  // Database URLs: app role and RLS operator role, per service (ADR 0061).
  for (const name of [
    "runtime-database-url",
    "runtime-database-operator-url",
    "search-postgres-url",
    "search-postgres-operator-url",
    "extract-database-url",
    "extract-database-operator-url",
  ]) {
    writeFileSync(
      path.join(secretsDir, name),
      "postgresql://atf:changeme@db.example.test:5432/atf",
      "utf8",
    );
  }
  writeFileSync(
    path.join(gateDir, "config.yaml"),
    readFileSync(GATE_CONFIG_PATH, "utf8"),
    "utf8",
  );

  return readFileSync(EXAMPLE_PATH, "utf8")
    .replaceAll("/run/secrets/", `${secretsDir}/`)
    // replaceAll: the header comment mentions `configDir: /config` too, and
    // substituting it there as well is harmless.
    .replaceAll("configDir: /config", `configDir: ${gateDir}`);
}

describe("production example manifest (doctor)", () => {
  test("compiles and probes every service with zero fatals", async () => {
    const rows = await collectManifestRows(substituteContainerPaths());
    // The manifest itself is valid: no folded-in manifest fail row, and every
    // declared service was probed.
    expect(rows.some((r) => r.service === "manifest")).toBe(false);
    const services = new Set(rows.map((r) => r.service));
    expect(services.has("runtime")).toBe(true);
    expect(services.has("search")).toBe(true);
    expect(services.has("extract")).toBe(true);
    expect(services.has("gate:prod")).toBe(true);
    // The deliverable: no rendered env file produces a fatal. Warnings are
    // allowed — they are the example's documented trade-offs.
    const failures = rows.filter((r) => r.status === "fail");
    expect(
      failures.map((r) => `${r.service}/${r.check}: ${r.detail}`),
    ).toEqual([]);
  }, 180_000);

  test("without keys.evidence the production posture reports at least one fatal", async () => {
    const full = substituteContainerPaths();
    const withoutEvidence = full
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("evidence: file:"))
      .join("\n");
    // Guard the mutation itself: the key line must have been present before.
    expect(full).toContain("evidence: file:");
    expect(withoutEvidence).not.toContain("evidence: file:");
    const rows = await collectManifestRows(withoutEvidence);
    const failures = rows.filter((r) => r.status === "fail");
    expect(failures.length).toBeGreaterThanOrEqual(1);
    // The fatal belongs to the Runtime — it is the service that signs evidence.
    expect(failures.every((r) => r.service === "runtime")).toBe(true);
  }, 180_000);
});
