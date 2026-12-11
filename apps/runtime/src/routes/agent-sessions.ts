// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Sessions of external agents (ADR 0049, experimental, `EXTERNAL_AGENTS_FILE`).
 *
 *   POST   /v1/agent-sessions           { agent } → opens a session
 *   GET    /v1/agent-sessions           the caller's sessions
 *   GET    /v1/agent-sessions/:id
 *   DELETE /v1/agent-sessions/:id       closes it; its receipts are issued
 *   POST   /v1/agent-sessions/:id/mcp   the agent's MCP endpoint
 *
 * A session belongs to the person (or credential) that opened it; anyone else
 * gets 404. Mounted under `/v1`, behind the standard auth middleware.
 */

import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { API_KEY_IDENTITY_KEY, AUTH_PRINCIPAL_KEY, TOKEN_KEY, type AuthContext } from "../middleware/auth.js";
import { handleAgentMcp } from "../external-agents/mcp.js";
import { AgentSessionError, type AgentSessions } from "../external-agents/session.js";
import { approvalSubjectFields } from "../graph/approval-gate.js";
import { decideFlowAccess, type FlowAuthorizer } from "../graph/flow-authorizer.js";
import type { FlowDefinition } from "../types/flow.js";
import type { RequestContext } from "../types/monitoring.js";

export interface AgentSessionsRouterDeps {
  sessions: AgentSessions;
  flowAuthorizer?: FlowAuthorizer;
  flowScopeClaims?: readonly string[];
  authorizationEnabled: boolean;
}

interface Caller {
  owner: string;
  ctx: RequestContext;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Who is calling, from what the auth middleware verified and nothing else. */
function callerOf(ctx: Context<AuthContext>): Caller | undefined {
  const principal = ctx.get(AUTH_PRINCIPAL_KEY);
  const token = ctx.get(TOKEN_KEY) ?? "";
  // A shared or missing identity would share its sessions.
  if (token === "") return undefined;
  const tenantId = ctx.get(API_KEY_IDENTITY_KEY)?.tenantId ?? principal?.tenantId;
  const claims = principal?.verified === true ? (principal.claims ?? undefined) : undefined;
  const subject = approvalSubjectFields(claims, tenantId);
  const userId = text(claims?.sub);
  const userEmail = text(claims?.email);
  const userName = text(claims?.name);
  return {
    // The subject survives a token refresh; a plain credential is its own owner.
    owner:
      subject.approvalSubject ??
      createHash("sha256").update(JSON.stringify([tenantId ?? "", token])).digest("hex"),
    ctx: {
      ssoToken: token,
      executionId: randomUUID(),
      ...(claims !== undefined ? { claims } : {}),
      ...(tenantId !== undefined ? { clientId: tenantId } : {}),
      ...(userId !== undefined ? { userId } : {}),
      ...(userEmail !== undefined ? { userEmail } : {}),
      ...(userName !== undefined ? { userName } : {}),
      ...subject,
    },
  };
}

const OpenSchema = z.strictObject({ agent: z.string().min(1).max(64) });

export function createAgentSessionsRouter(deps: AgentSessionsRouterDeps): Hono<AuthContext> {
  const router = new Hono<AuthContext>();
  const { sessions } = deps;

  const fail = (ctx: Context, status: 400 | 401 | 403 | 404 | 409 | 429, message: string) =>
    ctx.json({ error: { message, type: status === 401 ? "authentication_error" : "invalid_request_error" } }, status);

  const withCaller = async (
    ctx: Context<AuthContext>,
    handle: (caller: Caller) => Response | Promise<Response>,
  ): Promise<Response> => {
    const caller = callerOf(ctx);
    if (caller === undefined) return fail(ctx, 401, "Authentication required.");
    try {
      return await handle(caller);
    } catch (err) {
      if (err instanceof AgentSessionError) return fail(ctx, err.status, err.message);
      throw err;
    }
  };

  /** The profile's access rule, checked on every use so a withdrawn right ends access. */
  const mayUse = (agent: string, caller: Caller): boolean => {
    const profile = sessions.profile(agent);
    if (profile === undefined) return false;
    return decideFlowAccess(
      { id: `agent/${profile.id}`, requiredScopes: profile.requiredScopes } as unknown as FlowDefinition,
      caller.ctx,
      deps.flowAuthorizer,
      deps.flowScopeClaims,
      deps.authorizationEnabled,
    ).allowed;
  };

  router.post("/v1/agent-sessions", (ctx) =>
    withCaller(ctx, async (caller) => {
      const body = OpenSchema.safeParse(await ctx.req.json().catch(() => undefined));
      if (!body.success) return fail(ctx, 400, "The body must be {\"agent\": \"<profile id>\"}.");
      const profile = sessions.profile(body.data.agent);
      // Unknown and forbidden look the same: the list of profiles is not public.
      if (profile === undefined || !mayUse(profile.id, caller)) {
        return fail(ctx, 403, "This agent is not available to you.");
      }
      const view = sessions.open(profile, caller.owner, caller.ctx);
      return ctx.json({ ...view, mcp_path: `/v1/agent-sessions/${view.id}/mcp` }, 201);
    }),
  );

  router.get("/v1/agent-sessions", (ctx) =>
    withCaller(ctx, (caller) => ctx.json({ data: sessions.list(caller.owner) })),
  );

  router.get("/v1/agent-sessions/:id", (ctx) =>
    withCaller(ctx, (caller) => ctx.json(sessions.get(ctx.req.param("id"), caller.owner))),
  );

  router.delete("/v1/agent-sessions/:id", (ctx) =>
    withCaller(ctx, async (caller) => ctx.json(await sessions.close(ctx.req.param("id"), caller.owner))),
  );

  router.post("/v1/agent-sessions/:id/mcp", (ctx) =>
    withCaller(ctx, (caller) => {
      const id = ctx.req.param("id");
      const view = sessions.get(id, caller.owner);
      if (view.state === "closed" || view.state === "failed") return fail(ctx, 409, "The session has ended.");
      if (!mayUse(view.agent, caller)) return fail(ctx, 403, "This agent is not available to you.");
      return handleAgentMcp(sessions, { id, ...caller }, ctx.req.raw);
    }),
  );

  return router;
}
