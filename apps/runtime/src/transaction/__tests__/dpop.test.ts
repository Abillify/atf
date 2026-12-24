// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { generateKeyPairSync } from "node:crypto";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { calculateJwkThumbprint, decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import {
  DpopHolder,
  dpopAtHash,
  dpopBindingActive,
  getProcessDpopHolder,
  resetProcessDpopHolder,
  transactionTokenBindingMode,
  withDpopProof,
} from "../dpop.js";
import { TransactionTokenIssuer, type UnsignedTransactionEnvelope } from "../token.js";
import { TRANSACTION_PROTOCOL_VERSION } from "../types.js";

const TOKEN = "header.payload.signature";

describe("DpopHolder (RFC 9449)", () => {
  test("proof carries typ=dpop+jwt, EdDSA and a public-only jwk", async () => {
    const holder = new DpopHolder();
    const proof = await holder.proof({ htm: "post", htu: "https://gate.example/mcp", accessToken: TOKEN });
    const header = decodeProtectedHeader(proof);
    expect(header.typ).toBe("dpop+jwt");
    expect(header.alg).toBe("EdDSA");
    const jwk = header.jwk as Record<string, unknown>;
    expect(jwk.kty).toBe("OKP");
    expect(jwk.crv).toBe("Ed25519");
    expect(typeof jwk.x).toBe("string");
    // RFC 9449 §11.7: the embedded key must never contain private material.
    expect(jwk.d).toBeUndefined();
    expect(jwk.k).toBeUndefined();
  });

  test("proof claims match RFC 9449 §4.2 (htm, htu, iat, jti, ath)", async () => {
    const nowMs = 1_770_000_000_000;
    const holder = new DpopHolder(() => nowMs);
    const proof = await holder.proof({ htm: "post", htu: "https://gate.example/mcp", accessToken: TOKEN });
    const claims = decodeJwt(proof);
    expect(claims.htm).toBe("POST");
    expect(claims.htu).toBe("https://gate.example/mcp");
    expect(claims.iat).toBe(Math.floor(nowMs / 1000));
    expect(typeof claims.jti).toBe("string");
    expect((claims.jti as string).length).toBeGreaterThan(20);
    expect(claims.ath).toBe(dpopAtHash(TOKEN));
  });

  test("ath is base64url(SHA-256(token)) per RFC 9449 §4.2", () => {
    const expected = createHash("sha256").update(TOKEN, "ascii").digest("base64url");
    expect(dpopAtHash(TOKEN)).toBe(expected);
  });

  test("every proof is single-use: fresh jti per call (RFC 9449 §7.3)", async () => {
    const holder = new DpopHolder();
    const input = { htm: "POST", htu: "https://gate.example/mcp", accessToken: TOKEN };
    const first = decodeJwt(await holder.proof(input));
    const second = decodeJwt(await holder.proof(input));
    expect(first.jti).not.toBe(second.jti);
  });

  test("jkt is the RFC 7638 thumbprint of the proof key", async () => {
    const holder = new DpopHolder();
    const proof = await holder.proof({ htm: "POST", htu: "https://gate.example/mcp", accessToken: TOKEN });
    const header = decodeProtectedHeader(proof);
    const thumbprint = await calculateJwkThumbprint(header.jwk as Parameters<typeof calculateJwkThumbprint>[0]);
    expect(await holder.jkt).toBe(thumbprint);
  });

  test("the proof signature verifies against its embedded jwk", async () => {
    const holder = new DpopHolder();
    const proof = await holder.proof({ htm: "POST", htu: "https://gate.example/mcp", accessToken: TOKEN });
    const header = decodeProtectedHeader(proof);
    const key = await importJWK(header.jwk as Parameters<typeof importJWK>[0], "EdDSA");
    const { payload } = await jwtVerify(proof, key, { algorithms: ["EdDSA"] });
    expect(payload.ath).toBe(dpopAtHash(TOKEN));
  });

  test("the key pair is stable for the holder's lifetime (one process, one key)", async () => {
    const holder = new DpopHolder();
    const first = decodeProtectedHeader(await holder.proof({ htm: "POST", htu: "https://x.test/", accessToken: TOKEN }));
    const second = decodeProtectedHeader(await holder.proof({ htm: "POST", htu: "https://x.test/", accessToken: TOKEN }));
    expect(first.jwk).toEqual(second.jwk);
  });
});

describe("dpopBindingActive / process holder", () => {
  test("inactive without transaction signing, active with a key", () => {
    expect(dpopBindingActive({})).toBe(false);
    expect(dpopBindingActive({ AGENT_TRANSACTION_SECRET: "x".repeat(32) })).toBe(false);
    expect(dpopBindingActive({ TRANSACTION_SIGNING_KEY: "pem" })).toBe(true);
  });

  test("mTLS takes precedence over DPoP (ADR 0070 (c))", () => {
    expect(
      dpopBindingActive({ TRANSACTION_SIGNING_KEY: "pem", TLS_CLIENT_CERT_FILE: "/tmp/client.pem" }),
    ).toBe(false);
  });

  test("TRANSACTION_TOKEN_BINDING decides the mode explicitly", () => {
    const signing = { TRANSACTION_SIGNING_KEY: "pem" };
    expect(transactionTokenBindingMode({})).toBeUndefined();
    expect(transactionTokenBindingMode({ TRANSACTION_TOKEN_BINDING: "" })).toBeUndefined();
    expect(transactionTokenBindingMode({ TRANSACTION_TOKEN_BINDING: " DPOP " })).toBe("dpop");
    expect(() => transactionTokenBindingMode({ TRANSACTION_TOKEN_BINDING: "tls" })).toThrow(
      "TRANSACTION_TOKEN_BINDING",
    );
    // `none` and `mtls` never activate DPoP, with or without a certificate.
    expect(dpopBindingActive({ ...signing, TRANSACTION_TOKEN_BINDING: "none" })).toBe(false);
    expect(
      dpopBindingActive({ ...signing, TLS_CLIENT_CERT_FILE: "/tmp/c.pem", TRANSACTION_TOKEN_BINDING: "none" }),
    ).toBe(false);
    expect(
      dpopBindingActive({ ...signing, TLS_CLIENT_CERT_FILE: "/tmp/c.pem", TRANSACTION_TOKEN_BINDING: "mtls" }),
    ).toBe(false);
    // `dpop` wins over the implicit mTLS precedence — the certificate still
    // secures the connection, the token binds to the DPoP key.
    expect(
      dpopBindingActive({ ...signing, TLS_CLIENT_CERT_FILE: "/tmp/c.pem", TRANSACTION_TOKEN_BINDING: "dpop" }),
    ).toBe(true);
    // Without signing material the mode alone never activates DPoP.
    expect(dpopBindingActive({ TRANSACTION_TOKEN_BINDING: "dpop" })).toBe(false);
  });

  test("the process holder is a singleton and resets cleanly", async () => {
    resetProcessDpopHolder();
    const env = { TRANSACTION_SIGNING_KEY: "pem" };
    const first = getProcessDpopHolder(env);
    expect(first).toBeDefined();
    expect(getProcessDpopHolder(env)).toBe(first);
    resetProcessDpopHolder();
    const second = getProcessDpopHolder(env);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    // A restart rebinds: a new holder means a new key pair.
    const secondJkt = await (second as DpopHolder).jkt;
    const firstJkt = await (first as DpopHolder).jkt;
    expect(secondJkt).not.toBe(firstJkt);
    resetProcessDpopHolder();
    expect(getProcessDpopHolder({})).toBeUndefined();
  });
});

describe("withDpopProof (outbound fetch interceptor)", () => {
  interface Captured {
    url: string;
    init?: RequestInit;
  }
  const capture = (): { fetch: typeof fetch; calls: Captured[] } => {
    const calls: Captured[] = [];
    const captured = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: typeof input === "string" ? input : input.toString(), ...(init ? { init } : {}) });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    return { fetch: captured, calls };
  };
  const metaBody = (token: string): string =>
    JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "t", _meta: { "transaction/token": token } },
    });

  test("a transaction-bearing POST gains a fresh DPoP header bound to the token", async () => {
    const holder = new DpopHolder();
    const { fetch: base, calls } = capture();
    const wrapped = withDpopProof(base, () => holder);
    await wrapped("https://gate.example/mcp?session=42", {
      method: "POST",
      body: metaBody(TOKEN),
      headers: { "Content-Type": "application/json" },
    });
    expect(calls).toHaveLength(1);
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    const proof = headers.DPoP;
    expect(typeof proof).toBe("string");
    const claims = decodeJwt(proof);
    expect(claims.htm).toBe("POST");
    // htu drops the query so a verifier can reproduce it (RFC 9449 §4.2.2).
    expect(claims.htu).toBe("https://gate.example/mcp");
    expect(claims.ath).toBe(dpopAtHash(TOKEN));
    const header = decodeProtectedHeader(proof);
    expect(await holder.jkt).toBe(
      await calculateJwkThumbprint(header.jwk as Parameters<typeof calculateJwkThumbprint>[0]),
    );
  });

  test("retries never resend a proof: each request signs its own (RFC 9449 §7.3)", async () => {
    const holder = new DpopHolder();
    const { fetch: base, calls } = capture();
    const wrapped = withDpopProof(base, () => holder);
    const init = { method: "POST", body: metaBody(TOKEN) };
    await wrapped("https://gate.example/mcp", init);
    await wrapped("https://gate.example/mcp", init);
    const proofOf = (c: Captured): string | undefined => {
      const headers = c.init?.headers as Record<string, string> | undefined;
      return headers?.DPoP;
    };
    const proofs = calls.map(proofOf);
    expect(proofs[0]).toBeDefined();
    expect(proofs[0]).not.toBe(proofs[1]);
  });

  test("GETs, token-free POSTs and inactive processes pass through untouched", async () => {
    const holder = new DpopHolder();
    const { fetch: base, calls } = capture();
    const wrapped = withDpopProof(base, () => holder);
    await wrapped("https://gate.example/sse", { method: "GET" });
    await wrapped("https://gate.example/mcp", { method: "POST", body: JSON.stringify({ method: "tools/list" }) });
    await wrapped("https://gate.example/mcp", { method: "POST", body: "not-json" });
    const inactive = withDpopProof(base, () => undefined);
    await inactive("https://gate.example/mcp", { method: "POST", body: metaBody(TOKEN) });
    expect(calls).toHaveLength(4);
    for (const call of calls) {
      const headers = (call.init?.headers ?? {}) as Record<string, string>;
      expect(headers.DPoP).toBeUndefined();
    }
  });

  test("the compatibility alias key also triggers a proof", async () => {
    const holder = new DpopHolder();
    const { fetch: base, calls } = capture();
    const wrapped = withDpopProof(base, () => holder);
    await wrapped("https://gate.example/mcp", {
      method: "POST",
      body: JSON.stringify({ params: { _meta: { "aiperator/transactionToken": TOKEN } } }),
    });
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(decodeJwt(headers.DPoP).ath).toBe(dpopAtHash(TOKEN));
  });

  test("existing Headers instances survive the proof injection", async () => {
    const holder = new DpopHolder();
    const { fetch: base, calls } = capture();
    const wrapped = withDpopProof(base, () => holder);
    await wrapped(new Request("https://gate.example/mcp", { method: "POST" }), {
      method: "POST",
      body: metaBody(TOKEN),
      headers: new Headers({ Accept: "application/json" }),
    });
    const headers = calls[0].init?.headers as Record<string, string>;
    // Headers normalises names to lowercase; the interceptor keeps them.
    expect(headers.Accept ?? headers.accept).toBe("application/json");
    expect(headers.DPoP).toBeDefined();
  });
});

describe("issuer stamps cnf.jkt (ADR 0070 (c))", () => {
  const envelope = (): UnsignedTransactionEnvelope => ({
    executionId: "exec-1",
    invocationId: randomUUID(),
    agentId: "agent-runtime",
    scopes: ["tool:x"],
    groups: [],
    purpose: "x",
    budget: { maxToolCalls: 1 },
    delegationChain: [],
    trace: { deadlineAt: Date.now() + 60_000 },
  });

  const issuer = () =>
    new TransactionTokenIssuer({
      issuer: "aiperator",
      audience: "agent-transaction-fabric",
      signingKeyPem: generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    });

  test("a configured DPoP thumbprint lands in cnf.jkt", async () => {
    const holder = new DpopHolder();
    const token = await new TransactionTokenIssuer({
      issuer: "aiperator",
      audience: "agent-transaction-fabric",
      signingKeyPem: generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      dpopJkt: holder.jkt,
    }).issue(envelope());
    const payload = decodeJwt(token);
    expect((payload.cnf as Record<string, string>).jkt).toBe(await holder.jkt);
    expect(payload.version).toBe(TRANSACTION_PROTOCOL_VERSION);
  });

  test("without a holder the token stays unbound", async () => {
    const payload = decodeJwt(await issuer().issue(envelope()));
    expect(payload.cnf).toBeUndefined();
  });

  test("mTLS binding wins over DPoP", async () => {
    // Self-signed test certificate (CN=atf-t07-test), public material only —
    // the binding needs nothing but the certificate (same fixture as the mTLS tests).
    const pem = `-----BEGIN CERTIFICATE-----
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
-----END CERTIFICATE-----\n`;
    const dir = mkdtempSync(join(tmpdir(), "atf-t08-dpop-"));
    const file = join(dir, "client.pem");
    writeFileSync(file, pem, "utf8");
    const holder = new DpopHolder();
    const certIssuer = new TransactionTokenIssuer(
      {
        issuer: "aiperator",
        audience: "agent-transaction-fabric",
        signingKeyPem: generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        clientCertFile: file,
        dpopJkt: holder.jkt,
      },
      () => 1_770_000_000_000,
    );
    const payload = decodeJwt(await certIssuer.issue(envelope()));
    const cnf = payload.cnf as Record<string, string>;
    expect(cnf["x5t#S256"]).toBeDefined();
    expect(cnf.jkt).toBeUndefined();
  });

  test("an explicit cnf on the envelope wins over both", async () => {
    const holder = new DpopHolder();
    const token = await new TransactionTokenIssuer({
      issuer: "aiperator",
      audience: "agent-transaction-fabric",
      signingKeyPem: generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      dpopJkt: holder.jkt,
    }).issue({ ...envelope(), cnf: { jkt: "explicit-thumbprint" } });
    expect((decodeJwt(token).cnf as Record<string, string>).jkt).toBe("explicit-thumbprint");
  });
});
