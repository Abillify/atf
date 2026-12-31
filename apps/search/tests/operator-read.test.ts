// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Operator-read tokens (ADR 0037): a Runtime transaction token with
 * `purpose: "operator-read"` is the Bearer credential on the six knowledge
 * read routes only, carries the tenant, and is refused everywhere else.
 * With TEST_POSTGRES_URL set, a two-tenant case proves the token's tenant
 * reaches the database queries.
 */
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dpopAtHash } from "@atf/security-kit";
import { calculateJwkThumbprint, importPKCS8, SignJWT, type JWK } from "jose";
import { Pool } from "pg";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "../src/access-scope.js";
import { collectionTableName } from "../src/collection-ddl.js";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/index.js";
import { createPostgresClient, type PostgresClient } from "../src/postgres-client.js";

const API_TOKEN = "t".repeat(48);
const ISSUER = "aiperator";
const AUDIENCE = "vectorsearch";
const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const publicJwk = createPublicKey(publicKey).export({ format: "jwk" }) as Record<string, unknown>;

async function operatorToken(claims: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    version: "v1",
    executionId: "operator-read:test",
    invocationId: crypto.randomUUID(),
    userId: "operator@example.com",
    tenantId: "tenant-a",
    agentId: "agent-runtime",
    scopes: ["read"],
    groups: [],
    purpose: "operator-read",
    budget: {},
    delegationChain: [],
    trace: {},
    iss: ISSUER,
    aud: AUDIENCE,
    iat: now,
    exp: now + 60,
    jti: crypto.randomUUID(),
    ...claims,
  })
    .setProtectedHeader({ alg: "EdDSA", typ: "at+jwt", kid: "runtime" })
    .sign(await importPKCS8(privateKey, "EdDSA"));
}

/** The Runtime's DPoP key: binds a token with `cnf.jkt` and signs the proof. */
const dpopKey = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const dpopJwk = createPublicKey(dpopKey.publicKey).export({ format: "jwk" }) as JWK;

async function dpopProof(accessToken: string, htu: string, privateKeyPem = dpopKey.privateKey, jwk = dpopJwk): Promise<string> {
  return new SignJWT({ htm: "GET", htu, iat: Math.floor(Date.now() / 1000), jti: crypto.randomUUID(), ath: dpopAtHash(accessToken) })
    .setProtectedHeader({ typ: "dpop+jwt", alg: "EdDSA", jwk } as Parameters<SignJWT["setProtectedHeader"]>[0])
    .sign(await importPKCS8(privateKeyPem, "EdDSA"));
}

const listen = async (target: Server): Promise<string> => {
  target.listen(0, "127.0.0.1");
  await new Promise((resolve) => target.once("listening", resolve));
  return `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
};
const close = async (target: Server | undefined) => {
  if (!target) return;
  target.closeAllConnections();
  await new Promise((resolve) => target.close(resolve));
};

let jwksServer: Server;
let jwksUrl = "";

function stubBaseEnv(extra: Record<string, string>) {
  vi.stubEnv("AUTHN_MODE", "token");
  vi.stubEnv("API_TOKEN", API_TOKEN);
  vi.stubEnv("AUTHZ_ENABLED", "true");
  vi.stubEnv("API_SERVICE_SCOPES", "vectorsearch.read vectorsearch.write vectorsearch.delete");
  vi.stubEnv("LOG_LEVEL", "silent");
  vi.stubEnv("EMBED_URL", "http://127.0.0.1:1/v1");
  vi.stubEnv("EMBED_MODEL", "stub");
  vi.stubEnv("EMBED_DIMENSIONS", "8");
  vi.stubEnv("TRANSACTION_JWKS_URI", jwksUrl);
  vi.stubEnv("TRANSACTION_ISSUER", ISSUER);
  vi.stubEnv("TRANSACTION_AUDIENCE", AUDIENCE);
  for (const [name, value] of Object.entries(extra)) vi.stubEnv(name, value);
}

async function startApp(
  client: PostgresClient,
  env: Record<string, string>,
): Promise<{ base: string; stop: () => Promise<void> }> {
  stubBaseEnv(env);
  const created = createApp(loadConfig(), client);
  vi.unstubAllEnvs();
  const server = created.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: async () => {
      created.cleanup();
      await close(server);
    },
  };
}

beforeAll(async () => {
  jwksServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [{ ...publicJwk, alg: "EdDSA", kid: "runtime", use: "sig" }] }));
  });
  jwksUrl = `${await listen(jwksServer)}/.well-known/atf-transaction-jwks.json`;
});
afterAll(async () => {
  await close(jwksServer);
});

describe("operator-read tokens on the knowledge read routes", () => {
  const calls: Array<{ method: string; scope: AccessScope | undefined }> = [];
  const scopeOf = (args: unknown[]): AccessScope | undefined =>
    args.find((arg): arg is AccessScope => typeof arg === "object" && arg !== null && "principal" in arg);
  const results: Record<string, unknown> = {
    getCollectionAcl: { allowedUsers: [], allowedGroups: [] },
    listCollections: [
      { collection: "handbook", allowedUsers: [], allowedGroups: [], totalDocs: 1, totalChunks: 3 },
      { collection: "restricted", allowedUsers: ["someone-else@example.com"], allowedGroups: [], totalDocs: 2, totalChunks: 4 },
    ],
    listDocuments: { documents: [{ reference: "/handbook.pdf", title: "Handbook" }], total: 1 },
    listFolders: { prefix: "/", depth: 1, folders: [], files: 1 },
    getSummaries: { summaries: [], total: 0 },
    getCollectionStats: { collection: "handbook", totalDocs: 1, totalChunks: 3, pathPrefix: null },
    getIngestStats: [],
    getSearchStats: [],
  };
  const client = new Proxy({} as Record<string, unknown>, {
    get: (_target, name) =>
      async (...args: unknown[]) => {
        calls.push({ method: String(name), scope: scopeOf(args) });
        return String(name) in results
          ? { ok: true, result: results[String(name)] }
          : { ok: false, error: { code: "DB_ERROR", message: "stub" } };
      },
  }) as unknown as PostgresClient;

  let enabled: { base: string; stop: () => Promise<void> };
  let disabled: { base: string; stop: () => Promise<void> };
  beforeAll(async () => {
    enabled = await startApp(client, { OPERATOR_READ_ENABLED: "true", TENANT_ISOLATION_ENABLED: "true", DEFAULT_TENANT_ID: "tenant-service", POSTGRES_URL: "postgres://search:search@127.0.0.1:1/search" });
    disabled = await startApp(client, { POSTGRES_URL: "postgres://search:search@127.0.0.1:1/search" });
  });
  afterAll(async () => {
    await enabled?.stop();
    await disabled?.stop();
  });
  beforeEach(() => {
    calls.length = 0;
  });

  const send = async (base: string, method: string, path: string, bearer: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const READ_ROUTES: Array<[string, string]> = [
    ["/collections", "listCollections"],
    ["/collection-stats?collection=handbook", "getCollectionStats"],
    ["/documents?collection=handbook", "listDocuments"],
    ["/folders?collection=handbook", "listFolders"],
    ["/summaries?collection=handbook", "getSummaries"],
    ["/admin/stats?collection=handbook", "getIngestStats"],
  ];
  it.each(READ_ROUTES)("accepts the token on GET %s and scopes the read to the token's tenant", async (path, method) => {
    const res = await send(enabled.base, "GET", path, await operatorToken());
    expect(res.status).toBe(200);
    const call = calls.find((entry) => entry.method === method);
    expect(call?.scope?.tenantId).toBe("tenant-a");
    expect(call?.scope?.principal.source).toBe("operator-read");
    expect(call?.scope?.userId).toBe("operator@example.com");
    expect(call?.scope?.service).toBe(false);
  });

  it("takes the tenant from the token", async () => {
    const res = await send(enabled.base, "GET", "/documents?collection=handbook", await operatorToken({ tenantId: "tenant-b" }));
    expect(res.status).toBe(200);
    expect(calls.find((entry) => entry.method === "listDocuments")?.scope?.tenantId).toBe("tenant-b");
  });

  it("uses DEFAULT_TENANT_ID like every other principal when tenant isolation is off", async () => {
    const single = await startApp(client, { OPERATOR_READ_ENABLED: "true", POSTGRES_URL: "postgres://search:search@127.0.0.1:1/search" });
    try {
      const res = await send(single.base, "GET", "/documents?collection=handbook", await operatorToken());
      expect(res.status).toBe(200);
      expect(calls.find((entry) => entry.method === "listDocuments")?.scope?.tenantId).toBe("default");
    } finally {
      await single.stop();
    }
  });

  it("lists only the collections the operator may see on GET /collections", async () => {
    const res = await send(enabled.base, "GET", "/collections", await operatorToken());
    const body = (await res.json()) as { collections: Array<{ collection: string }> };
    expect(body.collections.map((entry) => entry.collection)).toEqual(["handbook"]);
  });

  it("keeps GET /collections a global-admin route for every other credential", async () => {
    const res = await send(enabled.base, "GET", "/collections", API_TOKEN);
    expect(res.status).toBe(403);
    expect(calls.some((entry) => entry.method === "listCollections")).toBe(false);
  });

  it("keeps the static API token working on the read routes", async () => {
    const res = await send(enabled.base, "GET", "/documents?collection=handbook", API_TOKEN);
    expect(res.status).toBe(200);
  });

  const REFUSED: Array<[string, string, unknown]> = [
    ["POST", "/search", { query: "handbook" }],
    ["POST", "/ingest", { reference: "/handbook.pdf", content: "text" }],
    ["DELETE", "/collections/handbook", undefined],
    ["POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
    ["GET", "/document?collection=handbook&reference=%2Fhandbook.pdf", undefined],
    ["GET", "/documents/content?collection=handbook&path_prefix=%2F", undefined],
    ["GET", "/summary?collection=handbook&reference=%2Fhandbook.pdf", undefined],
  ];
  it.each(REFUSED)("refuses the token on %s %s with 403", async (method, path, body) => {
    const res = await send(enabled.base, method, path, await operatorToken(), body);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "OPERATOR_READ_NOT_ALLOWED" });
    expect(calls.filter((entry) => entry.method !== "getCollectionAcl")).toEqual([]);
  });

  it("refuses the token on the read routes when OPERATOR_READ_ENABLED is off", async () => {
    for (const [path] of READ_ROUTES) {
      const res = await send(disabled.base, "GET", path, await operatorToken());
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "OPERATOR_READ_NOT_ALLOWED" });
    }
    expect(calls).toEqual([]);
  });

  it("refuses a token minted for another audience with 401", async () => {
    const res = await send(enabled.base, "GET", "/documents?collection=handbook", await operatorToken({ aud: "extract" }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "TOKEN_INVALID" });
  });

  it("accepts a DPoP-bound token with a proof for this request", async () => {
    const bound = await operatorToken({ cnf: { jkt: await calculateJwkThumbprint(dpopJwk) } });
    const res = await fetch(`${enabled.base}/documents?collection=handbook`, {
      headers: { authorization: `Bearer ${bound}`, dpop: await dpopProof(bound, `${enabled.base}/documents`) },
    });
    expect(res.status).toBe(200);
    expect(calls.find((entry) => entry.method === "listDocuments")?.scope?.tenantId).toBe("tenant-a");
  });

  it("refuses a DPoP-bound token whose proof is missing or signed by another key", async () => {
    const bound = await operatorToken({ cnf: { jkt: await calculateJwkThumbprint(dpopJwk) } });
    const missing = await send(enabled.base, "GET", "/documents?collection=handbook", bound);
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ code: "BINDING_MISMATCH" });
    const foreign = await fetch(`${enabled.base}/documents?collection=handbook`, {
      headers: {
        authorization: `Bearer ${bound}`,
        dpop: await dpopProof(bound, `${enabled.base}/documents`, privateKey, publicJwk as JWK),
      },
    });
    expect(foreign.status).toBe(401);
    expect(await foreign.json()).toMatchObject({ code: "BINDING_MISMATCH" });
    expect(calls.some((entry) => entry.method === "listDocuments")).toBe(false);
  });

  it.each([
    ["true", 200],
    ["false", 401],
  ])("with TRUST_PROXY=%s a proof for the https address of a TLS proxy gets %i", async (trustProxy, status) => {
    const proxied = await startApp(client, { OPERATOR_READ_ENABLED: "true", TENANT_ISOLATION_ENABLED: "true", DEFAULT_TENANT_ID: "tenant-service", POSTGRES_URL: "postgres://search:search@127.0.0.1:1/search", TRUST_PROXY: trustProxy });
    try {
      const bound = await operatorToken({ cnf: { jkt: await calculateJwkThumbprint(dpopJwk) } });
      const res = await fetch(`${proxied.base}/documents?collection=handbook`, {
        headers: {
          authorization: `Bearer ${bound}`,
          "x-forwarded-proto": "https",
          "x-forwarded-host": "search.example.com",
          dpop: await dpopProof(bound, "https://search.example.com/documents"),
        },
      });
      expect(res.status).toBe(status);
    } finally {
      await proxied.stop();
    }
  });

  it("refuses a token without tenant with 403", async () => {
    const res = await send(enabled.base, "GET", "/documents?collection=handbook", await operatorToken({ tenantId: undefined }));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "TENANT_REQUIRED" });
  });

  it("fails startup when enabled without TRANSACTION_JWKS_URI", () => {
    stubBaseEnv({ OPERATOR_READ_ENABLED: "true", POSTGRES_URL: "postgres://search:search@127.0.0.1:1/search", TRANSACTION_JWKS_URI: "" });
    try {
      expect(() => loadConfig()).toThrow(/OPERATOR_READ_ENABLED=true requires TRANSACTION_JWKS_URI/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

const CONNECTION = process.env.TEST_POSTGRES_URL;
const describeIfPg = CONNECTION ? describe : describe.skip;

describeIfPg("operator-read tenant scoping (real postgres)", () => {
  const stamp = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const collection = `oprd_${stamp}`;
  const table = collectionTableName(collection);
  const tenantA = `oprd-a-${stamp}`;
  const tenantB = `oprd-b-${stamp}`;
  let pool: Pool;
  let pg: PostgresClient;
  let app: { base: string; stop: () => Promise<void> };
  beforeAll(async () => {
    pool = new Pool({ connectionString: CONNECTION });
    pg = createPostgresClient({ connectionString: CONNECTION ?? "", logger: pino({ level: "silent" }), statsFlushIntervalMs: 3_600_000 });
    const ensured = await pg.ensureCollection(collection, 8);
    expect(ensured.ok).toBe(true);
    await pool.query(
      `INSERT INTO "${table}" (tenant_id, reference, base_ref, is_latest, content, vector, ts_search)
       VALUES ($1, '/handbook.pdf', '/handbook.pdf', TRUE, 'handbook text', $2::vector, to_tsvector('simple', 'handbook text'))`,
      [tenantA, JSON.stringify([1, 0, 0, 0, 0, 0, 0, 0])],
    );
    // A registry row whose table is gone must not zero the other collections' counts.
    await pool.query(`INSERT INTO vs_collection_config (collection_table) VALUES ($1)`, [`${table}_gone`]);
    app = await startApp(pg, { OPERATOR_READ_ENABLED: "true", TENANT_ISOLATION_ENABLED: "true", DEFAULT_TENANT_ID: "tenant-service", POSTGRES_URL: CONNECTION ?? "" });
  }, 60_000);
  afterAll(async () => {
    await app?.stop();
    await pool?.query(`DROP TABLE IF EXISTS "${table}" CASCADE`).catch(() => {});
    await pool?.query(`DELETE FROM vs_collection_config WHERE collection_table = ANY($1)`, [[table, `${table}_gone`]]).catch(() => {});
    await pg?.close();
    await pool?.end();
  });
  const read = async (tenantId: string, path: string) => {
    const res = await fetch(`${app.base}${path}`, {
      headers: { authorization: `Bearer ${await operatorToken({ tenantId })}` },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, unknown>;
  };
  it("shows a tenant its own documents and another tenant none", async () => {
    const own = await read(tenantA, `/documents?collection=${collection}`);
    expect(own["total"]).toBe(1);
    const foreign = await read(tenantB, `/documents?collection=${collection}`);
    expect(foreign["total"]).toBe(0);
    expect(foreign["documents"]).toEqual([]);
  });
  it("counts only the token tenant's documents in GET /collections", async () => {
    const pick = (body: Record<string, unknown>) =>
      (body["collections"] as Array<{ table: string; totalDocs: number }>).find((entry) => entry.table === table);
    expect(pick(await read(tenantA, "/collections"))?.totalDocs).toBe(1);
    expect((await read(tenantA, "/collections"))["collections"]).toContainEqual(
      expect.objectContaining({ table: `${table}_gone`, totalDocs: 0 }),
    );
    expect(pick(await read(tenantB, "/collections"))?.totalDocs ?? 0).toBe(0);
  });
});
