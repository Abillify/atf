// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Operator view of the sessions of external agents (ADR 0049, experimental).
 *
 *   GET    /admin/agent-sessions      profiles and all sessions [monitoring:read]
 *   GET    /admin/agent-sessions/:id  one session with its actions [monitoring:read]
 *   DELETE /admin/agent-sessions/:id  ends it for its owner [monitoring:write]
 *
 * A separate router for the reason `assistants-admin.ts` gives: the `/v1` routes
 * derive the owner from the caller, these span owners. An operator can look and
 * stop, but not open a session or act in one. Arguments and results of actions
 * are not returned; they are in the receipts. An operator whose verified token
 * names a tenant sees the sessions of that tenant only.
 *
 * Sessions live in one process, so behind several replicas this shows the
 * sessions of the replica that answered.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { AgentSessionError, type AgentSessions } from "../external-agents/session.js";
import {
  createOperatorAuthorizer,
  type OperatorAuthorizer,
  type OperatorPermission,
} from "../middleware/operator-rbac.js";
import type { AuditLog } from "../observability/audit-log.js";

export interface AgentSessionsAdminRouterDeps {
  sessions: AgentSessions;
  authRequired?: boolean;
  operatorAuth?: OperatorAuthorizer;
  auditLog?: Pick<AuditLog, "record">;
}

export function createAgentSessionsAdminRouter(deps: AgentSessionsAdminRouterDeps): Hono {
  const router = new Hono();
  const { sessions } = deps;
  const operatorAuth =
    deps.operatorAuth ?? createOperatorAuthorizer({ authRequired: deps.authRequired ?? false });

  const guard = async (ctx: Context, permission: OperatorPermission) => {
    const r = await operatorAuth.authorize(
      ctx.req.header("Authorization"),
      ctx.req.query("token"),
      permission,
    );
    return r.ok ? (r.actor ?? { name: "operator", role: "admin" as const, tenantId: undefined }) : null;
  };
  const unauthorized = (ctx: Context) =>
    ctx.json(
      { error: { message: "Unauthorized operator access.", type: "authentication_error" } },
      401,
    );
  const failed = (ctx: Context, err: unknown): Response => {
    if (!(err instanceof AgentSessionError)) throw err;
    return ctx.json({ error: { message: err.message, type: "invalid_request_error" } }, err.status);
  };

  router.get("/admin/agent-sessions", async (ctx) => {
    const actor = await guard(ctx, "monitoring:read");
    if (actor === null) return unauthorized(ctx);
    return ctx.json({
      profiles: sessions.profileViews(),
      sessions: sessions.listAll(actor.tenantId),
    });
  });

  router.get("/admin/agent-sessions/:id", async (ctx) => {
    const actor = await guard(ctx, "monitoring:read");
    if (actor === null) return unauthorized(ctx);
    try {
      return ctx.json(sessions.inspect(ctx.req.param("id"), actor.tenantId));
    } catch (err) {
      return failed(ctx, err);
    }
  });

  router.delete("/admin/agent-sessions/:id", async (ctx) => {
    const actor = await guard(ctx, "monitoring:write");
    if (actor === null) return unauthorized(ctx);
    const id = ctx.req.param("id");
    try {
      const view = await sessions.terminate(id, actor.tenantId);
      deps.auditLog?.record({
        actor: actor.name,
        role: actor.role,
        action: "agent_session.terminate",
        target: `agent/${view.agent}`,
        outcome: "success",
        details: { session: id },
      });
      return ctx.json(view);
    } catch (err) {
      return failed(ctx, err);
    }
  });

  return router;
}
