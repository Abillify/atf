// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Operator-read tokens (ADR 0037): a Runtime transaction token with
 * `purpose: "operator-read"` reads the job list, the summary and one job,
 * under the token's tenant, and nothing else.
 *
 * The fake store has no row level security, so it is wrapped in a stand-in
 * that filters by the request's database scope the way the RLS policies do.
 * That proves the token's tenant becomes the scope; the policies themselves
 * are proven against PostgreSQL in tenant-rls.integration.test.ts.
 */
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dpopAtHash } from "@atf/security-kit";
import { calculateJwkThumbprint, importPKCS8, SignJWT, type JWK } from "jose";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/index.js";
import type { ExtractStore } from "../src/persistence/index.js";
import { getDbScope } from "../src/tenant-rls.js";
import { createFakeJobStore } from "./job-store-fake.js";
import { loadTestConfig, stubExtractor, stubVisionClient, testLogger } from "./helpers.js";

const API_TOKEN = "f".repeat(40);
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
    iss: "aiperator",
    aud: "extract",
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

let jwksServer: Server;
let jwksUrl = "";
beforeAll(async () => {
  jwksServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ keys: [{ ...publicJwk, alg: "EdDSA", kid: "runtime", use: "sig" }] }));
  });
  jwksServer.listen(0, "127.0.0.1");
  await once(jwksServer, "listening");
  jwksUrl = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}/.well-known/atf-transaction-jwks.json`;
});
afterAll(async () => {
  jwksServer.closeAllConnections();
  await new Promise<void>((resolve) => jwksServer.close(() => resolve()));
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** RLS stand-in: rows of other tenants are invisible under a tenant scope. */
function tenantScopedStore(store: ExtractStore): ExtractStore {
  const visible = (tenant: string | null | undefined): boolean => {
    const scope = getDbScope();
    if (scope === undefined) throw new Error("no database scope established");
    return scope.operator === true || scope.tenantId === tenant;
  };
  return {
    ...store,
    async getJob(id) {
      const row = await store.getJob(id);
      return row !== null && visible(row.created_by_tenant) ? row : null;
    },
    async listJobs(limit, offset, options) {
      const rows = await store.listJobs(1000, 0, options);
      return rows.filter((row) => visible(row.created_by_tenant)).slice(offset, offset + limit);
    },
  };
}

const JOB_A = "00000000-0000-4000-8000-00000000000a";
const JOB_B = "00000000-0000-4000-8000-00000000000b";

async function buildApp(env: Record<string, string>): Promise<string> {
  const fake = createFakeJobStore();
  for (const [id, tenant] of [[JOB_A, "tenant-a"], [JOB_B, "tenant-b"]] as const) {
    await fake.createJob({
      id,
      reference: `docs/handbook-${tenant}.pdf`,
      source_sha256: "0".repeat(64),
      created_by_subject: "uploader@example.com",
      created_by_tenant: tenant,
    });
  }
  const config = loadTestConfig({
    AUTHN_MODE: "token",
    AUTHZ_ENABLED: "true",
    TENANT_ISOLATION_ENABLED: "true",
    API_TOKEN,
    API_SERVICE_SCOPES: "extract.convert extract.ingest",
    API_SERVICE_TENANT_ID: "tenant-service",
    TRANSACTION_JWKS_URI: jwksUrl,
    ...env,
  });
  const created = createApp(config, {
    logger: testLogger,
    vision: stubVisionClient(),
    extractor: stubExtractor(),
    probeBinary: vi.fn(async () => ({ available: true, version: "stub" })),
    store: tenantScopedStore(fake),
  });
  const server = created.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(async () => {
    created.cleanup();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("operator-read tokens on the Extract job reads", () => {
  it("lists only the token tenant's jobs on GET /v2/jobs", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true" });
    const res = await request(base).get("/v2/jobs").set("Authorization", `Bearer ${await operatorToken()}`);
    expect(res.status).toBe(200);
    expect((res.body.jobs as Array<{ jobId: string }>).map((job) => job.jobId)).toEqual([JOB_A]);
    const other = await request(base)
      .get("/v2/jobs")
      .set("Authorization", `Bearer ${await operatorToken({ tenantId: "tenant-b" })}`);
    expect((other.body.jobs as Array<{ jobId: string }>).map((job) => job.jobId)).toEqual([JOB_B]);
  });

  it("answers GET /v2/jobs/summary", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true" });
    const res = await request(base).get("/v2/jobs/summary").set("Authorization", `Bearer ${await operatorToken()}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("byStatus");
  });

  it("reads one job of the token tenant and answers 404 for another tenant's job", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true" });
    const bearer = `Bearer ${await operatorToken()}`;
    const own = await request(base).get(`/v2/jobs/${JOB_A}`).set("Authorization", bearer);
    expect(own.status).toBe(200);
    expect(own.body.jobId).toBe(JOB_A);
    const foreign = await request(base).get(`/v2/jobs/${JOB_B}`).set("Authorization", bearer);
    expect(foreign.status).toBe(404);
  });

  const REFUSED: Array<[string, string]> = [
    ["GET", `/v2/jobs/${JOB_A}/figures`],
    ["GET", `/v2/jobs/${JOB_A}/document`],
    ["POST", "/v2/jobs"],
    ["POST", `/v2/jobs/${JOB_A}/cancel`],
    ["POST", "/v1/convert"],
    ["GET", "/v2/uploads/00000000-0000-4000-8000-000000000001"],
  ];
  it.each(REFUSED)("refuses the token on %s %s with 403", async (method, path) => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true" });
    const bearer = `Bearer ${await operatorToken()}`;
    const res =
      method === "GET"
        ? await request(base).get(path).set("Authorization", bearer)
        : await request(base).post(path).set("Authorization", bearer).send({});
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "OPERATOR_READ_NOT_ALLOWED" });
  });

  it("refuses the token everywhere when OPERATOR_READ_ENABLED is off", async () => {
    const base = await buildApp({});
    const bearer = `Bearer ${await operatorToken()}`;
    for (const path of ["/v2/jobs", "/v2/jobs/summary", `/v2/jobs/${JOB_A}`]) {
      const res = await request(base).get(path).set("Authorization", bearer);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: "OPERATOR_READ_NOT_ALLOWED" });
    }
  });

  it("refuses a token minted for another audience with 401", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true" });
    const res = await request(base)
      .get("/v2/jobs")
      .set("Authorization", `Bearer ${await operatorToken({ aud: "vectorsearch" })}`);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: "TOKEN_INVALID" });
  });

  it("refuses a lifetime above 300 seconds", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true" });
    const now = Math.floor(Date.now() / 1000);
    const res = await request(base)
      .get("/v2/jobs")
      .set("Authorization", `Bearer ${await operatorToken({ iat: now, exp: now + 301 })}`);
    expect(res.status).toBe(401);
  });

  it("follows TRANSACTION_MAX_TTL_SECONDS for the longest lifetime", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true", TRANSACTION_MAX_TTL_SECONDS: "900" });
    const now = Math.floor(Date.now() / 1000);
    const res = await request(base)
      .get("/v2/jobs")
      .set("Authorization", `Bearer ${await operatorToken({ iat: now, exp: now + 600 })}`);
    expect(res.status).toBe(200);
  });

  it("refuses an unbound token with TRANSACTION_REQUIRE_BINDING=true", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true", TRANSACTION_REQUIRE_BINDING: "true" });
    const res = await request(base).get("/v2/jobs").set("Authorization", `Bearer ${await operatorToken()}`);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: "BINDING_MISMATCH" });
  });

  it("accepts a DPoP-bound token with a proof for this request", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true", TRANSACTION_REQUIRE_BINDING: "true" });
    const bound = await operatorToken({ cnf: { jkt: await calculateJwkThumbprint(dpopJwk) } });
    const res = await request(base)
      .get("/v2/jobs")
      .set("Authorization", `Bearer ${bound}`)
      .set("DPoP", await dpopProof(bound, `${base}/v2/jobs`));
    expect(res.status).toBe(200);
    expect((res.body.jobs as Array<{ jobId: string }>).map((job) => job.jobId)).toEqual([JOB_A]);
  });

  it("refuses a DPoP-bound token whose proof is missing or signed by another key", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true" });
    const bound = await operatorToken({ cnf: { jkt: await calculateJwkThumbprint(dpopJwk) } });
    const missing = await request(base).get("/v2/jobs").set("Authorization", `Bearer ${bound}`);
    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({ code: "BINDING_MISMATCH" });
    const otherJwk = createPublicKey(publicKey).export({ format: "jwk" }) as JWK;
    const foreign = await request(base)
      .get("/v2/jobs")
      .set("Authorization", `Bearer ${bound}`)
      .set("DPoP", await dpopProof(bound, `${base}/v2/jobs`, privateKey, otherJwk));
    expect(foreign.status).toBe(401);
    expect(foreign.body).toMatchObject({ code: "BINDING_MISMATCH" });
  });

  it.each([
    ["true", 200],
    ["false", 401],
  ])("with TRUST_PROXY=%s a proof for the https address of a TLS proxy gets %i", async (trustProxy, status) => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true", TRUST_PROXY: trustProxy });
    const bound = await operatorToken({ cnf: { jkt: await calculateJwkThumbprint(dpopJwk) } });
    const res = await request(base)
      .get("/v2/jobs")
      .set("Host", "extract.example.com")
      .set("X-Forwarded-Proto", "https")
      .set("Authorization", `Bearer ${bound}`)
      .set("DPoP", await dpopProof(bound, "https://extract.example.com/v2/jobs"));
    expect(res.status).toBe(status);
  });

  it("keeps the static API token on its own scopes", async () => {
    const base = await buildApp({ OPERATOR_READ_ENABLED: "true" });
    const res = await request(base).get("/v2/jobs").set("Authorization", `Bearer ${API_TOKEN}`);
    expect(res.status).toBe(403);
    expect(res.body.code).not.toBe("OPERATOR_READ_NOT_ALLOWED");
  });
});
