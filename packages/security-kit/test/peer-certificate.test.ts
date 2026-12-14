// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Peer-certificate thumbprints and the request-scoped peer context
 * (ADR 0070 (c), WS16-T07, RFC 8705 `cnf.x5t#S256`).
 *
 * The thumbprint definition (base64url SHA-256 over the DER encoding) is
 * checked against a `node:crypto` baseline computed inline, so a change to the
 * helper that breaks RFC 8705 §3.1 conformance fails here. The socket reader
 * is exercised with both certificate shapes Node exposes (modern
 * `getPeerX509Certificate`, legacy `getPeerCertificate`) plus the fail-closed
 * cases, and the AsyncLocalStorage scope is checked across an await.
 */

import { createHash, X509Certificate } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  certificateThumbprintS256,
  currentPeerCertificateThumbprintS256,
  peerCertificateThumbprintS256,
  runWithPeerCertificate,
  thumbprintsMatch,
} from "../src/index.js";

// Self-signed test certificates (CN=atf-t07-test / CN=atf-t07-other), no key
// material — the thumbprint only needs the public certificate.
const CERT_A_PEM = `-----BEGIN CERTIFICATE-----
MIIC7jCCAdagAwIBAgIUKwT/kFGpp9+DykaZol5MZA+CznYwDQYJKoZIhvcNAQEL
BQAwFzEVMBMGA1UEAwwMYXRmLXQwNy10ZXN0MB4XDTI2MTIxNDA0NTg0OVoXDTM2
MTIxMTA0NTg0OVowFzEVMBMGA1UEAwwMYXRmLXQwNy10ZXN0MIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwizvBZfllm0l92scmJxs/DVs8qJMzpTMjcn+
HQDlk9CWihJR9pd4gpFxzdHSlc22Oywcbm7hoJIFf1AAPebDO/84zVY6SZ+Td0t5
jAju/yfh8dW7lJqZrIdik2jU2fzmaJfzrQskFb4VNE4dm5VzxUMwl8Jv4/L2jfkx
1R5Cxe6kbN6luZodz6a+PiTlbo5AVVDoaLy2DJgCizMTTfyAQiTKW25X9V1RcDZ1
jmttKICsvqYNPGsN3hvM9gu1N6yAFHve2pPbIX6sBp0YSjwYKqqi3O97bs7D31FK
LTiJi0aSFA5a8c9Spqp0IJw3IOAGtXpNL7bWHn0nLQTnaP+v0wIDAQABozIwMDAd
BgNVHQ4EFgQU3D8qn6Ip4NmZMNAAWwh1TYnjZsEwDwYDVR0TAQH/BAUwAwEB/zAN
BgkqhkiG9w0BAQsFAAOCAQEAOshZZq/iMQaJzdGIPby7q5FSrpkxUZaH820/5CQv
ubxXTPBzyTmJ0+jFSigBU3RFYDIwgJ0kyUzytQGBH8Ra1s6Lv2ufqSOSHaXzfYJf
4XE/O70vMXJXfOEUD5z09UK0PMCYsdlgiDBGalS//g1RLbMdMkCGanOKmIbFfeD4
p2VzFsj8+EPdh5YjjxBENPP0/jj1FFhogvTnJruIqujyWIL3ZqS59+xhrA3KO97K
Hh3XuN0Fx3mEHpSjxa+bMDr4PJugQSKHuMftVfn/gPBcioK/JOiQZZpeGe4Bqjwe
rGzxxxUHu9uvWk2utbKJp8YZcqO2VLGF1+BQPCAfHLakpg==
-----END CERTIFICATE-----
`;

const CERT_B_PEM = `-----BEGIN CERTIFICATE-----
MIIC8DCCAdigAwIBAgIUWsK4gHT3ZCEUNlPXc8zAEwqo3QowDQYJKoZIhvcNAQEL
BQAwGDEWMBQGA1UEAwwNYXRmLXQwNy1vdGhlcjAeFw0yNjEyMTQwNTA1MTZaFw0z
NjEyMTEwNTA1MTZaMBgxFjAUBgNVBAMMDWF0Zi10MDctb3RoZXIwggEiMA0GCSqG
SIb3DQEBAQUAA4IBDwAwggEKAoIBAQCzAI+ocQUAjH/PGST5J2UpxQHfD7cQz60o
pB+rGHrqpr2x//o3xCKkq00d0UAy2OMx5kyg7Ec1WBaHmQbRqaHFmkYO726p3tTA
kvsRzOlbJvZmtlJE23RUyXrZAeYpuCzNLKpros+TffdNgAszhhKbN+faxF6Tj/zB
4ZnKLawrEZAOp1fGq/SxXJUT34WWzHonSaU1x/gfOv8/Y7LOrM9slAJb2mch8y91
Tf/huNT2VlkLv6AEdng5g7CJzgbaYEyqy++zKr/5dfE4K7jgZJNSnfHHaZy3v6fg
llCg0TiMEU8USDk2/gd79K66C3hvl6vs1MuUiFa/MrP62TRri7VtAgMBAAGjMjAw
MB0GA1UdDgQWBBSZtn4NBehNMfyKYQGM1yW7taOZwzAPBgNVHRMBAf8EBTADAQH/
MA0GCSqGSIb3DQEBCwUAA4IBAQAo7PgiZsEnYw1+tLgoypQRoyWbKwUXLjvOrpao
dlgsAKW1jCuHyhdFJwAopnzd/Umw4zKAgdCwnjy4Bw8N8eXM9jK+7gLvbSfm+tVY
6GTyv0CPWUIPFRjhw+FP5MWBHXnn8o4DwU65J19MwlFplPr41a55Cy4NMVTfzNBF
0THFVzTGvIF3uNDfxc0HKx4jBvA63FWpkmaZ0rc9/n86P0JGVZNa8iEGkFNacJuf
DpeMZOazhUUtSAzL/ucb/VPHAy4psjwUlyKiDcIPG31MrG3u4/6tMElUPN4uP6Xo
rMLufR+bxvVywH/9mxPeexBZNnJITMCLpbQuTSp/9BKpS+2s
-----END CERTIFICATE-----
`;

const derOf = (pem: string): Uint8Array => new X509Certificate(pem).raw;
const baselineThumbprint = (pem: string): string =>
  createHash("sha256").update(derOf(pem)).digest("base64url");

// ── certificateThumbprintS256 ────────────────────────────────────────────────

describe("certificateThumbprintS256", () => {
  test("matches the RFC 8705 §3.1 baseline: base64url SHA-256 over DER", () => {
    expect(certificateThumbprintS256(CERT_A_PEM)).toBe(
      baselineThumbprint(CERT_A_PEM),
    );
  });

  test("PEM and raw DER input yield the same thumbprint", () => {
    expect(certificateThumbprintS256(derOf(CERT_A_PEM))).toBe(
      certificateThumbprintS256(CERT_A_PEM),
    );
  });

  test("distinct certificates have distinct thumbprints (43-char base64url)", () => {
    const a = certificateThumbprintS256(CERT_A_PEM);
    const b = certificateThumbprintS256(CERT_B_PEM);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });

  test("a non-certificate PEM is an error, not a silent thumbprint", () => {
    expect(() => certificateThumbprintS256("not a certificate")).toThrow();
  });
});

// ── peerCertificateThumbprintS256 ────────────────────────────────────────────

describe("peerCertificateThumbprintS256", () => {
  test("reads the modern X509 shape's raw DER", () => {
    const socket = {
      authorized: true,
      getPeerX509Certificate: () => ({ raw: derOf(CERT_A_PEM) }),
    };
    expect(peerCertificateThumbprintS256(socket)).toBe(
      certificateThumbprintS256(CERT_A_PEM),
    );
  });

  test("falls back to the legacy certificate shape's raw DER", () => {
    const socket = {
      getPeerCertificate: () => ({ raw: derOf(CERT_B_PEM) }),
    };
    expect(peerCertificateThumbprintS256(socket)).toBe(
      certificateThumbprintS256(CERT_B_PEM),
    );
  });

  test("an unauthorised chain has no usable identity", () => {
    const socket = {
      authorized: false,
      getPeerX509Certificate: () => ({ raw: derOf(CERT_A_PEM) }),
    };
    expect(peerCertificateThumbprintS256(socket)).toBeUndefined();
  });

  test("no socket, no certificate methods, or an empty certificate is undefined", () => {
    expect(peerCertificateThumbprintS256(undefined)).toBeUndefined();
    expect(peerCertificateThumbprintS256(null)).toBeUndefined();
    expect(peerCertificateThumbprintS256({})).toBeUndefined();
    expect(
      peerCertificateThumbprintS256({
        getPeerX509Certificate: () => null,
        getPeerCertificate: () => null,
      }),
    ).toBeUndefined();
    // The legacy shape without a usable raw buffer (Node returns {} when the
    // peer presented nothing) must not produce a thumbprint.
    expect(
      peerCertificateThumbprintS256({ getPeerCertificate: () => ({}) }),
    ).toBeUndefined();
  });
});

// ── thumbprintsMatch ─────────────────────────────────────────────────────────

describe("thumbprintsMatch", () => {
  const a = certificateThumbprintS256(CERT_A_PEM);
  const b = certificateThumbprintS256(CERT_B_PEM);

  test("equal thumbprints match, different ones do not", () => {
    expect(thumbprintsMatch(a, a)).toBe(true);
    expect(thumbprintsMatch(a, b)).toBe(false);
  });

  test("either side undefined never matches", () => {
    expect(thumbprintsMatch(a, undefined)).toBe(false);
    expect(thumbprintsMatch(undefined, a)).toBe(false);
    expect(thumbprintsMatch(undefined, undefined)).toBe(false);
  });

  test("a wrong-length candidate is rejected without throwing", () => {
    expect(thumbprintsMatch(a, "short")).toBe(false);
  });
});

// ── runWithPeerCertificate / currentPeerCertificateThumbprintS256 ────────────

describe("peer-certificate request scope", () => {
  const socketA = {
    getPeerX509Certificate: () => ({ raw: derOf(CERT_A_PEM) }),
  };

  test("the bound thumbprint is visible inside the scope", () => {
    const seen = runWithPeerCertificate(socketA, () =>
      currentPeerCertificateThumbprintS256(),
    );
    expect(seen).toBe(certificateThumbprintS256(CERT_A_PEM));
  });

  test("the scope survives an await", async () => {
    const seen = await runWithPeerCertificate(socketA, async () => {
      await Promise.resolve();
      return currentPeerCertificateThumbprintS256();
    });
    expect(seen).toBe(certificateThumbprintS256(CERT_A_PEM));
  });

  test("outside any scope (plain HTTP, unit tests) there is no thumbprint", () => {
    expect(currentPeerCertificateThumbprintS256()).toBeUndefined();
  });

  test("a socket without a certificate runs the scope with no thumbprint", () => {
    const seen = runWithPeerCertificate({}, () =>
      currentPeerCertificateThumbprintS256(),
    );
    expect(seen).toBeUndefined();
  });

  test("nested scopes do not leak outward", () => {
    const socketB = {
      getPeerX509Certificate: () => ({ raw: derOf(CERT_B_PEM) }),
    };
    runWithPeerCertificate(socketA, () => {
      runWithPeerCertificate(socketB, () => {
        expect(currentPeerCertificateThumbprintS256()).toBe(
          certificateThumbprintS256(CERT_B_PEM),
        );
      });
      expect(currentPeerCertificateThumbprintS256()).toBe(
        certificateThumbprintS256(CERT_A_PEM),
      );
    });
  });
});
