#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Generate RFC 3161 timestamp fixtures with a throwaway test TSA (ADR 0068).
 *
 * The fixtures exercise the TSA client and verifier in
 * `packages/security-kit/test/tsa.test.ts`: a valid token, an expired-signer
 * token, and a manipulated token. Everything is produced with the `ts`
 * command of OpenSSL, which is the same tool the "Running your own TSA"
 * documentation points at (docs/CONFIGURATION.md), so the script doubles as
 * the minimal example for operating a self-run TSA.
 *
 * The private keys are written unencrypted next to the certificates and are
 * deliberately NOT checked in (see `test/fixtures/tsa/.gitignore`): the
 * verifier only ever needs public material (certificates, requests, tokens).
 *
 * Usage:
 *   bun run scripts/gen-tsa-fixtures.ts [--dir packages/security-kit/test/fixtures/tsa]
 *   bun run scripts/gen-tsa-fixtures.ts --check   # validate committed fixtures
 *
 * Output, in `--dir` (checked in: everything except `*-key.pem`):
 *   ca.pem / ca-key.pem              fixture TSA CA (the trust anchor)
 *   tsa.pem / tsa-key.pem            TSA signer cert, EKU critical timeStamping
 *   req.der                          TimeStampReq for payload.bin (SHA-256, nonce)
 *   resp.der                         granted TimeStampResp over payload.bin
 *   resp-manipulated.der             resp.der with one TSTInfo byte flipped
 *   expired-ca.pem / -key.pem        CA of the expired-signer fixture
 *   expired-tsa.pem / -key.pem       signer cert valid only in Jan 2020
 *   expired-req.der / expired-resp.der
 *   payload.bin                      the payload the valid token stamps
 *   fixtures.json                    payload, nonce, genTime, policy, serial
 *
 * Exit codes: 0 = written / check passed, 2 = usage error, `openssl`
 * unavailable, or a failed `--check`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parseTimestampResponse } from "../packages/security-kit/src/tsa/client.ts";
import { parseTimestampToken } from "../packages/security-kit/src/tsa/token.ts";

export interface GenTsaFixturesOptions {
  /** Target directory; created when missing. */
  dir: string;
  /** Validity of the CA and the (non-expired) signer cert, in days. Default 3650. */
  days?: number;
  /** RFC 3161 policy OID the test TSA stamps. Default `1.2.3.4.99999.1`. */
  policyOid?: string;
}

export interface TsaFixtureSet {
  /** Synthetic payload the valid token stamps (base64). */
  payload: string;
  /** Request nonce as an unsigned decimal integer string. */
  nonce: string;
  /** genTime of the valid token, ISO 8601. */
  genTime: string;
  /** Policy OID stamped into the valid token. */
  policyOid: string;
  /** Token serial as an unsigned decimal integer string. */
  serial: string;
  /** genTime of the expired-signer token, ISO 8601. */
  expiredGenTime: string;
}

const DEFAULT_DIR = path.join("packages", "security-kit", "test", "fixtures", "tsa");
const DEFAULT_POLICY_OID = "1.2.3.4.99999.1";
const PAYLOAD = "atf tsa fixture payload — deterministic, synthetic, no secrets\n";

function openssl(args: string[], cwd: string): void {
  execFileSync("openssl", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
}

function requireOpenssl(): void {
  try {
    execFileSync("openssl", ["version"], { stdio: ["ignore", "ignore", "ignore"] });
  } catch {
    console.error("openssl is required to generate TSA fixtures but was not found on PATH");
    process.exit(2);
  }
}

/** Extension file for the TSA signer certificate (RFC 3161 §2.3 / eIDAS profile). */
const TSA_EXT = [
  "basicConstraints=critical,CA:FALSE",
  "keyUsage=critical,digitalSignature,nonRepudiation",
  "extendedKeyUsage=critical,timeStamping",
  "subjectKeyIdentifier=hash",
  "authorityKeyIdentifier=keyid,issuer",
].join("\n");

function generateCa(dir: string, name: string, cn: string, days: number): void {
  openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      `${name}-key.pem`,
      "-out",
      `${name}.pem`,
      "-days",
      String(days),
      "-subj",
      `/CN=${cn}`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
    ],
    dir,
  );
}

/**
 * Issue a signer certificate from a fixture CA. The extension file is written
 * temporarily, used, and removed so no ephemeral file pollutes the fixture
 * set. `validity` pins the notBefore/notAfter window (for the expired case).
 */
function generateSignerWithExt(
  dir: string,
  caName: string,
  name: string,
  cn: string,
  ext: string,
  validity?: { notBefore: string; notAfter: string },
): void {
  openssl(
    ["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}-key.pem`, "-out", `${name}.csr`, "-subj", `/CN=${cn}`],
    dir,
  );
  const extPath = path.join(dir, `${name}.ext`);
  writeFileSync(extPath, `${ext}\n`);
  try {
    openssl(
      [
        "x509",
        "-req",
        "-in",
        `${name}.csr`,
        "-CA",
        `${caName}.pem`,
        "-CAkey",
        `${caName}-key.pem`,
        "-CAcreateserial",
        "-out",
        `${name}.pem`,
        ...(validity ? ["-not_before", validity.notBefore, "-not_after", validity.notAfter] : []),
        "-extfile",
        `${name}.ext`,
      ],
      dir,
    );
  } finally {
    execFileSync("rm", ["-f", extPath, path.join(dir, `${name}.csr`)]);
  }
}

function stamp(dir: string, dataFile: string, reqFile: string, respFile: string, signer: string, ca: string, policyOid: string): void {
  openssl(["ts", "-query", "-data", dataFile, "-sha256", "-cert", "-out", reqFile], dir);
  openssl(
    [
      "ts",
      "-reply",
      "-signer",
      `${signer}.pem`,
      "-inkey",
      `${signer}-key.pem`,
      "-chain",
      `${ca}.pem`,
      "-tspolicy",
      policyOid,
      "-queryfile",
      reqFile,
      "-out",
      respFile,
    ],
    dir,
  );
}

/**
 * Flip the last digit of the GeneralizedTime inside the token so the
 * messageDigest over the TSTInfo no longer matches — a deterministic
 * manipulation (the token is a fixed byte sequence once generated).
 */
function manipulate(respDer: Uint8Array): Uint8Array {
  const out = new Uint8Array(respDer);
  // GeneralizedTime: tag 0x18, length 0x0f, "YYYYMMDDHHMMSSZ".
  const marker = new TextEncoder().encode("\x18\x0f20");
  let at = -1;
  for (let i = 0; i + marker.length < out.length; i += 1) {
    if (
      out[i] === marker[0] &&
      out[i + 1] === marker[1] &&
      out[i + 2] === marker[2] &&
      out[i + 3] === marker[3]
    ) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new Error("GeneralizedTime not found in token");
  const secondsOnes = at + 2 + 13; // "YYYYMMDDHHMMSS" -> last digit
  const digit = out[secondsOnes];
  if (digit === undefined || digit < 0x30 || digit > 0x39) {
    throw new Error("GeneralizedTime seconds digit unexpected");
  }
  out[secondsOnes] = digit === 0x39 ? 0x30 : digit + 1;
  return out;
}

function bigIntToDecimalString(bytes: ArrayBuffer): string {
  let value = 0n;
  for (const byte of new Uint8Array(bytes)) value = (value << 8n) | BigInt(byte);
  return value.toString();
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

export function generateTsaFixtures(options: GenTsaFixturesOptions): TsaFixtureSet {
  const dir = path.resolve(options.dir);
  const days = options.days ?? 3650;
  const policyOid = options.policyOid ?? DEFAULT_POLICY_OID;
  mkdirSync(dir, { recursive: true });

  generateCa(dir, "ca", "ATF TSA Test CA", days);
  generateSignerWithExt(dir, "ca", "tsa", "ATF TSA Test Signer", TSA_EXT);
  writeFileSync(path.join(dir, "payload.bin"), PAYLOAD, "utf8");
  stamp(dir, "payload.bin", "req.der", "resp.der", "tsa", "ca", policyOid);

  const respDer = new Uint8Array(readFileSync(path.join(dir, "resp.der")));
  writeFileSync(path.join(dir, "resp-manipulated.der"), manipulate(respDer));

  // Expired-signer fixture: its own CA so the valid anchor never trusts it.
  generateCa(dir, "expired-ca", "ATF TSA Expired CA", days);
  generateSignerWithExt(dir, "expired-ca", "expired-tsa", "ATF TSA Expired Signer", TSA_EXT, {
    notBefore: "20200101000000Z",
    notAfter: "20200102000000Z",
  });
  const expiredPayload = "atf tsa fixture payload — expired signer\n";
  writeFileSync(path.join(dir, "expired-payload.bin"), expiredPayload, "utf8");
  stamp(dir, "expired-payload.bin", "expired-req.der", "expired-resp.der", "expired-tsa", "expired-ca", policyOid);

  const resp = parseTimestampResponse(respDer);
  const token = parseTimestampToken(new Uint8Array(resp.timeStampTokenRaw ?? fail("generated response carries no token")));
  const expiredResp = parseTimestampResponse(new Uint8Array(readFileSync(path.join(dir, "expired-resp.der"))));
  const expiredToken = parseTimestampToken(
    new Uint8Array(expiredResp.timeStampTokenRaw ?? fail("expired response carries no token")),
  );

  // Serial files from `-CAcreateserial` are ephemeral bookkeeping.
  execFileSync("rm", ["-f", path.join(dir, "ca.srl"), path.join(dir, "expired-ca.srl")]);

  const set: TsaFixtureSet = {
    payload: Buffer.from(PAYLOAD, "utf8").toString("base64"),
    nonce: bigIntToDecimalString(token.tstInfo.nonce ?? fail("generated token carries no nonce")),
    genTime: token.tstInfo.genTime.toISOString(),
    policyOid: token.tstInfo.policy,
    serial: bigIntToDecimalString(token.tstInfo.serialNumber),
    expiredGenTime: expiredToken.tstInfo.genTime.toISOString(),
  };
  writeFileSync(path.join(dir, "fixtures.json"), `${JSON.stringify(set, null, 2)}\n`);
  return set;
}

function checkFixtures(dir: string): boolean {
  const manifestPath = path.join(dir, "fixtures.json");
  if (!existsSync(manifestPath)) {
    console.error(`fixtures.json missing in ${dir} — run without --check first`);
    return false;
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as TsaFixtureSet;
  const respDer = new Uint8Array(readFileSync(path.join(dir, "resp.der")));
  const resp = parseTimestampResponse(respDer);
  const token = parseTimestampToken(new Uint8Array(resp.timeStampTokenRaw ?? fail("response carries no token")));
  const checks: [string, boolean][] = [
    ["payload matches", Buffer.from(manifest.payload, "base64").equals(Buffer.from(readFileSync(path.join(dir, "payload.bin"))))],
    ["genTime matches", token.tstInfo.genTime.toISOString() === manifest.genTime],
    ["policy matches", token.tstInfo.policy === manifest.policyOid],
    ["serial matches", bigIntToDecimalString(token.tstInfo.serialNumber) === manifest.serial],
    ["nonce matches", bigIntToDecimalString(token.tstInfo.nonce ?? new ArrayBuffer(0)) === manifest.nonce],
  ];
  let ok = true;
  for (const [name, passed] of checks) {
    console.log(`${passed ? "ok  " : "FAIL"} ${name}`);
    if (!passed) ok = false;
  }
  return ok;
}

function parseArgs(argv: readonly string[]): { dir: string; check: boolean } {
  let dir = DEFAULT_DIR;
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dir") {
      const next = argv[i + 1];
      if (!next) {
        console.error("--dir requires a value");
        process.exit(2);
      }
      dir = next;
      i += 1;
    } else if (argv[i] === "--check") {
      check = true;
    } else {
      console.error(`unknown argument: ${argv[i]}`);
      process.exit(2);
    }
  }
  return { dir, check };
}

if (import.meta.main) {
  const { dir, check } = parseArgs(process.argv.slice(2));
  if (check) {
    process.exit(checkFixtures(path.resolve(dir)) ? 0 : 2);
  }
  requireOpenssl();
  const set = generateTsaFixtures({ dir });
  console.log(`TSA fixtures written to ${path.resolve(dir)}`);
  console.log(`  payload ${set.payload.slice(0, 12)}… nonce ${set.nonce} genTime ${set.genTime}`);
  console.log("  private keys (*-key.pem) are fixture-local and gitignored");
}
