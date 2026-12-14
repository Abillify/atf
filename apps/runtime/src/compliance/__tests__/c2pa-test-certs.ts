// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Synthetic C2PA certificate fixtures for the credential tests (WS15-T02).
 *
 * Generated with `openssl` at test time into a temp dir — the same pattern
 * `packages/security-kit/test/client-tls.test.ts` uses — so no private key
 * material ever lands in the repository. Every certificate is throwaway test
 * data; nothing here is usable outside these tests.
 *
 * The profiles mirror what `docs/runbooks/c2pa-certificates.md` tells
 * operators to create: a private CA plus an end-entity certificate with the
 * key usage / EKU combinations the C2PA profile (§14.5.1) accepts or rejects.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** True when the `openssl` binary is available (the tests need it). */
export function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** A generated key/certificate pair, read as PEM text. */
export interface CertFixture {
  readonly keyPem: string;
  readonly certPem: string;
}

/**
 * Test-time workspace: a temp dir holding the CA material and one EE per
 * profile. Created once per test file; call {@link C2paCertFixture.dispose}
 * in `afterAll`.
 */
export class C2paCertFixtures {
  readonly dir: string;
  private readonly ca: CertFixture;

  constructor(prefix = "atf-c2pa-certs-") {
    this.dir = mkdtempSync(join(tmpdir(), prefix));
    this.ca = this.createCa();
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  private openssl(args: string[]): void {
    execFileSync("openssl", args, { stdio: "ignore" });
  }

  private read(name: string): string {
    return readFileSync(join(this.dir, name), "utf8");
  }

  private createCa(): CertFixture {
    this.openssl([
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "3650",
      "-subj",
      "/CN=ATF C2PA Test CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-addext",
      "subjectKeyIdentifier=hash",
      "-out",
      join(this.dir, "ca.pem"),
      "-keyout",
      join(this.dir, "ca-key.pem"),
    ]);
    return { keyPem: this.read("ca-key.pem"), certPem: this.read("ca.pem") };
  }

  /** CA certificate fixture (for the "first cert is a CA" negative case). */
  caFixture(): CertFixture {
    return this.ca;
  }

  /**
   * Writes an openssl extension config and returns the CLI args that apply it.
   * Extensions must be added at signing time, not in the CSR: an AKI with
   * `keyid:always` needs the issuer certificate, which a request does not have.
   */
  private extFile(name: string, extensions: readonly string[]): string[] {
    const path = join(this.dir, `${name}.ext`);
    writeFileSync(path, `[atf_ee]\n${extensions.join("\n")}\n`);
    return ["-extfile", path, "-extensions", "atf_ee"];
  }

  /**
   * Issues an end-entity certificate from the test CA.
   *
   * @param name file stem inside the fixture dir
   * @param extensions openssl config-style extensions applied when signing
   * @param validityDays negative values produce an already-expired certificate
   */
  issue(
    name: string,
    extensions: readonly string[],
    validityDays = 365,
  ): CertFixture {
    const csr = join(this.dir, `${name}.csr`);
    const cert = join(this.dir, `${name}.pem`);
    const key = join(this.dir, `${name}-key.pem`);
    this.openssl([
      "req",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-subj",
      `/CN=${name}.atf.test`,
      "-out",
      csr,
      "-keyout",
      key,
    ]);
    const signArgs = [
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      join(this.dir, "ca.pem"),
      "-CAkey",
      join(this.dir, "ca-key.pem"),
      "-CAcreateserial",
      "-out",
      cert,
    ];
    if (validityDays < 0) {
      // openssl >= 3.2: explicit validity window in the past.
      signArgs.push(
        "-not_before",
        "20200101000000Z",
        "-not_after",
        "20200102000000Z",
      );
    } else {
      signArgs.push("-days", String(validityDays));
    }
    signArgs.push(...this.extFile(name, extensions));
    this.openssl(signArgs);
    return {
      keyPem: this.read(`${name}-key.pem`),
      certPem: this.read(`${name}.pem`),
    };
  }

  /**
   * A self-signed end-entity certificate (no CA): the "Valid, not Trusted"
   * development credential ADR 0071 documents.
   */
  selfSignedEe(extensions: readonly string[]): CertFixture {
    const name = "selfsigned";
    const key = join(this.dir, `${name}-key.pem`);
    const cert = join(this.dir, `${name}.pem`);
    const args = [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "365",
      "-subj",
      "/CN=selfsigned.atf.test",
      "-out",
      cert,
      "-keyout",
      key,
    ];
    for (const ext of extensions) {
      args.push("-addext", ext);
    }
    this.openssl(args);
    return {
      keyPem: this.read(`${name}-key.pem`),
      certPem: this.read(`${name}.pem`),
    };
  }

  /** An RSA end-entity certificate of the given modulus size. */
  issueRsa(
    name: string,
    modulusBits: number,
    extensions: readonly string[],
  ): CertFixture {
    const csr = join(this.dir, `${name}.csr`);
    const cert = join(this.dir, `${name}.pem`);
    const key = join(this.dir, `${name}-key.pem`);
    this.openssl([
      "req",
      "-newkey",
      `rsa:${modulusBits}`,
      "-nodes",
      "-subj",
      `/CN=${name}.atf.test`,
      "-out",
      csr,
      "-keyout",
      key,
    ]);
    this.openssl([
      "x509",
      "-req",
      "-in",
      csr,
      "-CA",
      join(this.dir, "ca.pem"),
      "-CAkey",
      join(this.dir, "ca-key.pem"),
      "-CAcreateserial",
      "-out",
      cert,
      "-days",
      "365",
      ...this.extFile(name, extensions),
    ]);
    return {
      keyPem: this.read(`${name}-key.pem`),
      certPem: this.read(`${name}.pem`),
    };
  }

  /** A chain PEM with the EE first and the CA second. */
  chainPem(ee: CertFixture): string {
    return `${ee.certPem}${this.ca.certPem}`;
  }

  /** A bare EC private key PEM on an arbitrary curve (negative key cases). */
  ecKeyPem(name: string, curve: string): string {
    const key = join(this.dir, `${name}-key.pem`);
    this.openssl([
      "genpkey",
      "-algorithm",
      "EC",
      "-pkeyopt",
      `ec_paramgen_curve:${curve}`,
      "-out",
      key,
    ]);
    return readFileSync(key, "utf8");
  }
}

/** The extension set a conformant claim-signing certificate carries. */
export const CONFORMANT_EE_EXTENSIONS: readonly string[] = [
  "basicConstraints=critical,CA:FALSE",
  "keyUsage=critical,digitalSignature",
  "extendedKeyUsage=1.3.6.1.4.1.62558.2.1",
  "subjectKeyIdentifier=hash",
  "authorityKeyIdentifier=keyid:always",
];
