// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { createTaigaMcpHandler, type TaigaMcpOptions } from "./server.ts";

type Json = Record<string, unknown>;
interface Seen {
  method: string;
  path: string;
  auth: string | null;
  body: Json | undefined;
  redirect: string | undefined;
}

/** A simulated Taiga: `auth` is answered here, everything else by `answer`. */
function setup(answer: (seen: Seen, n: number) => Response | Promise<Response>, options: Partial<TaigaMcpOptions> = {}) {
  const calls: Seen[] = [];
  const logs: Json[] = [];
  let sessions = 0;
  const handler = createTaigaMcpHandler({
    taigaUrl: "https://taiga.example.com/",
    log: (entry) => logs.push(entry),
    fetchImpl: async (url, init) => {
      const seen: Seen = {
        method: init.method ?? "GET",
        path: url.replace("https://taiga.example.com/api/v1/", ""),
        auth: new Headers(init.headers).get("authorization"),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        redirect: init.redirect,
      };
      calls.push(seen);
      if (seen.path === "auth") {
        if (seen.body?.access_token === "refused") return Response.json({}, { status: 401 });
        return Response.json({ auth_token: `session-${++sessions}` });
      }
      return answer(seen, calls.filter((call) => call.path !== "auth").length);
    },
    ...options,
  });
  const post = (body: unknown, token: string | null = "user-a") =>
    handler(
      new Request("http://taiga-mcp/mcp", {
        method: "POST",
        headers: token === null ? {} : { Authorization: `Bearer ${token}` },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  const call = async (name: string, args: Json, token = "user-a") => {
    const response = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
    return ((await response.json()) as { result: { isError?: boolean; structuredContent: Json } }).result;
  };
  return { handler, post, call, calls, logs, authCalls: () => calls.filter((c) => c.path === "auth").length };
}

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
const NEW_TASK = { project: 1, user_story: 2, subject: "Write the minutes" };

describe("writing as the caller", () => {
  test("creates a task with the caller's own session and returns only listed fields", async () => {
    const t = setup(() => Response.json({ id: 9, subject: "Write the minutes", owner_email: "x@example.com" }, { status: 201 }));
    const result = await t.call("task_create", { ...NEW_TASK, status: 3 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ operation: "task_create", task: { id: 9, subject: "Write the minutes" } });
    expect(t.calls[0]).toMatchObject({ path: "auth", auth: null, body: { type: "openid", access_token: "user-a" } });
    expect(t.calls[1]).toMatchObject({
      method: "POST", path: "tasks", auth: "Bearer session-1", body: { ...NEW_TASK, status: 3 }, redirect: "manual",
    });
  });

  test("updates a task with the version it just read, and can unassign", async () => {
    const t = setup(({ method }) => Response.json(method === "GET" ? { id: 5, version: 7 } : { id: 5, version: 8 }));
    await t.call("task_update", { task_id: 5, assigned_to: null });
    expect(t.calls[2]).toMatchObject({ method: "PATCH", path: "tasks/5", body: { version: 7, assigned_to: null } });
  });

  test("changes one role's points and keeps the others", async () => {
    const t = setup(() => Response.json({ id: 4, version: 1, points: { "10": 100, "11": 101 } }));
    await t.call("story_points_update", { user_story_id: 4, role_id: 11, point_id: 205 });
    expect(t.calls[2]?.body).toEqual({ version: 1, points: { "10": 100, "11": 205 } });
  });
});

describe("sessions", () => {
  test("are reused per caller token and never shared between callers", async () => {
    const t = setup(() => Response.json({ id: 1 }));
    await t.call("task_create", NEW_TASK, "user-a");
    await t.call("task_create", NEW_TASK, "user-a");
    await t.call("task_create", NEW_TASK, "user-b");
    expect(t.calls.filter((c) => c.path === "tasks").map((c) => c.auth)).toEqual([
      "Bearer session-1", "Bearer session-1", "Bearer session-2",
    ]);
  });

  test("parallel calls of one caller exchange the token once", async () => {
    const t = setup(() => Response.json({ id: 1 }));
    await Promise.all([1, 2, 3].map(() => t.call("task_create", NEW_TASK)));
    expect(t.authCalls()).toBe(1);
  });

  test("do not outlive the caller's token", async () => {
    const t = setup(() => Response.json({ id: 1 }));
    const expired = jwt(Math.floor(Date.now() / 1000) - 10);
    await t.call("task_create", NEW_TASK, expired);
    await t.call("task_create", NEW_TASK, expired);
    expect(t.authCalls()).toBe(2);
  });

  test("a revoked session is renewed once for an update", async () => {
    const t = setup(({ method }, n) =>
      n === 1 ? Response.json({}, { status: 401 }) : Response.json({ id: 5, version: method === "GET" ? 1 : 2 }));
    expect((await t.call("task_update", { task_id: 5, status: 2 })).isError).toBeUndefined();
    expect(t.authCalls()).toBe(2);
  });

  test("a create is never sent twice", async () => {
    const t = setup(() => Response.json({}, { status: 401 }));
    expect((await t.call("task_create", NEW_TASK)).structuredContent).toEqual({ error: "TAIGA_AUTH_FAILED", status: 401 });
    expect(t.calls.filter((c) => c.path === "tasks")).toHaveLength(1);
  });
});

describe("refusals", () => {
  test.each([
    [400, "TAIGA_VALIDATION_FAILED"],
    [403, "TAIGA_FORBIDDEN"],
    [404, "TAIGA_NOT_FOUND"],
    [409, "TAIGA_VERSION_CONFLICT"],
    [412, "TAIGA_VERSION_CONFLICT"],
    [302, "TAIGA_API_FAILED"],
    [500, "TAIGA_API_FAILED"],
  ])("status %i becomes %s without the upstream text", async (status, code) => {
    const t = setup(() => new Response("internal detail", { status }));
    const result = await t.call("task_create", NEW_TASK);
    expect(result).toMatchObject({ isError: true, structuredContent: { error: code, status } });
    expect(JSON.stringify([result, t.logs])).not.toMatch(/internal detail|user-a|session-/);
  });

  test("a token Taiga does not accept", async () => {
    const t = setup(() => Response.json({}));
    expect((await t.call("task_create", NEW_TASK, "refused")).structuredContent).toEqual({
      error: "TAIGA_TOKEN_EXCHANGE_FAILED", status: 401,
    });
    expect(t.calls).toHaveLength(1);
  });

  test.each([
    ["task_create", { ...NEW_TASK, project: "1" }, "TAIGA_INVALID_PROJECT"],
    ["task_create", { ...NEW_TASK, subject: "  " }, "TAIGA_INVALID_SUBJECT"],
    ["task_create", { ...NEW_TASK, owner: 3 }, "TAIGA_UNKNOWN_ARGUMENT"],
    ["task_update", { task_id: 5 }, "TAIGA_UPDATE_HAS_NO_CHANGES"],
    ["task_update", { task_id: -5, status: 1 }, "TAIGA_INVALID_TASK_ID"],
  ])("%s with wrong arguments never reaches Taiga", async (name, args, code) => {
    const t = setup(() => Response.json({}));
    expect((await t.call(name, args)).structuredContent).toEqual({ error: code, status: 400 });
    expect(t.calls).toHaveLength(0);
  });

  test("an update without a readable version is not sent", async () => {
    const t = setup(() => Response.json({ id: 5 }));
    expect((await t.call("task_update", { task_id: 5, status: 1 })).structuredContent.error).toBe("TAIGA_RESPONSE_INVALID");
    expect(t.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  test("an answer above the size limit, and one that takes too long", async () => {
    const big = setup(() => Response.json({ id: 1, subject: "x".repeat(500) }), { maxResponseBytes: 200 });
    expect((await big.call("task_create", NEW_TASK)).structuredContent.error).toBe("TAIGA_RESPONSE_TOO_LARGE");
    const slow = setup(() => Response.json({}), {
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    expect((await slow.call("task_create", NEW_TASK)).structuredContent.error).toBe("TAIGA_REQUEST_TIMEOUT");
  });
});

describe("protocol", () => {
  test("needs a bearer token for everything on /mcp", async () => {
    const t = setup(() => Response.json({}));
    const response = await t.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, null);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "TAIGA_USER_TOKEN_MISSING" });
  });

  test("answers other paths, methods and broken messages", async () => {
    const t = setup(() => Response.json({}));
    expect((await t.handler(new Request("http://taiga-mcp/healthz"))).status).toBe(200);
    expect((await t.handler(new Request("http://taiga-mcp/other"))).status).toBe(404);
    expect((await t.handler(new Request("http://taiga-mcp/mcp"))).status).toBe(405);
    expect((await t.post("{")).status).toBe(400);
    expect((await t.post("x".repeat(300 * 1024))).status).toBe(413);
    expect((await t.post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const unknown = await t.post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "constructor" } });
    expect(await unknown.json()).toMatchObject({ id: 2, error: { code: -32602 } });
  });
});
