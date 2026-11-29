// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the caller-scoped answer feedback API (`/v1/feedback`).
 *
 * The router reads the verified principal (AUTH_PRINCIPAL_KEY) set by the auth
 * middleware upstream; tests mount it behind a stub that builds the principal
 * from `x-test-email` / `x-test-tenant` headers.
 */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createFeedbackRouter } from "../feedback.js";
import { InMemoryReplayStore } from "../../graph/replay.js";
import { InMemoryExecutionFeedbackStore, parseFeedbackInput } from "../../feedback/execution-feedback.js";
import { AUTH_PRINCIPAL_KEY, type AuthContext } from "../../middleware/auth.js";

const EXEC = "8f2b3c4d-1111-4222-8333-944455556666";
const OTHER = "9a2b3c4d-1111-4222-8333-944455556666";

async function mount(opts: { replay?: boolean } = {}) {
  const replayStore = opts.replay === false ? undefined : new InMemoryReplayStore();
  const feedbackStore = new InMemoryExecutionFeedbackStore();
  await replayStore?.save({
    executionId: EXEC,
    flowId: "helpdesk",
    messages: [{ role: "user", content: "Wie viele offene Belege?" }],
    metadata: { conversation_id: "conv-1", assistant_id: "helpdesk" },
    responseText: "Es gibt 3 offene Belege.",
    createdAt: new Date().toISOString(),
    tenantId: "acme",
    userId: "max@example.com",
  });
  await replayStore?.save({
    executionId: OTHER,
    flowId: "helpdesk",
    messages: [{ role: "user", content: "x" }],
    responseText: "y",
    createdAt: new Date().toISOString(),
    tenantId: "acme",
    userId: "eva@example.com",
  });
  const app = new Hono<AuthContext>();
  app.use("*", async (ctx, next) => {
    const email = ctx.req.header("x-test-email");
    if (email !== undefined) {
      ctx.set(AUTH_PRINCIPAL_KEY, {
        method: "token",
        verified: true,
        claims: { email, sub: `sub-${email}` },
        tenantId: ctx.req.header("x-test-tenant") ?? "acme",
      });
    }
    await next();
  });
  app.route("/", createFeedbackRouter({ feedbackStore, replayStore }));
  return { app, feedbackStore };
}

const post = (app: Hono<AuthContext>, body: unknown, headers: Record<string, string> = { "x-test-email": "max@example.com" }) =>
  app.request("/v1/feedback", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("/v1/feedback", () => {
  test("stores a rating keyed on the execution, accepting the chatcmpl- id form", async () => {
    const { app, feedbackStore } = await mount();
    const res = await post(app, { execution_id: `chatcmpl-${EXEC}`, rating: "up" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { feedback: Record<string, unknown> };
    expect(body.feedback).toMatchObject({ execution_id: EXEC, flow_id: "helpdesk", rating: "up", conversation_id: "conv-1" });
    const stored = await feedbackStore.get("acme", EXEC, "max@example.com");
    expect(stored?.assistantId).toBe("helpdesk");
  });

  test("a later negative rating with explanation replaces the first vote (upsert)", async () => {
    const { app, feedbackStore } = await mount();
    await post(app, { execution_id: EXEC, rating: "down" });
    const res = await post(app, { execution_id: EXEC, rating: "down", reasons: ["wrong_data", "bogus"], comment: "  Die Zahl stimmt nicht,\u0007 es sind 5.  " });
    expect(res.status).toBe(200);
    const all = await feedbackStore.list();
    expect(all).toHaveLength(1);
    expect(all[0]?.reasons).toEqual(["wrong_data"]);
    expect(all[0]?.comment).toBe("Die Zahl stimmt nicht,  es sind 5.");
  });

  test("another user's execution answers 404 (indistinguishable from unknown)", async () => {
    const { app } = await mount();
    expect((await post(app, { execution_id: OTHER, rating: "up" })).status).toBe(404);
    expect((await post(app, { execution_id: "00000000-0000-4000-8000-000000000000", rating: "up" })).status).toBe(404);
    expect((await post(app, { execution_id: EXEC, rating: "up" }, { "x-test-email": "max@example.com", "x-test-tenant": "other" })).status).toBe(404);
  });

  test("validates input and authentication", async () => {
    const { app } = await mount();
    expect((await post(app, { execution_id: EXEC, rating: "meh" })).status).toBe(400);
    expect((await post(app, { execution_id: "not-an-id", rating: "up" })).status).toBe(400);
    expect((await post(app, { execution_id: EXEC, rating: "up" }, {})).status).toBe(401);
  });

  test("GET returns the caller's own rating; DELETE retracts it", async () => {
    const { app } = await mount();
    await post(app, { execution_id: EXEC, rating: "down", comment: "zu lang" });
    const h = { "x-test-email": "max@example.com" };
    const got = (await (await app.request(`/v1/feedback/${EXEC}`, { headers: h })).json()) as { feedback: { comment: string } };
    expect(got.feedback.comment).toBe("zu lang");
    const del = (await (await app.request(`/v1/feedback/${EXEC}`, { method: "DELETE", headers: h })).json()) as { removed: boolean };
    expect(del.removed).toBe(true);
    const after = (await (await app.request(`/v1/feedback/${EXEC}`, { headers: h })).json()) as { feedback: unknown };
    expect(after.feedback).toBeNull();
  });

  test("answers 503 without snapshot capture", async () => {
    const { app } = await mount({ replay: false });
    expect((await post(app, { execution_id: EXEC, rating: "up" })).status).toBe(503);
  });
});

describe("parseFeedbackInput", () => {
  test("caps the comment and rejects non-string comments", () => {
    const long = parseFeedbackInput({ rating: "down", comment: "x".repeat(5000) });
    expect(typeof long === "object" && long.comment?.length).toBe(2000);
    expect(parseFeedbackInput({ rating: "down", comment: 5 })).toBe("comment must be a string");
    expect(parseFeedbackInput(null)).toBe("body must be an object");
  });
});

describe("InMemoryExecutionFeedbackStore", () => {
  test("summary counts per flow, reasons only from negative ratings", async () => {
    const s = new InMemoryExecutionFeedbackStore();
    const base = { tenantId: "t", flowId: "helpdesk", reasons: [] as never[] };
    await s.upsert({ ...base, executionId: "e1", userId: "a", rating: "up" });
    await s.upsert({ ...base, executionId: "e2", userId: "a", rating: "down", reasons: ["incomplete"], comment: "fehlt" });
    await s.upsert({ ...base, executionId: "e3", userId: "b", rating: "down", reasons: ["incomplete", "too_long"] });
    const [sum] = await s.summary();
    expect(sum).toMatchObject({ flowId: "helpdesk", up: 1, down: 2, downWithComment: 1, reasons: { incomplete: 2, too_long: 1 } });
    const map = await s.forExecutions(["e2", "e3", "missing"]);
    expect([...map.keys()].sort()).toEqual(["e2", "e3"]);
  });
});
