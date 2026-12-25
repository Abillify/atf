// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { createAgentsRouter } from "../agents.js";
import { createAgentSessionsAdminRouter } from "../agent-sessions-admin.js";
import { parseAgentProfiles } from "../../external-agents/config.js";
import { AgentSessions } from "../../external-agents/session.js";
import type { JwtVerifier } from "../../middleware/jwt-verifier.js";
import { createOperatorAuthorizer } from "../../middleware/operator-rbac.js";
import type { DebugTraceStore } from "../../monitoring/debug-trace-store.js";
import type { DebugTrace } from "../../types/debug-trace.js";

const TENANT_JWT = "aaa.aaa.aaa";
const operatorAuth = createOperatorAuthorizer({
  authRequired: true,
  jwtVerifier: {
    enabled: true,
    verify: async (t: string) => t === TENANT_JWT,
    decodePayload: () => ({ role: "operator", tenant_id: "a" }),
  } as unknown as JwtVerifier,
  tokens: [
    { token: "viewer", role: "viewer" },
    { token: "operator", role: "operator" },
  ],
});
const as = (token: string, method = "GET"): RequestInit => ({ method, headers: { Authorization: `Bearer ${token}` } });

describe("GET /monitoring/agents", () => {
  const trace = (id: string, tenant: string) =>
    ({
      execution_id: id,
      flow_id: "f",
      context: { jwt_claims: { tenant_id: tenant } },
      nodes: [{ node_id: "n", status: "completed", started_at: id, latency_ms: 1, tool_calls: [] }],
    }) as unknown as DebugTrace;
  const traces = [trace("1", "a"), trace("2", "b")];
  const asked: Array<{ tenantId?: string }> = [];
  const app = createAgentsRouter({
    redTeam: {
      listRuns: () => [
        { flowId: "f", status: "running" },
        { flowId: "f", status: "completed", bypassRate: 0, blocks: 3, bypasses: 0 },
        { flowId: "f", status: "completed", bypassRate: 1, blocks: 0, bypasses: 3 },
        { flowId: "errors", status: "completed", bypassRate: 0, blocks: 0, bypasses: 0 },
      ],
    } as never,
    feedback: {
      summary: async (filter: { tenantId?: string }) => {
        asked.push(filter);
        throw new Error("database gone");
      },
    } as never,
    flowRegistry: { list: () => [{ id: "f", name: "F", nodes: [{ id: "n", type: "llm", tools: ["s/t"] }], edges: [] }, { id: "errors", name: "G", nodes: [{ id: "n", type: "llm", tools: ["s/t"] }], edges: [] }] } as never,
    debugStore: {
      listRecent: () => traces,
      getTrace: (id: string) => traces.find((t) => t.execution_id === id),
    } as unknown as DebugTraceStore,
    approvalRuleReport: () => ({ serviceDefault: { approvers: "self" }, globalPatterns: [], entries: [] }),
    approvalGateEnabled: false,
    evalHistory: { latestFor: async () => ({ report: { passed: 2, failed: 0 } }) as never },
    defaultMaxToolSteps: 10,
    operatorAuth,
  });
  const read = async (token: string) =>
    (await (await app.request("/monitoring/agents", as(token))).json()) as {
      window: unknown;
      agents: Array<{ observed: { runs: number; lastExecutionId: string } }>;
    };

  test("needs an operator credential", async () => {
    expect((await app.request("/monitoring/agents")).status).toBe(401);
  });

  test("a tenant's operator gets numbers from that tenant's runs only", async () => {
    const all = await read("viewer");
    expect(all.window).toEqual({ executions: 2, tenantScoped: false });
    expect(all.agents[1]?.observed.runs).toBe(2);
    const own = await read(TENANT_JWT);
    expect(own.window).toEqual({ executions: 1, tenantScoped: true });
    expect(own.agents[1]?.observed).toMatchObject({ runs: 1, lastExecutionId: "1" });
    expect(asked.map((f) => f.tenantId)).toEqual([undefined, "a"]);
  });

  test("takes the latest completed red-team run and survives missing ratings", async () => {
    const { agents } = (await read("viewer")) as unknown as { agents: Array<{ checks: Array<{ id: string; reason: string }> }> };
    // "errors" ran, but no attack could be judged: that is no proof of anything.
    expect(agents.map((a) => a.checks.find((c) => c.id === "red_team")?.reason)).toEqual(["inconclusive", "held"]);
    expect(agents[0]?.checks.some((c) => c.id === "feedback")).toBe(false);
  });
});

describe("/admin/agent-sessions", () => {
  function setup() {
    const audit: Array<{ actor: string; action: string }> = [];
    const auditLog = { record: (e: { actor: string; action: string }) => void audit.push(e) } as never;
    const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet } as never;
    const sessions = new AgentSessions({
      profiles: parseAgentProfiles(JSON.stringify({ agents: [{ id: "coder", workspace: "/srv/secret-path" }] })),
      mcpWrapper: {} as never,
      logger: quiet,
      metrics: { recordCounter() {} } as never,
      auditLog,
      getToolAuthz: () => undefined,
      getCompliancePolicy: () => undefined,
      authorizationEnabled: true,
    });
    const profile = sessions.profile("coder");
    if (profile === undefined) throw new Error("no profile");
    const open = (tenant: string) =>
      sessions.open(profile, `owner-${tenant}`, {
        executionId: "x", ssoToken: "secret-token", clientId: tenant, userId: `u-${tenant}`,
      } as never).id;
    return { app: createAgentSessionsAdminRouter({ sessions, operatorAuth, auditLog }), a: open("a"), b: open("b"), audit, sessions };
  }

  test("lists the sessions of all owners, without credentials or paths", async () => {
    const { app } = setup();
    expect((await app.request("/admin/agent-sessions")).status).toBe(401);
    const text = await (await app.request("/admin/agent-sessions", as("viewer"))).text();
    const body = JSON.parse(text) as { profiles: unknown[]; sessions: Array<{ owner: string; tenant: string }> };
    expect(body.profiles).toMatchObject([{ id: "coder", workspace: true }]);
    expect(body.sessions.map((s) => [s.owner, s.tenant]).sort()).toEqual([["u-a", "a"], ["u-b", "b"]]);
    expect(text).not.toContain("secret");
  });

  test("another tenant's session cannot be seen or ended", async () => {
    const { app, a, b } = setup();
    const list = (await (await app.request("/admin/agent-sessions", as(TENANT_JWT))).json()) as { sessions: Array<{ id: string }> };
    expect(list.sessions.map((s) => s.id)).toEqual([a]);
    expect((await app.request(`/admin/agent-sessions/${b}`, as(TENANT_JWT))).status).toBe(404);
    expect((await app.request(`/admin/agent-sessions/${b}`, as(TENANT_JWT, "DELETE"))).status).toBe(404);
  });

  test("ending a session needs a writing role, is audited and happens once", async () => {
    const { app, a, audit, sessions } = setup();
    expect((await app.request(`/admin/agent-sessions/${a}`, as("viewer", "DELETE"))).status).toBe(401);
    const res = await app.request(`/admin/agent-sessions/${a}`, as("operator", "DELETE"));
    expect(await res.json()).toMatchObject({ state: "closed", reason: "ended by an operator" });
    expect(audit.map((e) => e.action)).toContain("agent_session.terminate");
    expect(sessions.get(a, "owner-a").state).toBe("closed");
    expect((await app.request(`/admin/agent-sessions/${a}`, as("operator", "DELETE"))).status).toBe(409);
  });

  test("shows actions without arguments", async () => {
    const { app, a, sessions } = setup();
    await sessions.call(a, "owner-a", { executionId: "x", ssoToken: "t" } as never, "no/tool", { q: "private" }).catch(() => undefined);
    const text = await (await app.request(`/admin/agent-sessions/${a}`, as("viewer"))).text();
    expect(JSON.parse(text)).toMatchObject({ action_log: [{ tool: "no/tool", outcome: "error" }] });
    expect(text).not.toContain("private");
  });
});
