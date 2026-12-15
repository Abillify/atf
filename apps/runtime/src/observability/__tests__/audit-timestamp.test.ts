// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the RFC 3161 anchor stamper (`src/observability/audit-timestamp.ts`).
 *
 * Cryptographic verification runs against the checked-in security-kit TSA
 * fixtures (throwaway OpenSSL test TSA) through the `timestampFn` seam — a
 * fixture token's nonce cannot match a freshly generated request nonce, so
 * replaying the fixture requires injecting the request/parse step while the
 * fail-closed `verifyTsaToken` path stays real. Transport is never touched.
 */

import { describe, it, expect } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  parseTimestampResponse,
  parseTimestampToken,
  TsaError,
  type TimestampToken,
} from "@atf/security-kit";
import {
  createTsaStamper,
  TSA_FAILURE_METRIC,
  type TsaStamperOptions,
} from "../audit-timestamp.js";

const FIXTURES = path.join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "security-kit",
  "test",
  "fixtures",
  "tsa",
);

const manifest = JSON.parse(
  readFileSync(path.join(FIXTURES, "fixtures.json"), "utf8"),
) as {
  payload: string;
  nonce: string;
  genTime: string;
  policyOid: string;
};

const payloadBytes = new Uint8Array(
  Buffer.from(manifest.payload, "base64"),
);
const anchorPemPath = path.join(FIXTURES, "ca.pem");

function tokenFromResponse(file: string): TimestampToken {
  const respDer = new Uint8Array(readFileSync(path.join(FIXTURES, file)));
  const raw = parseTimestampResponse(respDer).timeStampTokenRaw;
  if (raw === undefined) throw new Error("fixture response has no token");
  return parseTimestampToken(new Uint8Array(raw));
}

const grantedToken = tokenFromResponse("resp.der");
const manipulatedToken = tokenFromResponse("resp-manipulated.der");

/** The fixture request nonce as big-endian bytes (matches the token). */
function fixtureNonce(): ArrayBuffer {
  let value = BigInt(manifest.nonce);
  const bytes = new Uint8Array(8);
  for (let i = 7; i >= 0; i -= 1) {
    bytes[i] = Number(value & 0xffn);
    value >>= 8n;
  }
  return bytes.buffer;
}

async function fixtureHash(): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", payloadBytes.slice()),
  );
}

/** Stamper options replaying the granted fixture token for every URL. */
function replayOptions(
  overrides: Partial<TsaStamperOptions> = {},
): TsaStamperOptions {
  return {
    urls: ["https://tsa.example.invalid/time"],
    trustAnchorsFile: anchorPemPath,
    policyOid: manifest.policyOid,
    timestampFn: async () => ({
      token: grantedToken,
      nonce: fixtureNonce(),
    }),
    ...overrides,
  };
}

describe("createTsaStamper", () => {
  it("exposes the metric name used by the composition root", () => {
    expect(TSA_FAILURE_METRIC).toBe("aiperator_tsa_failures_total");
  });

  it("is disabled without URLs and never calls the request seam", async () => {
    let calls = 0;
    const stamper = createTsaStamper(
      replayOptions({
        urls: [],
        timestampFn: async () => {
          calls += 1;
          throw new Error("must not be called");
        },
      }),
    );
    expect(stamper.enabled).toBe(false);
    expect(await stamper.stamp(await fixtureHash())).toEqual([]);
    expect(calls).toBe(0);
  });

  it("stamps with a fixture token that verifies against the trust anchor", async () => {
    const stamper = createTsaStamper(replayOptions());
    expect(stamper.enabled).toBe(true);
    const stamps = await stamper.stamp(await fixtureHash());
    expect(stamps).toHaveLength(1);
    const stamp = stamps[0];
    if (stamp === undefined) throw new Error("expected one stamp");
    // The stored token is the verified ContentInfo DER, base64.
    expect(Buffer.from(stamp.token, "base64")).toEqual(Buffer.from(grantedToken.der));
    expect(stamp.tsaUrl).toBe("https://tsa.example.invalid/time");
    expect(stamp.stampedAt).toBe(manifest.genTime);
  });

  it("redacts credentials and query strings from the stored TSA URL", async () => {
    const stamper = createTsaStamper(
      replayOptions({ urls: ["https://user:pw@tsa.example.invalid/tsa?key=1"] }),
    );
    const stamps = await stamper.stamp(await fixtureHash());
    expect(stamps[0]?.tsaUrl).toBe("https://tsa.example.invalid/tsa");
  });

  it("fails closed without a trust anchor file (no blind trust)", async () => {
    const failures: string[] = [];
    const stamper = createTsaStamper(
      replayOptions({
        trustAnchorsFile: undefined,
        onFailure: (r) => failures.push(r),
      }),
    );
    expect(await stamper.stamp(await fixtureHash())).toEqual([]);
    expect(failures).toEqual(["no_trust_anchors"]);
  });

  it("fails closed when the trust anchor file is unreadable", async () => {
    const failures: string[] = [];
    const stamper = createTsaStamper(
      replayOptions({
        trustAnchorsFile: path.join(FIXTURES, "does-not-exist.pem"),
        onFailure: (r) => failures.push(r),
      }),
    );
    expect(await stamper.stamp(await fixtureHash())).toEqual([]);
    expect(failures).toEqual(["no_trust_anchors"]);
  });

  it("reports the TsaError reason on request failure", async () => {
    const failures: string[] = [];
    const stamper = createTsaStamper(
      replayOptions({
        onFailure: (r) => failures.push(r),
        timestampFn: async () => {
          throw new TsaError("timeout", "request timed out");
        },
      }),
    );
    expect(await stamper.stamp(await fixtureHash())).toEqual([]);
    expect(failures).toEqual(["timeout"]);
  });

  it("maps non-TsaError request failures to network", async () => {
    const failures: string[] = [];
    const stamper = createTsaStamper(
      replayOptions({
        onFailure: (r) => failures.push(r),
        timestampFn: async () => {
          throw new Error("socket reset");
        },
      }),
    );
    expect(await stamper.stamp(await fixtureHash())).toEqual([]);
    expect(failures).toEqual(["network"]);
  });

  it("drops a token whose imprint does not match the stamped hash", async () => {
    const failures: string[] = [];
    const stamper = createTsaStamper(
      replayOptions({ onFailure: (r) => failures.push(r) }),
    );
    const stamps = await stamper.stamp(new Uint8Array(32).fill(0xab));
    expect(stamps).toEqual([]);
    expect(failures).toEqual(["imprint_mismatch"]);
  });

  it("drops a cryptographically manipulated token", async () => {
    const failures: string[] = [];
    const stamper = createTsaStamper(
      replayOptions({
        onFailure: (r) => failures.push(r),
        timestampFn: async () => ({
          token: manipulatedToken,
          nonce: fixtureNonce(),
        }),
      }),
    );
    expect(await stamper.stamp(await fixtureHash())).toEqual([]);
    expect(failures).toEqual(["message_digest_mismatch"]);
  });

  it("keeps the surviving stamp when one of several TSAs fails", async () => {
    const failures: string[] = [];
    const stamper = createTsaStamper(
      replayOptions({
        urls: ["https://tsa-a.example.invalid/time", "https://tsa-b.example.invalid/time"],
        onFailure: (r) => failures.push(r),
        timestampFn: async (url) => {
          if (url.includes("tsa-b")) throw new TsaError("rejected", "bad status");
          return { token: grantedToken, nonce: fixtureNonce() };
        },
      }),
    );
    const stamps = await stamper.stamp(await fixtureHash());
    expect(stamps).toHaveLength(1);
    expect(stamps[0]?.tsaUrl).toBe("https://tsa-a.example.invalid/time");
    expect(failures).toEqual(["rejected"]);
  });
});
