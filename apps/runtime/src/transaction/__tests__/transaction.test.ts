// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt, decodeProtectedHeader, SignJWT } from "jose";
import { certificateThumbprintS256 } from "@atf/security-kit";
import {
  BudgetExceededError,
  InMemoryInvocationLedger,
  TransactionBudgetCoordinator,
  TransactionTokenIssuer,
  TransactionTokenValidator,
  createCapabilityDocument,
  negotiateCapabilities,
  transactionTokenConfigFromEnv,
} from "../index.js";
// Bun's jose generateKeyPair() returns non-extractable CryptoKeys, so PKCS8
// PEM fixtures come from node:crypto instead.
function pemFor(alg: "ES256" | "EdDSA"): string {
  return alg === "ES256"
    ? generateKeyPairSync("ec", {
        namedCurve: "prime256v1",
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey.toString()
    : generateKeyPairSync("ed25519", {
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey.toString();
}
const NOW = 1_700_000_000_000;
const config = { issuer: "aiperator", audience: "peer", signingKeyPem: pemFor("EdDSA"), ttlSeconds: 30 };
const envelope = { jti: "task-8-contract-jti", executionId: "exec-1", invocationId: "inv-1", userId: "alice", scopes: ["tools:call"], groups: ["users"], budget: { maxToolCalls: 2, maxRetrievalDocuments: 7 }, delegationChain: [], trace: { traceId: "trace-1", deadlineAt: NOW + 10_000 } };
describe("transaction v1 tokens", () => {
  test("issues the shared v1 wire contract consumed by MCP peers", async () => {
    const token = await new TransactionTokenIssuer(config, () => NOW).issue(envelope);
    const value = await new TransactionTokenValidator(config, () => NOW).validate(token);
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: "EdDSA", typ: "at+jwt" });
    expect(value).toMatchObject({ version: "v1", iss: "aiperator", aud: "peer", iat: NOW / 1000, exp: NOW / 1000 + 30, jti: "task-8-contract-jti", invocationId: "inv-1", budget: { maxRetrievalDocuments: 7 }, trace: { deadlineAt: NOW + 10_000 } });
  });
  test("required enforcement rejects a missing token", async () => { expect(new TransactionTokenValidator({ ...config, enforcement: "required" }).validate(undefined)).rejects.toThrow("required"); });
  test("rejects a different audience and tampering", async () => {
    const token = await new TransactionTokenIssuer(config, () => NOW).issue(envelope);
    await expect(new TransactionTokenValidator({ ...config, audience: "other" }, () => NOW).validate(token)).rejects.toThrow();
    const parts = token.split(".");
    parts[1] = `${parts[1]?.slice(0, -1)}${parts[1]?.endsWith("a") ? "b" : "a"}`;
    await expect(new TransactionTokenValidator(config, () => NOW).validate(parts.join("."))).rejects.toThrow();
  });
});
describe("asymmetric transaction tokens (Req 7.11)", () => {
  for (const alg of ["ES256", "EdDSA"] as const) {
    test(`${alg}: issue/validate round-trip with PKCS8 key and kid header`, async () => {
      const pem = pemFor(alg);
      const asymmetric = {
        issuer: "aiperator",
        audience: "peer",
        alg,
        signingKeyPem: pem,
        ttlSeconds: 30,
      };
      const token = await new TransactionTokenIssuer(
        asymmetric,
        () => NOW,
      ).issue(envelope);
      const header = decodeProtectedHeader(token);
      expect(header.alg).toBe(alg);
      expect(header.typ).toBe("at+jwt");
      expect(typeof header.kid).toBe("string");
      expect((header.kid as string).length).toBeGreaterThan(20);
      const value = await new TransactionTokenValidator(
        asymmetric,
        () => NOW,
      ).validate(token);
      expect(value).toMatchObject({
        version: "v1",
        iss: "aiperator",
        aud: "peer",
        invocationId: "inv-1",
      });
    });
    test(`${alg}: a different key cannot validate`, async () => {
      const signer = pemFor(alg);
      const other = pemFor(alg);
      const token = await new TransactionTokenIssuer(
        { issuer: "aiperator", audience: "peer", alg, signingKeyPem: signer },
        () => NOW,
      ).issue(envelope);
      await expect(
        new TransactionTokenValidator(
          { issuer: "aiperator", audience: "peer", alg, signingKeyPem: other },
          () => NOW,
        ).validate(token),
      ).rejects.toThrow();
    });
    test(`${alg}: a token signed with a shared secret is not accepted`, async () => {
      const hsToken = await new SignJWT({ ...envelope, version: "v1" })
        .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
        .setIssuer("aiperator")
        .setAudience("peer")
        .setIssuedAt(NOW / 1000)
        .setExpirationTime(NOW / 1000 + 30)
        .sign(new TextEncoder().encode("x".repeat(32)));
      await expect(
        new TransactionTokenValidator(
          { issuer: "aiperator", audience: "peer", alg, signingKeyPem: pemFor(alg) },
          () => NOW,
        ).validate(hsToken),
      ).rejects.toThrow();
    });
    test(`${alg}: issuer without a key fails at construction`, () => {
      expect(
        () =>
          new TransactionTokenIssuer(
            { issuer: "aiperator", audience: "peer", alg },
            () => NOW,
          ),
      ).toThrow("TRANSACTION_SIGNING_KEY");
    });
  }
  test("fromEnv: no signing configuration means no transaction tokens", () => {
    expect(transactionTokenConfigFromEnv({})).toBeUndefined();
  });
  test("fromEnv: a removed HS256 setup stops instead of dropping the tokens", () => {
    const secret = { AGENT_TRANSACTION_SECRET: "x".repeat(32) };
    for (const env of [
      secret,
      { TRANSACTION_SIGNING_ALG: "HS256" },
      { ...secret, TRANSACTION_SIGNING_ALG: "HS256", TRANSACTION_SIGNING_KEY: pemFor("EdDSA") },
    ]) {
      expect(() => transactionTokenConfigFromEnv(env)).toThrow("TRANSACTION_SIGNING_KEY_FILE");
    }
  });
  test("fromEnv: the secret alone is fine for replays when transaction tokens are off", () => {
    expect(
      transactionTokenConfigFromEnv({
        AGENT_TRANSACTION_SECRET: "x".repeat(32),
        AGENT_TRANSACTION_ENFORCEMENT: "off",
      }),
    ).toBeUndefined();
    expect(
      transactionTokenConfigFromEnv({
        AGENT_TRANSACTION_SECRET: "x".repeat(32),
        TRANSACTION_SIGNING_KEY: pemFor("EdDSA"),
      })?.alg,
    ).toBe("EdDSA");
  });
  test("fromEnv: signing key without explicit alg selects EdDSA (ADR 0063)", () => {
    const cfg = transactionTokenConfigFromEnv({
      TRANSACTION_SIGNING_KEY: pemFor("EdDSA"),
    });
    expect(cfg?.alg).toBe("EdDSA");
    expect(cfg?.signingKeyPem).toContain("BEGIN PRIVATE KEY");
  });
  test("issuer without explicit alg signs EdDSA when a key is configured (ADR 0063)", async () => {
    const pem = pemFor("EdDSA");
    const issuer = new TransactionTokenIssuer(
      { issuer: "aiperator", audience: "peer", signingKeyPem: pem },
      () => NOW,
    );
    expect(issuer.alg).toBe("EdDSA");
    const token = await issuer.issue(envelope);
    expect(decodeProtectedHeader(token).alg).toBe("EdDSA");
    const value = await new TransactionTokenValidator(
      { issuer: "aiperator", audience: "peer", signingKeyPem: pem },
      () => NOW,
    ).validate(token);
    expect(value).toMatchObject({ version: "v1", invocationId: "inv-1" });
  });
  test("fromEnv: invalid TRANSACTION_SIGNING_ALG throws", () => {
    expect(() =>
      transactionTokenConfigFromEnv({ TRANSACTION_SIGNING_ALG: "RS512" }),
    ).toThrow("TRANSACTION_SIGNING_ALG");
  });
  test("fromEnv: ES256 without TRANSACTION_SIGNING_KEY throws", () => {
    expect(() =>
      transactionTokenConfigFromEnv({ TRANSACTION_SIGNING_ALG: "ES256" }),
    ).toThrow("TRANSACTION_SIGNING_KEY");
  });
  test("fromEnv: EdDSA with key yields asymmetric config", () => {
    const cfg = transactionTokenConfigFromEnv({
      TRANSACTION_SIGNING_ALG: "EdDSA",
      // Synthetic PEM, assembled so the public-tree scanner does not flag it.
      TRANSACTION_SIGNING_KEY: [
        "-----BEGIN",
        "PRIVATE KEY-----\nabc\n-----END",
        "PRIVATE KEY-----",
      ].join(" "),
      AGENT_TRANSACTION_ENFORCEMENT: "required",
    });
    expect(cfg).toMatchObject({ alg: "EdDSA", enforcement: "required" });
    expect(cfg?.signingKeyPem).toContain("BEGIN PRIVATE KEY");
  });
});
// ── mTLS sender constraint (ADR 0070 (c), RFC 8705) ───────────────

// Self-signed test certificates (CN=atf-t07-test / CN=atf-t07-other), public
// material only — the binding needs nothing but the certificate.
const CLIENT_CERT_PEM = `-----BEGIN CERTIFICATE-----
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

function clientCertFile(pem: string): string {
  const dir = mkdtempSync(join(tmpdir(), "atf-t07-token-"));
  const file = join(dir, "client.pem");
  writeFileSync(file, pem, "utf8");
  return file;
}

describe("mTLS token binding (cnf.x5t#S256)", () => {
  test("a configured client certificate binds every issued token", async () => {
    const file = clientCertFile(CLIENT_CERT_PEM);
    try {
      const issuer = new TransactionTokenIssuer(
        { ...config, clientCertFile: file },
        () => NOW,
      );
      expect(issuer.bindingThumbprintS256).toBe(
        certificateThumbprintS256(CLIENT_CERT_PEM),
      );
      const token = await issuer.issue(envelope);
      expect(decodeJwt(token).cnf).toEqual({
        "x5t#S256": certificateThumbprintS256(CLIENT_CERT_PEM),
      });
    } finally {
      rmSync(file, { force: true });
    }
  });
  test("without a client certificate the token stays an unbound bearer", async () => {
    const token = await new TransactionTokenIssuer(config, () => NOW).issue(envelope);
    expect(decodeJwt(token).cnf).toBeUndefined();
  });
  test("an explicit cnf on the envelope wins over the configured binding", async () => {
    const file = clientCertFile(CLIENT_CERT_PEM);
    try {
      const issuer = new TransactionTokenIssuer(
        { ...config, clientCertFile: file },
        () => NOW,
      );
      const token = await issuer.issue({ ...envelope, cnf: { jkt: "dpop-key-thumbprint" } });
      expect(decodeJwt(token).cnf).toEqual({ jkt: "dpop-key-thumbprint" });
    } finally {
      rmSync(file, { force: true });
    }
  });
  test("an unreadable certificate file fails at construction, not per issue", () => {
    expect(
      () =>
        new TransactionTokenIssuer(
          { ...config, clientCertFile: "/nonexistent/client.pem" },
          () => NOW,
        ),
    ).toThrow("TLS_CLIENT_CERT_FILE");
  });
  test("a file that is not a certificate fails at construction too", () => {
    const file = clientCertFile("not a certificate");
    try {
      expect(
        () =>
          new TransactionTokenIssuer(
            { ...config, clientCertFile: file },
            () => NOW,
          ),
      ).toThrow("X.509");
    } finally {
      rmSync(file, { force: true });
    }
  });
  test("fromEnv: TLS_CLIENT_CERT_FILE flows into the config", () => {
    const cfg = transactionTokenConfigFromEnv({
      TRANSACTION_SIGNING_KEY: "pem",
      TLS_CLIENT_CERT_FILE: "/run/secrets/svid.pem",
    });
    expect(cfg?.clientCertFile).toBe("/run/secrets/svid.pem");
    expect(
      transactionTokenConfigFromEnv({ TRANSACTION_SIGNING_KEY: "pem" })
        ?.clientCertFile,
    ).toBeUndefined();
  });
});

// ── Explicit binding mode (ADR 0070 (c)) ──────────────────────────

describe("TRANSACTION_TOKEN_BINDING (none|mtls|dpop)", () => {
  test("fromEnv: unset keeps the implicit mode (no bindingMode in the config)", () => {
    const cfg = transactionTokenConfigFromEnv({
      TRANSACTION_SIGNING_KEY: "pem",
    });
    expect(cfg?.bindingMode).toBeUndefined();
  });
  test("fromEnv: none suppresses both the certificate and the DPoP binding", () => {
    const cfg = transactionTokenConfigFromEnv({
      TRANSACTION_SIGNING_KEY: "pem",
      TLS_CLIENT_CERT_FILE: "/run/secrets/svid.pem",
      TRANSACTION_TOKEN_BINDING: "none",
    });
    expect(cfg?.bindingMode).toBe("none");
    expect(cfg?.clientCertFile).toBeUndefined();
    expect(cfg?.dpopJkt).toBeUndefined();
  });
  test("fromEnv: mtls requires TLS_CLIENT_CERT_FILE", () => {
    expect(() =>
      transactionTokenConfigFromEnv({
        TRANSACTION_SIGNING_KEY: "pem",
        TRANSACTION_TOKEN_BINDING: "mtls",
      }),
    ).toThrow("TLS_CLIENT_CERT_FILE");
    const cfg = transactionTokenConfigFromEnv({
      TRANSACTION_SIGNING_KEY: "pem",
      TLS_CLIENT_CERT_FILE: "/run/secrets/svid.pem",
      TRANSACTION_TOKEN_BINDING: "MTLS",
    });
    expect(cfg?.bindingMode).toBe("mtls");
    expect(cfg?.clientCertFile).toBe("/run/secrets/svid.pem");
  });
  test("fromEnv: dpop keeps the DPoP binding and drops the certificate stamp", () => {
    const cfg = transactionTokenConfigFromEnv({
      TRANSACTION_SIGNING_KEY: "pem",
      TLS_CLIENT_CERT_FILE: "/run/secrets/svid.pem",
      TRANSACTION_TOKEN_BINDING: "dpop",
    });
    expect(cfg?.bindingMode).toBe("dpop");
    expect(cfg?.clientCertFile).toBeUndefined();
    expect(cfg?.dpopJkt).toBeDefined();
  });
  test("fromEnv: an invalid mode throws even without transaction material", () => {
    expect(() =>
      transactionTokenConfigFromEnv({ TRANSACTION_TOKEN_BINDING: "tls" }),
    ).toThrow("TRANSACTION_TOKEN_BINDING");
  });
  test("none issues a plain bearer token even with a certificate configured", async () => {
    const file = clientCertFile(CLIENT_CERT_PEM);
    try {
      const issuer = new TransactionTokenIssuer(
        { ...config, clientCertFile: file, bindingMode: "none" },
        () => NOW,
      );
      expect(issuer.bindingThumbprintS256).toBeUndefined();
      const token = await issuer.issue(envelope);
      expect(decodeJwt(token).cnf).toBeUndefined();
    } finally {
      rmSync(file, { force: true });
    }
  });
  test("mtls without a certificate fails at construction", () => {
    expect(
      () =>
        new TransactionTokenIssuer(
          { ...config, bindingMode: "mtls" },
          () => NOW,
        ),
    ).toThrow("TLS_CLIENT_CERT_FILE");
  });
  test("dpop stamps cnf.jkt even when a certificate is configured", async () => {
    const file = clientCertFile(CLIENT_CERT_PEM);
    try {
      const issuer = new TransactionTokenIssuer(
        {
          ...config,
          clientCertFile: file,
          bindingMode: "dpop",
          dpopJkt: Promise.resolve("jkt-of-process-key"),
        },
        () => NOW,
      );
      // The certificate is not read for binding purposes in dpop mode.
      expect(issuer.bindingThumbprintS256).toBeUndefined();
      const token = await issuer.issue(envelope);
      expect(decodeJwt(token).cnf).toEqual({ jkt: "jkt-of-process-key" });
    } finally {
      rmSync(file, { force: true });
    }
  });
});
describe("invocation ledger", () => { test("atomically deduplicates and enforces state transitions", () => { const ledger = new InMemoryInvocationLedger(); expect(ledger.claim("i").acquired).toBe(true); expect(ledger.claim("i").acquired).toBe(false); ledger.transition("i", "running"); ledger.transition("i", "committed", { result: 42 }); expect(ledger.get("i")?.result).toBe(42); expect(() => ledger.transition("i", "running")).toThrow("Invalid"); }); });
describe("budget coordinator", () => {
  test("reserves idempotently, commits usage, and rejects overflow", () => { const budget = new TransactionBudgetCoordinator(); budget.reserve("exec", { maxToolCalls: 1 }, { invocationId: "i", requested: { toolCalls: 1 } }); budget.reserve("exec", { maxToolCalls: 1 }, { invocationId: "i", requested: { toolCalls: 1 } }); expect(budget.commit("exec", "i").toolCalls).toBe(1); expect(() => budget.reserve("exec", { maxToolCalls: 1 }, { invocationId: "j", requested: { toolCalls: 1 } })).toThrow(BudgetExceededError); });
  test("atomically rejects a concurrent reservation beyond maxToolCalls", async () => {
    const budget = new TransactionBudgetCoordinator();
    const attempts = await Promise.allSettled(["i", "j"].map(async (invocationId) => budget.reserve("exec", { maxToolCalls: 1 }, { invocationId, requested: { toolCalls: 1 } })));
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : undefined).toBeInstanceOf(BudgetExceededError);
  });
});
describe("capability negotiation", () => { test("falls back for legacy peers", async () => { const fallback = createCapabilityDocument({ issuer: "a", audience: "b" }); const result = await negotiateCapabilities({}, "legacy", fallback); expect(result.negotiated).toBe(false); expect(result.capabilities.protocol).toBe("v1"); }); });
