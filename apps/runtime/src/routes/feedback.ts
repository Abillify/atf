// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Caller-scoped answer feedback API (`src/routes/feedback.ts`)
 *
 * An end user rates ONE assistant answer — thumbs up/down, optional reason
 * tags, optional free-text explanation (meant for negative ratings). The answer
 * is identified by its execution id, i.e. the chat completion `id`
 * (`chatcmpl-<executionId>`, both forms accepted).
 *
 * Ownership: the rated execution's replay snapshot must belong to the caller —
 * same tenant (verified principal) and, when the snapshot records a user, the
 * same user (verified email or subject). Anything else answers 404, identical
 * to an unknown id, so the route cannot probe other users' executions. Without
 * snapshot capture (REPLAY_ENABLED=false) there is nothing to verify against
 * and nothing for the optimizer to join with: the API answers 503.
 *
 *   POST   /v1/feedback               { execution_id, rating, reasons?, comment? }
 *   GET    /v1/feedback/:executionId  — the caller's own rating of that answer
 *   DELETE /v1/feedback/:executionId  — retract it
 *
 * Operator reads (list/summary) live on the optimizer plane
 * (`GET /optimizer/feedback*`, see routes/optimizer.ts).
 */
import { Hono } from "hono";
import type { Context } from "hono";
import { AUTH_PRINCIPAL_KEY, resolveTenantClaim } from "../middleware/auth.js";
import type { AuthContext } from "../middleware/auth.js";
import type { ReplayStore, ExecutionSnapshot } from "../graph/replay.js";
import { parseFeedbackInput, type ExecutionFeedbackStore, type ExecutionFeedback } from "../feedback/execution-feedback.js";
import { adaptiveRouter } from "../graph/adaptive-router.js";
import { normalizeExecutionId } from "../util/execution-id.js";

export interface FeedbackRouterDeps {
  feedbackStore: ExecutionFeedbackStore;
  replayStore: ReplayStore | undefined;
}

const DEFAULT_TENANT_ID = "default";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Caller {
  tenantId: string;
  /** Identifiers the caller may be recorded under (email and/or subject). */
  ids: string[];
  /** Stored user key: email, else subject. */
  userId: string;
}

/** Identity from the auth middleware; only verified claims identify a user. */
function callerOf(ctx: Context<AuthContext>): Caller | undefined {
  const principal = ctx.get(AUTH_PRINCIPAL_KEY);
  if (principal === undefined) return undefined;
  const claims = principal.verified ? (principal.claims ?? {}) : {};
  const email = typeof claims.email === "string" && claims.email !== "" ? claims.email : undefined;
  const sub = typeof claims.sub === "string" && claims.sub !== "" ? claims.sub : undefined;
  const ids = [email, sub].filter((x): x is string => x !== undefined);
  if (ids.length === 0 && principal.method !== "anonymous") return undefined;
  return {
    // Same precedence the auth middleware uses; with tenant isolation off the
    // principal may carry no tenant while the chat run recorded the claim.
    tenantId: principal.tenantId ?? (principal.verified ? resolveTenantClaim(principal.claims) : undefined) ?? DEFAULT_TENANT_ID,
    ids,
    userId: email ?? sub ?? "anonymous",
  };
}

/** Tenant and user recorded on a snapshot (dedicated fields, else metadata). */
function ownerOf(snap: ExecutionSnapshot): { tenantId: string; userId: string | undefined } {
  const md = snap.metadata ?? {};
  const tenantId = snap.tenantId ?? (typeof md.tenant === "string" ? md.tenant : DEFAULT_TENANT_ID);
  const userId = snap.userId ?? (typeof md.user_id === "string" ? md.user_id : undefined);
  return { tenantId, userId };
}

function owns(caller: Caller, snap: ExecutionSnapshot): boolean {
  const owner = ownerOf(snap);
  if (owner.tenantId !== caller.tenantId) return false;
  if (owner.userId === undefined) return caller.ids.length === 0;
  const want = owner.userId.toLowerCase();
  return caller.ids.some((id) => id.toLowerCase() === want);
}

function view(f: ExecutionFeedback) {
  return {
    execution_id: f.executionId,
    flow_id: f.flowId,
    rating: f.rating,
    reasons: f.reasons,
    ...(f.comment !== undefined ? { comment: f.comment } : {}),
    ...(f.conversationId !== undefined ? { conversation_id: f.conversationId } : {}),
    created_at: f.createdAt,
    updated_at: f.updatedAt,
  };
}

const notFound = (ctx: Context<AuthContext>) => ctx.json({ error: { message: "Execution not found", type: "not_found" } }, 404);

export function createFeedbackRouter(deps: FeedbackRouterDeps): Hono<AuthContext> {
  const router = new Hono<AuthContext>();
  const { feedbackStore, replayStore } = deps;

  /** Resolves the caller and their snapshot, or the error response. */
  const resolve = async (ctx: Context<AuthContext>, rawId: unknown) => {
    if (replayStore === undefined) {
      return { error: ctx.json({ error: { message: "Feedback requires execution snapshots (REPLAY_ENABLED=true)", type: "not_configured" } }, 503) };
    }
    const caller = callerOf(ctx);
    if (caller === undefined) return { error: ctx.json({ error: { message: "unauthenticated", type: "auth_error" } }, 401) };
    const executionId = typeof rawId === "string" ? normalizeExecutionId(rawId) : "";
    if (!UUID_RE.test(executionId)) {
      return { error: ctx.json({ error: { message: "execution_id must be a chat completion id or execution uuid", type: "invalid_request" } }, 400) };
    }
    const snapshot = await replayStore.get(executionId);
    if (snapshot === undefined || !owns(caller, snapshot)) return { error: notFound(ctx) };
    return { caller, executionId, snapshot };
  };

  router.post("/v1/feedback", async (ctx) => {
    const body = (await ctx.req.json().catch(() => null)) as Record<string, unknown> | null;
    const input = parseFeedbackInput(body);
    if (typeof input === "string") return ctx.json({ error: { message: input, type: "invalid_request" } }, 400);
    const r = await resolve(ctx, body?.execution_id);
    if ("error" in r) return r.error;
    const md = r.snapshot.metadata ?? {};
    const conversationId =
      typeof md.conversation_id === "string" ? md.conversation_id : typeof md.chat_id === "string" ? md.chat_id : undefined;
    const assistantId = typeof md.assistant_id === "string" ? md.assistant_id : undefined;
    const saved = await feedbackStore.upsert({
      tenantId: r.caller.tenantId,
      executionId: r.executionId,
      flowId: r.snapshot.flowId,
      userId: r.caller.userId,
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(assistantId !== undefined ? { assistantId } : {}),
      rating: input.rating,
      reasons: input.reasons,
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
    });
    // Adaptive pools learn from the thumb; a changed rating replaces the earlier one.
    adaptiveRouter.recordReward(r.executionId, { source: "feedback", rating: saved.rating });
    return ctx.json({ feedback: view(saved) });
  });

  router.get("/v1/feedback/:executionId", async (ctx) => {
    const r = await resolve(ctx, ctx.req.param("executionId"));
    if ("error" in r) return r.error;
    const f = await feedbackStore.get(r.caller.tenantId, r.executionId, r.caller.userId);
    return f === undefined ? ctx.json({ feedback: null }) : ctx.json({ feedback: view(f) });
  });

  router.delete("/v1/feedback/:executionId", async (ctx) => {
    const r = await resolve(ctx, ctx.req.param("executionId"));
    if ("error" in r) return r.error;
    const removed = await feedbackStore.remove(r.caller.tenantId, r.executionId, r.caller.userId);
    return ctx.json({ removed });
  });

  return router;
}
