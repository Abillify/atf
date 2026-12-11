// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Receipts in the formats of RFC 9942 and RFC 9943 (ADR 0059). */

import { describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { Hono } from "hono";
import { cborDecode, cborDecodeSign1, cborEncode, type CborMap, type CborTagged } from "@atf/security-kit";
import { AUTH_PRINCIPAL_KEY, type AuthContext } from "../../middleware/auth.js";
import { createReceiptsRouter } from "../../routes/receipts.js";
import { signReceiptPayload } from "../receipt-builder.js";
import { InMemoryReceiptStore } from "../receipt-store.js";
import { openStatement, parsePqSigningKey, STATEMENT_MEDIA_TYPE, verifyLogReceipt } from "../scitt.js";
import { parseReceiptSigningKey } from "../signing-key.js";
import { InMemoryTransparencyLog, merkleLeafHash, merkleNodeHash } from "../transparency-log.js";
import type { DecisionReceiptPayload } from "../types.js";

const seed = (n: number): string => Buffer.alloc(32, n).toString("base64");

function payloadOf(id: string): DecisionReceiptPayload {
  return {
    receipt_id: id, typ: "atf.decision-receipt", version: 1, kind: "chat_completion",
    parent_receipt_id: null, execution_id: `e-${id}`, tenant_id: "acme", flow_id: "f",
    flow_version: "1", status: "completed",
    policy_hashes: { prompt_template: null, tool_authz: "x", compliance: "x" },
    models: [], pii: null, retrieval_sources: [], approvals: [], tool_calls: [],
    cost: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, usd: 0 },
    started_at: "2026-01-01T00:00:00.000Z", finished_at: "2026-01-01T00:00:01.000Z",
    response_hash: "a".repeat(64), grounding: null, information_flow: null,
  };
}

async function setup() {
  const key = await parseReceiptSigningKey(seed(7));
  const pq = await parsePqSigningKey(seed(9));
  const store = new InMemoryReceiptStore();
  const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
  for (const id of ["r1", "r2", "r3"]) {
    const signed = await signReceiptPayload(
      payloadOf(id),
      key.privateKey,
      key.kid,
    );
    store.put(signed);
    await log.append(id, signed.coseBytes);
  }
  const app = new Hono<AuthContext>();
  app.use("*", async (c, next) => {
    c.set(AUTH_PRINCIPAL_KEY, {
      method: "token", verified: true, claims: null, tenantId: c.req.header("x-tenant") ?? "acme",
    } as never);
    await next();
  });
  app.route("/", createReceiptsRouter({
    receiptStore: store,
    transparencyLog: log,
    logSigners: [{ alg: "EdDSA", privateKey: key.privateKey, kid: key.kid }, pq],
  }));
  const keyFor = (kid: string | undefined): JsonWebKey | undefined =>
    kid === key.kid ? key.jwk : kid === pq.kid ? (pq.jwk as unknown as JsonWebKey) : undefined;
  return { key, pq, log, app, store, keyFor };
}

const label = (map: unknown, n: number): unknown =>
  (map as CborMap).entries.find(([k]) => k === n)?.[1];

describe("a receipt as Transparent Statement", () => {
  test("holds the logged receipt and one proof per key of the log", async () => {
    const { app, store, keyFor } = await setup();
    const res = await app.request("/v1/receipts/r2/scitt");
    expect(res.headers.get("content-type")).toBe(STATEMENT_MEDIA_TYPE);
    const opened = openStatement(new Uint8Array(await res.arrayBuffer()));
    expect(opened?.coseBytes).toEqual(store.get("r2")?.coseBytes);
    const checks = await Promise.all(
      (opened?.logReceipts ?? []).map((r) => verifyLogReceipt(r, opened?.coseBytes as Uint8Array, keyFor)),
    );
    expect(checks.map((c) => [c.alg, c.valid, c.treeSize, c.leafIndex])).toEqual([
      ["EdDSA", true, 3, 1],
      ["ML-DSA-65", true, 3, 1],
    ]);
  });

  test("is laid out as the RFCs say", async () => {
    const { app, key, pq, store } = await setup();
    const statement = cborDecode(
      new Uint8Array(await (await app.request("/v1/receipts/r1/scitt")).arrayBuffer()),
    ) as CborTagged;
    expect(statement.tag).toBe(18);
    const [protectedBytes, unprotected] = statement.value as unknown as [Uint8Array, unknown];
    const header = cborDecode(protectedBytes);
    expect(label(header, 1)).toBe(-8);
    expect(label(header, 4)).toBeInstanceOf(Uint8Array);
    expect(label(label(header, 15), 2)).toBe("urn:atf:execution:e-r1");

    const receipts = label(unprotected, 394) as Uint8Array[];
    for (const [i, alg] of [-8, -49].entries()) {
      const receipt = cborDecode(receipts[i] as Uint8Array) as CborTagged;
      const [head, open, payload, signature] = receipt.value as unknown as [
        Uint8Array, unknown, unknown, Uint8Array,
      ];
      expect(receipt.tag).toBe(18);
      expect(payload).toBeNull();
      expect(label(cborDecode(head), 1)).toBe(alg);
      expect(label(cborDecode(head), 395)).toBe(1);
      const proof = (label(label(open, 396), -1) as Uint8Array[])[0] as Uint8Array;
      const [size, leaf, path] = cborDecode(proof) as [number, number, Uint8Array[]];
      expect([size, leaf]).toEqual([3, 0]);
      // Verified without any of the code under test: leaf 0 of 3 has leaf 1
      // and then leaf 2 for neighbours.
      let root = await merkleLeafHash(store.get("r1")?.coseBytes as Uint8Array);
      for (const node of path) root = await merkleNodeHash(root, node);
      const toBeSigned = cborEncode(["Signature1", head, new Uint8Array(0), root]);
      const jwk = alg === -8 ? { kty: "OKP", crv: "Ed25519", x: key.jwk.x } : pq.jwk;
      const publicKey = createPublicKey({ key: jwk as never, format: "jwk" });
      expect(verify(null, toBeSigned, publicKey, signature)).toBe(true);
    }
  });

  test("a changed receipt, proof or key does not pass", async () => {
    const { app, keyFor } = await setup();
    const opened = openStatement(
      new Uint8Array(await (await app.request("/v1/receipts/r2/scitt")).arrayBuffer()),
    );
    const entry = opened?.coseBytes as Uint8Array;
    for (const receipt of opened?.logReceipts ?? []) {
      const changed = entry.slice();
      changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
      expect((await verifyLogReceipt(receipt, changed, keyFor)).valid).toBe(false);
      const broken = receipt.slice();
      broken[broken.length - 1] = (broken.at(-1) ?? 0) ^ 1;
      expect((await verifyLogReceipt(broken, entry, keyFor)).valid).toBe(false);
      expect((await verifyLogReceipt(receipt, entry, () => undefined)).error).toBe("unknown key");
    }
    expect((await verifyLogReceipt(new Uint8Array([1]), entry, keyFor)).valid).toBe(false);
    // The signature on a receipt is not one of the log.
    expect((await verifyLogReceipt(entry, entry, keyFor)).valid).toBe(false);
  });

  test("other tenants get nothing", async () => {
    const { app } = await setup();
    const res = await app.request("/v1/receipts/r1/scitt", { headers: { "x-tenant": "other" } });
    expect(res.status).toBe(404);
  });
});

test("a bare receipt is no Transparent Statement, and stays readable", async () => {
  const { store } = await setup();
  const bytes = store.get("r1")?.coseBytes as Uint8Array;
  expect(openStatement(bytes)).toBeUndefined();
  expect(cborDecodeSign1(bytes).signature).toHaveLength(64);
});

test("a malformed post-quantum key fails the start", async () => {
  await expect(parsePqSigningKey("c2hvcnQ=")).rejects.toThrow("32-byte seed");
});
