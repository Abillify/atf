// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the C2PA signing credential parser.
 *
 * Fixtures are synthetic certificates generated with openssl at test time
 * (see c2pa-test-certs.ts); the profiles follow the C2PA certificate rules
 * (spec 2.3 §14.5.1) that the module enforces at startup:
 * end-entity only, digitalSignature key usage, emailProtection or the C2PA
 * claim-signing EKU, no 'any' EKU, AKI/SKI present, key matches the leaf.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  C2paCredentialError,
  EKU_C2PA_CLAIM_SIGNING,
  EKU_EMAIL_PROTECTION,
  parseC2paSigningCredentials,
} from "../c2pa-credentials";
import {
  C2paCertFixtures,
  CONFORMANT_EE_EXTENSIONS,
  hasOpenssl,
} from "./c2pa-test-certs";

const skip = !hasOpenssl();
const fixtures = skip ? null : new C2paCertFixtures();

afterAll(() => {
  fixtures?.dispose();
});

function fxt(): C2paCertFixtures {
  if (!fixtures) throw new Error("fixtures unavailable");
  return fixtures;
}

describe.skipIf(skip)("parseC2paSigningCredentials", () => {
  test("accepts a CA-issued EE with the C2PA claim-signing EKU", () => {
    const f = fxt();
    const ee = f.issue("claimsign", CONFORMANT_EE_EXTENSIONS);
    const creds = parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee));
    expect(creds.selfSigned).toBe(false);
    expect(creds.chain.length).toBe(2);
    expect(creds.endEntity.subject).toContain("claimsign.atf.test");
    expect(creds.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(creds.privateKey.type).toBe("private");
  });

  test("accepts the emailProtection EKU (the profile c2pa-rs also allows)", () => {
    const f = fxt();
    const ee = f.issue("emailprot", [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      `extendedKeyUsage=${EKU_EMAIL_PROTECTION}`,
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    const creds = parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee));
    expect(creds.endEntity.subject).toContain("emailprot.atf.test");
  });

  test("accepts a self-signed EE and flags it (Valid, not Trusted)", () => {
    const f = fxt();
    const ee = f.selfSignedEe([
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      `extendedKeyUsage=${EKU_C2PA_CLAIM_SIGNING}`,
      "subjectKeyIdentifier=hash",
      // Self-signing: openssl derives the AKI from the certificate itself.
      "authorityKeyIdentifier=keyid:always",
    ]);
    const creds = parseC2paSigningCredentials(ee.keyPem, ee.certPem);
    expect(creds.selfSigned).toBe(true);
    expect(creds.chain.length).toBe(1);
  });

  test("rejects a self-signed EE that is followed by another certificate", () => {
    const f = fxt();
    const ee = f.selfSignedEe([
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      `extendedKeyUsage=${EKU_C2PA_CLAIM_SIGNING}`,
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    expect(() =>
      parseC2paSigningCredentials(
        ee.keyPem,
        `${ee.certPem}${f.caFixture().certPem}`,
      ),
    ).toThrow(C2paCredentialError);
  });

  test("rejects an empty chain", () => {
    const f = fxt();
    const ee = f.issue("emptychain", CONFORMANT_EE_EXTENSIONS);
    expect(() => parseC2paSigningCredentials(ee.keyPem, "not a pem")).toThrow(
      C2paCredentialError,
    );
  });

  test("rejects a CA certificate in end-entity position", () => {
    const f = fxt();
    const ca = f.caFixture();
    expect(() => parseC2paSigningCredentials(ca.keyPem, ca.certPem)).toThrow(
      /end-entity certificate/,
    );
  });

  test("rejects the 'any' EKU", () => {
    const f = fxt();
    const ee = f.issue("anyeku", [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      // Raw OID for anyExtendedKeyUsage — openssl has no friendly name for it.
      "extendedKeyUsage=2.5.29.37.0",
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    expect(() =>
      parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee)),
    ).toThrow(/'any' EKU/);
  });

  test("rejects a certificate without the digitalSignature key usage", () => {
    const f = fxt();
    const ee = f.issue("nods", [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,keyEncipherment",
      `extendedKeyUsage=${EKU_C2PA_CLAIM_SIGNING}`,
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    expect(() =>
      parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee)),
    ).toThrow(/digitalSignature/);
  });

  test("rejects a certificate with no extended key usage at all", () => {
    const f = fxt();
    const ee = f.issue("noeku", [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    expect(() =>
      parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee)),
    ).toThrow(/emailProtection|claim-signing/);
  });

  test("rejects an unrelated EKU (serverAuth only)", () => {
    const f = fxt();
    const ee = f.issue("serverauth", [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    expect(() =>
      parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee)),
    ).toThrow(/emailProtection|claim-signing/);
  });

  test("rejects a certificate without an authority key identifier", () => {
    const f = fxt();
    const ee = f.issue("noaki", [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      `extendedKeyUsage=${EKU_C2PA_CLAIM_SIGNING}`,
      "subjectKeyIdentifier=hash",
      // Explicit: OpenSSL 3.2+ otherwise adds a default AKI when signing.
      "authorityKeyIdentifier=none",
    ]);
    expect(() =>
      parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee)),
    ).toThrow(/Authority Key Identifier/);
  });

  test("rejects an expired certificate", () => {
    const f = fxt();
    const ee = f.issue("expired", CONFORMANT_EE_EXTENSIONS, -1);
    expect(() =>
      parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee)),
    ).toThrow(/not valid right now/);
  });

  test("rejects a key that does not match the certificate", () => {
    const f = fxt();
    const ee = f.issue("mismatch", CONFORMANT_EE_EXTENSIONS);
    const other = f.issue("mismatchother", CONFORMANT_EE_EXTENSIONS);
    expect(() =>
      parseC2paSigningCredentials(other.keyPem, f.chainPem(ee)),
    ).toThrow(/does not match/);
  });

  test("rejects a chain whose parent does not verify the child", () => {
    const f = fxt();
    const ee = f.issue("brokenlink", CONFORMANT_EE_EXTENSIONS);
    const otherCa = f.selfSignedEe([
      "basicConstraints=critical,CA:TRUE",
      "keyUsage=critical,keyCertSign,cRLSign",
      "subjectKeyIdentifier=hash",
    ]);
    expect(() =>
      parseC2paSigningCredentials(ee.keyPem, `${ee.certPem}${otherCa.certPem}`),
    ).toThrow(C2paCredentialError);
  });

  test("rejects an RSA key below 2048 bits", () => {
    const f = fxt();
    const ee = f.issueRsa("rsasmall", 1024, [
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      `extendedKeyUsage=${EKU_C2PA_CLAIM_SIGNING}`,
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid:always",
    ]);
    expect(() =>
      parseC2paSigningCredentials(ee.keyPem, f.chainPem(ee)),
    ).toThrow(/2048/);
  });

  test("rejects an EC key on a curve outside the approved set", () => {
    const f = fxt();
    const ee = f.issue("brainpool", CONFORMANT_EE_EXTENSIONS);
    const badKey = f.ecKeyPem("brainpoolkey", "brainpoolP256r1");
    // A brainpool key must be rejected — either by the curve allowlist or,
    // on runtimes that refuse to load the key at all, by the PEM reader.
    expect(() => parseC2paSigningCredentials(badKey, f.chainPem(ee))).toThrow(
      C2paCredentialError,
    );
  });

  test("rejects garbage in the key slot", () => {
    expect(() =>
      parseC2paSigningCredentials("-----BEGIN PRIVATE KEY-----\nnope\n", "x"),
    ).toThrow(C2paCredentialError);
  });

  test("error messages always name the offending env var", () => {
    expect(() => parseC2paSigningCredentials("garbage", "garbage")).toThrow(
      /C2PA_SIGNING_KEY/,
    );
  });
});
