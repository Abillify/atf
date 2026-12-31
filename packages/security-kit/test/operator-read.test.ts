// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { describe, expect, it } from "bun:test";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  importPKCS8,
  type JWK,
  type JWTVerifyGetKey,
  SignJWT,
} from "jose";
import {
  createMemoryDpopReplayCache,
  dpopAtHash,
  runWithDpopRequest,
} from "../src/server/dpop-verifier.ts";
import {
  OPERATOR_READ_PURPOSE,
  OperatorReadError,
  peekOperatorReadToken,
  verifyOperatorReadToken,
  type OperatorReadVerifyOptions,
} from "../src/server/operator-read.ts";

interface KeyPair {
  privateKeyPem: string;
  jwk: Record<string, unknown>;
}

function ed25519(): KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const exported = createPublicKey(publicKey).export({ format: "jwk" }) as Record<string, unknown>;
  return { privateKeyPem: privateKey, jwk: { kty: exported["kty"], crv: exported["crv"], x: exported["x"] } };
}

const ISSUER_KEY = ed25519();
const DPOP_KEY = ed25519();
const jwks: JWTVerifyGetKey = createLocalJWKSet({
  keys: [{ ...ISSUER_KEY.jwk, alg: "EdDSA", kid: "issuer" } as JWK],
});

const options: OperatorReadVerifyOptions = {
  jwks,
  issuer: "aiperator",
  audience: "vectorsearch",
  clockToleranceSeconds: 30,
  maxTtlSeconds: 300,
};

async function token(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const key = await importPKCS8(ISSUER_KEY.privateKeyPem, "EdDSA");
  return new SignJWT({
    version: "v1",
    executionId: "operator-read:1",
    invocationId: "1",
    userId: "operator@example.com",
    tenantId: "tenant-a",
    scopes: ["read"],
    groups: [],
    purpose: OPERATOR_READ_PURPOSE,
    budget: {},
    delegationChain: [],
    trace: {},
    iss: "aiperator",
    aud: "vectorsearch",
    iat: now,
    exp: now + 60,
    jti: crypto.randomUUID(),
    ...claims,
  })
    .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: "issuer", ...header } as Parameters<SignJWT["setProtectedHeader"]>[0])
    .sign(key);
}

async function rejection(promise: Promise<unknown>): Promise<OperatorReadError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(OperatorReadError);
    return err as OperatorReadError;
  }
  throw new Error("expected an OperatorReadError");
}

async function dpopProof(accessToken: string, htu: string): Promise<string> {
  const key = await importPKCS8(DPOP_KEY.privateKeyPem, "EdDSA");
  return new SignJWT({
    jti: crypto.randomUUID(),
    htm: "GET",
    htu,
    iat: Math.floor(Date.now() / 1000),
    ath: dpopAtHash(accessToken),
  })
    .setProtectedHeader({ typ: "dpop+jwt", alg: "EdDSA", jwk: DPOP_KEY.jwk } as Parameters<SignJWT["setProtectedHeader"]>[0])
    .sign(key);
}

describe("peekOperatorReadToken", () => {
  it("recognises an operator-read transaction token without verifying it", async () => {
    expect(peekOperatorReadToken(await token())).toBe(true);
    expect(peekOperatorReadToken(await token({}, { typ: "application/txn+jwt" }))).toBe(true);
  });
  it("ignores other tokens", async () => {
    expect(peekOperatorReadToken(await token({ purpose: "chat" }))).toBe(false);
    expect(peekOperatorReadToken(await token({}, { typ: "JWT" }))).toBe(false);
    expect(peekOperatorReadToken("static-api-token")).toBe(false);
    expect(peekOperatorReadToken(undefined)).toBe(false);
  });
});

describe("verifyOperatorReadToken", () => {
  it("accepts a valid EdDSA token and returns tenant and user", async () => {
    const verified = await verifyOperatorReadToken(await token(), options);
    expect(verified.tenantId).toBe("tenant-a");
    expect(verified.userId).toBe("operator@example.com");
    expect(verified.payload["purpose"]).toBe(OPERATOR_READ_PURPOSE);
  });
  it("refuses a different purpose", async () => {
    const err = await rejection(verifyOperatorReadToken(await token({ purpose: "chat" }), options));
    expect([err.status, err.code]).toEqual([401, "TOKEN_INVALID"]);
  });
  it("refuses a wrong audience and a wrong issuer", async () => {
    const aud = await rejection(verifyOperatorReadToken(await token({ aud: "extract" }), options));
    expect([aud.status, aud.code]).toEqual([401, "TOKEN_INVALID"]);
    const iss = await rejection(verifyOperatorReadToken(await token({ iss: "other" }), options));
    expect(iss.code).toBe("TOKEN_INVALID");
  });
  it("refuses a token without tenant with 403", async () => {
    const err = await rejection(verifyOperatorReadToken(await token({ tenantId: undefined }), options));
    expect([err.status, err.code]).toEqual([403, "TENANT_REQUIRED"]);
    const blank = await rejection(verifyOperatorReadToken(await token({ tenantId: "  " }), options));
    expect(blank.code).toBe("TENANT_REQUIRED");
  });
  it("refuses a lifetime above maxTtlSeconds", async () => {
    const now = Math.floor(Date.now() / 1000);
    const err = await rejection(verifyOperatorReadToken(await token({ iat: now, exp: now + 301 }), options));
    expect(err.code).toBe("TOKEN_INVALID");
  });
  it("refuses a wrong protocol version", async () => {
    const err = await rejection(verifyOperatorReadToken(await token({ version: "v2" }), options));
    expect(err.code).toBe("TOKEN_INVALID");
  });
  it("refuses an HS256 header before touching any key", async () => {
    const hs = await new SignJWT({ purpose: OPERATOR_READ_PURPOSE, tenantId: "tenant-a", version: "v1" })
      .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
      .sign(new TextEncoder().encode("a-shared-secret-of-sufficient-length"));
    const err = await rejection(verifyOperatorReadToken(hs, options));
    expect(err.code).toBe("TOKEN_INVALID");
  });
  it("refuses a wrong typ", async () => {
    const err = await rejection(verifyOperatorReadToken(await token({}, { typ: "JWT" }), options));
    expect(err.code).toBe("TOKEN_INVALID");
  });
  it("reports an unreachable key source as 503", async () => {
    const failing: JWTVerifyGetKey = async () => {
      throw new TypeError("fetch failed");
    };
    const err = await rejection(verifyOperatorReadToken(await token(), { ...options, jwks: failing }));
    expect([err.status, err.code]).toEqual([503, "KEYS_UNAVAILABLE"]);
  });
  it("refuses an unbound token when binding is required", async () => {
    const err = await rejection(verifyOperatorReadToken(await token(), { ...options, requireBinding: true }));
    expect([err.status, err.code]).toEqual([401, "BINDING_MISMATCH"]);
  });
  it("refuses a certificate-bound token without the matching peer certificate", async () => {
    const err = await rejection(
      verifyOperatorReadToken(await token({ cnf: { "x5t#S256": "a".repeat(43) } }), options),
    );
    expect(err.code).toBe("BINDING_MISMATCH");
  });
  describe("DPoP-bound token", () => {
    const htu = "https://search.example.com/collections";
    it("is accepted with a valid proof on the request", async () => {
      const jkt = await calculateJwkThumbprint(DPOP_KEY.jwk as JWK);
      const bound = await token({ cnf: { jkt } });
      const proof = await dpopProof(bound, htu);
      const verified = await runWithDpopRequest({ header: proof, method: "GET", url: htu }, () =>
        verifyOperatorReadToken(bound, { ...options, requireBinding: true, dpopReplayCache: createMemoryDpopReplayCache() }),
      );
      expect(verified.tenantId).toBe("tenant-a");
    });
    it("is refused without a proof", async () => {
      const jkt = await calculateJwkThumbprint(DPOP_KEY.jwk as JWK);
      const bound = await token({ cnf: { jkt } });
      const err = await rejection(
        runWithDpopRequest({ method: "GET", url: htu }, () =>
          verifyOperatorReadToken(bound, { ...options, dpopReplayCache: createMemoryDpopReplayCache() }),
        ),
      );
      expect(err.code).toBe("BINDING_MISMATCH");
    });
    it("is refused when the proof key does not match cnf.jkt", async () => {
      const bound = await token({ cnf: { jkt: await calculateJwkThumbprint(ISSUER_KEY.jwk as JWK) } });
      const proof = await dpopProof(bound, htu);
      const err = await rejection(
        runWithDpopRequest({ header: proof, method: "GET", url: htu }, () =>
          verifyOperatorReadToken(bound, { ...options, dpopReplayCache: createMemoryDpopReplayCache() }),
        ),
      );
      expect(err.code).toBe("BINDING_MISMATCH");
    });
  });
});
