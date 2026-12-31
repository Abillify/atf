// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Tests for the knowledge view (`src/routes/knowledge.ts`, ADR 0037).
 *
 * Pins the permission (`knowledge:read`, not for viewers), the one-tenant
 * rule, the query allowlist, the operator-read token per upstream audience
 * (and the DPoP proof with a holder), 503 without configuration, upstream
 * failures as 502, the 404 passthrough of a single job and the
 * `knowledge.read` audit entries.
 */
import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { Hono } from "hono";
import type { AppConfig } from "../../config/schema.js";
import {
  createOperatorAuthorizer,
  type AuthorizeResult,
  type OperatorAuthorizer,
} from "../../middleware/operator-rbac.js";
import {
  InMemoryAuditLog,
  type AuditEntry,
  type AuditLog,
} from "../../observability/audit-log.js";
import { DpopHolder } from "../../transaction/dpop.js";
import type { TransactionTokenConfig } from "../../transaction/token.js";
import { createKnowledgeRouter, type KnowledgeRouterDeps } from "../knowledge.js";

const SIGNING_KEY = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const TRANSACTION: TransactionTokenConfig = { issuer: "aiperator", audience: "unused", alg: "EdDSA", signingKeyPem: SIGNING_KEY };
const JOB_ID = "00000000-0000-4000-8000-00000000000a";

function config(over: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    flowsDir: "./flows",
    monitoringTransport: "sse",
    mcpServers: [],
    corsOrigins: [],
    appEnv: "production",
    knowledgeSearchUrl: "http://search.test:8080/",
    knowledgeExtractUrl: "http://extract.test:8090",
    knowledgeSearchAudience: "vectorsearch",
    knowledgeExtractAudience: "extract",
    ...over,
  } as AppConfig;
}

const tokens = createOperatorAuthorizer({
  authRequired: true,
  tokens: [
    { token: "viewer-tok", role: "viewer", name: "vicky" },
    { token: "op-tok", role: "operator", name: "olga" },
  ],
});

function fixedAuthorizer(result: AuthorizeResult): OperatorAuthorizer {
  return {
    rbacEnabled: true,
    async authorize() {
      return result;
    },
  };
}
const tenantOperator = fixedAuthorizer({
  ok: true,
  actor: { name: "olga", role: "operator", via: "jwt", subjects: ["olga@example.com"], tenantId: "tenant-a" },
});

interface Captured {
  url: string;
  headers: Record<string, string>;
}

type Reply = { status?: number; body?: unknown; raw?: string };

/** Upstream stub: routes by path, captures URL and headers. */
function upstream(replies: Record<string, Reply> = {}) {
  const requests: Captured[] = [];
  const defaults: Record<string, Reply> = {
    "/collections": { body: { status: "ok", collections: [{ collection: "handbook", totalDocs: 2 }] } },
    "/collection-stats": { body: { status: "ok", stats: { collection: "handbook", totalDocs: 2, totalChunks: 5 } } },
    "/documents": { body: { status: "ok", documents: [{ reference: "/handbook.pdf" }], count: 1, total: 1 } },
    "/folders": { body: { status: "ok", prefix: "/", depth: 1, folders: [{ path: "/manuals" }], files: 1 } },
    "/summaries": { body: { status: "ok", summaries: [{ reference: "/handbook.pdf" }], count: 1, total: 1 } },
    "/admin/stats": { body: { status: "ok", limit: 100, offset: 0, ingest_stats: [], search_stats: [] } },
    "/v2/jobs": { body: { jobs: [{ jobId: JOB_ID }], limit: 25, offset: 0, total: 1, order: "newest" } },
    "/v2/jobs/summary": { body: { total: 1, byStatus: { completed: 1 } } },
    [`/v2/jobs/${JOB_ID}`]: { body: { jobId: JOB_ID, status: "completed" } },
  };
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url: url.toString(), headers: { ...(init?.headers as Record<string, string>) } });
    const reply = replies[url.pathname] ?? defaults[url.pathname] ?? { status: 404, body: { error: "not found" } };
    if (reply.raw !== undefined) return new Response(reply.raw, { status: reply.status ?? 200 });
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchFn, requests };
}

function buildApp(over: Partial<KnowledgeRouterDeps> = {}) {
  const audit = new InMemoryAuditLog();
  const stub = upstream();
  const deps: KnowledgeRouterDeps = {
    config: config(),
    authRequired: true,
    operatorAuth: tokens,
    auditLog: audit,
    transactionConfig: TRANSACTION,
    fetchFn: stub.fetchFn,
    ...over,
  };
  const app = new Hono();
  app.route("/", createKnowledgeRouter(deps));
  return { app, audit, requests: stub.requests };
}

const get = (app: Hono, path: string, token = "op-tok") =>
  app.request(path, { headers: { Authorization: `Bearer ${token}` } });

describe("GET /monitoring/knowledge/*", () => {
  it("refuses a viewer with 401 and lets an operator read", async () => {
    const { app } = buildApp();
    expect((await get(app, "/monitoring/knowledge/collections?tenant_id=tenant-a", "viewer-tok")).status).toBe(401);
    expect((await get(app, "/monitoring/knowledge/collections?tenant_id=tenant-a", "nope")).status).toBe(401);
    const ok = await get(app, "/monitoring/knowledge/collections?tenant_id=tenant-a");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ tenantId: "tenant-a", collections: [{ collection: "handbook", totalDocs: 2 }] });
  });
  it("lists only collections with documents of the tenant", async () => {
    const search = upstream({
      "/collections": {
        body: {
          status: "ok",
          collections: [
            { collection: "handbook", totalDocs: 2 },
            { collection: "tenant-b-notes", totalDocs: 0 },
            { collection: "no-count" },
          ],
        },
      },
    });
    const { app } = buildApp({ fetchFn: search.fetchFn });
    const res = await get(app, "/monitoring/knowledge/collections?tenant_id=tenant-a");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tenantId: "tenant-a", collections: [{ collection: "handbook", totalDocs: 2 }] });
  });

  it("answers 502 instead of an empty list when Search could not count the documents", async () => {
    const search = upstream({
      "/collections": {
        body: { status: "ok", collections: [{ collection: "handbook", totalDocs: 0, countsUnavailable: true }] },
      },
    });
    const { app, audit } = buildApp({ fetchFn: search.fetchFn });
    const res = await get(app, "/monitoring/knowledge/collections?tenant_id=tenant-a");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { type: "upstream_error", upstreamCode: "COUNTS_UNAVAILABLE" } });
    const [entry] = await audit.list({ actionPrefix: "knowledge.read" });
    expect(entry?.outcome).toBe("error");
  });

  it("requires tenant_id for an identity without a tenant claim", async () => {
    const { app, requests } = buildApp();
    const res = await get(app, "/monitoring/knowledge/documents");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe("invalid_request_error");
    expect((await get(app, `/monitoring/knowledge/documents?tenant_id=${"x".repeat(257)}`)).status).toBe(400);
    expect((await get(app, "/monitoring/knowledge/documents?tenant_id=tenant%0Aa")).status).toBe(400);
    expect(requests).toEqual([]);
  });

  it("reads the tenant of the identity and refuses a different tenant_id with 403", async () => {
    const { app, audit, requests } = buildApp({ operatorAuth: tenantOperator });
    const own = await get(app, "/monitoring/knowledge/summaries");
    expect(own.status).toBe(200);
    expect(((await own.json()) as { tenantId: string }).tenantId).toBe("tenant-a");
    expect((await get(app, "/monitoring/knowledge/summaries?tenant_id=tenant-a")).status).toBe(200);
    const count = requests.length;
    const denied = await get(app, "/monitoring/knowledge/summaries?tenant_id=tenant-b");
    expect(denied.status).toBe(403);
    expect(requests.length).toBe(count);
    const [entry] = await audit.list({ actionPrefix: "knowledge.read" });
    expect(entry).toMatchObject({ outcome: "denied", details: { tenantId: "tenant-a", requestedTenantId: "tenant-b" } });
  });

  it("refuses an unknown query parameter, naming it", async () => {
    const { app, requests } = buildApp();
    const res = await get(app, "/monitoring/knowledge/stats?tenant_id=tenant-a&type=search");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("type");
    expect((await get(app, `/monitoring/knowledge/jobs/${JOB_ID}?tenant_id=tenant-a&include=progress`)).status).toBe(400);
    expect(requests).toEqual([]);
  });

  it("forwards each parameter only to the upstream path that documents it, never tenant_id or token", async () => {
    const { app, requests } = buildApp();
    const res = await get(app, "/monitoring/knowledge/documents?tenant_id=tenant-a&token=x&collection=handbook&path_prefix=%2Fmanuals&limit=10&offset=5&depth=2");
    // The query token is the Runtime's own credential; this request uses the header token.
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      tenantId: "tenant-a",
      documents: [{ reference: "/handbook.pdf" }],
      total: 1,
      folders: [{ path: "/manuals" }],
      files: 1,
    });
    const urls = requests.map((request) => new URL(request.url));
    const documents = urls.find((url) => url.pathname === "/documents");
    const folders = urls.find((url) => url.pathname === "/folders");
    expect(documents?.origin).toBe("http://search.test:8080");
    expect(Object.fromEntries(documents?.searchParams ?? [])).toEqual({ collection: "handbook", path_prefix: "/manuals", limit: "10", offset: "5" });
    expect(Object.fromEntries(folders?.searchParams ?? [])).toEqual({ collection: "handbook", path_prefix: "/manuals", depth: "2" });
    for (const url of urls) {
      expect(url.searchParams.has("tenant_id")).toBe(false);
      expect(url.searchParams.has("token")).toBe(false);
    }
  });

  it("adds collection stats only when a collection is named", async () => {
    const { app, requests } = buildApp();
    const res = await get(app, "/monitoring/knowledge/collections?tenant_id=tenant-a&collection=handbook");
    expect(await res.json()).toMatchObject({ stats: { collection: "handbook", totalChunks: 5 } });
    expect(requests.map((request) => new URL(request.url).pathname).sort()).toEqual(["/collection-stats", "/collections"]);
  });

  it("mints an operator-read token per service audience with the tenant", async () => {
    const { app, requests } = buildApp({ operatorAuth: tenantOperator });
    expect((await get(app, "/monitoring/knowledge/stats")).status).toBe(200);
    expect((await get(app, "/monitoring/knowledge/jobs")).status).toBe(200);
    const claimsFor = (path: string) => {
      const request = requests.find((entry) => new URL(entry.url).pathname === path);
      const bearer = request?.headers.Authorization?.replace(/^Bearer /, "") ?? "";
      expect(decodeProtectedHeader(bearer)).toMatchObject({ alg: "EdDSA", typ: "at+jwt" });
      return decodeJwt(bearer);
    };
    expect(claimsFor("/admin/stats")).toMatchObject({
      aud: "vectorsearch",
      iss: "aiperator",
      purpose: "operator-read",
      tenantId: "tenant-a",
      userId: "olga@example.com",
      agentId: "agent-runtime",
      scopes: ["read"],
      version: "v1",
    });
    expect(claimsFor("/v2/jobs")).toMatchObject({ aud: "extract", purpose: "operator-read", tenantId: "tenant-a" });
    const jobs = requests.filter((entry) => new URL(entry.url).pathname.startsWith("/v2/jobs"));
    expect(jobs.map((entry) => new URL(entry.url).origin)).toEqual(["http://extract.test:8090", "http://extract.test:8090"]);
    expect(jobs[0]?.headers.Authorization).toBe(jobs[1]?.headers.Authorization);
    expect(requests.every((entry) => entry.headers.Accept === "application/json")).toBe(true);
    expect(requests.every((entry) => entry.headers.DPoP === undefined)).toBe(true);
  });

  it("attaches a DPoP proof for the upstream URL when a holder is active", async () => {
    const holder = new DpopHolder();
    const { app, requests } = buildApp({
      transactionConfig: { ...TRANSACTION, dpopJkt: holder.jkt },
      dpopHolder: () => holder,
    });
    expect((await get(app, "/monitoring/knowledge/summaries?tenant_id=tenant-a&limit=5")).status).toBe(200);
    const [request] = requests;
    const proof = request?.headers.DPoP ?? "";
    expect(decodeProtectedHeader(proof).typ).toBe("dpop+jwt");
    expect(decodeJwt(proof)).toMatchObject({ htm: "GET", htu: "http://search.test:8080/summaries" });
    const bearer = request?.headers.Authorization?.replace(/^Bearer /, "") ?? "";
    expect(decodeJwt(bearer).cnf).toEqual({ jkt: await holder.jkt });
  });

  it("answers 503 naming the missing variable", async () => {
    const search = buildApp({ config: config({ knowledgeSearchUrl: undefined }) });
    const res = await get(search.app, "/monitoring/knowledge/collections?tenant_id=tenant-a");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("KNOWLEDGE_SEARCH_URL");
    const extract = buildApp({ config: config({ knowledgeExtractUrl: undefined }) });
    const jobs = await get(extract.app, "/monitoring/knowledge/jobs?tenant_id=tenant-a");
    expect(((await jobs.json()) as { error: { message: string } }).error.message).toContain("KNOWLEDGE_EXTRACT_URL");
    const unsigned = buildApp({ transactionConfig: undefined });
    const noKey = await get(unsigned.app, "/monitoring/knowledge/stats?tenant_id=tenant-a");
    expect(noKey.status).toBe(503);
    expect(((await noKey.json()) as { error: { message: string } }).error.message).toContain("TRANSACTION_SIGNING_KEY");
  });

  it("maps an upstream 500 and invalid JSON to 502 and records the failure", async () => {
    const failing = upstream({ "/summaries": { status: 500, body: { error: "boom", code: "INTERNAL" } } });
    const { app, audit } = buildApp({ fetchFn: failing.fetchFn });
    const res = await get(app, "/monitoring/knowledge/summaries?tenant_id=tenant-a");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { type: "upstream_error", upstreamStatus: 500, upstreamCode: "INTERNAL" } });
    const [entry] = await audit.list({ actionPrefix: "knowledge.read" });
    expect(entry).toMatchObject({ outcome: "error", details: { tenantId: "tenant-a", upstreamStatus: 500 } });
    const garbled = upstream({ "/admin/stats": { raw: "<html>" } });
    const bad = buildApp({ fetchFn: garbled.fetchFn });
    const invalid = await get(bad.app, "/monitoring/knowledge/stats?tenant_id=tenant-a");
    expect(invalid.status).toBe(502);
    const offline = buildApp({ fetchFn: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
    expect((await get(offline.app, "/monitoring/knowledge/stats?tenant_id=tenant-a")).status).toBe(502);
  });

  it("passes a missing job through as 404 and refuses a non-UUID id", async () => {
    const { app } = buildApp();
    const found = await get(app, `/monitoring/knowledge/jobs/${JOB_ID}?tenant_id=tenant-a`);
    expect(await found.json()).toEqual({ tenantId: "tenant-a", job: { jobId: JOB_ID, status: "completed" } });
    const missing = await get(app, "/monitoring/knowledge/jobs/00000000-0000-4000-8000-000000000099?tenant_id=tenant-a");
    expect(missing.status).toBe(404);
    expect((await get(app, "/monitoring/knowledge/jobs/not-a-uuid?tenant_id=tenant-a")).status).toBe(400);
  });

  it("returns the job list with the queue summary", async () => {
    const { app } = buildApp();
    const res = await get(app, "/monitoring/knowledge/jobs?tenant_id=tenant-a&status=active&limit=5");
    expect(await res.json()).toEqual({
      tenantId: "tenant-a",
      jobs: [{ jobId: JOB_ID }],
      total: 1,
      limit: 25,
      offset: 0,
      summary: { total: 1, byStatus: { completed: 1 } },
    });
  });

  it("records a knowledge.read audit entry for a successful read", async () => {
    const { app, audit } = buildApp();
    await get(app, "/monitoring/knowledge/documents?tenant_id=tenant-a&collection=handbook");
    const [entry] = await audit.list({ actionPrefix: "knowledge.read" });
    expect(entry).toMatchObject({
      actor: "olga",
      role: "operator",
      target: "/monitoring/knowledge/documents",
      outcome: "success",
      details: { tenantId: "tenant-a", upstream: ["/documents", "/folders"], resultCount: 1 },
    });
  });

  it("answers 503 AUDIT_UNAVAILABLE when the read cannot be audited", async () => {
    const recorded: AuditEntry[] = [];
    const failingAudit = {
      record: (entry: AuditEntry) => recorded.push(entry),
      recordRequired: async () => {
        throw new Error("audit store down");
      },
    } as unknown as AuditLog;
    const { app } = buildApp({ auditLog: failingAudit });
    const res = await get(app, "/monitoring/knowledge/stats?tenant_id=tenant-a");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "AUDIT_UNAVAILABLE" } });
  });
});
