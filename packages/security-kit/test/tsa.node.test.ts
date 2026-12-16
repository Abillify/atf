// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Dual-runtime smoke test for the RFC 3161 TSA module (ADR 0068): the
 * sources must be erasable and run unchanged under Node 26 native
 * type-stripping (`node --test`), not only under Bun. Uses only
 * node:test/node:assert and imports the TypeScript sources directly.
 *
 * Run: bun run --filter @atf/security-kit test:node
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { buildTimestampRequest, parseTimestampResponse } from "../src/tsa/client.ts";
import { parseTimestampToken } from "../src/tsa/token.ts";
import { pemToDer, verifyTsaToken } from "../src/tsa/verify.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "tsa");

test("tsa module loads under Node type-stripping and parses the fixture token", () => {
  const respDer = new Uint8Array(readFileSync(path.join(FIXTURES, "resp.der")));
  const resp = parseTimestampResponse(respDer);
  assert.equal(resp.status.status, 0);
  assert.ok(resp.timeStampTokenRaw);
  const token = parseTimestampToken(new Uint8Array(resp.timeStampTokenRaw));
  assert.equal(token.tstInfo.version, 1);
  assert.equal(token.signerInfos.length, 1);
});

test("buildTimestampRequest works under Node", async () => {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array([1, 2, 3])));
  const { der, nonce } = buildTimestampRequest(hash);
  assert.ok(der.length > 40);
  assert.ok(nonce.byteLength >= 1);
});

test("verifyTsaToken fails closed on garbage under Node", async () => {
  const result = await verifyTsaToken(new Uint8Array([1, 2, 3]), {
    expectedHash: new Uint8Array(32),
    trustAnchors: [pemToDer(readFileSync(path.join(FIXTURES, "ca.pem"), "utf8"))],
  });
  assert.equal(result.valid, false);
  assert.equal(result.reason, "token_malformed");
});
