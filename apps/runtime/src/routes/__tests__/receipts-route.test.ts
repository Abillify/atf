// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { base64UrlDecode } from "@atf/security-kit";
import {
  AUTH_PRINCIPAL_KEY,
  TOKEN_KEY,
  type AuthContext,
  type AuthPrincipal,
} from "../../middleware/auth.js";
import { createReceiptJwksRouter } from "../receipt-jwks.js";
import { createReceiptsRouter } from "../receipts.js";
import { InMemoryReceiptStore } from "../../receipts/receipt-store.js";
import {
  InMemoryTransparencyLog,
  verifyReceiptInclusion,
} from "../../receipts/transparency-log.js";
import { parseReceiptSigningKey } from "../../receipts/signing-key.js";
import { signReceiptPayload } from "../../receipts/receipt-builder.js";
import type {
  DecisionReceiptPayload,
  SignedDecisionReceipt,
} from "../../receipts/types.js";

// A fixed 32-byte Ed25519 seed (base64) so the kid is deterministic.
const SEED_B64 = Buffer.alloc(32, 7).toString("base64");

function fixturePayload(
  receiptId: string,
  tenantId: string,
): DecisionReceiptPayload {
  return {
    receipt_id: receiptId,
    typ: "atf.decision-receipt",
    version: 1,
    kind: "chat_completion",
    parent_receipt_id: null,
    execution_id: `exec-${receiptId}`,
    tenant_id: tenantId,
    flow_id: "flows/test",
    flow_version: "1.0.0",
    status: "completed",
    policy_hashes: {
      prompt_template: null,
      tool_authz: "atf:tool-authz:noop",
      compliance: "atf:compliance:none",
    },
    models: [{ model: "openai/gpt-4o", provider: "openai" }],
    pii: null,
    retrieval_sources: [],
    approvals: [],
    tool_calls: [],
    cost: {
      prompt_tokens: 10,
      completion_tokens: 20,
      total_tokens: 30,
      usd: 0.01,
    },
    started_at: "2026-01-01T00:00:00.000Z",
    finished_at: "2026-01-01T00:00:01.000Z",
    response_hash: "a".repeat(64),
    grounding: null,
    information_flow: null,
  };
}

interface PrincipalFixture {
  verified?: boolean;
  tenantId?: string;
}

/** Mounts the receipts router behind a stand-in for the auth middleware. */
function appWith(
  store: InMemoryReceiptStore,
  transparencyLog?: InMemoryTransparencyLog,
  fixture: PrincipalFixture = {},
) {
  const app = new Hono<AuthContext>();
  app.use("*", async (c, next) => {
    const principal: AuthPrincipal = {
      method: "token",
      verified: fixture.verified ?? true,
      claims: null,
      ...(fixture.tenantId !== undefined
        ? { tenantId: fixture.tenantId }
        : {}),
    };
    c.set(TOKEN_KEY, "t");
    c.set(AUTH_PRINCIPAL_KEY, principal);
    await next();
  });
  app.route(
    "/",
    createReceiptsRouter({
      receiptStore: store,
      ...(transparencyLog !== undefined ? { transparencyLog } : {}),
    }),
  );
  return app;
}

async function makeSigned(
  receiptId: string,
  tenantId: string,
): Promise<SignedDecisionReceipt> {
  const key = await parseReceiptSigningKey(SEED_B64);
  return signReceiptPayload(
    fixturePayload(receiptId, tenantId),
    key.privateKey,
    key.kid,
  );
}

describe("what a witness reads", () => {
  async function setup() {
    const key = await parseReceiptSigningKey(SEED_B64);
    const store = new InMemoryReceiptStore();
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
    for (const id of ["r1", "r2", "r3"]) {
      const signed = await makeSigned(id, "acme");
      store.put(signed);
      await log.append(id, signed.coseBytes);
      await log.sealTreeHead();
    }
    return { key, store, log };
  }

  it("serves the head and a consistency proof, to callers with a tenant only", async () => {
    const { store, log } = await setup();
    const app = appWith(store, log, { tenantId: "other" });
    const head = (await (await app.request("/v1/transparency/head")).json()) as Record<string, unknown>;
    expect(head.tree_size).toBe(3);
    expect(Object.keys(head).sort()).toEqual(["cose_base64", "tree_size"]);
    const res = await app.request("/v1/transparency/consistency?first=1&second=3");
    expect(((await res.json()) as { node_hashes: string[] }).node_hashes.length).toBeGreaterThan(0);
    for (const q of ["first=3&second=1", "first=1&second=9", "first=a&second=2", ""]) {
      expect((await app.request(`/v1/transparency/consistency?${q}`)).status).toBe(400);
    }
    const stranger = appWith(store, log, { verified: false });
    expect((await stranger.request("/v1/transparency/head")).status).toBe(401);
    expect((await appWith(store, undefined, { tenantId: "acme" }).request("/v1/transparency/head")).status).toBe(503);
  });

  it("proves a receipt against the head a witness signed", async () => {
    const { key, store, log } = await setup();
    const app = appWith(store, log, { tenantId: "acme" });
    const res = await app.request("/v1/receipts/r1/proof?tree_size=2");
    const body = (await res.json()) as {
      proof: { leaf_index: number; tree_size: number; node_hashes: string[] };
      tree_head: { cose_base64: string };
    };
    expect(body.proof.tree_size).toBe(2);
    const check = await verifyReceiptInclusion(
      store.get("r1")?.coseBytes ?? new Uint8Array(),
      base64UrlDecode(body.tree_head.cose_base64),
      { leafIndex: body.proof.leaf_index, treeSize: 2, nodeHashes: body.proof.node_hashes },
      key.publicKeyRaw,
    );
    expect(check?.inclusionValid).toBe(true);
    for (const size of ["1", "7", "x"]) {
      expect((await app.request(`/v1/receipts/r3/proof?tree_size=${size}`)).status).toBe(404);
    }
  });
});

describe("audit-anchor entries on the receipt API", () => {
  async function setupWithAnchor() {
    const key = await parseReceiptSigningKey(SEED_B64);
    const store = new InMemoryReceiptStore();
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
    for (const id of ["r1", "r2"]) {
      const signed = await makeSigned(id, "acme");
      store.put(signed);
      await log.append(id, signed.coseBytes);
    }
    await log.appendAuditAnchor({
      uptoId: 7,
      tipHash: "b".repeat(64),
      anchoredAt: "2026-03-01T10:00:00.000Z",
    });
    await log.sealTreeHead();
    return { key, store, log };
  }

  it("the head reports anchor_count once anchors are in the tree", async () => {
    const { store, log } = await setupWithAnchor();
    const app = appWith(store, log, { tenantId: "acme" });
    const head = (await (await app.request("/v1/transparency/head")).json()) as Record<
      string,
      unknown
    >;
    // The mixed tree is what the head commits to: 2 receipts + 1 anchor.
    expect(head.tree_size).toBe(3);
    expect(head.anchor_count).toBe(1);
  });

  it("anchor ids resolve to 404 on every receipt route", async () => {
    const { store, log } = await setupWithAnchor();
    const app = appWith(store, log, { tenantId: "acme" });
    for (const path of [
      "/v1/receipts/audit-anchor%3A7",
      "/v1/receipts/audit-anchor%3A7/proof",
      "/v1/receipts/audit-anchor%3A7/scitt",
    ]) {
      const res = await app.request(path, { headers: { Authorization: "Bearer t" } });
      expect(res.status).toBe(404);
    }
  });

  it("receipts still prove against the mixed tree", async () => {
    const { key, store, log } = await setupWithAnchor();
    const app = appWith(store, log, { tenantId: "acme" });
    const res = await app.request("/v1/receipts/r1/proof");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      proof: { leaf_index: number; tree_size: number; node_hashes: string[] };
      tree_head: { cose_base64: string };
    };
    expect(body.proof.tree_size).toBe(3);
    const check = await verifyReceiptInclusion(
      store.get("r1")?.coseBytes ?? new Uint8Array(),
      base64UrlDecode(body.tree_head.cose_base64),
      {
        leafIndex: body.proof.leaf_index,
        treeSize: body.proof.tree_size,
        nodeHashes: body.proof.node_hashes,
      },
      key.publicKeyRaw,
    );
    expect(check?.inclusionValid).toBe(true);
  });
});

describe("GET /v1/receipts/:id", () => {
  it("returns 401 when the principal is not verified", async () => {
    const store = new InMemoryReceiptStore();
    const app = appWith(store, undefined, { verified: false, tenantId: "acme" });
    const res = await app.request("/v1/receipts/r1", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("authentication_error");
  });

  it("returns 401 when the principal carries no tenant", async () => {
    const store = new InMemoryReceiptStore();
    const app = appWith(store, undefined, { verified: true });
    const res = await app.request("/v1/receipts/r1", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(401);
  });

  it("returns 404 for an unknown receipt id", async () => {
    const store = new InMemoryReceiptStore();
    const app = appWith(store, undefined, { tenantId: "acme" });
    const res = await app.request("/v1/receipts/nope", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("not_found_error");
  });

  it("returns 404 for a foreign-tenant receipt", async () => {
    const store = new InMemoryReceiptStore();
    store.put(await makeSigned("r1", "other"));
    const app = appWith(store, undefined, { tenantId: "acme" });
    const res = await app.request("/v1/receipts/r1", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(404);
  });

  it("returns the receipt for its own tenant, with decodable COSE bytes", async () => {
    const store = new InMemoryReceiptStore();
    const signed = await makeSigned("r1", "acme");
    store.put(signed);
    const app = appWith(store, undefined, { tenantId: "acme" });
    const res = await app.request("/v1/receipts/r1", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      receipt_id: string;
      cose_base64: string;
      payload: DecisionReceiptPayload;
    };
    expect(body.receipt_id).toBe("r1");
    expect(body.payload.tenant_id).toBe("acme");
    // The base64url COSE bytes must round-trip back to the stored bytes.
    const decoded = base64UrlDecode(body.cose_base64);
    expect(Array.from(decoded)).toEqual(Array.from(signed.coseBytes));
  });

  it("falls back to the durable transparency log when the store no longer holds the receipt", async () => {
    // Simulates a restarted replica: empty store, log rebuilt from receipt_log.
    const key = await parseReceiptSigningKey(SEED_B64);
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
    const signed = await makeSigned("r-durable", "acme");
    await log.append("r-durable", signed.coseBytes);
    const app = appWith(new InMemoryReceiptStore(), log, { tenantId: "acme" });
    const res = await app.request("/v1/receipts/r-durable", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      receipt_id: string;
      cose_base64: string;
      payload: DecisionReceiptPayload;
    };
    expect(body.receipt_id).toBe("r-durable");
    // The decoded payload is the same JSON view the live store serves.
    expect(body.payload).toEqual(signed.payload);
    expect(Array.from(base64UrlDecode(body.cose_base64))).toEqual(
      Array.from(signed.coseBytes),
    );
    const proof = await app.request("/v1/receipts/r-durable/proof", {
      headers: { Authorization: "Bearer t" },
    });
    expect(proof.status).toBe(200);
  });

  it("applies the tenant check to durable receipts too (foreign tenant → 404)", async () => {
    const key = await parseReceiptSigningKey(SEED_B64);
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
    const signed = await makeSigned("r-foreign", "other");
    await log.append("r-foreign", signed.coseBytes);
    const app = appWith(new InMemoryReceiptStore(), log, { tenantId: "acme" });
    for (const path of ["/v1/receipts/r-foreign", "/v1/receipts/r-foreign/proof"]) {
      const res = await app.request(path, {
        headers: { Authorization: "Bearer t" },
      });
      expect(res.status).toBe(404);
    }
  });
});

describe("GET /v1/receipts?execution_id=", () => {
  it("returns 401 when the principal is not verified", async () => {
    const store = new InMemoryReceiptStore();
    const app = appWith(store, undefined, { verified: false, tenantId: "acme" });
    const res = await app.request("/v1/receipts?execution_id=exec-r1", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(401);
  });

  it("returns 400 when execution_id is missing or blank", async () => {
    const store = new InMemoryReceiptStore();
    const app = appWith(store, undefined, { tenantId: "acme" });
    const missing = await app.request("/v1/receipts", {
      headers: { Authorization: "Bearer t" },
    });
    expect(missing.status).toBe(400);
    const blank = await app.request("/v1/receipts?execution_id=%20", {
      headers: { Authorization: "Bearer t" },
    });
    expect(blank.status).toBe(400);
  });

  it("lists all receipts of the execution, parent first, tenant-scoped", async () => {
    const store = new InMemoryReceiptStore();
    const parent = await makeSigned("rp", "acme");
    // A tool-call child sharing the parent's execution id.
    const childPayload: DecisionReceiptPayload = {
      ...fixturePayload("rc", "acme"),
      kind: "tool_call",
      execution_id: parent.payload.execution_id,
      parent_receipt_id: parent.payload.receipt_id,
    };
    const key = await parseReceiptSigningKey(SEED_B64);
    const child = await signReceiptPayload(childPayload, key.privateKey, key.kid);
    // A foreign-tenant receipt on the same execution id must never leak.
    const foreignPayload: DecisionReceiptPayload = {
      ...fixturePayload("rf", "other"),
      execution_id: parent.payload.execution_id,
    };
    const foreign = await signReceiptPayload(foreignPayload, key.privateKey, key.kid);
    // Insert child first so the sort (not insertion order) is what orders them.
    store.put(child);
    store.put(parent);
    store.put(foreign);
    const app = appWith(store, undefined, { tenantId: "acme" });
    const res = await app.request(
      `/v1/receipts?execution_id=${encodeURIComponent(parent.payload.execution_id)}`,
      { headers: { Authorization: "Bearer t" } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      execution_id: string;
      receipts: Array<{
        receipt_id: string;
        kind: string;
        cose_base64: string;
        payload: DecisionReceiptPayload;
      }>;
    };
    expect(body.execution_id).toBe(parent.payload.execution_id);
    expect(body.receipts.map((r) => r.receipt_id)).toEqual(["rp", "rc"]);
    expect(body.receipts[0]?.kind).toBe("chat_completion");
    expect(body.receipts[1]?.kind).toBe("tool_call");
    // COSE bytes round-trip for every listed receipt.
    expect(base64UrlDecode(body.receipts[0]?.cose_base64 ?? "").length).toBe(
      parent.coseBytes.length,
    );
  });

  it("returns an empty list for an unknown execution", async () => {
    const store = new InMemoryReceiptStore();
    store.put(await makeSigned("r1", "acme"));
    const app = appWith(store, undefined, { tenantId: "acme" });
    const res = await app.request("/v1/receipts?execution_id=exec-unknown", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { receipts: unknown[] };
    expect(body.receipts).toEqual([]);
  });
});

describe("GET /v1/receipts/:id/proof", () => {
  it("returns 503 when the transparency log is unavailable", async () => {
    const store = new InMemoryReceiptStore();
    store.put(await makeSigned("r1", "acme"));
    const app = appWith(store, undefined, { tenantId: "acme" });
    const res = await app.request("/v1/receipts/r1/proof", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("service_unavailable_error");
  });

  it("returns 404 when the receipt is not part of the log", async () => {
    const store = new InMemoryReceiptStore();
    const signed = await makeSigned("r1", "acme");
    store.put(signed);
    const key = await parseReceiptSigningKey(SEED_B64);
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
    const app = appWith(store, log, { tenantId: "acme" });
    const res = await app.request("/v1/receipts/r1/proof", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(404);
  });

  it("returns an inclusion proof that verifies offline against the key", async () => {
    const store = new InMemoryReceiptStore();
    const signed = await makeSigned("r1", "acme");
    store.put(signed);
    const key = await parseReceiptSigningKey(SEED_B64);
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
    await log.append(signed.payload.receipt_id, signed.coseBytes);
    const app = appWith(store, log, { tenantId: "acme" });

    const res = await app.request("/v1/receipts/r1/proof", {
      headers: { Authorization: "Bearer t" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      receipt_id: string;
      proof: {
        leaf_index: number;
        tree_size: number;
        node_hashes: string[];
      };
      tree_head: { tree_size: number; cose_base64: string };
    };
    expect(body.receipt_id).toBe("r1");
    expect(body.proof.leaf_index).toBe(0);
    expect(body.proof.tree_size).toBe(1);
    expect(body.tree_head.tree_size).toBe(1);

    // Offline verification: signed head + proof recompute the leaf's root.
    const signedHead = base64UrlDecode(body.tree_head.cose_base64);
    const check = await verifyReceiptInclusion(
      signed.coseBytes,
      signedHead,
      {
        leafIndex: body.proof.leaf_index,
        treeSize: body.proof.tree_size,
        nodeHashes: body.proof.node_hashes,
      },
      key.publicKeyRaw,
    );
    expect(check).toBeDefined();
    expect(check?.headSignatureValid).toBe(true);
    expect(check?.inclusionValid).toBe(true);
  });
});

describe("RFC 3161 stamps on the transparency head", () => {
  it("surfaces the head's stamps when the log stamps, and only then", async () => {
    const key = await parseReceiptSigningKey(SEED_B64);
    const store = new InMemoryReceiptStore();
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid, undefined, {
      enabled: true,
      async stamp() {
        return [
          {
            token: "bm90LWEtdG9rZW4=",
            tsaUrl: "https://tsa.invalid",
            stampedAt: "2026-12-14T17:20:29.000Z",
          },
        ];
      },
    });
    const signed = await makeSigned("r1", "acme");
    store.put(signed);
    await log.append("r1", signed.coseBytes);
    await log.sealTreeHead();
    const app = appWith(store, log, { tenantId: "acme" });
    const head = (await (await app.request("/v1/transparency/head")).json()) as Record<
      string,
      unknown
    >;
    expect(head.timestamps).toEqual([
      {
        token_base64: "bm90LWEtdG9rZW4=",
        tsa_url: "https://tsa.invalid",
        stamped_at: "2026-12-14T17:20:29.000Z",
      },
    ]);
    // The inclusion-proof route carries the same head, stamps included.
    const proof = (await (await app.request("/v1/receipts/r1/proof")).json()) as {
      tree_head: Record<string, unknown>;
    };
    expect(Array.isArray(proof.tree_head.timestamps)).toBe(true);
  });
});

describe("GET /.well-known/atf-receipt-jwks.json", () => {
  it("publishes the signing key with EdDSA metadata and cache header", async () => {
    const key = await parseReceiptSigningKey(SEED_B64);
    const app = new Hono();
    app.route("/", createReceiptJwksRouter(key));
    const res = await app.request("/.well-known/atf-receipt-jwks.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    const body = (await res.json()) as {
      keys: Array<{ kid: string; alg: string; use: string; kty: string }>;
    };
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0]?.kid).toBe(key.kid);
    expect(body.keys[0]?.alg).toBe("EdDSA");
    expect(body.keys[0]?.use).toBe("sig");
    expect(body.keys[0]?.kty).toBe("OKP");
  });
});

describe("GET /v1/receipts/:id/agent-receipts", () => {
  it("answers in the requested format and only to the tenant", async () => {
    const signingKey = await parseReceiptSigningKey(SEED_B64);
    const store = new InMemoryReceiptStore();
    const call = {
      id: "c",
      name: "mail/send",
      node_id: "n",
      argument_hash: "a".repeat(64),
      result_hash: "b".repeat(64),
      is_error: false,
      called_at: "2026-01-01T00:00:00.500Z",
    };
    const put = (id: string, change: Partial<DecisionReceiptPayload>) =>
      store.put({ payload: { ...fixturePayload(id, "t1"), ...change }, coseBytes: new Uint8Array() });
    put("r1", { tool_calls: [call] });
    put("empty", {});
    put("child", { tool_calls: [call], parent_receipt_id: "r1" });
    const get = async (path: string, tenantId = "t1") => {
      const app = new Hono<AuthContext>();
      app.use("*", async (ctx, next) => {
        ctx.set(AUTH_PRINCIPAL_KEY, { verified: true, tenantId } as AuthPrincipal);
        await next();
      });
      app.route("/", createReceiptsRouter({ receiptStore: store, signingKey }));
      const response = await app.request(`/v1/receipts/${path}`);
      return [response.status, ((await response.json()) as { format?: string }).format];
    };
    expect(await get("r1/agent-receipts")).toEqual([200, "noa"]);
    expect(await get("r1/agent-receipts?format=acta")).toEqual([200, "acta"]);
    expect(await get("r1/agent-receipts?format=x")).toEqual([400, undefined]);
    expect(await get("r1/agent-receipts", "t2")).toEqual([404, undefined]);
    expect(await get("empty/agent-receipts")).toEqual([404, undefined]);
    expect(await get("child/agent-receipts")).toEqual([400, undefined]);
  });
});
