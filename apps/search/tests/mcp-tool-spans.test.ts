// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS-22-T10 (ADR 0076 §5): the Search MCP server emits a server-side
 * `tools/call <tool>` span (MCP-server convention, SERVER kind — deliberately
 * not an `execute_tool` name, which would double-count the Runtime's
 * client-side span) per tool dispatch, with the shared outcome model.
 * Uses the in-memory tracer from `@atf/observability/testing` (a real tracer
 * whose OTLP export is captured), so the spans are exactly what an external
 * backend would receive.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import pino from "pino";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createInMemoryTracer } from "@atf/observability/testing";
import { createMcpHandlers } from "../src/handlers/mcp.js";

const logger = pino({ level: process.env.MCP_TEST_LOG_LEVEL ?? "silent" });
const principal = { userId: "alice", userGroups: ["legal"], source: "jwt" as const };

/** A PostgresClient stub good enough for list_collections + list_documents. */
function stubPostgres() {
  return {
    getCollectionAcl: vi.fn(async () => ({
      ok: true,
      result: { allowedUsers: ["alice"], allowedGroups: [] },
    })),
    listCollections: vi.fn(async () => ({
      ok: true,
      result: [
        {
          collection: "documents",
          totalDocs: 2,
          totalChunks: 5,
          vectorSize: 3,
          ftsLanguage: "german",
          sparseEnabled: false,
          quantization: null,
        },
      ],
    })),
    listDocuments: vi.fn(async () => ({
      ok: true,
      result: { documents: [{ ref: "doc-1", title: "T" }], total: 1 },
    })),
  };
}

async function startServer(handlers: ReturnType<typeof createMcpHandlers>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as typeof req & { principal: typeof principal }).principal = principal;
    next();
  });
  app.post("/mcp", handlers.post);
  app.get("/mcp", handlers.get);
  app.delete("/mcp", handlers.delete);
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const client = new Client({ name: "ws22-t10-test", version: "1" }, { capabilities: {} });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)),
  );
  return client;
}
let server: Server;

async function stopServer(client: Client, close: () => void) {
  await client.close();
  close();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

describe("Search MCP tools/call spans (WS-22-T10)", () => {
  let tracerHandle: ReturnType<typeof createInMemoryTracer>;
  let client: Client;
  let closeHandlers: () => void;
  let postgres: ReturnType<typeof stubPostgres>;

  beforeAll(async () => {
    tracerHandle = createInMemoryTracer({ serviceName: "vectorsearch-test" });
    postgres = stubPostgres();
    const handlers = createMcpHandlers({
      embeddingClient: { embed: vi.fn() },
      postgresClient: postgres,
      sparseClient: null,
      queryCache: null,
      logger,
      transactionConfig: { enforcement: "off" },
      authzEnforcement: "off",
      tracer: tracerHandle.tracer,
    } as never);
    closeHandlers = handlers.close;
    client = await startServer(handlers);
  });

  afterAll(async () => {
    await stopServer(client, closeHandlers);
  });

  it("emits a tools/call span with MCP attributes for a successful call", async () => {
    tracerHandle.reset();
    await client.callTool({ name: "list_collections", arguments: {} });
    await tracerHandle.tracer.flush();
    const spans = tracerHandle.spans().filter((s) => s.name.startsWith("tools/call "));
    expect(spans).toHaveLength(1);
    const span = spans[0];
    expect(span.name).toBe("tools/call list_collections");
    expect(span.kind).toBe("server");
    expect(span.attributes["mcp.method.name"]).toBe("tools/call");
    expect(span.attributes["mcp.tool.name"]).toBe("list_collections");
    // Not a GenAI execute_tool span — the Runtime's client side owns that name.
    expect(span.attributes["gen_ai.operation.name"]).toBeUndefined();
    expect(span.attributes["atf.tool.outcome"]).toBe("ok");
    expect(span.status).toBe("ok");
    expect(span.attributes["error.type"]).toBeUndefined();
  });

  it("records error.type and status error for a failed tool result", async () => {
    tracerHandle.reset();
    postgres.listCollections.mockResolvedValueOnce({
      ok: false,
      error: { message: "db down" },
    });
    await client.callTool({ name: "list_collections", arguments: {} });
    await tracerHandle.tracer.flush();
    const span = tracerHandle
      .spans()
      .find((s) => s.name === "tools/call list_collections");
    expect(span).toBeDefined();
    expect(span?.attributes["atf.tool.outcome"]).toBe("error");
    expect(span?.attributes["error.type"]).toBe("_OTHER");
    expect(span?.status).toBe("error");
  });

  it("never writes tool arguments or results into span attributes (canary)", async () => {
    tracerHandle.reset();
    await client.callTool({
      name: "list_documents",
      arguments: { path_prefix: "SECRET-CANARY-7731" },
    });
    await tracerHandle.tracer.flush();
    for (const span of tracerHandle.spans()) {
      const dump = JSON.stringify([span.attributes, span.statusMessage]);
      expect(dump).not.toContain("SECRET-CANARY-7731");
    }
    // The call itself ran — the canary reached the tool, only the span stays clean.
    expect(postgres.listDocuments).toHaveBeenCalled();
  });
});

describe("Search MCP tools/call spans for a policy denial (WS-22-T10)", () => {
  let tracerHandle: ReturnType<typeof createInMemoryTracer>;
  let client: Client;
  let closeHandlers: () => void;

  beforeAll(async () => {
    tracerHandle = createInMemoryTracer({ serviceName: "vectorsearch-test" });
    const handlers = createMcpHandlers({
      embeddingClient: { embed: vi.fn() },
      postgresClient: stubPostgres(),
      sparseClient: null,
      queryCache: null,
      logger,
      transactionConfig: { enforcement: "off" },
      // Principal without a tenant claim → requireAuthorization fails closed.
      authzEnforcement: "required",
      tracer: tracerHandle.tracer,
    } as never);
    closeHandlers = handlers.close;
    client = await startServer(handlers);
  });

  afterAll(async () => {
    await stopServer(client, closeHandlers);
  });

  it("records policy-denied as status ok without error.type", async () => {
    tracerHandle.reset();
    await client
      .callTool({ name: "list_collections", arguments: {} })
      .catch(() => undefined);
    await tracerHandle.tracer.flush();
    const span = tracerHandle
      .spans()
      .find((s) => s.name === "tools/call list_collections");
    expect(span).toBeDefined();
    expect(span?.attributes["atf.tool.outcome"]).toBe("policy-denied");
    // A refusal is not a fault (ADR 0076 §2): no error.type, status stays ok.
    expect(span?.attributes["error.type"]).toBeUndefined();
    expect(span?.status).toBe("ok");
  });
});

describe("Search MCP tools/call spans with tracing disabled", () => {
  let tracerHandle: ReturnType<typeof createInMemoryTracer>;
  let client: Client;
  let closeHandlers: () => void;

  beforeAll(async () => {
    tracerHandle = createInMemoryTracer({
      serviceName: "vectorsearch-test",
      enabled: false,
    });
    const handlers = createMcpHandlers({
      embeddingClient: { embed: vi.fn() },
      postgresClient: stubPostgres(),
      sparseClient: null,
      queryCache: null,
      logger,
      transactionConfig: { enforcement: "off" },
      authzEnforcement: "off",
      tracer: tracerHandle.tracer,
    } as never);
    closeHandlers = handlers.close;
    client = await startServer(handlers);
  });

  afterAll(async () => {
    await stopServer(client, closeHandlers);
  });

  it("produces no spans and still serves the tool call", async () => {
    const result = await client.callTool({ name: "list_collections", arguments: {} });
    expect(result.isError).toBeFalsy();
    await tracerHandle.tracer.flush();
    expect(tracerHandle.spans()).toHaveLength(0);
  });
});
