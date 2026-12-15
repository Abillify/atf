// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-tool approver rules on the caller-scoped approvals plane (ADR 0060,
 * WS05-T15).
 *
 * `GET /v1/approvals/mine` reports the effective rule and the quorum state
 * (`required` / `needed` / `received`), and `POST .../decide` admits the
 * vote under that rule: a partial quorum answers `recorded` and stays
 * pending, a duplicate vote is 409, an ineligible identity is 403 — and the
 * identity compared is ONLY what the auth middleware verified, never the
 * request body.
 */
import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { Hono } from "hono";
import { createApprovalsMineRouter } from "../approvals-mine.js";
import {
  approvalSubjectFields,
  createApprovalGate,
  type ApprovalRegistry,
  type ApprovalRequest,
} from "../../graph/approval-gate.js";
import { AUTH_PRINCIPAL_KEY, TOKEN_KEY, type AuthContext } from "../../middleware/auth.js";
import { InMemoryAuditLog } from "../../observability/audit-log.js";

function ownerKey(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

interface Caller {
  /** Bearer token whose hash owns the approval. */
  token: string;
  /** Verified principal to simulate; absent = bearer-only (unverified plane). */
  principal?: {
    sub: string;
    email?: string;
    groups?: string[];
    tenantId?: string;
    method?: "token" | "api_key";
  };
}

function mount(opts: { auditLog?: InMemoryAuditLog } = {}) {
  const gate = createApprovalGate({ enabled: true, timeoutMs: 60_000 });
  if (gate === undefined) throw new Error("gate disabled");
  const app = new Hono<AuthContext>();
  app.use("*", async (ctx, next) => {
    const t = ctx.req.header("x-test-token");
    if (t !== undefined) ctx.set(TOKEN_KEY, t);
    const sub = ctx.req.header("x-test-sub");
    if (sub !== undefined) {
      const email = ctx.req.header("x-test-email");
      const groupsHeader = ctx.req.header("x-test-groups");
      const tenant = ctx.req.header("x-test-tenant") ?? "acme";
      const isKey = ctx.req.header("x-test-key") === "1";
      ctx.set(AUTH_PRINCIPAL_KEY, {
        method: isKey ? "api_key" : "token",
        verified: true,
        claims: {
          sub,
          ...(email !== undefined ? { email } : {}),
          ...(groupsHeader !== undefined
            ? { groups: groupsHeader.split(",") }
            : {}),
        },
        tenantId: tenant,
      });
    }
    await next();
  });
  app.route(
    "/",
    createApprovalsMineRouter({
      approvalGate: gate,
      ...(opts.auditLog !== undefined ? { auditLog: opts.auditLog } : {}),
    }),
  );
  return { app, gate };
}

function headers(c: Caller): Record<string, string> {
  return {
    "x-test-token": c.token,
    ...(c.principal !== undefined
      ? {
          "x-test-sub": c.principal.sub,
          ...(c.principal.email !== undefined
            ? { "x-test-email": c.principal.email }
            : {}),
          ...(c.principal.groups !== undefined
            ? { "x-test-groups": c.principal.groups.join(",") }
            : {}),
          ...(c.principal.tenantId !== undefined
            ? { "x-test-tenant": c.principal.tenantId }
            : {}),
          ...(c.principal.method === "api_key" ? { "x-test-key": "1" } : {}),
        }
      : {}),
  };
}

function minTwo(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    executionId: "exec-1",
    nodeId: "n1",
    tool: "erp/update_record",
    args: { id: 1 },
    ownerKey: ownerKey("token-a"),
    requesterIds: ["requester@example.com"],
    tenantId: "acme",
    rule: { approvers: { min: 2 }, scopes: [] },
    ...over,
  };
}

async function firstId(gate: ApprovalRegistry): Promise<string> {
  const pending = await gate.listPending();
  const first = pending[0];
  if (first === undefined) throw new Error("expected a pending approval");
  return first.id;
}

async function decide(
  app: Hono<AuthContext>,
  id: string,
  caller: Caller,
  decision: "approved" | "denied",
): Promise<Response> {
  return await app.request(`/v1/approvals/mine/${id}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers(caller) },
    body: JSON.stringify({ decision }),
  });
}

const owner: Caller = { token: "token-a" };
const approverA: Caller = {
  token: "token-a",
  principal: { sub: "sub-a", email: "a@example.org" },
};
const approverB: Caller = {
  token: "token-a",
  principal: { sub: "sub-b", email: "b@example.org" },
};

describe("/v1/approvals/mine approver rules (ADR 0060)", () => {
  test("the list reports the effective rule and the quorum state", async () => {
    const { app, gate } = mount();
    void gate.request(minTwo());
    const res = await app.request("/v1/approvals/mine", {
      headers: headers(owner),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pending: Array<{
        required: { approvers: unknown; scopes: string[] };
        needed: number;
        received: number;
      }>;
    };
    expect(body.pending[0]?.required.approvers).toEqual({ min: 2 });
    expect(body.pending[0]?.needed).toBe(2);
    expect(body.pending[0]?.received).toBe(0);
  });

  test("the first of two approvals is recorded, the second settles", async () => {
    const audit = new InMemoryAuditLog();
    const { app, gate } = mount({ auditLog: audit });
    const decided = gate.request(minTwo());
    const id = await firstId(gate);

    const first = await decide(app, id, approverA, "approved");
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      status: string;
      received: number;
      needed: number;
    };
    expect(firstBody.status).toBe("recorded");
    expect(firstBody.received).toBe(1);
    expect(firstBody.needed).toBe(2);
    // Still pending — the action must not run yet.
    expect((await gate.listPending()).map((p) => p.id)).toContain(id);

    const second = await decide(app, id, approverB, "approved");
    const secondBody = (await second.json()) as {
      status: string;
      received: number;
    };
    expect(secondBody.status).toBe("settled");
    expect(secondBody.received).toBe(2);
    expect((await decided).approved).toBe(true);

    // Evidence (ADR 0060 point 7): the settling audit entry carries the rule
    // and both deciders with their own time.
    const resolve = (await audit.list()).find(
      (r) => r.action === "approvals.resolve" && r.details?.status === "settled",
    );
    expect(resolve).toBeDefined();
    expect(resolve?.details?.rule).toEqual({ approvers: { min: 2 }, scopes: [] });
    const decisions = resolve?.details?.decisions as
      | Array<{ decision: string; at: string }>
      | undefined;
    expect(decisions).toHaveLength(2);
    expect(decisions?.map((d) => d.decision)).toEqual(["approved", "approved"]);
    for (const d of decisions ?? []) expect(Date.parse(d.at)).not.toBeNaN();
  });

  test("a duplicate vote from the same principal is 409 and counts once", async () => {
    const { app, gate } = mount();
    void gate.request(minTwo());
    const id = await firstId(gate);

    expect((await decide(app, id, approverA, "approved")).status).toBe(200);
    const dup = await decide(app, id, approverA, "approved");
    expect(dup.status).toBe(409);
    const list = (await (
      await app.request("/v1/approvals/mine", { headers: headers(owner) })
    ).json()) as { pending: Array<{ received: number }> };
    expect(list.pending[0]?.received).toBe(1);
  });

  test("the requester's verified identity cannot satisfy the quorum (403)", async () => {
    const { app, gate } = mount();
    const requester: Caller = {
      token: "token-a",
      principal: { sub: "sub-requester", email: "requester@example.com" },
    };
    void gate.request(minTwo());
    const id = await firstId(gate);
    const res = await decide(app, id, requester, "approved");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code?: string };
    expect(body.code).toBe("self_not_allowed");
  });

  test("a scope rule refuses an approver without the group and accepts one with it", async () => {
    const { app, gate } = mount();
    const decided = gate.request(
      minTwo({ rule: { approvers: "other", scopes: ["finance"] } }),
    );
    const id = await firstId(gate);

    const without = await decide(app, id, approverA, "approved");
    expect(without.status).toBe(403);
    expect(((await without.json()) as { code?: string }).code).toBe(
      "missing_scope",
    );

    const withScope: Caller = {
      token: "token-a",
      principal: { sub: "sub-c", email: "c@example.org", groups: ["finance"] },
    };
    const ok = await decide(app, id, withScope, "approved");
    expect(ok.status).toBe(200);
    expect((await decided).approved).toBe(true);
  });

  test("a service identity (managed API key) never approves (403)", async () => {
    const { app, gate } = mount();
    void gate.request(minTwo());
    const id = await firstId(gate);
    const service: Caller = {
      token: "token-a",
      principal: { sub: "svc-1", method: "api_key" },
    };
    const res = await decide(app, id, service, "approved");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe(
      "service_identity",
    );
  });

  test("a denial settles immediately, even as the first vote (fail-closed)", async () => {
    const { app, gate } = mount();
    const decided = gate.request(minTwo());
    const id = await firstId(gate);
    const res = await decide(app, id, approverA, "denied");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("settled");
    expect((await decided).approved).toBe(false);
  });

  test("a cross-tenant approver is refused (403 wrong_tenant)", async () => {
    const { app, gate } = mount();
    void gate.request(minTwo());
    const id = await firstId(gate);
    const foreign: Caller = {
      token: "token-a",
      principal: { sub: "sub-x", email: "x@other.example", tenantId: "other" },
    };
    const res = await decide(app, id, foreign, "approved");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe("wrong_tenant");
  });

  test("the vote records the verified subject, not the body (no body identity exists)", async () => {
    const { app, gate } = mount();
    void gate.request(
      minTwo({
        ownerSubject: approvalSubjectFields(
          { sub: "sub-requester" },
          "acme",
        ).approvalSubject,
      }),
    );
    const id = await firstId(gate);
    // Same verified subject as the requester, reached through a different
    // bearer that still owns the approval: the quorum sees the identity and
    // refuses — a body field could never override that.
    const samePerson: Caller = {
      token: "token-a",
      principal: { sub: "sub-requester", tenantId: "acme" },
    };
    const res = await decide(app, id, samePerson, "approved");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code?: string }).code).toBe(
      "self_not_allowed",
    );
  });
});
