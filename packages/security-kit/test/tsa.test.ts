// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * RFC 3161 TSA client and verifier tests (ADR 0068, WS13-T02/T03/T05).
 *
 * The cryptographic cases run against fixtures produced by
 * `scripts/gen-tsa-fixtures.ts` with a throwaway OpenSSL test TSA: a granted
 * token, a token whose signer certificate expired, and a token with a
 * manipulated genTime. The transport cases use an injected fetch so no
 * network is touched.
 */

import { expect, describe, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  buildTimestampRequest,
  DEFAULT_TSA_MAX_RESPONSE_BYTES,
  generateTsaNonce,
  isGrantedStatus,
  parseTimestampResponse,
  requestTimestamp,
  TsaError,
  TSA_CONTENT_TYPE_QUERY,
  TSA_CONTENT_TYPE_REPLY,
  type TsaFetch,
} from "../src/tsa/client.ts";
import {
  decodePkiFailureInfo,
  OID_SHA256,
  PKI_STATUS,
  PKIStatusInfo,
  TimeStampReq,
  TimeStampResp,
} from "../src/tsa/schema.ts";
import { AsnParser, AsnSerializer } from "@peculiar/asn1-schema";
import { parseTimestampToken } from "../src/tsa/token.ts";
import { pemToDer, verifyTsaToken } from "../src/tsa/verify.ts";

const FIXTURES = path.join(import.meta.dir, "fixtures", "tsa");
const manifest = JSON.parse(readFileSync(path.join(FIXTURES, "fixtures.json"), "utf8")) as {
  payload: string;
  nonce: string;
  genTime: string;
  policyOid: string;
  serial: string;
  expiredGenTime: string;
};

const payloadBytes = new Uint8Array(Buffer.from(manifest.payload, "base64"));
const anchorPem = readFileSync(path.join(FIXTURES, "ca.pem"), "utf8");
const anchorDer = pemToDer(anchorPem);
function grantedTokenBytes(responseDer: Uint8Array): Uint8Array {
  const raw = parseTimestampResponse(responseDer).timeStampTokenRaw;
  if (!raw) throw new Error("fixture response carries no timestamp token");
  return new Uint8Array(raw);
}

const respDer = new Uint8Array(readFileSync(path.join(FIXTURES, "resp.der")));
const tokenDer = grantedTokenBytes(respDer);
const manipulatedDer = new Uint8Array(readFileSync(path.join(FIXTURES, "resp-manipulated.der")));
const manipulatedTokenDer = grantedTokenBytes(manipulatedDer);
const expiredRespDer = new Uint8Array(readFileSync(path.join(FIXTURES, "expired-resp.der")));
const expiredAnchorPem = readFileSync(path.join(FIXTURES, "expired-ca.pem"), "utf8");

async function sha256(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice()));
}

function tokenOf(responseDer: Uint8Array) {
  return parseTimestampToken(grantedTokenBytes(responseDer));
}

function fetchReplyingTo(body: ArrayBuffer, headers: Record<string, string> = {}): TsaFetch {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    arrayBuffer: async () => body,
  });
}

describe("buildTimestampRequest", () => {
  it("builds a v1 request with SHA-256 imprint, certReq and a nonce", async () => {
    const hash = await sha256(payloadBytes);
    const { der, nonce } = buildTimestampRequest(hash);
    const req = AsnParser.parse(der, TimeStampReq);
    expect(req.version).toBe(1);
    expect(req.certReq).toBe(true);
    expect(req.messageImprint.hashAlgorithm.algorithm).toBe(OID_SHA256);
    expect(new Uint8Array(req.messageImprint.hashedMessage)).toEqual(hash);
    expect(nonce.byteLength).toBeGreaterThan(0);
    // Round-trips through the serializer byte-for-byte.
    expect(new Uint8Array(AsnSerializer.serialize(req) as ArrayBuffer)).toEqual(new Uint8Array(der));
  });

  it("carries the requested policy OID when given", () => {
    const hash = new Uint8Array(32).fill(7);
    const { der } = buildTimestampRequest(hash, { policyOid: "1.2.3.4.5" });
    expect(AsnParser.parse(der, TimeStampReq).reqPolicy).toBe("1.2.3.4.5");
  });

  it("rejects an imprint that is not 32 bytes", () => {
    expect(() => buildTimestampRequest(new Uint8Array(31))).toThrow(TsaError);
  });
});

describe("generateTsaNonce", () => {
  it("is non-zero with the high bit clear", () => {
    for (let i = 0; i < 50; i += 1) {
      const bytes = new Uint8Array(generateTsaNonce());
      expect((bytes[0] ?? 0) & 0x80).toBe(0);
      expect(bytes.some((b) => b !== 0)).toBe(true);
    }
  });
});

describe("requestTimestamp transport", () => {
  const reqDer = new Uint8Array(64);

  it("posts the query content-type and returns a granted response", async () => {
    let seenContentType = "";
    const fetchFn: TsaFetch = async (_url, init) => {
      seenContentType = init.headers["content-type"] ?? "";
      return {
        ok: true,
        status: 200,
        headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? TSA_CONTENT_TYPE_REPLY : null) },
        arrayBuffer: async () => respDer.slice().buffer,
      };
    };
    const resp = await requestTimestamp("https://tsa.invalid/tsa", reqDer, { fetchFn });
    expect(seenContentType).toBe(TSA_CONTENT_TYPE_QUERY);
    expect(isGrantedStatus(resp.status.status)).toBe(true);
  });

  it("throws http_status on a non-2xx reply", async () => {
    const fetchFn: TsaFetch = async () => ({
      ok: false,
      status: 503,
      headers: { get: () => null },
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    await expect(requestTimestamp("https://tsa.invalid/tsa", reqDer, { fetchFn })).rejects.toMatchObject({
      reason: "http_status",
    });
  });

  it("throws content_type on the wrong media type", async () => {
    const fetchFn = fetchReplyingTo(respDer.slice().buffer, { "content-type": "text/html" });
    await expect(requestTimestamp("https://tsa.invalid/tsa", reqDer, { fetchFn })).rejects.toMatchObject({
      reason: "content_type",
    });
  });

  it("throws too_large above the size cap", async () => {
    const big = new ArrayBuffer(DEFAULT_TSA_MAX_RESPONSE_BYTES + 1);
    const fetchFn = fetchReplyingTo(big, { "content-type": TSA_CONTENT_TYPE_REPLY });
    await expect(
      requestTimestamp("https://tsa.invalid/tsa", reqDer, { fetchFn, maxResponseBytes: DEFAULT_TSA_MAX_RESPONSE_BYTES }),
    ).rejects.toMatchObject({ reason: "too_large" });
  });

  it("throws malformed on a body that is not a TimeStampResp", async () => {
    const fetchFn = fetchReplyingTo(new Uint8Array([1, 2, 3, 4]).slice().buffer, {
      "content-type": TSA_CONTENT_TYPE_REPLY,
    });
    await expect(requestTimestamp("https://tsa.invalid/tsa", reqDer, { fetchFn })).rejects.toMatchObject({
      reason: "malformed",
    });
  });

  it("throws network when fetch rejects", async () => {
    const fetchFn: TsaFetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    await expect(requestTimestamp("https://tsa.invalid/tsa", reqDer, { fetchFn })).rejects.toMatchObject({
      reason: "network",
    });
  });

  it("throws rejected with decoded failInfo when the TSA refuses", async () => {
    // status 2 (rejection) with failInfo bit timeNotAvailable (14).
    const rejection = new Uint8Array(
      AsnSerializer.serialize(
        new TimeStampResp({
          status: new PKIStatusInfo({ status: PKI_STATUS.rejection, failInfo: new Uint8Array([0x00, 0x02]).buffer }),
        }),
      ),
    );
    const fetchFn = fetchReplyingTo(rejection.slice().buffer, { "content-type": TSA_CONTENT_TYPE_REPLY });
    const err = await requestTimestamp("https://tsa.invalid/tsa", reqDer, { fetchFn }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TsaError);
    expect((err as TsaError).reason).toBe("rejected");
    expect((err as Error).message).toContain("timeNotAvailable");
  });
});

describe("decodePkiFailureInfo", () => {
  it("names the set bits", () => {
    expect(decodePkiFailureInfo(new Uint8Array([0x80]).buffer)).toEqual(["badAlg"]);
    expect(decodePkiFailureInfo(new Uint8Array([0x00, 0x02]).buffer)).toEqual(["timeNotAvailable"]);
    expect(decodePkiFailureInfo(new Uint8Array([0x80, 0x02]).buffer)).toEqual(["badAlg", "timeNotAvailable"]);
    expect(decodePkiFailureInfo(undefined)).toEqual([]);
  });
});

describe("parseTimestampToken (real OpenSSL token)", () => {
  it("exposes the TSTInfo fields the verifier relies on", async () => {
    const token = tokenOf(respDer);
    expect(token.tstInfo.version).toBe(1);
    expect(token.tstInfo.policy).toBe(manifest.policyOid);
    expect(token.tstInfo.genTime.toISOString()).toBe(manifest.genTime);
    const expected = await sha256(payloadBytes);
    expect(new Uint8Array(token.tstInfo.messageImprint.hashedMessage)).toEqual(expected);
    expect(token.signerInfos.length).toBe(1);
  });
});

describe("verifyTsaToken", () => {
  const genTime = new Date(manifest.genTime);

  it("accepts the fixture token against its CA", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: await sha256(payloadBytes),
      expectedNonce: nonceBytes(manifest.nonce),
      trustAnchors: [anchorPem],
      policyOid: manifest.policyOid,
      now: new Date(genTime.getTime() + 60_000),
    });
    expect(result).toEqual({ valid: true });
  });

  it("accepts a DER trust anchor as well as PEM", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: await sha256(payloadBytes),
      trustAnchors: [anchorDer],
      now: new Date(genTime.getTime() + 60_000),
    });
    expect(result.valid).toBe(true);
  });

  it("rejects a mismatched message imprint", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: new Uint8Array(32).fill(1),
      trustAnchors: [anchorPem],
      now: genTime,
    });
    expect(result.reason).toBe("imprint_mismatch");
  });

  it("rejects a nonce mismatch", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: await sha256(payloadBytes),
      expectedNonce: new Uint8Array([0x01, 0x02, 0x03]),
      trustAnchors: [anchorPem],
      now: genTime,
    });
    expect(result.reason).toBe("nonce_mismatch");
  });

  it("rejects a policy mismatch", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: await sha256(payloadBytes),
      trustAnchors: [anchorPem],
      policyOid: "1.2.3.4.99999.2",
      now: genTime,
    });
    expect(result.reason).toBe("policy_mismatch");
  });

  it("rejects when no trust anchor is configured", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: await sha256(payloadBytes),
      trustAnchors: [],
      now: genTime,
    });
    expect(result.reason).toBe("chain_not_trusted");
  });

  it("rejects a token signed by an untrusted CA", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: await sha256(payloadBytes),
      trustAnchors: [expiredAnchorPem],
      now: genTime,
    });
    expect(result.reason).toBe("chain_not_trusted");
  });

  it("rejects a genTime too far in the future", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: await sha256(payloadBytes),
      trustAnchors: [anchorPem],
      now: new Date(genTime.getTime() - 3_600_000),
    });
    expect(result.reason).toBe("gentime_implausible");
  });

  it("rejects a token older than maxAgeMs", async () => {
    const result = await verifyTsaToken(tokenDer, {
      expectedHash: await sha256(payloadBytes),
      trustAnchors: [anchorPem],
      now: new Date(genTime.getTime() + 3_600_000),
      maxAgeMs: 60_000,
    });
    expect(result.reason).toBe("gentime_implausible");
  });

  it("rejects the manipulated token (genTime digit flipped)", async () => {
    const result = await verifyTsaToken(manipulatedTokenDer, {
      expectedHash: await sha256(payloadBytes),
      trustAnchors: [anchorPem],
      now: new Date(genTime.getTime() + 60_000),
    });
    // The TSTInfo no longer hashes to the signed messageDigest attribute.
    expect(result.reason).toBe("message_digest_mismatch");
  });

  it("rejects the expired-signer token", async () => {
    const expiredToken = tokenOf(expiredRespDer);
    const result = await verifyTsaToken(expiredToken, {
      expectedHash: new Uint8Array(
        await sha256(new Uint8Array(readFileSync(path.join(FIXTURES, "expired-payload.bin")))),
      ),
      trustAnchors: [expiredAnchorPem],
      // Reference time well after the 2020 validity window.
      now: new Date(genTime.getTime() + 60_000),
    });
    expect(result.reason).toBe("cert_not_valid");
  });

  it("fails closed on garbage input", async () => {
    const result = await verifyTsaToken(new Uint8Array([9, 9, 9, 9, 9, 9]), {
      expectedHash: new Uint8Array(32),
      trustAnchors: [anchorPem],
    });
    expect(result.valid).toBe(false);
    expect(result.reason).toBe("token_malformed");
  });
});

function nonceBytes(decimal: string): Uint8Array {
  let value = BigInt(decimal);
  const out: number[] = [];
  do {
    out.unshift(Number(value & 0xffn));
    value >>= 8n;
  } while (value > 0n);
  return new Uint8Array(out);
}
