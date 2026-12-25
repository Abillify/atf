// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration tests for the eval-case API (`src/routes/eval.ts`).
 */

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { createEvalRouter } from "../eval.js";
import { createOperatorAuthorizer } from "../../middleware/operator-rbac.js";
import { createEvalCaseStore } from "../../eval/eval-case-store.js";

function buildApp() {
  const app = new Hono();
  app.route("/", createEvalRouter({ store: createEvalCaseStore() }));
  return app;
}

function json(body: unknown, method = "POST") {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

describe("eval case API", () => {
  it("lists no cases initially", async () => {
    const app = buildApp();
    const res = await app.request("/eval/cases");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { cases: unknown[] };
    expect(body.cases).toEqual([]);
  });

  it("adds a valid case and lists it", async () => {
    const app = buildApp();
    const add = await app.request(
      "/eval/cases",
      json({
        flowId: "task",
        prompt: "Summarize this.",
        expected: "a summary",
        tenantId: "tenant-a",
      }),
    );
    expect(add.status).toBe(201);
    const added = (await add.json()) as { case: { id: string } };
    expect(added.case.id).toBeTruthy();

    const list = await app.request("/eval/cases");
    const body = (await list.json()) as { cases: Array<{ id: string }> };
    expect(body.cases).toHaveLength(1);
    const case0 = body.cases[0];
    if (case0 === undefined) throw new Error("expected a listed case");
    expect(case0.id).toBe(added.case.id);
  });

  it("rejects a case missing required fields with 400 and names them", async () => {
    const app = buildApp();
    const res = await app.request(
      "/eval/cases",
      json({ flowId: "task", prompt: "Hi" }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { missingFields: string[] };
    expect(body.missingFields).toContain("expected");
    expect(body.missingFields).toContain("tenantId");
  });

  it("accepts checks instead of an expected answer and keeps them", async () => {
    const app = buildApp();
    const assert = [{ type: "toolCalled", name: "crm/search" }];
    const add = await app.request(
      "/eval/cases",
      json({ flowId: "task", prompt: "Find ACME", tenantId: "t", assert }),
    );
    expect(add.status).toBe(201);
    const { cases } = (await (await app.request("/eval/cases")).json()) as { cases: unknown[] };
    expect(cases[0]).toMatchObject({ prompt: "Find ACME", assert });
  });

  it("rejects an unknown check, and an empty list does not replace the answer", async () => {
    const app = buildApp();
    const post = (assert: unknown) =>
      app.request("/eval/cases", json({ flowId: "task", prompt: "x", tenantId: "t", assert }));
    expect((await post([{ type: "guess" }])).status).toBe(400);
    expect((await post([])).status).toBe(400);
  });

  it("enters the verified identity as author, whatever the client says", async () => {
    const app = createEvalRouter({
      store: createEvalCaseStore(),
      operatorAuth: createOperatorAuthorizer({
        authRequired: true,
        tokens: [{ token: "t", role: "operator", name: "ada" }],
      }),
    });
    const res = await app.request("/eval/cases", {
      method: "POST",
      headers: { Authorization: "Bearer t" },
      body: JSON.stringify({ flowId: "f", prompt: "x", expected: "y", tenantId: "t", createdBy: "operator" }),
    });
    expect(((await res.json()) as { case: { createdBy: string } }).case.createdBy).toBe("ada");
  });

  it("deletes a case", async () => {
    const app = buildApp();
    const add = await app.request(
      "/eval/cases",
      json({
        flowId: "task",
        prompt: "x",
        expected: "y",
        tenantId: "t1",
      }),
    );
    const added = (await add.json()) as { case: { id: string } };

    const del = await app.request(
      `/eval/cases/${added.case.id}`,
      json({}, "DELETE"),
    );
    expect(del.status).toBe(200);

    const list = await app.request("/eval/cases");
    const body = (await list.json()) as { cases: unknown[] };
    expect(body.cases).toHaveLength(0);
  });

  it("404s deleting an unknown case", async () => {
    const app = buildApp();
    const res = await app.request("/eval/cases/nope", json({}, "DELETE"));
    expect(res.status).toBe(404);
  });
});
