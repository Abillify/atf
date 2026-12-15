// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the governed proxy endpoints (T14.14).
 *
 * The point of these routes is that governance survives the shortcut: an
 * embeddings, images or rerank call must carry tenant authentication, budget
 * enforcement, cost accounting, an audit entry and a signed Decision_Receipt —
 * while remaining OpenAI-compatible on the wire. Every assertion below checks
 * one of those guarantees, with a mock provider transport so no network is
 * involved.
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { cborDecodeSign1, coseSign1Verify } from "@atf/security-kit";

import {
  ed25519RawKeyToJwk,
  exportEd25519RawPublicKey,
} from "@atf/security-kit";

import type { C2paImageMarking } from "../../compliance/c2pa-sidecar.js";
import { sha256Hex } from "../../receipts/receipt-builder.js";
import type { ProxyEndpointEntry, ProxyEndpointKind } from "../../config/proxy-endpoints.js";
import { setProviderRegistry } from "../../config/providers.js";
import type { PiiVault } from "../../graph/pii-vault.js";
import {
  authMiddleware,
  TOKEN_KEY,
  type AuthContext,
} from "../../middleware/auth.js";
import type { AuditEntry, AuditLog } from "../../observability/audit-log.js";
import { BudgetService } from "../../observability/cost.js";
import type { Logger } from "../../observability/logger.js";
import type { Metrics } from "../../observability/metrics.js";
import { InMemoryReceiptStore } from "../../receipts/receipt-store.js";
import type { ReceiptSigningKey } from "../../receipts/signing-key.js";
import { buildProxyEndpointTrace } from "../../receipts/proxy-endpoint-receipt.js";
import {
  createProxyEndpointsRouter,
  PROXY_EMBEDDINGS_MAX_INPUTS,
  PROXY_IMAGES_MAX_N,
  PROXY_RERANK_MAX_DOCUMENTS,
  type ProxyEndpointsRouterOptions,
} from "../proxy-endpoints.js";
import { DEFAULT_PROXY_UPSTREAM_TIMEOUT_MS } from "../proxy-endpoints-upstream.js";

const PROVIDER_URL = "https://upstream.invalid/v1";

/** One provider instance for every mapping used below. */
function registerProviders(): void {
  setProviderRegistry([
    { name: "mock", protocol: "openai", url: PROVIDER_URL, apiKey: "sk-test" },
    { name: "tei", protocol: "openai", url: "https://tei.invalid/rerank" },
  ]);
}

/** A transport that records requests and answers from a scripted response. */
function mockFetch(
  respond: (url: string, init: RequestInit) => Response,
): { fetchFn: typeof fetch; calls: { url: string; body: Record<string, unknown>; auth?: string }[] } {
  const calls: {
    url: string;
    body: Record<string, unknown>;
    auth?: string;
  }[] = [];
  const fetchFn = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const url = String(input);
    const rawBody = typeof init.body === "string" ? init.body : "";
    const headers = new Headers(init.headers);
    calls.push({
      url,
      body: rawBody === "" ? {} : (JSON.parse(rawBody) as Record<string, unknown>),
      ...(headers.get("authorization") !== null
        ? { auth: headers.get("authorization") ?? undefined }
        : {}),
    });
    return respond(url, init);
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeLogger(): Logger {
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => logger,
  };
  return logger;
}

function fakeMetrics(): Metrics {
  const metrics = {
    recordRequest: () => {},
    recordNode: () => {},
    recordLlmCall: () => {},
    recordLlmRetry: () => {},
    recordLlmFallback: () => {},
    recordRejected: () => {},
    recordCache: () => {},
    recordGuardrail: () => {},
    recordCounter: () => {},
    setActiveExecutions: () => {},
    setQueueDepth: () => {},
  };
  return metrics as unknown as Metrics;
}

function fakeAuditLog(): { auditLog: AuditLog; entries: AuditEntry[] } {
  const entries: AuditEntry[] = [];
  const auditLog = {
    record: (entry: AuditEntry) => {
      entries.push(entry);
    },
    recordRequired: async () => {},
    list: async () => [],
  };
  return { auditLog: auditLog as unknown as AuditLog, entries };
}

async function makeSigningKey(): Promise<ReceiptSigningKey> {
  const pair = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  const publicKeyRaw = await exportEd25519RawPublicKey(pair.privateKey);
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", publicKeyRaw.slice()),
  );
  const kid = Buffer.from(digest.slice(0, 16)).toString("base64url");
  return {
    privateKey: pair.privateKey,
    publicKeyRaw,
    kid,
    jwk: ed25519RawKeyToJwk(publicKeyRaw, kid),
  };
}

const ENTRIES: ProxyEndpointEntry[] = [
  { kind: "embeddings", match: "embed-*", provider: "mock", model: "embed-model" },
  { kind: "images", match: "draw-pro", provider: "mock", model: "draw-model" },
  { kind: "rerank", match: "rr-*", provider: "mock", model: "rr-model" },
  {
    kind: "rerank",
    match: "tei-*",
    provider: "tei",
    model: "tei-model",
    upstream: "tei",
  },
];

interface Harness {
  app: Hono<AuthContext>;
  receiptStore: InMemoryReceiptStore;
  auditEntries: AuditEntry[];
  calls: { url: string; body: Record<string, unknown>; auth?: string }[];
  costTracker?: BudgetService;
}

function harness(
  options: {
    endpoints?: ProxyEndpointKind[];
    entries?: ProxyEndpointEntry[];
    respond?: (url: string, init: RequestInit) => Response;
    withAuth?: boolean;
    budgetCap?: number;
    spent?: number;
    pricing?: Record<string, { prompt: number; completion: number }>;
    vault?: PiiVault;
    signingKey?: ReceiptSigningKey;
    withoutReceipts?: boolean;
    c2pa?: C2paImageMarking;
  } = {},
): Harness {
  registerProviders();
  const respond =
    options.respond ??
    (() =>
      json({
        data: [{ index: 0, embedding: [0.1, 0.2], object: "embedding" }],
        usage: { prompt_tokens: 7, total_tokens: 7 },
      }));
  const { fetchFn, calls } = mockFetch(respond);
  const receiptStore = new InMemoryReceiptStore();
  const { auditLog, entries: auditEntries } = fakeAuditLog();
  const costTracker =
    options.budgetCap !== undefined
      ? new BudgetService(options.budgetCap)
      : undefined;
  if (options.spent !== undefined && costTracker !== undefined) {
    // The fake middleware attributes nothing, so spend lands in the shared
    // "default" bucket — the same one the router will check.
    costTracker.record(undefined, options.spent);
  }
  const signingKey =
    options.signingKey ??
    ({
      // A non-signable stand-in: issuance then fails and is swallowed, which is
      // exactly what the tests below that do not assert receipts expect.
      privateKey: undefined as unknown as CryptoKey,
      publicKeyRaw: new Uint8Array(32),
      kid: "test-kid",
      jwk: {},
    }) as unknown as ReceiptSigningKey;
  const routerOptions: ProxyEndpointsRouterOptions = {
    endpoints: options.endpoints ?? ["embeddings", "images", "rerank"],
    entries: options.entries ?? ENTRIES,
    logger: fakeLogger(),
    metrics: fakeMetrics(),
    auditLog,
    ...(costTracker !== undefined ? { costTracker } : {}),
    budgetDailyPerTenant: options.budgetCap ?? 0,
    ...(options.pricing !== undefined ? { pricingOverrides: options.pricing } : {}),
    ...(options.vault !== undefined ? { vault: options.vault } : {}),
    ...(options.withoutReceipts === true
      ? {}
      : {
          receiptStore,
          receiptSigningKey: signingKey,
          getToolAuthzHash: () => "a".repeat(64),
          getCompliancePolicy: () => undefined,
        }),
    ...(options.c2pa !== undefined ? { c2pa: options.c2pa } : {}),
    fetchFn,
  };
  const app = new Hono<AuthContext>();
  if (options.withAuth === true) {
    app.use("/v1/*", authMiddleware(undefined, undefined));
  } else {
    app.use("*", async (ctx, next) => {
      ctx.set(TOKEN_KEY, "header.payload.sig");
      await next();
    });
  }
  app.route("/", createProxyEndpointsRouter(routerOptions));
  return { app, receiptStore, auditEntries, calls, ...(costTracker !== undefined ? { costTracker } : {}) };
}

function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

/**
 * Collect every receipt issued for the calls recorded in `auditEntries`. The
 * store is indexed by execution id, which the audit trail carries.
 */
function receiptsFor(
  store: InMemoryReceiptStore,
  auditEntries: AuditEntry[],
) {
  const out: ReturnType<InMemoryReceiptStore["byExecution"]> = [];
  for (const entry of auditEntries) {
    const executionId = (entry.details as { executionId?: string } | undefined)
      ?.executionId;
    if (typeof executionId === "string") {
      out.push(...store.byExecution(executionId));
    }
  }
  return out;
}

describe("POST /v1/embeddings", () => {
  test("relays an OpenAI-shaped request and response", async () => {
    const h = harness();
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "hello world" }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["object"]).toBe("list");
    expect(body["model"]).toBe("embed-model");
    expect(body["data"]).toEqual([
      { index: 0, embedding: [0.1, 0.2], object: "embedding" },
    ]);
    expect(body["usage"]).toEqual({ prompt_tokens: 7, total_tokens: 7 });
    // The mapped model — never the client's — reaches the upstream.
    expect(h.calls[0]?.url).toBe(`${PROVIDER_URL}/embeddings`);
    expect(h.calls[0]?.body).toEqual({
      model: "embed-model",
      input: "hello world",
    });
    expect(h.calls[0]?.auth).toBe("Bearer sk-test");
  });

  test("accepts an array input and keeps one vector per entry", async () => {
    const h = harness({
      respond: () =>
        json({
          data: [
            { index: 0, embedding: [0.1], object: "embedding" },
            { index: 1, embedding: [0.2], object: "embedding" },
          ],
          usage: { prompt_tokens: 4, total_tokens: 4 },
        }),
    });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: ["a", "b"] }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[] };
    expect(body.data).toHaveLength(2);
    expect(h.calls[0]?.body["input"]).toEqual(["a", "b"]);
  });

  test("rejects an unmapped model instead of passing it through", async () => {
    const h = harness();
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "secret-model", input: "x" }),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code?: string } };
    expect(body.error.code).toBe("model_not_mapped");
    expect(h.calls).toHaveLength(0);
  });

  test("rejects a missing or malformed input", async () => {
    const h = harness();
    const missing = await h.app.fetch(post("/v1/embeddings", { model: "embed-x" }));
    expect(missing.status).toBe(400);
    const malformed = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-x", input: [1, 2] }),
    );
    expect(malformed.status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });

  test("estimates usage when the upstream reports none", async () => {
    const h = harness({
      respond: () =>
        json({ data: [{ index: 0, embedding: [0.5], object: "embedding" }] }),
    });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "a".repeat(40) }),
    );
    const body = (await res.json()) as { usage: Record<string, number> };
    // 40 characters ≈ 10 tokens by the shared ~4-char heuristic.
    expect(body.usage.prompt_tokens).toBe(10);
    expect(h.auditEntries[0]?.details).toMatchObject({ promptTokens: 10 });
  });
});

describe("POST /v1/images/generations", () => {
  test("relays prompt, n and size and returns the upstream data", async () => {
    const h = harness({
      respond: () =>
        json({
          created: 1700000000,
          data: [{ b64_json: "AAECAw==" }],
          usage: { prompt_tokens: 40, completion_tokens: 1000, total_tokens: 1040 },
        }),
    });
    const res = await h.app.fetch(
      post("/v1/images/generations", {
        model: "draw-pro",
        prompt: "a red fox",
        n: 1,
        size: "1024x1024",
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["created"]).toBe(1700000000);
    expect(body["data"]).toEqual([{ b64_json: "AAECAw==" }]);
    expect(h.calls[0]?.url).toBe(`${PROVIDER_URL}/images/generations`);
    expect(h.calls[0]?.body).toEqual({
      model: "draw-model",
      prompt: "a red fox",
      n: 1,
      size: "1024x1024",
    });
  });

  test("validates prompt, n and size", async () => {
    const h = harness();
    expect(
      (await h.app.fetch(post("/v1/images/generations", { model: "draw-pro" })))
        .status,
    ).toBe(400);
    expect(
      (
        await h.app.fetch(
          post("/v1/images/generations", {
            model: "draw-pro",
            prompt: "x",
            n: 99,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await h.app.fetch(
          post("/v1/images/generations", {
            model: "draw-pro",
            prompt: "x",
            size: "huge",
          }),
        )
      ).status,
    ).toBe(400);
    expect(h.calls).toHaveLength(0);
  });
});

describe("POST /v1/images/generations with C2PA marking (WS15-T04)", () => {
  /** A marking stub that records its arguments and rewrites the items. */
  function stubMarking(
    transform: (
      item: Record<string, unknown>,
    ) => Record<string, unknown>,
  ): { c2pa: C2paImageMarking; calls: { model: string; receiptId: string; responseHash?: string }[] } {
    const calls: {
      model: string;
      receiptId: string;
      responseHash?: string;
    }[] = [];
    const c2pa: C2paImageMarking = {
      mode: "embed",
      mark: async (args) => {
        calls.push({
          model: args.model,
          receiptId: args.receiptId,
          ...(args.responseHash !== undefined ? { responseHash: args.responseHash } : {}),
        });
        return args.items.map((item) => transform(item));
      },
    };
    return { c2pa, calls };
  }

  const imagesResponse = () =>
    json({
      created: 1700000000,
      data: [{ b64_json: "AAECAw==" }],
      usage: { total_tokens: 1000 },
    });

  test("the marked bytes replace the upstream answer and the manifest sees the receipt", async () => {
    const signingKey = await makeSigningKey();
    const { c2pa, calls } = stubMarking((item) => ({
      ...item,
      b64_json: "U0lHTkVE",
    }));
    const h = harness({ respond: imagesResponse, signingKey, c2pa });
    const res = await h.app.fetch(
      post("/v1/images/generations", { model: "draw-pro", prompt: "a red fox" }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown>[] };
    expect(body.data).toEqual([{ b64_json: "U0lHTkVE" }]);
    // The stub saw the mapped model and the receipt this very request created.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe("draw-model");
    const receiptId = res.headers.get("X-ATF-Receipt");
    expect(receiptId).toBeTruthy();
    expect(calls[0]?.receiptId).toBe(receiptId as string);
    // The hash binds the manifest to the same response view the receipt sealed.
    const expectedView = JSON.stringify({ count: 1, formats: ["b64_json"] });
    expect(calls[0]?.responseHash).toBe(sha256Hex(expectedView));
    // And the receipt really exists in the store under that id.
    expect(receiptsFor(h.receiptStore, h.auditEntries).length).toBeGreaterThan(0);
  });

  test("a sidecar-mode stub adds c2pa_manifest without touching the bytes", async () => {
    const signingKey = await makeSigningKey();
    const { c2pa } = stubMarking((item) => ({ ...item, c2pa_manifest: "TUFO" }));
    const h = harness({ respond: imagesResponse, signingKey, c2pa });
    const res = await h.app.fetch(
      post("/v1/images/generations", { model: "draw-pro", prompt: "a red fox" }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown>[] };
    expect(body.data).toEqual([{ b64_json: "AAECAw==", c2pa_manifest: "TUFO" }]);
  });

  test("a marking failure answers 503 C2PA_UNAVAILABLE, never an unsigned image", async () => {
    const signingKey = await makeSigningKey();
    const c2pa: C2paImageMarking = {
      mode: "embed",
      mark: async () => {
        throw new Error("the C2PA sidecar is not reachable on /run/atf-c2pa/c2pa.sock");
      },
    };
    const h = harness({ respond: imagesResponse, signingKey, c2pa });
    const res = await h.app.fetch(
      post("/v1/images/generations", { model: "draw-pro", prompt: "a red fox" }),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code?: string; message?: string } };
    expect(body.error.code).toBe("C2PA_UNAVAILABLE");
    expect(body.error.message).toContain("not reachable");
    // The upstream call did happen (it is metered), but its bytes never reach
    // the client while marking is enabled.
    expect(h.calls).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain("AAECAw==");
  });

  test("marking without receipt issuance is a deployment contradiction and fails", async () => {
    const { c2pa, calls } = stubMarking((item) => item);
    const h = harness({ respond: imagesResponse, withoutReceipts: true, c2pa });
    const res = await h.app.fetch(
      post("/v1/images/generations", { model: "draw-pro", prompt: "a red fox" }),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code?: string } };
    expect(body.error.code).toBe("C2PA_UNAVAILABLE");
    // Nothing was marked — the contradiction is caught before marking runs.
    expect(calls).toHaveLength(0);
  });

  test("without the c2pa option the route stays byte-for-byte OpenAI-compatible", async () => {
    const signingKey = await makeSigningKey();
    const h = harness({ respond: imagesResponse, signingKey });
    const res = await h.app.fetch(
      post("/v1/images/generations", { model: "draw-pro", prompt: "a red fox" }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["data"]).toEqual([{ b64_json: "AAECAw==" }]);
    expect(JSON.stringify(body)).not.toContain("c2pa_manifest");
  });
});

describe("POST /v1/rerank", () => {
  test("speaks the OpenAI-compatible dialect by default", async () => {
    const h = harness({
      respond: () =>
        json({
          results: [{ index: 1, relevance_score: 0.9 }],
          usage: { prompt_tokens: 12, total_tokens: 12 },
        }),
    });
    const res = await h.app.fetch(
      post("/v1/rerank", {
        model: "rr-large",
        query: "fox",
        documents: ["cat", "fox"],
        top_n: 1,
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["results"]).toEqual([{ index: 1, relevance_score: 0.9 }]);
    expect(h.calls[0]?.url).toBe(`${PROVIDER_URL}/rerank`);
    expect(h.calls[0]?.body).toEqual({
      model: "rr-model",
      query: "fox",
      documents: ["cat", "fox"],
      top_n: 1,
    });
  });

  test("speaks the TEI dialect and normalizes its bare-array answer", async () => {
    const h = harness({
      respond: () => json([{ index: 0, score: 0.75 }]),
    });
    const res = await h.app.fetch(
      post("/v1/rerank", { model: "tei-bge", query: "fox", documents: ["fox"] }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: unknown[] };
    expect(body.results).toEqual([{ index: 0, relevance_score: 0.75 }]);
    // TEI wants `texts` and no `top_n` beyond the document count.
    expect(h.calls[0]?.body).toEqual({
      model: "tei-model",
      query: "fox",
      texts: ["fox"],
      top_n: 1,
    });
  });

  test("accepts a TEI answer under the results key too", async () => {
    const h = harness({
      respond: () => json({ results: [{ index: 0, score: 0.5 }] }),
    });
    const res = await h.app.fetch(
      post("/v1/rerank", { model: "tei-bge", query: "q", documents: ["d"] }),
    );
    expect(
      ((await res.json()) as { results: unknown[] }).results,
    ).toEqual([{ index: 0, relevance_score: 0.5 }]);
  });

  test("validates query, documents and top_n", async () => {
    const h = harness();
    expect(
      (await h.app.fetch(post("/v1/rerank", { model: "rr-x" }))).status,
    ).toBe(400);
    expect(
      (
        await h.app.fetch(
          post("/v1/rerank", { model: "rr-x", query: "q", documents: [] }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await h.app.fetch(
          post("/v1/rerank", {
            model: "rr-x",
            query: "q",
            documents: ["d"],
            top_n: 0,
          }),
        )
      ).status,
    ).toBe(400);
  });
});

describe("governance", () => {
  test("authentication is required on every endpoint", async () => {
    for (const [path, body] of [
      ["/v1/embeddings", { model: "embed-x", input: "x" }],
      ["/v1/images/generations", { model: "draw-pro", prompt: "x" }],
      ["/v1/rerank", { model: "rr-x", query: "q", documents: ["d"] }],
    ] as const) {
      const h = harness({ withAuth: true });
      const res = await h.app.fetch(post(path, body));
      expect(res.status).toBe(401);
      expect(h.calls).toHaveLength(0);
    }
  });

  test("a tenant over its daily budget is rejected with 402", async () => {
    const h = harness({ budgetCap: 1, spent: 5 });
    // The fake middleware sets no tenant, so the shared "default" bucket applies
    // — spend it explicitly through the same tracker the router reads.
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "x" }),
    );
    expect(res.status).toBe(402);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("insufficient_quota");
    expect(h.calls).toHaveLength(0);
  });

  test("records an audit entry and a verifiable receipt per call", async () => {
    const signingKey = await makeSigningKey();
    const h = harness({ signingKey });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "hello" }),
    );
    expect(res.status).toBe(200);

    expect(h.auditEntries).toHaveLength(1);
    expect(h.auditEntries[0]).toMatchObject({
      action: "proxy.embeddings",
      target: "mock/embed-model",
      outcome: "success",
    });

    const stored = receiptsFor(h.receiptStore, h.auditEntries);
    expect(stored).toHaveLength(1);
    const signed = stored[0];
    if (signed === undefined) throw new Error("receipt missing");
    expect(res.headers.get("x-atf-receipt")).toBe(
      signed.payload.receipt_id,
    );
    expect(signed.payload.kind).toBe("proxy_endpoint");
    expect(signed.payload.flow_id).toBe("proxy/embeddings");
    expect(signed.payload.models).toEqual([
      { model: "mock/embed-model", provider: "mock" },
    ]);
    expect(signed.payload.cost.total_tokens).toBe(7);
    // Content never appears in the receipt — only its digest.
    expect(signed.payload.response_hash).toMatch(/^[0-9a-f]{64}$/);
    const decoded = cborDecodeSign1(signed.coseBytes);
    expect(await coseSign1Verify(decoded, signingKey.publicKeyRaw)).toBe(true);
  });

  test("prices the call with the operator pricing overrides", async () => {
    const h = harness({
      budgetCap: 100,
      pricing: { "mock/embed-model": { prompt: 2, completion: 0 } },
    });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "hello" }),
    );
    expect(res.status).toBe(200);
    // 7 prompt tokens at 2 per million, rounded to micro-currency precision.
    expect(h.auditEntries[0]?.details).toMatchObject({ cost: 0.000014 });
    // The same figure lands in the tenant's spend, so the budget really binds.
    expect((await h.costTracker?.check(undefined))?.spent).toBeCloseTo(0.000014, 9);
  });

  test("tokenizes outbound text through the PII vault when enabled", async () => {
    const tokenized: string[] = [];
    const vault = {
      enabled: true,
      tokenize: async (
        _executionId: string,
        _tenantId: string,
        text: string,
      ) => {
        tokenized.push(text);
        return "<PII>";
      },
      getActionSummary: () => undefined,
    } as unknown as PiiVault;
    const h = harness({
      vault,
      respond: () =>
        json({ results: [{ index: 0, relevance_score: 0.4 }] }),
    });
    const res = await h.app.fetch(
      post("/v1/rerank", {
        model: "rr-large",
        query: "secret question",
        documents: ["secret answer"],
      }),
    );
    expect(res.status).toBe(200);
    expect(h.calls[0]?.body).toMatchObject({
      query: "<PII>",
      documents: ["<PII>"],
    });
    expect(tokenized).toEqual(["secret question", "secret answer"]);
  });

  test("an upstream failure is relayed and audited as an error", async () => {
    const h = harness({
      respond: () => json({ error: { message: "rate limited" } }, 429),
    });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "x" }),
    );
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { type: string; code: string } };
    expect(body.error.type).toBe("upstream_error");
    expect(body.error.code).toBe("upstream_status");
    expect(h.auditEntries[0]).toMatchObject({ outcome: "error" });
  });

  test("an unreachable upstream becomes 502", async () => {
    const h = harness({
      respond: () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "x" }),
    );
    expect(res.status).toBe(502);
    expect(
      ((await res.json()) as { error: { code: string } }).error.code,
    ).toBe("unreachable");
  });

  test("a misconfigured provider mapping surfaces as a server error", async () => {
    const h = harness({
      entries: [
        {
          kind: "embeddings",
          match: "embed-*",
          provider: "nope",
          model: "embed-model",
        },
      ],
    });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "x" }),
    );
    expect(res.status).toBe(500);
    expect(
      ((await res.json()) as { error: { code: string } }).error.code,
    ).toBe("unknown_provider");
  });

  test("receipt issuance failure never breaks the request", async () => {
    const h = harness({
      signingKey: {
        privateKey: {} as CryptoKey,
        publicKeyRaw: new Uint8Array(32),
        kid: "broken",
        jwk: {},
      } as unknown as ReceiptSigningKey,
    });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "x" }),
    );
    expect(res.status).toBe(200);
    expect(h.receiptStore.size()).toBe(0);
  });
});

describe("limits", () => {
  test("rejects an oversized input array", async () => {
    const h = harness();
    const tooMany = new Array<string>(PROXY_EMBEDDINGS_MAX_INPUTS + 1).fill("x");
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: tooMany }),
    );
    expect(res.status).toBe(400);
    expect(
      ((await res.json()) as { error: { param?: string } }).error.param,
    ).toBe("input");
    expect(h.calls).toHaveLength(0);
  });

  test("rejects an oversized document list", async () => {
    const h = harness();
    const tooMany = new Array<string>(PROXY_RERANK_MAX_DOCUMENTS + 1).fill("d");
    const res = await h.app.fetch(
      post("/v1/rerank", { model: "rr-large", query: "q", documents: tooMany }),
    );
    expect(res.status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });

  test("caps the image count at the documented maximum", async () => {
    const h = harness({
      respond: () => json({ created: 0, data: [{ url: "https://x/y.png" }] }),
    });
    const atLimit = await h.app.fetch(
      post("/v1/images/generations", {
        model: "draw-pro",
        prompt: "p",
        n: PROXY_IMAGES_MAX_N,
      }),
    );
    expect(atLimit.status).toBe(200);
    const overLimit = await h.app.fetch(
      post("/v1/images/generations", {
        model: "draw-pro",
        prompt: "p",
        n: PROXY_IMAGES_MAX_N + 1,
      }),
    );
    expect(overLimit.status).toBe(400);
  });
});

describe("attestation shape", () => {
  test("the synthetic trace carries the model, usage and error", () => {
    const trace = buildProxyEndpointTrace({
      endpoint: "rerank",
      executionId: "exec-1",
      tenantId: "tenant-a",
      provider: "tei",
      model: "tei-model",
      usage: { promptTokens: 10, completionTokens: 0, totalTokens: 10 },
      cost: 0,
      startedAt: "2026-12-08T10:00:00.000Z",
      finishedAt: "2026-12-08T10:00:01.500Z",
      status: "error",
      errorMessage: "upstream went away",
    });
    expect(trace.flow_id).toBe("proxy/rerank");
    expect(trace.status).toBe("error");
    expect(trace.nodes[0]).toMatchObject({
      node_id: "proxy",
      model: "tei/tei-model",
      latency_ms: 1500,
      error_type: "proxy_upstream",
    });
    expect(trace.errors).toEqual([
      { message: "upstream went away", type: "proxy_upstream" },
    ]);
    // No response view on a failure, so no response hash is invented.
    expect(trace.final_response).toBeUndefined();
    expect(DEFAULT_PROXY_UPSTREAM_TIMEOUT_MS).toBeGreaterThan(0);
  });
});

describe("enablement", () => {
  test("an endpoint that is not enabled answers 404", async () => {
    const h = harness({ endpoints: ["rerank"] });
    const res = await h.app.fetch(
      post("/v1/embeddings", { model: "embed-fast", input: "x" }),
    );
    expect(res.status).toBe(404);
    expect(h.calls).toHaveLength(0);
  });

  test("without any enabled endpoint the router serves nothing", async () => {
    const h = harness({ endpoints: [] });
    for (const [path, body] of [
      ["/v1/embeddings", { model: "embed-x", input: "x" }],
      ["/v1/images/generations", { model: "draw-pro", prompt: "x" }],
      ["/v1/rerank", { model: "rr-x", query: "q", documents: ["d"] }],
    ] as const) {
      const res = await h.app.fetch(post(path, body));
      expect(res.status).toBe(404);
    }
    expect(h.calls).toHaveLength(0);
  });

  test("there is no audio route", async () => {
    const h = harness();
    const res = await h.app.fetch(
      post("/v1/audio/transcriptions", { model: "whisper-1" }),
    );
    expect(res.status).toBe(404);
  });
});
