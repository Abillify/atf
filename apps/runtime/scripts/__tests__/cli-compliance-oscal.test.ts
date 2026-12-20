// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `compliance oscal --out <dir>`: writes the OSCAL export triple
 * (component-definition, assessment-results, assessment-plan) under
 * `<dir>/oscal/`, optionally with detached Ed25519 signature siblings
 * (WS24-T12, ADR 0078 decision 5/6). The signatures must verify against the
 * public half of the signing key over the exact file bytes on disk.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isOscalDetachedSignature,
  oscalSignatureFileName,
  verifyOscalDocumentSignature,
} from "../../src/compliance/oscal/sign.js";
import { parseEvidenceSigningKey } from "../../src/observability/evidence-key.js";
import {
  MLDSA65_ALG,
  parseEvidencePqSigningKey,
} from "../../src/observability/evidence-key-pq.js";

const cli = join(import.meta.dir, "..", "cli.ts");

let flowsDir: string;
let outBase: string;
beforeAll(() => {
  flowsDir = mkdtempSync(join(tmpdir(), "atf-oscal-cli-flows-"));
  writeFileSync(
    join(flowsDir, "compliance-policy.yaml"),
    'version: "1"\ndataRules:\n  - dataClass: personal\n    allowedProviders: []\n',
  );
  outBase = mkdtempSync(join(tmpdir(), "atf-oscal-cli-out-"));
});
afterAll(() => {
  rmSync(flowsDir, { recursive: true, force: true });
  rmSync(outBase, { recursive: true, force: true });
});

async function run(env: Record<string, string>, ...argv: string[]) {
  const proc = Bun.spawn(["bun", "run", cli, "compliance", "oscal", ...argv], {
    stdout: "pipe",
    stderr: "pipe",
    env: (() => {
      const env2: Record<string, string> = { ...process.env };
      for (const k of [
        "EVIDENCE_SIGNING_KEY",
        "AUDIT_ANCHOR_SECRET",
        "EVIDENCE_BUNDLE_SECRET",
        "RECEIPT_SIGNING_KEY",
        "REDIS_URL",
        "DATABASE_URL",
        "DATABASE_OPERATOR_URL",
      ]) {
        delete env2[k];
      }
      return { ...env2, ...env };
    })(),
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode: await proc.exited, stdout, stderr };
}

const DOC_NAMES = [
  "component-definition.json",
  "assessment-results.json",
  "assessment-plan.json",
];

describe("compliance oscal (WS24-T12)", () => {
  test("refuses without --out (exit 2)", async () => {
    const res = await run({ FLOWS_DIR: flowsDir });
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("--out");
  });

  test("writes the three documents", async () => {
    const outDir = join(outBase, "unsigned");
    const res = await run({ FLOWS_DIR: flowsDir }, "--out", outDir);
    expect(res.exitCode).toBe(0);
    for (const name of DOC_NAMES) {
      const p = join(outDir, "oscal", name);
      expect(existsSync(p)).toBe(true);
      const doc = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      expect(Object.keys(doc).length).toBe(1);
    }
    // No signing key configured → no signature siblings.
    expect(
      existsSync(oscalSignatureFileName(join(outDir, "oscal", DOC_NAMES[0]))),
    ).toBe(false);
  });

  test("signs each document when --signing-key-file is given", async () => {
    // The verification uses the public half of the very same seed, so a
    // random seed is fine — no fixed key material belongs in a test.
    const seed = Buffer.from(randomBytes(32)).toString("base64");
    const key = parseEvidenceSigningKey(seed);
    if (key === undefined) throw new Error("test seed must parse as a key");
    const keyFile = join(outBase, "evidence-key.pem");
    writeFileSync(keyFile, seed);
    const outDir = join(outBase, "signed");
    const res = await run({ FLOWS_DIR: flowsDir }, "--out", outDir, "--signing-key-file", keyFile);
    expect(res.exitCode).toBe(0);
    for (const name of DOC_NAMES) {
      const docPath = join(outDir, "oscal", name);
      const sigPath = oscalSignatureFileName(docPath);
      expect(existsSync(sigPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(sigPath, "utf8")) as unknown;
      expect(isOscalDetachedSignature(parsed)).toBe(true);
      // Verification covers the exact bytes written to disk.
      expect(
        verifyOscalDocumentSignature(
          key.publicKeyRaw,
          readFileSync(docPath, "utf8"),
          parsed as Parameters<typeof verifyOscalDocumentSignature>[2],
        ),
      ).toBe(true);
    }
  });

  test("an unreadable signing key file exits 1", async () => {
    const res = await run(
      { FLOWS_DIR: flowsDir },
      "--out",
      join(outBase, "badkey"),
      "--signing-key-file",
      join(outBase, "missing-key.pem"),
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("signing key");
  });

  test("--pq-signing-key-file adds the hybrid envelope to every sig file", async () => {
    // ADR 0080 / WS27-T08: with the ML-DSA-65 companion key each detached
    // file carries EdDSA + ML-DSA-65 over the same document bytes; the
    // document itself is untouched.
    const seed = Buffer.from(randomBytes(32)).toString("base64");
    const key = parseEvidenceSigningKey(seed);
    if (key === undefined) throw new Error("test seed must parse as a key");
    const pqSeed = Buffer.from(
      Array.from({ length: 32 }, (_, i) => 200 - i),
    ).toString("base64");
    const pqKey = parseEvidencePqSigningKey(pqSeed);
    if (pqKey === undefined) throw new Error("test PQ seed must parse as a key");
    const keyFile = join(outBase, "hybrid-key.pem");
    const pqKeyFile = join(outBase, "hybrid-pq-key.txt");
    writeFileSync(keyFile, seed);
    writeFileSync(pqKeyFile, pqSeed);
    const outDir = join(outBase, "hybrid");
    const res = await run(
      { FLOWS_DIR: flowsDir },
      "--out",
      outDir,
      "--signing-key-file",
      keyFile,
      "--pq-signing-key-file",
      pqKeyFile,
    );
    expect(res.exitCode).toBe(0);
    for (const name of DOC_NAMES) {
      const docPath = join(outDir, "oscal", name);
      const parsed = JSON.parse(
        readFileSync(oscalSignatureFileName(docPath), "utf8"),
      ) as unknown;
      expect(isOscalDetachedSignature(parsed)).toBe(true);
      const sig = parsed as { signatures?: { alg: string; kid: string }[] };
      expect(sig.signatures?.map((s) => s.alg)).toEqual(["EdDSA", MLDSA65_ALG]);
      expect(sig.signatures?.[1]?.kid).toBe(pqKey.kid);
      expect(
        verifyOscalDocumentSignature(
          key.publicKeyRaw,
          readFileSync(docPath, "utf8"),
          parsed as Parameters<typeof verifyOscalDocumentSignature>[2],
          { pqPublicKey: pqKey.publicKeyRaw, pqKid: pqKey.kid, requirePq: true },
        ),
      ).toBe(true);
    }
  });

  test("--pq-signing-key-file without --signing-key-file is a usage error", async () => {
    const pqKeyFile = join(outBase, "orphan-pq-key.txt");
    writeFileSync(
      pqKeyFile,
      Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64"),
    );
    const res = await run(
      { FLOWS_DIR: flowsDir },
      "--out",
      join(outBase, "orphanpq"),
      "--pq-signing-key-file",
      pqKeyFile,
    );
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain("--signing-key-file");
  });

  test("a malformed PQ key file exits 1", async () => {
    const seed = Buffer.from(randomBytes(32)).toString("base64");
    const keyFile = join(outBase, "hybrid-key2.pem");
    const badPq = join(outBase, "bad-pq.txt");
    writeFileSync(keyFile, seed);
    writeFileSync(badPq, "not-a-32-byte-seed");
    const res = await run(
      { FLOWS_DIR: flowsDir },
      "--out",
      join(outBase, "badpq"),
      "--signing-key-file",
      keyFile,
      "--pq-signing-key-file",
      badPq,
    );
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("ML-DSA-65");
  });

  test("a broken policy mapping reference fails the export (exit 1)", async () => {
    const brokenFlows = mkdtempSync(join(tmpdir(), "atf-oscal-cli-broken-"));
    try {
      writeFileSync(
        join(brokenFlows, "compliance-policy.yaml"),
        [
          'version: "1"',
          "dataRules:",
          "  - dataClass: personal",
          "    allowedProviders: []",
          "oscal:",
          "  mappings:",
          "    - framework: acme-controls",
          "      file: missing.mapping.yaml",
        ].join("\n"),
      );
      const res = await run(
        { FLOWS_DIR: brokenFlows },
        "--out",
        join(outBase, "broken"),
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("OSCAL export failed");
    } finally {
      rmSync(brokenFlows, { recursive: true, force: true });
    }
  });
});
