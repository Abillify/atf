// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * `keys generate --purpose transaction` (ADR 0063): the production profile
 * requires an asymmetric transaction key, so the CLI must produce a usable
 * Ed25519 PKCS8 PEM — on stdout or as a 0600 file — without ever echoing the
 * private key to stderr.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createPublicKey, createPrivateKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "..", "cli.ts");

function runCli(argv: string[]) {
  return Bun.spawnSync(["bun", "run", cli, "keys", ...argv], {
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("keys generate --purpose transaction", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cli-keys-generate-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("writes an Ed25519 PKCS8 key to a 0600 file, key never on stdout", () => {
    const out = join(dir, "tx-key.pem");
    const proc = runCli(["generate", "--purpose", "transaction", "--out", out]);
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toBe("");
    const pem = readFileSync(out, "utf8");
    expect(pem).toContain("-----BEGIN PRIVATE KEY-----");
    // Importable and really Ed25519 (OKP).
    const key = createPrivateKey(pem);
    expect(key.asymmetricKeyType).toBe("ed25519");
    expect(createPublicKey(key).export({ format: "pem", type: "spki" }))
      .toContain("-----BEGIN PUBLIC KEY-----");
    expect(statSync(out).mode & 0o777).toBe(0o600);
    // The guidance goes to stderr, not the key material.
    expect(proc.stderr.toString()).toContain("TRANSACTION_SIGNING_KEY");
    expect(proc.stderr.toString()).not.toContain("PRIVATE KEY-----\n");
  });

  test("writes the PEM to stdout without --out", () => {
    const proc = runCli(["generate", "--purpose", "transaction"]);
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain("-----BEGIN PRIVATE KEY-----");
    expect(createPrivateKey(proc.stdout.toString()).asymmetricKeyType).toBe(
      "ed25519",
    );
  });

  test("refuses to overwrite an existing key file", () => {
    const out = join(dir, "tx-key.pem");
    writeFileSync(out, "existing");
    const proc = runCli(["generate", "--purpose", "transaction", "--out", out]);
    expect(proc.exitCode).toBe(2);
    expect(readFileSync(out, "utf8")).toBe("existing");
  });

  test("requires --purpose transaction", () => {
    expect(runCli(["generate"]).exitCode).toBe(2);
    expect(
      runCli(["generate", "--purpose", "evidence"]).exitCode,
    ).toBe(2);
  });

  test("unknown keys subcommand fails", () => {
    expect(runCli(["rotate"]).exitCode).toBe(1);
  });
});
