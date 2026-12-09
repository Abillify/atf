// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Four-eyes separation on the caller-scoped approvals plane
 * (`APPROVAL_REQUIRE_DIFFERENT_APPROVER`).
 *
 * Every request to `/v1/approvals/mine/:id/decide` matches the caller's
 * bearer hash against the approval's `ownerKey`, so a hit proves the decider
 * is the same principal that triggered the execution. With the flag on, an
 * `approved` decision must be refused (403) while the approval stays pending
 * for a different principal; a `denied` decision stays allowed because
 * refusing is fail-closed. With the flag off (default), behaviour is unchanged.
 */
import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { Hono } from "hono";
import { createApprovalsMineRouter } from "../approvals-mine.js";
import { createApprovalGate } from "../../graph/approval-gate.js";
import { TOKEN_KEY, type AuthContext } from "../../middleware/auth.js";
import type {
  ApprovalRegistry,
  ApprovalRequest,
} from "../../graph/approval-gate.js";

function mount(requireDifferentApprover: boolean): {
  app: Hono<AuthContext>;
  gate: ApprovalRegistry;
} {
  const gate = createApprovalGate({ enabled: true, timeoutMs: 60_000 });
  if (gate === undefined) throw new Error("gate disabled");
  const app = new Hono<AuthContext>();
  app.use("*", async (ctx, next) => {
    const t = ctx.req.header("x-test-token");
    if (t !== undefined) ctx.set(TOKEN_KEY, t);
    await next();
  });
  app.route(
    "/",
    createApprovalsMineRouter({
      approvalGate: gate,
      ...(requireDifferentApprover ? { requireDifferentApprover: true } : {}),
    }),
  );
  return { app, gate };
}

function ownerKey(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function req(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    executionId: "exec-1",
    nodeId: "n1",
    tool: "handbook/update_record",
    args: { id: 1 },
    ...over,
  };
}

async function decide(
  app: Hono<AuthContext>,
  id: string,
  decision: "approved" | "denied",
  token: string,
): Promise<Response> {
  return app.request(`/v1/approvals/mine/${id}/decide`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-test-token": token },
    body: JSON.stringify({ decision }),
  });
}

describe("/v1/approvals/mine four-eyes separation", () => {
  test("with the flag on, the triggering caller cannot approve (403, stays pending)", async () => {
    const { app, gate } = mount(true);
    const decided = gate.request(req({ ownerKey: ownerKey("token-a") }));
    const pending = (await gate.listPending())[0];
    if (pending === undefined) throw new Error("expected a pending approval");

    const res = await decide(app, pending.id, "approved", "token-a");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain("APPROVAL_REQUIRE_DIFFERENT_APPROVER");

    // The approval must remain pending for a different principal, and the
    // blocked attempt must not have resolved the gate promise.
    expect((await gate.listPending()).map((p) => p.id)).toContain(pending.id);
    let settled = false;
    void decided.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  test("with the flag on, the triggering caller may still deny (fail-closed)", async () => {
    const { app, gate } = mount(true);
    const decided = gate.request(req({ ownerKey: ownerKey("token-a") }));
    const pending = (await gate.listPending())[0];
    if (pending === undefined) throw new Error("expected a pending approval");

    const res = await decide(app, pending.id, "denied", "token-a");
    expect(res.status).toBe(200);
    const outcome = await decided;
    expect(outcome.approved).toBe(false);
  });

  test("with the flag off (default), the caller may still approve — unchanged behaviour", async () => {
    const { app, gate } = mount(false);
    const decided = gate.request(req({ ownerKey: ownerKey("token-a") }));
    const pending = (await gate.listPending())[0];
    if (pending === undefined) throw new Error("expected a pending approval");

    const res = await decide(app, pending.id, "approved", "token-a");
    expect(res.status).toBe(200);
    const outcome = await decided;
    expect(outcome.approved).toBe(true);
  });

  test("with the flag on, an unknown or foreign id still answers 404 before the 403", async () => {
    const { app, gate } = mount(true);
    void gate.request(req({ ownerKey: ownerKey("token-a") }));
    const res = await decide(app, "does-not-exist", "approved", "token-b");
    expect(res.status).toBe(404);
    const foreign = (await gate.listPending())[0];
    if (foreign === undefined) throw new Error("expected a pending approval");
    const resForeign = await decide(
      app,
      foreign.id,
      "approved",
      "token-b",
    );
    expect(resForeign.status).toBe(404);
  });
});
