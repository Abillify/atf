// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The batch worker creates a collection with the first staged batch, so the
 * collection does not exist yet while a writer creates, stages, polls, commits
 * or aborts the first revision. The access check in front of those routes must
 * let the request through instead of answering 404 COLLECTION_NOT_FOUND.
 */

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/index.js";
import type { PostgresClient } from "../src/postgres-client.js";

const TOKEN = "t".repeat(48);
let aclError = "COLLECTION_NOT_FOUND";
let server: Server;
let cleanup: () => void;
let base: string;

beforeAll(async () => {
  vi.stubEnv("AUTHN_MODE", "token");
  vi.stubEnv("API_TOKEN", TOKEN);
  // Without authorization the access check lets everything through.
  vi.stubEnv("AUTHZ_ENABLED", "true");
  vi.stubEnv("API_SERVICE_SCOPES", "vectorsearch.read vectorsearch.write vectorsearch.delete");
  vi.stubEnv("LOG_LEVEL", "silent");
  // Required by the configuration; the client below is a stub.
  vi.stubEnv("POSTGRES_URL", "postgres://search:search@127.0.0.1:1/search");
  vi.stubEnv("EMBED_URL", "http://127.0.0.1:1/v1");
  vi.stubEnv("EMBED_MODEL", "stub");
  // Mounts POST /ingest-file.
  vi.stubEnv("CONVERTER_URL", "http://127.0.0.1:1");
  // Only the ACL lookup matters; whatever a handler calls afterwards fails.
  const client = new Proxy({} as Record<string, unknown>, {
    get: (_target, name) =>
      name === "getCollectionAcl"
        ? async () => ({ ok: false, error: { code: aclError, message: "x" } })
        : async () => ({ ok: false, error: { code: "DB_ERROR", message: "stub" } }),
  }) as unknown as PostgresClient;
  const created = createApp(loadConfig(), client);
  cleanup = created.cleanup;
  server = created.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  cleanup?.();
  if (server) await new Promise((resolve) => server.close(resolve));
  vi.unstubAllEnvs();
});

async function call(method: string, path: string) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "x-collection": "new_collection",
      "content-type": path.startsWith("/v2/assets") ? "image/png" : "application/json",
    },
    ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
  });
  const body = (await response.json().catch(() => ({}))) as { code?: string };
  return { status: response.status, code: body.code };
}

const REVISION = "/v2/documents/doc-1/revisions/00000000-0000-4000-8000-000000000001";
const WRITER_ROUTES = [
  ["POST", "/v2/documents/doc-1/revisions"],
  ["PUT", `${REVISION}/batches/0`],
  ["GET", REVISION],
  ["POST", `${REVISION}/segments/0/commit`],
  ["POST", `${REVISION}/commit`],
  ["POST", `${REVISION}/heartbeat`],
  ["DELETE", REVISION],
  ["PUT", `/v2/assets/${"a".repeat(64)}`],
  ["POST", "/v2/sources/identify"],
  ["POST", "/ingest-file"],
] as const;

describe("writing the first revision of a new collection", () => {
  it.each(WRITER_ROUTES)("%s %s passes the access check", async (method, path) => {
    aclError = "COLLECTION_NOT_FOUND";
    const { status, code } = await call(method, path);
    expect(code).not.toBe("COLLECTION_NOT_FOUND");
    expect(code).not.toBe("INVALID_COLLECTION_NAME");
    expect([401, 403]).not.toContain(status);
  });

  it.each(WRITER_ROUTES)("%s %s still fails closed when the ACL cannot be read", async (method, path) => {
    aclError = "DB_ERROR";
    expect((await call(method, path)).status).toBe(403);
  });

  it("still answers 404 when a document is read from an unknown collection", async () => {
    aclError = "COLLECTION_NOT_FOUND";
    for (const path of ["/v2/documents/doc-1", "/v2/documents/doc-1/sources"]) {
      expect(await call("GET", path)).toEqual({
        status: 404,
        code: "COLLECTION_NOT_FOUND",
      });
    }
    expect(await call("POST", `${REVISION}/confirm`)).toEqual({ status: 404, code: "COLLECTION_NOT_FOUND" });
  });
});
