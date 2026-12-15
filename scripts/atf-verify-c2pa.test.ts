// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for `atf-verify --c2pa` (WS15-T07, ADR 0071): the offline verifier
 * must accept a sidecar-signed image whose manifest links a Decision_Receipt,
 * reject tampered or unsigned assets, and check the `io.atf.receipt` linkage
 * against the receipt store — the receipt's COSE signature verified against
 * the JWKS first, so a forged payload cannot fake the match.
 *
 * Like the reference-validator suite (WS15-T06), these tests use the pinned
 * `c2patool` binary as the oracle and skip when it is not on PATH; the CI job
 * `c2pa-reference` pins it and sets `ATF_C2PA_REQUIRE_REFERENCE=1`, which
 * turns a missing binary into a hard failure there. The usage-error cases
 * need no binary and always run.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { base64UrlEncode } from "../packages/security-kit/src/base64url.ts";
import { parseReceiptSigningKey } from "../apps/runtime/src/receipts/signing-key.ts";
import { signReceiptPayload } from "../apps/runtime/src/receipts/receipt-builder.ts";
import type { DecisionReceiptPayload } from "../apps/runtime/src/receipts/types.ts";
import { buildC2paManifestJson } from "../apps/runtime/src/compliance/c2pa-manifest.ts";
import { signImageViaSidecar } from "../apps/runtime/src/compliance/c2pa-sidecar.ts";
import { startC2paSidecarServer } from "../apps/runtime/src/compliance/c2pa-sidecar-server.ts";
import {
  CONFORMANT_EE_EXTENSIONS,
  C2paCertFixtures,
  hasOpenssl,
} from "../apps/runtime/src/compliance/__tests__/c2pa-test-certs.ts";

const CLI = join(import.meta.dir, "atf-verify.ts");

/** The release the CI job pins by tarball sha256. Keep both in sync. */
const PINNED_C2PATOOL_VERSION = "0.29.1";

/** Output of `c2patool --version`, or null when the binary is not installed. */
function c2patoolVersionString(): string | null {
  try {
    return execFileSync("c2patool", ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

const versionString = c2patoolVersionString();
const skip = !versionString?.includes(PINNED_C2PATOOL_VERSION) || !hasOpenssl();

const fixtures = skip ? null : new C2paCertFixtures("atf-verify-c2pa-");

afterAll(() => {
  fixtures?.dispose();
});

function fxt(): C2paCertFixtures {
  if (!fixtures) throw new Error("certificate fixtures unavailable");
  return fixtures;
}

// -------------------------------------------------------------------------
// Fixtures (synthetic data only, no fixture files in the repository)
// -------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** A tiny but structurally valid 8x4 grayscale PNG. */
function syntheticPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0); // width
  ihdr.writeUInt32BE(4, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const raw = Buffer.alloc(4 * (1 + 8), 0x80);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Tamper position inside the image data (IHDR payload); same rationale as
 * in `c2pa-reference-validator.test.ts`: this reports dataHash.mismatch. */
const TAMPER_OFFSET = 20;

const MODEL = "atf-verify-c2pa-test-model";
const RECEIPT_ID = "rcpt_c2pa_verify_1";
const RESPONSE_HASH = "c".repeat(64);
// A fixed 32-byte Ed25519 seed (base64) so the kid is deterministic.
const SEED_B64 = Buffer.alloc(32, 7).toString("base64");

function fixturePayload(receiptId: string): DecisionReceiptPayload {
  return {
    receipt_id: receiptId,
    typ: "atf.decision-receipt",
    version: 1,
    kind: "chat_completion",
    parent_receipt_id: null,
    execution_id: `exec-${receiptId}`,
    tenant_id: "acme",
    flow_id: "flows/test",
    flow_version: "1.0.0",
    status: "completed",
    policy_hashes: {
      prompt_template: null,
      tool_authz: "atf:tool-authz:noop",
      compliance: "atf:compliance:none",
    },
    models: [{ model: "openai/gpt-4o", provider: "openai" }],
    pii: null,
    retrieval_sources: [],
    approvals: [],
    tool_calls: [],
    cost: {
      prompt_tokens: 10,
      completion_tokens: 20,
      total_tokens: 30,
      usd: 0.01,
    },
    started_at: "2026-01-01T00:00:00.000Z",
    finished_at: "2026-01-01T00:00:01.000Z",
    response_hash: RESPONSE_HASH,
    grounding: null,
    information_flow: null,
  };
}

/** Issue a receipt file (GET /v1/receipts/{id} shape) plus a JWKS holding its key. */
async function writeReceiptArtifacts(
  dir: string,
  receiptId: string,
): Promise<{ receiptPath: string; jwksPath: string }> {
  const key = await parseReceiptSigningKey(SEED_B64);
  const payload = fixturePayload(receiptId);
  const signed = await signReceiptPayload(payload, key.privateKey, key.kid);
  const receiptPath = join(dir, "receipt.json");
  await writeFile(
    receiptPath,
    JSON.stringify({
      receipt_id: receiptId,
      cose_base64: base64UrlEncode(signed.coseBytes),
      payload: {},
    }),
  );
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [{ ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" }],
    }),
  );
  return { receiptPath, jwksPath };
}

async function runCli(args: readonly string[]): Promise<{
  exit: number;
  stdout: string;
  stderr: string;
}> {
  const proc = Bun.spawn(["bun", "run", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exit: await proc.exited, stdout: out, stderr: err };
}

interface C2paReport {
  valid: boolean;
  mode: string;
  validation_state: string | null;
  failures: string[];
  warnings: string[];
  claim_generator: string | null;
  receipt_id: string | null;
  response_hash: string | null;
  receipt_receipt_id: string | null;
  receipt_id_match: boolean | null;
  response_hash_match: boolean | null;
  errors: string[];
}

describe.skipIf(skip)("atf-verify --c2pa (pinned c2patool v0.29.1)", () => {
  let workDir: string;
  let server: { socketPath: string; close(): Promise<void> };
  let keyPem: string;
  let chainPem: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "atf-verify-c2pa-test-"));
    const ee = fxt().issue("verify-c2pa", CONFORMANT_EE_EXTENSIONS);
    keyPem = ee.keyPem;
    chainPem = fxt().chainPem(ee);
    server = await startC2paSidecarServer({
      socketPath: join(workDir, "c2pa.sock"),
      binary: "c2patool",
      log: () => undefined,
    });
  });

  afterAll(async () => {
    await server?.close();
    await rm(workDir, { recursive: true, force: true });
  });

  /** Sign through the real sidecar server with the real pinned binary. */
  async function sign(image: Buffer, embed: boolean): Promise<Buffer> {
    const result = await signImageViaSidecar({
      socketPath: server.socketPath,
      image,
      manifestJson: buildC2paManifestJson({
        model: MODEL,
        receiptId: RECEIPT_ID,
        responseHash: RESPONSE_HASH,
      }),
      keyPem,
      certChainPem: chainPem,
      embed,
      timeoutMs: 60_000,
    });
    const encoded = embed ? result.signedImageBase64 : result.manifestBase64;
    if (encoded === undefined) {
      throw new Error(`sidecar returned no ${embed ? "image" : "store"} bytes`);
    }
    return Buffer.from(encoded, "base64");
  }

  test("verifies a signed image linked to a matching receipt (exit 0)", async () => {
    const dir = await mkdtemp(join(workDir, "valid-"));
    const signed = await sign(syntheticPng(), true);
    const imagePath = join(dir, "signed.png");
    await writeFile(imagePath, signed);
    const { receiptPath, jwksPath } = await writeReceiptArtifacts(dir, RECEIPT_ID);

    const r = await runCli([
      "--c2pa",
      imagePath,
      "--receipt",
      receiptPath,
      "--jwks",
      jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as C2paReport;
    expect(report.valid).toBe(true);
    expect(report.mode).toBe("c2pa");
    expect(report.validation_state).toBe("Valid");
    expect(report.receipt_id).toBe(RECEIPT_ID);
    expect(report.response_hash).toBe(RESPONSE_HASH);
    expect(report.receipt_id_match).toBe(true);
    expect(report.response_hash_match).toBe(true);
    // A private-CA credential is the deployment shape ADR 0071 commits to:
    // the trust warning is reported but does not invalidate.
    expect(report.warnings).toEqual(["signingCredential.untrusted"]);
    expect(report.failures).toEqual([]);
    expect(report.claim_generator).toContain("atf-runtime");
  });

  test("text report shows the verdict and the linkage", async () => {
    const dir = await mkdtemp(join(workDir, "text-"));
    const signed = await sign(syntheticPng(), true);
    const imagePath = join(dir, "signed.png");
    await writeFile(imagePath, signed);
    const { receiptPath, jwksPath } = await writeReceiptArtifacts(dir, RECEIPT_ID);

    const r = await runCli([
      "--c2pa",
      imagePath,
      "--receipt",
      receiptPath,
      "--jwks",
      jwksPath,
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain(RECEIPT_ID);
  });

  test("rejects a tampered image (exit 1, dataHash mismatch)", async () => {
    const dir = await mkdtemp(join(workDir, "tamper-"));
    const signed = await sign(syntheticPng(), true);
    const tampered = Buffer.from(signed);
    tampered[TAMPER_OFFSET] ^= 0x01;
    const imagePath = join(dir, "tampered.png");
    await writeFile(imagePath, tampered);

    const r = await runCli(["--c2pa", imagePath, "--json"]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as C2paReport;
    expect(report.valid).toBe(false);
    expect(report.validation_state).toBe("Invalid");
    expect(report.failures).toContain("assertion.dataHash.mismatch");
  });

  test("rejects an unsigned image (exit 1)", async () => {
    const dir = await mkdtemp(join(workDir, "unsigned-"));
    const imagePath = join(dir, "plain.png");
    await writeFile(imagePath, syntheticPng());

    const r = await runCli(["--c2pa", imagePath, "--json"]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as C2paReport;
    expect(report.valid).toBe(false);
    expect(report.errors.join(" ")).toContain("no C2PA claim");
  });

  test("rejects a manifest linked to a different receipt (exit 1)", async () => {
    const dir = await mkdtemp(join(workDir, "mismatch-"));
    const signed = await sign(syntheticPng(), true);
    const imagePath = join(dir, "signed.png");
    await writeFile(imagePath, signed);
    // A real, COSE-valid receipt — just not the one the manifest links to.
    const { receiptPath, jwksPath } = await writeReceiptArtifacts(
      dir,
      "rcpt_some_other_call",
    );

    const r = await runCli([
      "--c2pa",
      imagePath,
      "--receipt",
      receiptPath,
      "--jwks",
      jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as C2paReport;
    expect(report.valid).toBe(false);
    expect(report.receipt_id).toBe(RECEIPT_ID);
    expect(report.receipt_receipt_id).toBe("rcpt_some_other_call");
    expect(report.receipt_id_match).toBe(false);
  });

  test("verifies the external manifest store (C2PA_MODE=store, exit 0)", async () => {
    const dir = await mkdtemp(join(workDir, "store-"));
    const asset = syntheticPng();
    const store = await sign(asset, false);
    const imagePath = join(dir, "asset.png");
    const storePath = join(dir, "asset.c2pa");
    await writeFile(imagePath, asset);
    await writeFile(storePath, store);

    const r = await runCli([
      "--c2pa",
      imagePath,
      "--manifest",
      storePath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as C2paReport;
    expect(report.valid).toBe(true);
    expect(report.receipt_id).toBe(RECEIPT_ID);
  });
});

// The usage contract needs no binary and runs everywhere.
describe("atf-verify --c2pa usage", () => {
  test("--manifest without --c2pa is a usage error (exit 2)", async () => {
    const r = await runCli(["--receipt", "r.json", "--manifest", "m.c2pa"]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("--manifest is only valid with --c2pa");
  });

  test("an unreadable image is a usage error (exit 2)", async () => {
    const r = await runCli(["--c2pa", "/nope/missing.png"]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("cannot read image file");
  });

  test("--c2pa with --receipt needs --jwks (exit 2)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-verify-c2pa-usage-"));
    const imagePath = join(dir, "img.png");
    await writeFile(imagePath, syntheticPng());
    const receiptPath = join(dir, "receipt.json");
    await writeFile(receiptPath, "{}");
    const r = await runCli(["--c2pa", imagePath, "--receipt", receiptPath]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("--jwks is required");
  });

  test("--c2pa cannot be combined with another mode (exit 2)", async () => {
    const r = await runCli(["--c2pa", "img.png", "--aibom", "bom.json"]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("cannot be combined");
  });
});

// Runs even when the suite above skips: in CI the pinned binary must be
// present, otherwise a silent skip would hide a broken toolchain.
test("the pinned c2patool reference binary is present when demanded", () => {
  if (process.env["ATF_C2PA_REQUIRE_REFERENCE"] === "1") {
    expect(versionString).not.toBeNull();
    expect(versionString).toContain(PINNED_C2PATOOL_VERSION);
  }
});
