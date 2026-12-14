// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * MCP approval elicitation on the stateful transports (ADR 0044, WS05-T26).
 *
 * With `policies.approval.elicitation` on and a client that declared the
 * elicitation form capability, an APPROVAL_REQUIRED tool call answers with an
 * `elicitation/create` form instead of an unanswered rejection. The answer is
 * resolved through the same store and checks as `approvals/resolve`:
 *  - `self` (or no rule): the requester's accept approves or denies and, on
 *    approval, executes the action with the minted one-shot token.
 *  - a rule other than `self` (WS05-T26): the elicited principal is always
 *    the requester, so an approve is rejected (`self_not_allowed`) — the
 *    quorum is shown, never fulfilled in this session; a deny still wins.
 *  - decline/cancel and every failure path leave the pending entry open.
 *  - `requireDifferentApprover: true` or the switch off → no elicitation.
 */
import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AuthContext } from "../../src/auth/context.ts";
import { GovernanceConfigSchema } from "../../src/config/schema.ts";
import { MonitorBus } from "../../src/monitor/events.ts";
import { createMcpServer } from "../../src/mcp/server.ts";
import { MemoryPendingApprovalStore } from "../../src/mcp/pending-approval-store.ts";

const SECRET = "elicitation-test-secret-0123456789";

function context(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    method: "static",
    subject: "requester@example.test",
    username: "requester",
    scopes: ["tools:read", "tools:write"],
    claims: {},
    tenantId: "acme",
    headers: {},
    rawToken: "not-a-secret",
    ...overrides,
  };
}

/** A write tool that records how often it actually executed. */
function fakeRegistry(executions: { count: number }) {
  const executor = {
    definition: {
      name: "send_invoice",
      inputSchema: {
        type: "object",
        properties: { id: { type: "integer" } },
        additionalProperties: false,
      },
    },
    execute: async () => {
      executions.count += 1;
      return { content: [{ type: "text" as const, text: "invoice sent" }] };
    },
  };
  return {
    list: () => [executor.definition],
    get: (name: string) => (name === "send_invoice" ? executor : undefined),
    getReal: (name: string) => (name === "send_invoice" ? executor : undefined),
    requiredScopesOf: () => [],
    accessOf: () => "write" as const,
    typeOf: () => "database",
  };
}

function policies(over: Record<string, unknown> = {}) {
  return GovernanceConfigSchema.parse({
    defaultEffect: "allow",
    approval: { secret: SECRET, ttlMs: 300_000, elicitation: true, ...over },
    rules: [
      {
        effect: "approval",
        match: { tool: "send_invoice" },
        ...(over.ruleApproval !== undefined
          ? { approval: over.ruleApproval }
          : {}),
      },
    ],
  });
}

interface Harness {
  client: Client;
  store: MemoryPendingApprovalStore;
  executions: { count: number };
  elicitations: Record<string, unknown>[];
  /** The pending entries created during the run (mutated in place). */
  created: { status: string; token?: string; decisions?: unknown[] }[];
}

/**
 * Wire an SDK client (declaring the form capability) to a `createMcpServer`
 * instance over linked in-memory transports. The client answers every
 * elicitation with `answer`; each request's params are recorded.
 */
async function harness(
  cfg: ReturnType<typeof policies>,
  answer: (params: Record<string, unknown>) => {
    action: "accept" | "decline" | "cancel";
    content?: Record<string, string>;
  },
  ctx: AuthContext = context(),
): Promise<Harness> {
  const executions = { count: 0 };
  const store = new MemoryPendingApprovalStore(300_000, 10);
  // `list()` only reports still-pending entries; capture every created entry
  // (the store mutates it in place on `markResolved`) for settled assertions.
  const created: Harness["created"] = [];
  const createOriginal = store.create.bind(store);
  store.create = ((...args: Parameters<MemoryPendingApprovalStore["create"]>) =>
    createOriginal(...args).then((entry) => {
      created.push(entry);
      return entry;
    })) as MemoryPendingApprovalStore["create"];
  const server = createMcpServer(ctx, "session-1", {
    serverConfig: { name: "test-gate", version: "0.0.0" } as never,
    registry: fakeRegistry(executions) as never,
    bus: new MonitorBus(50),
    policies: cfg,
    pendingApprovalStore: store,
  });
  const elicitations: Record<string, unknown>[] = [];
  const client = new Client(
    { name: "elicit-test", version: "0.0.0" },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    const params = request.params as unknown as Record<string, unknown>;
    elicitations.push(params);
    return answer(params);
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, store, executions, elicitations, created };
}

const approve = () => ({ action: "accept" as const, content: { decision: "approve" } });
const deny = () => ({ action: "accept" as const, content: { decision: "deny" } });
const decline = () => ({ action: "decline" as const });

const CALL = { name: "send_invoice", arguments: { id: 7 } };

async function callTool(client: Client) {
  return (await client.callTool(CALL)) as {
    isError?: boolean;
    content: { text?: string }[];
  };
}

describe("approval elicitation (ADR 0044, WS05-T26)", () => {
  it("offers no elicitation when the switch is off", async () => {
    const h = await harness(
      policies({ elicitation: false }),
      () => approve(),
    );
    const result = await callTool(h.client);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Approval required");
    expect(h.elicitations).toHaveLength(0);
    expect(h.executions.count).toBe(0);
  });

  it("offers no elicitation under requireDifferentApprover (ADR 0044 decision 2)", async () => {
    const h = await harness(
      policies({ requireDifferentApprover: true }),
      () => approve(),
    );
    const result = await callTool(h.client);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Approval required");
    expect(h.elicitations).toHaveLength(0);
    expect(h.executions.count).toBe(0);
  });

  it("self rule + approve executes the action with the minted token", async () => {
    const h = await harness(policies({ ruleApproval: { approvers: "self" } }), () => approve());
    const result = await callTool(h.client);
    expect(h.elicitations).toHaveLength(1);
    expect(String(h.elicitations[0]?.message)).toContain(
      "You requested this action and may approve or deny it yourself.",
    );
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("invoice sent");
    expect(h.executions.count).toBe(1);
    expect(h.created).toHaveLength(1);
    expect(h.created[0]?.status).toBe("approved");
    expect(h.created[0]?.token).toBeString();
    // A settled entry is gone from the operator listing (pending only).
    const { approvals } = await h.store.list("acme", () => true);
    expect(approvals).toHaveLength(0);
  });

  it("legacy flow (no rule declared) + approve executes too", async () => {
    const h = await harness(policies(), () => approve());
    const result = await callTool(h.client);
    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.text).toContain("invoice sent");
    expect(h.executions.count).toBe(1);
  });

  it("self rule + deny settles the request as denied without executing", async () => {
    const h = await harness(policies({ ruleApproval: { approvers: "self" } }), () => deny());
    const result = await callTool(h.client);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Approval denied");
    expect(h.executions.count).toBe(0);
    expect(h.created[0]?.status).toBe("denied");
  });

  it("decline leaves the pending approval open (ADR 0044 decision 3)", async () => {
    const h = await harness(policies({ ruleApproval: { approvers: "self" } }), () => decline());
    const result = await callTool(h.client);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("declined");
    expect(result.content[0]?.text).toContain("stays open");
    expect(h.executions.count).toBe(0);
    const { approvals } = await h.store.list("acme", () => true);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.status).toBe("pending");
  });

  it("rule other + approve: own voice rejected, quorum shown not fulfilled (WS05-T26)", async () => {
    const h = await harness(policies({ ruleApproval: { approvers: "other" } }), () => approve());
    const result = await callTool(h.client);
    expect(h.elicitations).toHaveLength(1);
    expect(String(h.elicitations[0]?.message)).toContain(
      "must be granted by someone other than the requester",
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "you can deny it but not approve it",
    );
    expect(result.content[0]?.text).toContain("stays open");
    expect(h.executions.count).toBe(0);
    const { approvals } = await h.store.list("acme", () => true);
    expect(approvals[0]?.status).toBe("pending");
    expect(approvals[0]?.decisions ?? []).toHaveLength(0);
  });

  it("rule {min:2} + approve: own voice recorded but quorum stays pending", async () => {
    // A second principal would be needed; the requester's own approve is
    // rejected by admitGateVote, so nothing is recorded and the entry stays
    // open with the quorum shown.
    const h = await harness(
      policies({ ruleApproval: { approvers: { min: 2 } } }),
      () => approve(),
    );
    const result = await callTool(h.client);
    expect(String(h.elicitations[0]?.message)).toContain("needs 2 distinct approvers");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(
      "you can deny it but not approve it",
    );
    expect(h.executions.count).toBe(0);
    const { approvals } = await h.store.list("acme", () => true);
    expect(approvals[0]?.status).toBe("pending");
  });

  it("rule other + deny still wins (fail-closed deny)", async () => {
    const h = await harness(policies({ ruleApproval: { approvers: "other" } }), () => deny());
    const result = await callTool(h.client);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Approval denied");
    expect(h.executions.count).toBe(0);
    expect(h.created[0]?.status).toBe("denied");
  });

  it("a client without the form capability never gets an elicitation", async () => {
    const executions = { count: 0 };
    const server = createMcpServer(context(), "session-2", {
      serverConfig: { name: "test-gate", version: "0.0.0" } as never,
      registry: fakeRegistry(executions) as never,
      bus: new MonitorBus(50),
      policies: policies({ ruleApproval: { approvers: "self" } }),
      pendingApprovalStore: new MemoryPendingApprovalStore(300_000, 10),
    });
    const plain = new Client(
      { name: "plain", version: "0.0.0" },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      plain.connect(clientTransport),
    ]);
    const result = (await plain.callTool(CALL)) as {
      isError?: boolean;
      content: { text?: string }[];
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Approval required");
    expect(executions.count).toBe(0);
  });
});
