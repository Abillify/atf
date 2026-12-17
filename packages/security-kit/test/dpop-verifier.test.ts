// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { calculateJwkThumbprint, type JWK, SignJWT } from "jose";
import {
  currentDpopRequest,
  createMemoryDpopReplayCache,
  createRedisDpopReplayCache,
  DEFAULT_DPOP_ALGORITHMS,
  DpopVerificationError,
  dpopAtHash,
  normalizeDpopHtu,
  runWithDpopRequest,
  verifyDpopProof,
} from "../src/server/dpop-verifier.ts";

const PUBLIC_JWK_MEMBERS = ["kty", "crv", "x", "y", "n", "e"] as const;

interface TestKeyPair {
  readonly privateKeyPem: string;
  readonly jwk: Record<string, unknown>;
}

function newKeyPair(): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const exported = createPublicKey(publicKey).export({ format: "jwk" }) as Record<string, unknown>;
  const jwk = Object.fromEntries(
    Object.entries(exported).filter(([member]) =>
      (PUBLIC_JWK_MEMBERS as readonly string[]).includes(member),
    ),
  );
  return { privateKeyPem: privateKey, jwk };
}

const KEY_A = newKeyPair();
const KEY_B = newKeyPair();
const TOKEN = "header.payload.signature-transaction-token";

interface ProofOverrides {
  typ?: string;
  alg?: string;
  jwk?: Record<string, unknown> | null;
  signingKeyPem?: string;
  htm?: string;
  htu?: string;
  jti?: string | null;
  iat?: number;
  ath?: string | null;
}

async function makeProof(overrides: ProofOverrides = {}): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims: Record<string, unknown> = {
    jti: overrides.jti === null ? undefined : (overrides.jti ?? crypto.randomUUID()),
    htm: overrides.htm ?? "POST",
    htu: overrides.htu ?? "https://gate.example.com/mcp",
    iat: overrides.iat ?? nowSec,
  };
  if (overrides.ath !== null) claims["ath"] = overrides.ath ?? dpopAtHash(TOKEN);
  const header: Record<string, unknown> = {
    typ: overrides.typ ?? "dpop+jwt",
    alg: overrides.alg ?? "EdDSA",
  };
  if (overrides.jwk !== null) header["jwk"] = overrides.jwk ?? KEY_A.jwk;
  const { importPKCS8 } = await import("jose");
  const key = await importPKCS8(overrides.signingKeyPem ?? KEY_A.privateKeyPem, "EdDSA");
  // The header is built dynamically (typ/alg/jwk vary per rejection case), so
  // jose's JWTHeaderParameters typing is widened here on purpose.
  return new SignJWT(claims)
    .setProtectedHeader(header as Parameters<SignJWT["setProtectedHeader"]>[0])
    .sign(key);
}

const verifyOptions = {
  htm: "POST",
  htu: "https://gate.example.com/mcp",
  accessToken: TOKEN,
  replayCache: createMemoryDpopReplayCache(),
};

async function rejection(
  promise: Promise<unknown>,
): Promise<DpopVerificationError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(DpopVerificationError);
    return err as DpopVerificationError;
  }
  throw new Error("expected a DpopVerificationError, got a fulfilment");
}

describe("verifyDpopProof (RFC 9449 §4.3)", () => {
  it("accepts a valid proof and returns the jwk thumbprint", async () => {
    const proof = await makeProof();
    const verified = await verifyDpopProof(proof, verifyOptions);
    expect(verified.jkt).toBe(await calculateJwkThumbprint(KEY_A.jwk as JWK));
    expect(verified.jti).toBeString();
  });

  it("rejects a missing header (§4.3 no. 1)", async () => {
    const err = await rejection(verifyDpopProof(undefined, verifyOptions));
    expect(err.reason).toBe("missing_header");
    const empty = await rejection(verifyDpopProof("", verifyOptions));
    expect(empty.reason).toBe("missing_header");
  });

  it("rejects repeated DPoP headers (§4.3 no. 1)", async () => {
    const proof = await makeProof();
    const err = await rejection(verifyDpopProof([proof, proof], verifyOptions));
    expect(err.reason).toBe("multiple_headers");
  });

  it("rejects a value that is not a JWS", async () => {
    const err = await rejection(verifyDpopProof("not-a-jwt", verifyOptions));
    expect(err.reason).toBe("malformed");
  });

  it("rejects a missing jwk header member", async () => {
    const proof = await makeProof({ jwk: null });
    const err = await rejection(verifyDpopProof(proof, verifyOptions));
    expect(err.reason).toBe("malformed");
  });

  it("rejects any typ other than dpop+jwt (§11.5)", async () => {
    const proof = await makeProof({ typ: "jwt" });
    const err = await rejection(verifyDpopProof(proof, verifyOptions));
    expect(err.reason).toBe("typ");
  });

  it("rejects alg none and symmetric algorithms before touching keys (§4.3 no. 3)", async () => {
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    // Non-empty signature segment so the JWS decodes and the alg allow-list
    // is what rejects it — not the parser.
    const none = `${encode({ alg: "none", typ: "dpop+jwt" })}.${encode({})}.${encode("x")}`;
    const noneErr = await rejection(verifyDpopProof(none, verifyOptions));
    expect(noneErr.reason).toBe("alg");
    const hs256 = await new SignJWT({
      jti: crypto.randomUUID(),
      htm: "POST",
      htu: "https://gate.example.com/mcp",
      iat: Math.floor(Date.now() / 1000),
      ath: dpopAtHash(TOKEN),
    })
      .setProtectedHeader({
        typ: "dpop+jwt",
        alg: "HS256",
        // A symmetric key smuggled into the JOSE header — jose's public JWK
        // type rejects `k`, which is exactly the point of this case.
        jwk: {
          kty: "oct",
          k: "c2VjcmV0LW1hdGVyaWFsLWluLWEtZHBvcC1oZWFkZXI",
        } as unknown as Record<string, unknown>,
      })
      .sign(new TextEncoder().encode("symmetric-proof-secret"));
    const hsErr = await rejection(verifyDpopProof(hs256, verifyOptions));
    expect(hsErr.reason).toBe("alg");
    expect(DEFAULT_DPOP_ALGORITHMS).toEqual(["EdDSA", "ES256"]);
  });

  it("rejects a jwk carrying private key material (§4.3 no. 6)", async () => {
    const privateJwk = createPrivateKey(KEY_A.privateKeyPem).export({
      format: "jwk",
    }) as Record<string, unknown>;
    expect(privateJwk["d"]).toBeString();
    const proof = await makeProof({ jwk: privateJwk });
    const err = await rejection(verifyDpopProof(proof, verifyOptions));
    expect(err.reason).toBe("private_jwk");
  });

  it("rejects a proof whose signature is not by the embedded key (§4.3 no. 5)", async () => {
    const proof = await makeProof({ signingKeyPem: KEY_B.privateKeyPem });
    const err = await rejection(verifyDpopProof(proof, verifyOptions));
    expect(err.reason).toBe("signature");
  });

  it("rejects an htm mismatch (§4.3 no. 7)", async () => {
    const proof = await makeProof({ htm: "GET" });
    const err = await rejection(verifyDpopProof(proof, verifyOptions));
    expect(err.reason).toBe("htm");
  });

  it("matches htm case-insensitively against the request method", async () => {
    const proof = await makeProof({ htm: "post" });
    const verified = await verifyDpopProof(proof, {
      ...verifyOptions,
      htm: "POST",
      replayCache: createMemoryDpopReplayCache(),
    });
    expect(verified.jkt).toBe(await calculateJwkThumbprint(KEY_A.jwk as JWK));
  });

  it("rejects an htu mismatch but tolerates query/fragment (§4.3 no. 8)", async () => {
    const wrong = await makeProof({ htu: "https://other.example.com/mcp" });
    const wrongErr = await rejection(verifyDpopProof(wrong, verifyOptions));
    expect(wrongErr.reason).toBe("htu");
    const withQuery = await makeProof({
      htu: "https://gate.example.com/mcp?session=42#top",
    });
    const verified = await verifyDpopProof(withQuery, {
      ...verifyOptions,
      htu: "https://gate.example.com/mcp?other=1",
      replayCache: createMemoryDpopReplayCache(),
    });
    expect(verified.jkt).toBeDefined();
  });

  it("rejects a relative htu (§4.2 requires an absolute URI)", async () => {
    const proof = await makeProof({ htu: "/mcp" });
    const err = await rejection(verifyDpopProof(proof, verifyOptions));
    expect(err.reason).toBe("htu");
  });

  it("rejects iat outside the acceptance window (§4.3 no. 9, §11.1)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const stale = await makeProof({ iat: nowSec - 3600 });
    const staleErr = await rejection(verifyDpopProof(stale, verifyOptions));
    expect(staleErr.reason).toBe("iat");
    const future = await makeProof({ iat: nowSec + 3600 });
    const futureErr = await rejection(verifyDpopProof(future, verifyOptions));
    expect(futureErr.reason).toBe("iat");
    // A proof without iat at all: makeProof always sets it, so sign directly.
    const { importPKCS8 } = await import("jose");
    const key = await importPKCS8(KEY_A.privateKeyPem, "EdDSA");
    const noIat = await new SignJWT({
      jti: crypto.randomUUID(),
      htm: "POST",
      htu: "https://gate.example.com/mcp",
      ath: dpopAtHash(TOKEN),
    })
      .setProtectedHeader({ typ: "dpop+jwt", alg: "EdDSA", jwk: KEY_A.jwk })
      .sign(key);
    const noIatErr = await rejection(verifyDpopProof(noIat, verifyOptions));
    expect(noIatErr.reason).toBe("iat");
  });

  it("rejects a missing or wrong ath (§4.3 no. 11)", async () => {
    const missing = await makeProof({ ath: null });
    const missingErr = await rejection(verifyDpopProof(missing, verifyOptions));
    expect(missingErr.reason).toBe("ath");
    const wrong = await makeProof({ ath: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
    const wrongErr = await rejection(verifyDpopProof(wrong, verifyOptions));
    expect(wrongErr.reason).toBe("ath");
  });

  it("rejects a missing jti (§4.2)", async () => {
    const proof = await makeProof({ jti: null });
    const err = await rejection(verifyDpopProof(proof, verifyOptions));
    expect(err.reason).toBe("jti");
  });

  it("rejects a replayed jti inside the window (§11.1)", async () => {
    const replayCache = createMemoryDpopReplayCache();
    const proof = await makeProof({ jti: "jti-replayed" });
    const first = await verifyDpopProof(proof, { ...verifyOptions, replayCache });
    expect(first.jkt).toBeDefined();
    const err = await rejection(verifyDpopProof(proof, { ...verifyOptions, replayCache }));
    expect(err.reason).toBe("replay");
  });

  it("fails closed when no replay store is configured (§11.1)", async () => {
    const proof = await makeProof();
    const { replayCache: _unused, ...withoutCache } = verifyOptions;
    void _unused;
    const err = await rejection(verifyDpopProof(proof, withoutCache));
    expect(err.reason).toBe("replay_store_unavailable");
  });
});

describe("dpopAtHash / normalizeDpopHtu", () => {
  it("matches the node:crypto reference for ath", () => {
    expect(dpopAtHash(TOKEN)).toBe(
      createHash("sha256").update(TOKEN, "ascii").digest("base64url"),
    );
  });

  it("strips query and fragment, rejects relative URIs", () => {
    expect(normalizeDpopHtu("https://h/mcp?a=1#f")).toBe("https://h/mcp");
    expect(normalizeDpopHtu("/mcp")).toBeUndefined();
    expect(normalizeDpopHtu(42)).toBeUndefined();
  });
});

describe("memory replay cache", () => {
  it("accepts a fresh id, rejects a second use, re-accepts after expiry", async () => {
    const cache = createMemoryDpopReplayCache();
    const future = Date.now() + 60_000;
    expect(await cache.remember("a", future)).toBe(true);
    expect(await cache.remember("a", future)).toBe(false);
    // An id whose stored window already expired is fresh again.
    expect(await cache.remember("b", Date.now() - 1)).toBe(true);
    expect(await cache.remember("b", future)).toBe(true);
  });

  it("evicts oldest entries at the cap without rejecting fresh ids", async () => {
    const cache = createMemoryDpopReplayCache({ maxEntries: 4 });
    const future = Date.now() + 60_000;
    for (const id of ["a", "b", "c", "d"]) expect(await cache.remember(id, future)).toBe(true);
    expect(await cache.remember("e", future)).toBe(true);
    // "a" was evicted to make room — a replay of "a" is no longer detected,
    // which is the documented degradation of the in-process cap.
    expect(await cache.remember("a", future)).toBe(true);
  });
});

describe("redis replay cache", () => {
  it("maps SET NX results to fresh/replay", async () => {
    const calls: { key: string; px: number }[] = [];
    // Mirrors the real `redis` client: the options-object form maps its keys
    // onto the command arguments, so only the uppercase NX/PX are flags. A
    // lowercase `nx` is sent as an unknown argument and ignored — the SET then
    // overwrites and reports "OK" every time, which would silently disable
    // replay detection. Asserting on the uppercase shape is the regression
    // guard for that (prod incident 2026-12-17).
    const stored = new Map<string, string>();
    const client = {
      async set(
        key: string,
        value: string,
        options: { NX: true; PX: number },
      ): Promise<unknown> {
        calls.push({ key, px: options.PX });
        if (options.NX !== true) {
          stored.set(key, value);
          return "OK";
        }
        if (stored.has(key)) return null;
        stored.set(key, value);
        return "OK";
      },
    };
    const cache = createRedisDpopReplayCache(client, { keyPrefix: "p:" });
    expect(await cache.remember("jti-1", Date.now() + 60_000)).toBe(true);
    expect(await cache.remember("jti-1", Date.now() + 60_000)).toBe(false);
    expect(calls[0]?.key).toBe("p:jti-1");
    expect(calls[0]?.px).toBeGreaterThan(0);
  });

  it("fails closed when Redis errors", async () => {
    const cache = createRedisDpopReplayCache({
      async set() {
        throw new Error("connection lost");
      },
    });
    const err = await rejection(cache.remember("jti-1", Date.now() + 60_000));
    expect(err.reason).toBe("replay_store_unavailable");
  });
});

describe("DPoP request context (AsyncLocalStorage)", () => {
  it("exposes the bound request facts to awaited code", async () => {
    expect(currentDpopRequest()).toBeUndefined();
    const seen = await runWithDpopRequest(
      { header: "proof", method: "POST", url: "https://h/mcp" },
      async () => currentDpopRequest(),
    );
    expect(seen).toEqual({ header: "proof", method: "POST", url: "https://h/mcp" });
    expect(currentDpopRequest()).toBeUndefined();
  });
});
