// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Reference-validator tests for C2PA content credentials (WS15-T06).
 *
 * These are the tests the ADR 0071 acceptance criterion hinges on: the
 * manifests the runtime builds and the sidecar signs must be accepted by the
 * C2PA reference implementation, and a tampered asset must be rejected with
 * `assertion.dataHash.mismatch`. Everything before this file validated the
 * contract around the binary with stubs; here the pinned `c2patool` binary
 * itself is the oracle.
 *
 * The binary is pinned (v0.29.1, tarball sha256 in
 * `.github/workflows/ci.yml`, job `c2pa-reference`) and discovered on PATH.
 * Outside CI — or without the pinned version — the suite skips, because a
 * different `c2patool` may print a different reader format and would report
 * a false failure. The CI job sets `ATF_C2PA_REQUIRE_REFERENCE=1`, which
 * turns a missing or wrong-version binary into a hard failure there.
 *
 * Empirical contract notes (verified against v0.29.1 while writing this):
 * - plain `c2patool <asset>` prints the reader JSON on stdout and exits 0
 *   even for an Invalid asset; an asset with no claim at all exits non-zero
 *   with "No claim found" on stderr;
 * - a test-CA credential always yields the informational failure
 *   `signingCredential.untrusted` while `validation_state` stays "Valid" —
 *   trust lists are a separate concern (runbook), integrity is what matters
 *   here;
 * - `claim_generator_info` must be a sequence: a map is rejected outright
 *   ("invalid type: map, expected a sequence"), which is why the builder
 *   emits an array;
 * - flipping a byte inside the image data before the appended manifest
 *   (offset 20, inside IHDR) reports `assertion.dataHash.mismatch`; bytes in
 *   or near the embedded manifest region report `assertion.hashedURI.mismatch`
 *   or break the container instead — offset 20 is the position the ADR's
 *   "manipulated image is invalid" criterion is tested at.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import {
  ATF_RECEIPT_ASSERTION_LABEL,
  buildC2paManifestJson,
  C2PA_ACTIONS_ASSERTION_LABEL,
  C2PA_DIGITAL_SOURCE_TYPE,
} from "../c2pa-manifest.js";
import { signImageViaSidecar } from "../c2pa-sidecar.js";
import { startC2paSidecarServer } from "../c2pa-sidecar-server.js";
import {
  CONFORMANT_EE_EXTENSIONS,
  C2paCertFixtures,
  hasOpenssl,
} from "./c2pa-test-certs";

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

const fixtures = skip ? null : new C2paCertFixtures("atf-c2pa-ref-");

afterAll(() => {
  fixtures?.dispose();
});

function fxt(): C2paCertFixtures {
  if (!fixtures) throw new Error("certificate fixtures unavailable");
  return fixtures;
}

// -------------------------------------------------------------------------
// Minimal reader-report typing (only the fields these tests assert on)
// -------------------------------------------------------------------------

interface ReaderAssertion {
  label: string;
  data?: Record<string, unknown>;
}
interface ReaderManifest {
  assertions?: ReaderAssertion[];
  claim_generator_info?: { name?: string; version?: string }[];
}
interface ReaderStatusEntry {
  code: string;
}
interface ReaderReport {
  active_manifest?: string;
  manifests?: Record<string, ReaderManifest>;
  validation_state?: string;
  validation_status?: ReaderStatusEntry[];
  validation_results?: {
    activeManifest?: {
      success?: ReaderStatusEntry[];
      failure?: ReaderStatusEntry[];
    };
  };
}

interface ReaderAction {
  action?: string;
  softwareAgent?: { name?: string };
  digitalSourceType?: string;
}

// -------------------------------------------------------------------------
// Synthetic PNG (no fixture files in the repository)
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
  // Four rows of filter-byte-zero plus eight pixels each.
  const raw = Buffer.alloc(4 * (1 + 8), 0x80);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Tamper position inside the image data (IHDR payload) of a signed asset.
 * Verified against v0.29.1: this reports `assertion.dataHash.mismatch`;
 * positions in or after the appended manifest region report other codes or
 * break the container, which is not what the ADR criterion describes.
 */
const TAMPER_OFFSET = 20;

const MODEL = "atf-reference-test-model";
const RECEIPT_ID = "rcpt_reference_validator_1";
const RESPONSE_HASH = "b".repeat(64);

describe.skipIf(skip)("c2patool reference validation (pinned v0.29.1)", () => {
  let workDir: string;
  let server: { socketPath: string; close(): Promise<void> };
  let keyPem: string;
  let chainPem: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "atf-c2pa-ref-test-"));
    const ee = fxt().issue("reference-validator", CONFORMANT_EE_EXTENSIONS);
    keyPem = ee.keyPem;
    chainPem = fxt().chainPem(ee);
    const socketPath = join(workDir, "c2pa.sock");
    server = await startC2paSidecarServer({
      socketPath,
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
      // Real signing on a loaded CI runner is still sub-second, but the
      // default 10 s budget is sized for stubs; give the binary room.
      timeoutMs: 60_000,
    });
    const encoded = embed ? result.signedImageBase64 : result.manifestBase64;
    if (encoded === undefined) {
      throw new Error(`sidecar returned no ${embed ? "image" : "store"} bytes`);
    }
    return Buffer.from(encoded, "base64");
  }

  /** Run the reference validator with an isolated, settings-free environment. */
  function validate(args: string[], cwd: string) {
    return spawnSync("c2patool", args, {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: cwd,
        XDG_CONFIG_HOME: cwd,
      },
      maxBuffer: 32 * 1024 * 1024,
    });
  }

  function parseReport(stdout: string): ReaderReport {
    return JSON.parse(stdout) as ReaderReport;
  }

  function activeManifest(report: ReaderReport): ReaderManifest {
    const manifests = report.manifests ?? {};
    const active = report.active_manifest !== undefined ? manifests[report.active_manifest] : undefined;
    if (!active) throw new Error("reader report has no active manifest");
    return active;
  }

  function statusCodes(report: ReaderReport): string[] {
    return (report.validation_status ?? []).map((s) => s.code);
  }

  test("accepts the embedded manifest the sidecar signs", async () => {
    const asset = syntheticPng();
    const signed = await sign(asset, true);
    expect(signed.length).toBeGreaterThan(asset.length);
    const dir = await mkdtemp(join(workDir, "embed-"));
    const assetPath = join(dir, "signed.png");
    await writeFile(assetPath, signed);

    const run = validate([assetPath], dir);
    expect(run.status).toBe(0);
    const report = parseReport(run.stdout);
    expect(report.validation_state).toBe("Valid");
    // With a private test CA the only failure entry is the expected trust
    // warning; integrity checks must all pass.
    const failures = (report.validation_results?.activeManifest?.failure ?? []).map(
      (f) => f.code,
    );
    expect(failures).toEqual(["signingCredential.untrusted"]);
    const successes = (report.validation_results?.activeManifest?.success ?? []).map(
      (s) => s.code,
    );
    expect(successes).toContain("assertion.dataHash.match");

    const manifest = activeManifest(report);
    const labels = (manifest.assertions ?? []).map((a) => a.label);
    expect(labels).toContain(C2PA_ACTIONS_ASSERTION_LABEL);
    expect(labels).toContain(ATF_RECEIPT_ASSERTION_LABEL);

    const action = (
      manifest.assertions?.find((a) => a.label === C2PA_ACTIONS_ASSERTION_LABEL)
        ?.data?.["actions"] as ReaderAction[] | undefined
    )?.[0];
    expect(action?.action).toBe("c2pa.created");
    expect(action?.softwareAgent?.name).toBe(MODEL);
    expect(action?.digitalSourceType).toBe(C2PA_DIGITAL_SOURCE_TYPE);

    const receipt = manifest.assertions?.find(
      (a) => a.label === ATF_RECEIPT_ASSERTION_LABEL,
    )?.data;
    expect(receipt?.["receipt_id"]).toBe(RECEIPT_ID);
    expect(receipt?.["response_hash"]).toBe(RESPONSE_HASH);

    const generators = manifest.claim_generator_info ?? [];
    expect(
      generators.some(
        (g) => g.name === "atf-runtime" && /^\d+\.\d+\.\d+/.test(g.version ?? ""),
      ),
    ).toBe(true);
  });

  test("accepts the external manifest store (sidecar mode)", async () => {
    const asset = syntheticPng();
    const store = await sign(asset, false);
    const dir = await mkdtemp(join(workDir, "store-"));
    const assetPath = join(dir, "asset.png");
    const storePath = join(dir, "asset.c2pa");
    await writeFile(assetPath, asset);
    await writeFile(storePath, store);

    const run = validate([assetPath, "--external-manifest", storePath], dir);
    expect(run.status).toBe(0);
    const report = parseReport(run.stdout);
    expect(report.validation_state).toBe("Valid");
    const failures = (report.validation_results?.activeManifest?.failure ?? []).map(
      (f) => f.code,
    );
    expect(failures).toEqual(["signingCredential.untrusted"]);
    const labels = (activeManifest(report).assertions ?? []).map((a) => a.label);
    expect(labels).toContain(ATF_RECEIPT_ASSERTION_LABEL);
  });

  test("rejects a tampered image with assertion.dataHash.mismatch", async () => {
    const signed = await sign(syntheticPng(), true);
    const tampered = Buffer.from(signed);
    tampered[TAMPER_OFFSET] ^= 0x01;
    const dir = await mkdtemp(join(workDir, "tamper-"));
    const assetPath = join(dir, "tampered.png");
    await writeFile(assetPath, tampered);

    const run = validate([assetPath], dir);
    // Invalid assets still exit 0 — the verdict is in the JSON, and the
    // JSON must name the data-hash mismatch, not just a generic failure.
    expect(run.status).toBe(0);
    const report = parseReport(run.stdout);
    expect(report.validation_state).toBe("Invalid");
    expect(statusCodes(report)).toContain("assertion.dataHash.mismatch");
  });

  test("an unsigned asset carries no claim to validate", async () => {
    const dir = await mkdtemp(join(workDir, "unsigned-"));
    const assetPath = join(dir, "plain.png");
    await writeFile(assetPath, syntheticPng());

    const run = validate([assetPath], dir);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("No claim found");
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
