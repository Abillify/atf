// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Without X-Collection a request works on DEFAULT_COLLECTION. The access check
 * always did; the handlers fell back to a fixed "documents", so the check and the
 * work named different collections.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/index.js";
import type { PostgresClient } from "../src/postgres-client.js";

const TOKEN = "t".repeat(48);
const calls: Array<{ method: string; args: unknown[] }> = [];
const jobs: Array<{ collection?: string }> = [];
let backend: Server;
let server: Server;
let cleanup: () => void;
let base: string;

const listen = async (target: Server): Promise<string> => {
  target.listen(0, "127.0.0.1");
  await new Promise((resolve) => target.once("listening", resolve));
  return `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  // Embedding endpoint and Extract in one: enough for each route to reach the database or the job.
  backend = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url?.includes("/v2/jobs")) {
        jobs.push(JSON.parse(body));
        return json(202, { jobId: "job-1", status: "queued" });
      }
      if (req.url?.includes("/v2/uploads")) {
        if (req.method === "PATCH") {
          res.writeHead(204, { "upload-offset": String(Buffer.byteLength(body)) });
          return res.end();
        }
        return json(req.url.endsWith("/v2/uploads") ? 201 : 200, {
          status: "completed",
          upload_id: "u-1",
          offset: 0,
          sha256: "a".repeat(64),
        });
      }
      const input = (JSON.parse(body || "{}") as { input?: unknown }).input;
      const count = Array.isArray(input) ? input.length : 1;
      json(200, { data: Array.from({ length: count }, (_, index) => ({ index, embedding: [0.6, 0.8] })) });
    });
  });
  const backendUrl = await listen(backend);
  vi.stubEnv("AUTHN_MODE", "token");
  vi.stubEnv("API_TOKEN", TOKEN);
  vi.stubEnv("AUTHZ_ENABLED", "true");
  vi.stubEnv("API_SERVICE_SCOPES", "vectorsearch.read vectorsearch.write vectorsearch.delete");
  vi.stubEnv("LOG_LEVEL", "silent");
  vi.stubEnv("DEFAULT_COLLECTION", "team_docs");
  vi.stubEnv("POSTGRES_URL", "postgres://search:search@127.0.0.1:1/search");
  vi.stubEnv("EMBED_URL", `${backendUrl}/v1`);
  vi.stubEnv("EMBED_MODEL", "stub");
  vi.stubEnv("EMBED_DIMENSIONS", "2");
  vi.stubEnv("CONVERTER_URL", backendUrl);
  const client = new Proxy({} as Record<string, unknown>, {
    get: (_target, name) =>
      async (...args: unknown[]) => {
        calls.push({ method: String(name), args });
        return name === "getCollectionAcl"
          ? { ok: true, result: { allowedUsers: [], allowedGroups: ["staff"] } }
          : { ok: false, error: { code: "DB_ERROR", message: "stub" } };
      },
  }) as unknown as PostgresClient;
  const created = createApp(loadConfig(), client);
  cleanup = created.cleanup;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  cleanup?.();
  for (const target of [server, backend]) {
    target?.closeAllConnections();
    if (target) await new Promise((resolve) => target.close(resolve));
  }
  vi.unstubAllEnvs();
});

beforeEach(() => {
  calls.length = 0;
  jobs.length = 0;
});

const send = (method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body }),
  });

/** Collections named in client calls other than the ACL lookup. */
const worked = () =>
  new Set(
    calls
      .filter((call) => call.method !== "getCollectionAcl")
      .flatMap((call) => call.args)
      .filter((arg) => arg === "documents" || arg === "team_docs" || arg === "named"),
  );

const ROUTES: Array<[string, string, string | undefined, Record<string, string>]> = [
  ["POST", "/search", "question", { "content-type": "text/plain" }],
  ["POST", "/v2/search", JSON.stringify({ query: "question" }), {}],
  ["POST", "/v2/retrieve", JSON.stringify({ question: "question" }), {}],
  ["POST", "/ingest", "a short text", { "content-type": "text/plain", "x-reference": "/a.md" }],
  ["POST", "/ingest-batch", JSON.stringify([{ reference: "/a.md", content: "a short text" }]), {}],
  ["DELETE", "/delete", undefined, { "x-reference": "/a.md" }],
];

describe("DEFAULT_COLLECTION on the REST routes", () => {
  it.each(ROUTES)("%s %s uses it without X-Collection", async (method, path, body, headers) => {
    await send(method, path, body, headers);
    expect(worked()).toEqual(new Set(["team_docs"]));
  });

  it.each(ROUTES)("%s %s still follows X-Collection", async (method, path, body, headers) => {
    await send(method, path, body, { ...headers, "x-collection": "named" });
    expect(worked()).toEqual(new Set(["named"]));
  });

  it("POST /ingest-file names it in the Extract job", async () => {
    const headers = { "content-type": "application/pdf", "x-reference": "/a.pdf" };
    expect((await send("POST", "/ingest-file", "%PDF-1.7", headers)).status).toBe(202);
    expect(jobs[0]?.collection).toBe("team_docs");
  });
});
