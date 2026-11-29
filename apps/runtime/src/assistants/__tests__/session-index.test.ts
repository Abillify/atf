// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { afterEach, describe, expect, test } from "bun:test";
import { decodeJwt } from "jose";
import { McpAssistantSessionIndex } from "../session-index.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import { createCapabilityDocument } from "../../transaction/capabilities.js";
import { getTransactionOrchestrator } from "../../transaction/orchestrator.js";

const scope = { tenantId: "tenant-a", userId: "user-a", assistantId: "assistant-a" };

function wrapper(calls: Array<{ server: string; tool: string; args: Record<string, unknown>; token: string }>): McpWrapperService {
  return {
    callTool: async (server: string, tool: string, args: Record<string, unknown>, context: { ssoToken: string }) => {
      calls.push({ server, tool, args, token: context.ssoToken });
      return { content: { ok: true } };
    },
  } as unknown as McpWrapperService;
}

describe("McpAssistantSessionIndex", () => {
  test("ingests events with a tenant/user/assistant/conversation scope", async () => {
    const calls: Array<{ server: string; tool: string; args: Record<string, unknown>; token: string }> = [];
    const index = new McpAssistantSessionIndex(wrapper(calls));
    await index.ingestEvent({
      scope,
      conversationId: "conversation-a",
      documentId: "event-1",
      content: "private assistant event",
      kind: "event",
      sequence: 7,
      token: "caller-token",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ server: "vectorsearch", tool: "ingest", token: "caller-token" });
    expect(calls[0]?.args).toMatchObject({
      collection: "assistant_sessions",
      reference: "event-1",
      requesting_user: "user-a",
      metadata: { tenant_id: "tenant-a", user_id: "user-a", assistant_id: "assistant-a", conversation_id: "conversation-a", sequence: 7 },
    });
  });

  test("uses hybrid search and never widens the scope", async () => {
    const calls: Array<{ server: string; tool: string; args: Record<string, unknown>; token: string }> = [];
    const index = new McpAssistantSessionIndex(wrapper(calls));
    await index.search({ scope, query: "project status", conversationId: "conversation-a", token: "caller-token" });
    expect(calls[0]?.args).toMatchObject({
      collection: "assistant_sessions",
      query: "project status",
      requesting_user: "user-a",
      hybrid: true,
      filter: { tenant_id: "tenant-a", user_id: "user-a", assistant_id: "assistant-a", conversation_id: "conversation-a" },
    });
  });

  // Contract with Vectorsearch: collection names become `vc_<name>` tables and
  // are validated by COLLECTION_NAME_RE in apps/search/src/collection-ddl.ts.
  // A hyphen there is rejected with INVALID_COLLECTION_NAME, which previously
  // made every default projection fail. Duplicated rather than imported: the
  // runtime must not depend on the search app.
  test("default collection name satisfies the Vectorsearch collection rule", async () => {
    const COLLECTION_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;
    const calls: Array<{ server: string; tool: string; args: Record<string, unknown>; token: string }> = [];
    const index = new McpAssistantSessionIndex(wrapper(calls));
    await index.search({ scope, query: "x", token: "caller-token" });
    const collection = calls[0]?.args["collection"];
    expect(typeof collection).toBe("string");
    expect(COLLECTION_NAME_RE.test(String(collection))).toBe(true);
  });
});

const TRANSACTION_ENV_KEYS = [
  "AGENT_TRANSACTION_SECRET",
  "AGENT_TRANSACTION_ENFORCEMENT",
  "AGENT_TRANSACTION_AUDIENCES",
  "TRANSACTION_SIGNING_ALG",
  "TRANSACTION_SIGNING_KEY",
  "REDIS_URL",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of TRANSACTION_ENV_KEYS) savedEnv[key] = process.env[key];

afterEach(() => {
  for (const key of TRANSACTION_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/**
 * A distinct secret per test matters: `getTransactionOrchestrator()` caches its
 * singleton (and therefore its in-memory ledger and budget) by signing key.
 */
function configureTransaction(secret: string, audiences: Record<string, string>): void {
  process.env.AGENT_TRANSACTION_SECRET = secret;
  process.env.AGENT_TRANSACTION_AUDIENCES = JSON.stringify(audiences);
  delete process.env.REDIS_URL;
}

const v1Capabilities = createCapabilityDocument({
  issuer: "vectorsearch",
  audience: "vectorsearch-service",
});

type RecordedCall = {
  server: string;
  tool: string;
  args: Record<string, unknown>;
  token: string;
  executionId: string;
  invocationId?: string;
  transaction?: { token: string };
};

function transactionWrapper(
  calls: RecordedCall[],
  overrides: Partial<McpWrapperService> = {},
): McpWrapperService {
  return {
    ...overrides,
    callTool: async (
      server: string,
      tool: string,
      args: Record<string, unknown>,
      context: { ssoToken: string; executionId: string },
      opts?: { invocationId?: string; transaction?: { token: string } },
    ) => {
      calls.push({
        server,
        tool,
        args,
        token: context.ssoToken,
        executionId: context.executionId,
        ...(opts?.invocationId !== undefined ? { invocationId: opts.invocationId } : {}),
        ...(opts?.transaction !== undefined ? { transaction: opts.transaction } : {}),
      });
      return { content: { hits: [{ text: "private session hit" }] } };
    },
  } as unknown as McpWrapperService;
}

describe("McpAssistantSessionIndex transaction protocol", () => {
  test("binds the exchanged subject and skips session binding for token exchange peers", async () => {
    configureTransaction("a".repeat(32), { vectorsearch: "vectorsearch-service" });
    const calls: RecordedCall[] = [];
    const index = new McpAssistantSessionIndex(
      transactionWrapper(calls, {
        getTransactionCapabilities: async () => v1Capabilities,
        forwardsCallerSession: () => false,
        targetSubject: async () => "exchanged-subject",
      }),
    );

    await index.ingestEvent({
      scope,
      conversationId: "conversation-a",
      documentId: "event-1",
      content: "private assistant event",
      kind: "event",
      sequence: 1,
      token: "caller-token",
    });

    const envelope = decodeJwt(calls[0]?.transaction?.token ?? "");
    expect(envelope).toMatchObject({
      userId: "exchanged-subject",
      tenantId: "tenant-a",
      aud: "vectorsearch-service",
      purpose: "vectorsearch/ingest",
    });
    // The projection context carries no authenticated session id, so the
    // envelope must not claim one the peer cannot resolve.
    expect(envelope).not.toHaveProperty("sessionId");
    // The peer keys its replay ledger on `invocationId`, which must be the same
    // id the wrapper was called with.
    expect(envelope.invocationId).toBe(calls[0]?.invocationId);
  });

  test("keeps the caller subject for forwardAuthToken peers", async () => {
    configureTransaction("b".repeat(32), { vectorsearch: "vectorsearch-service" });
    const calls: RecordedCall[] = [];
    const index = new McpAssistantSessionIndex(
      transactionWrapper(calls, { getTransactionCapabilities: async () => v1Capabilities }),
    );

    await index.search({ scope, query: "project status", token: "caller-token" });

    expect(decodeJwt(calls[0]?.transaction?.token ?? "")).toMatchObject({ userId: "user-a" });
  });

  test("uses a unique execution id per dispatch so the budget cannot be exhausted", async () => {
    configureTransaction("c".repeat(32), { vectorsearch: "vectorsearch-service" });
    const calls: RecordedCall[] = [];
    const index = new McpAssistantSessionIndex(
      transactionWrapper(calls, { getTransactionCapabilities: async () => v1Capabilities }),
    );

    await index.search({ scope, query: "first", token: "caller-token" });
    await index.search({ scope, query: "second", token: "caller-token" });

    const [first, second] = calls;
    if (first === undefined || second === undefined) throw new Error("expected two dispatches");
    expect(first.executionId).toMatch(/^session-search:/u);
    expect(first.executionId).not.toBe(second.executionId);
    expect(first.invocationId).not.toBe(second.invocationId);
  });

  test("records only the outcome in ledger evidence, never session content", async () => {
    const secret = "d".repeat(32);
    configureTransaction(secret, { vectorsearch: "vectorsearch-service" });
    const calls: RecordedCall[] = [];
    const index = new McpAssistantSessionIndex(
      transactionWrapper(calls, { getTransactionCapabilities: async () => v1Capabilities }),
    );

    await index.search({ scope, query: "quarterly forecast", token: "caller-token" });

    const invocationId = calls[0]?.invocationId;
    if (invocationId === undefined) throw new Error("expected an invocation id");
    const record = await getTransactionOrchestrator()?.ledger.get(invocationId);
    const summary = JSON.stringify((record as { resultEvidence?: { summary?: string } } | undefined)?.resultEvidence ?? {});
    expect(summary).toContain("projected");
    expect(summary).not.toContain("private session hit");
    expect(summary).not.toContain("quarterly forecast");
  });

  test("fails closed instead of downgrading to a legacy call when enforcement is required", async () => {
    configureTransaction("e".repeat(32), { vectorsearch: "vectorsearch-service" });
    process.env.AGENT_TRANSACTION_ENFORCEMENT = "required";
    const calls: RecordedCall[] = [];
    // A legacy peer advertises nothing: the projection must fail, not fall back
    // to an unauthenticated call.
    const index = new McpAssistantSessionIndex(transactionWrapper(calls));

    await expect(
      index.ingestEvent({
        scope,
        conversationId: "conversation-a",
        documentId: "event-1",
        content: "private assistant event",
        kind: "event",
        sequence: 1,
        token: "caller-token",
      }),
    ).rejects.toThrow(/required.*did not advertise/u);
    expect(calls).toHaveLength(0);
  });
});
