// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * A2A endpoint (ADR 0043): one test group per point of the ADR's "Decision".
 * The chat pipeline is a stand-in whose answer depends on the requested model.
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  AUTH_PRINCIPAL_KEY,
  TOKEN_KEY,
  type AuthContext,
} from "../../middleware/auth.js";
import { InMemoryJobStore } from "../../graph/job-store.js";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import type { FlowDefinition } from "../../types/flow.js";
import { createA2aRouter } from "../a2a.js";
import { jobToTask } from "../../a2a/a2a-protocol.js";

const flow = (
  id: string,
  extra: Partial<FlowDefinition> = {},
): FlowDefinition => ({
  id,
  name: `Name ${id}`,
  nodes: [{ id: "n", type: "router" }],
  edges: [],
  ...extra,
});

const FLOWS = [
  flow("open", { description: "An open flow", dataClasses: ["pii"] as never }),
  flow("secret", { requiredScopes: ["flows:secret"] }),
  flow("helper", { metadata: { hidden: true } }),
];

const registry = (flows: FlowDefinition[]): FlowRegistry => {
  const map = new Map(flows.map((f) => [f.id, f]));
  return { get: (id) => map.get(id), list: () => [...map.values()] };
};

interface Call {
  model: string;
  idempotencyKey: string | null;
  async: string | null;
  auth: string | null;
  stream: boolean;
  origin: unknown;
}

function harness(opts: { withJobs?: boolean; apiKeys?: boolean } = {}) {
  const calls: Call[] = [];
  const jobs = new InMemoryJobStore();
  const app = new Hono<AuthContext>();
  app.use("*", async (ctx, next) => {
    const auth = ctx.req.header("authorization");
    if (auth !== undefined) {
      const token = auth.replace(/^Bearer /, "");
      ctx.set(TOKEN_KEY, token);
      const scope = ctx.req.header("x-test-scope");
      ctx.set(AUTH_PRINCIPAL_KEY, {
        method: "token",
        verified: true,
        claims: { sub: token, ...(scope !== undefined ? { scope } : {}) },
        tenantId: token,
      });
    }
    await next();
  });
  app.post("/v1/chat/completions", async (ctx) => {
    const body = (await ctx.req.json()) as {
      model: string;
      stream: boolean;
      messages: Array<{ content: string }>;
      metadata?: { origin?: unknown };
    };
    calls.push({
      model: body.model,
      idempotencyKey: ctx.req.header("idempotency-key") ?? null,
      async: ctx.req.header("x-async") ?? null,
      auth: ctx.req.header("authorization") ?? null,
      stream: body.stream,
      origin: body.metadata?.origin,
    });
    if (body.model === "refused") {
      return ctx.json(
        { error: { message: "blocked by policy", type: "permission_error" } },
        403,
      );
    }
    if (body.model === "forbidden") {
      return ctx.json({ error: { message: "no access", type: "other" } }, 403);
    }
    if (body.model === "broke") {
      return ctx.json(
        { error: { message: "budget exceeded", type: "budget_exceeded" } },
        402,
      );
    }
    if (ctx.req.header("x-async") === "true") {
      const id = `job-${crypto.randomUUID()}`;
      await jobs.create({
        id,
        model: body.model,
        owner: ctx.req.header("authorization")?.replace(/^Bearer /, "") ?? "",
      });
      return ctx.json(
        {
          id,
          object: "chat.completion.job",
          status: "queued",
          model: body.model,
        },
        202,
      );
    }
    if (body.stream) {
      const enc = new TextEncoder();
      const frames = [
        { id: "chatcmpl-exec1", choices: [{ delta: { content: "Hel" } }] },
        { id: "chatcmpl-exec1", choices: [{ delta: { content: "lo" } }] },
      ];
      return new Response(
        new ReadableStream({
          start(c) {
            for (const f of frames)
              c.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return ctx.json({
      id: "chatcmpl-exec1",
      choices: [
        {
          message: {
            role: "assistant",
            content: `echo: ${body.messages[0]?.content}`,
          },
        },
      ],
    });
  });
  app.route(
    "/",
    createA2aRouter({
      flowRegistry: registry(FLOWS),
      dispatch: (request) => Promise.resolve(app.fetch(request)),
      ...(opts.withJobs === false ? {} : { jobStore: jobs }),
      oidcIssuer: "https://idp.example",
      apiKeysEnabled: opts.apiKeys ?? true,
      version: "9.9.9",
    }),
  );
  return { app, calls, jobs };
}

const rpc = (
  h: ReturnType<typeof harness>,
  method: string,
  params: unknown,
  headers: Record<string, string> = { authorization: "Bearer alice" },
) =>
  h.app.fetch(
    new Request("http://atf.test/a2a", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );

const message = (extra: Record<string, unknown> = {}, skillId?: string) => ({
  message: {
    messageId: "m-1",
    role: "ROLE_USER",
    parts: [{ text: "hi" }],
    ...(skillId !== undefined ? { metadata: { skillId } } : {}),
    ...extra,
  },
});

describe("A2A §1 binding", () => {
  test("the card declares exactly JSON-RPC at /a2a and no other binding", async () => {
    const h = harness();
    const card = (await (
      await h.app.fetch(
        new Request("http://atf.test/.well-known/agent-card.json"),
      )
    ).json()) as {
      supportedInterfaces: Array<{
        url: string;
        protocolBinding: string;
        protocolVersion: string;
      }>;
    };
    expect(card.supportedInterfaces).toEqual([
      {
        url: "http://atf.test/a2a",
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0",
      },
    ]);
  });

  test("a body that is not JSON-RPC is rejected", async () => {
    const h = harness();
    const res = await h.app.fetch(
      new Request("http://atf.test/a2a", {
        method: "POST",
        headers: {
          authorization: "Bearer alice",
          "content-type": "application/json",
        },
        body: JSON.stringify({ hello: 1 }),
      }),
    );
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(
      -32600,
    );
  });

  test("an A2A-Version of another major is refused", async () => {
    const h = harness();
    const res = await rpc(
      h,
      "GetTask",
      { id: "x" },
      { authorization: "Bearer alice", "a2a-version": "2.0" },
    );
    expect(
      ((await res.json()) as { error: { message: string } }).error.message,
    ).toContain("not supported");
  });
});

describe("A2A §2 two cards, no flow leak", () => {
  test("the public card lists no skills and points to the extended card", async () => {
    const h = harness();
    const card = (await (
      await h.app.fetch(
        new Request("http://atf.test/.well-known/agent-card.json"),
      )
    ).json()) as {
      skills: unknown[];
      capabilities: { extendedAgentCard: boolean };
    };
    expect(card.skills).toEqual([]);
    expect(card.capabilities.extendedAgentCard).toBe(true);
  });

  test("the public card needs no credential and never names a flow", async () => {
    const h = harness();
    const text = await (
      await h.app.fetch(
        new Request("http://atf.test/.well-known/agent-card.json"),
      )
    ).text();
    for (const f of FLOWS) expect(text).not.toContain(`"${f.id}"`);
  });

  test("the extended card lists the flows the caller may run, not the others or hidden ones", async () => {
    const h = harness();
    const plain = (await (await rpc(h, "GetExtendedAgentCard", {})).json()) as {
      result: { skills: Array<{ id: string }> };
    };
    expect(plain.result.skills.map((s) => s.id)).toEqual(["open"]);
    const scoped = (await (
      await rpc(
        h,
        "GetExtendedAgentCard",
        {},
        { authorization: "Bearer alice", "x-test-scope": "flows:secret" },
      )
    ).json()) as { result: { skills: Array<{ id: string }> } };
    expect(scoped.result.skills.map((s) => s.id).sort()).toEqual([
      "open",
      "secret",
    ]);
  });

  test("the extended card is not served without a credential", async () => {
    const h = harness();
    const res = await rpc(h, "GetExtendedAgentCard", {}, {});
    expect(res.status).toBe(401);
  });
});

describe("A2A §3 skill mapping", () => {
  test("id, name, description, tags (atf-flow + data classes) and required scopes", async () => {
    const h = harness();
    const body = (await (
      await rpc(
        h,
        "GetExtendedAgentCard",
        {},
        { authorization: "Bearer a", "x-test-scope": "flows:secret" },
      )
    ).json()) as { result: { skills: Array<Record<string, unknown>> } };
    const open = body.result.skills.find((s) => s.id === "open");
    expect(open).toMatchObject({
      id: "open",
      name: "Name open",
      description: "An open flow",
      tags: ["atf-flow", "pii"],
      inputModes: ["text/plain"],
    });
    const secret = body.result.skills.find((s) => s.id === "secret");
    expect(secret?.securityRequirements).toEqual([
      { schemes: { oidc: { list: ["flows:secret"] } } },
    ]);
    // a flow without a description falls back to its name (the spec requires one)
    expect(secret?.description).toBe("Name secret");
  });
});

describe("A2A §4 authentication reuses the chain", () => {
  test("securitySchemes name OIDC and, when enabled, the API key as bearer", async () => {
    const h = harness();
    const card = (await (
      await h.app.fetch(
        new Request("http://atf.test/.well-known/agent-card.json"),
      )
    ).json()) as {
      securitySchemes: Record<string, unknown>;
    };
    expect(Object.keys(card.securitySchemes).sort()).toEqual([
      "apiKey",
      "oidc",
    ]);
    expect(JSON.stringify(card.securitySchemes.oidc)).toContain(
      "https://idp.example/.well-known/openid-configuration",
    );
  });

  test("without API keys the bearer scheme is not declared", async () => {
    const h = harness({ apiKeys: false });
    const card = (await (
      await h.app.fetch(
        new Request("http://atf.test/.well-known/agent-card.json"),
      )
    ).json()) as {
      securitySchemes: Record<string, unknown>;
    };
    expect(Object.keys(card.securitySchemes)).toEqual(["oidc"]);
  });

  test("POST /a2a without a credential is 401 and runs nothing", async () => {
    const h = harness();
    const res = await rpc(h, "SendMessage", message(), {});
    expect(res.status).toBe(401);
    expect(h.calls).toHaveLength(0);
  });
});

describe("A2A §5 translation only", () => {
  test("SendMessage runs the chat pipeline with the caller's own credential", async () => {
    const h = harness();
    const body = (await (
      await rpc(h, "SendMessage", message({}, "open"))
    ).json()) as {
      result: {
        task: {
          id: string;
          status: { state: string };
          artifacts: Array<{ parts: Array<{ text: string }> }>;
        };
      };
    };
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({
      model: "open",
      auth: "Bearer alice",
      stream: false,
      origin: "a2a",
    });
    expect(body.result.task.status.state).toBe("TASK_STATE_COMPLETED");
    expect(body.result.task.artifacts[0]?.parts[0]?.text).toBe("echo: hi");
    // the task id is the run's execution id, not a value the client supplied
    expect(body.result.task.id).toBe("exec1");
  });

  test("a caller-supplied task id is ignored", async () => {
    const h = harness();
    const body = (await (
      await rpc(h, "SendMessage", message({ taskId: "mine" }))
    ).json()) as {
      result: { task: { id: string } };
    };
    expect(body.result.task.id).toBe("exec1");
  });

  test("a message without a skill goes to the dispatcher as `auto`", async () => {
    const h = harness();
    await rpc(h, "SendMessage", message());
    expect(h.calls[0]?.model).toBe("auto");
  });

  test("returnImmediately uses the async job path and GetTask reads the job", async () => {
    const h = harness();
    const sent = (await (
      await rpc(h, "SendMessage", {
        ...message({}, "open"),
        configuration: { returnImmediately: true },
      })
    ).json()) as {
      result: { task: { id: string; status: { state: string } } };
    };
    expect(h.calls[0]?.async).toBe("true");
    expect(sent.result.task.status.state).toBe("TASK_STATE_SUBMITTED");
    const id = sent.result.task.id;
    expect(id.startsWith("job-")).toBe(true);

    const got = (await (await rpc(h, "GetTask", { id })).json()) as {
      result: { status: { state: string } };
    };
    expect(got.result.status.state).toBe("TASK_STATE_SUBMITTED");

    await h.jobs.markRunning(id);
    const running = (await (await rpc(h, "GetTask", { id })).json()) as {
      result: { status: { state: string } };
    };
    expect(running.result.status.state).toBe("TASK_STATE_WORKING");

    await h.jobs.complete(id, {
      id: "x",
      object: "chat.completion",
      created: 0,
      model: "open",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "done" },
          finish_reason: "stop",
        },
      ],
    } as never);
    const done = (await (await rpc(h, "GetTask", { id })).json()) as {
      result: {
        status: { state: string };
        artifacts: Array<{ parts: Array<{ text: string }> }>;
      };
    };
    expect(done.result.status.state).toBe("TASK_STATE_COMPLETED");
    expect(done.result.artifacts[0]?.parts[0]?.text).toBe("done");
  });

  test("GetTask does not reveal another caller's task", async () => {
    const h = harness();
    const sent = (await (
      await rpc(h, "SendMessage", {
        ...message({}, "open"),
        configuration: { returnImmediately: true },
      })
    ).json()) as { result: { task: { id: string } } };
    const other = (await (
      await rpc(
        h,
        "GetTask",
        { id: sent.result.task.id },
        { authorization: "Bearer mallory" },
      )
    ).json()) as { error: { code: number } };
    expect(other.error.code).toBe(-32001);
  });

  test("returnImmediately without a job store is refused, not run inline", async () => {
    const h = harness({ withJobs: false });
    const body = (await (
      await rpc(h, "SendMessage", {
        ...message(),
        configuration: { returnImmediately: true },
      })
    ).json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32004);
    expect(h.calls).toHaveLength(0);
  });

  test("SendStreamingMessage streams artifact chunks and a final status", async () => {
    const h = harness();
    const res = await rpc(h, "SendStreamingMessage", message({}, "open"));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(h.calls[0]?.stream).toBe(true);
    const text = await res.text();
    const events = text
      .split("\n\n")
      .filter((f) => f.startsWith("data:"))
      .map(
        (f) =>
          (JSON.parse(f.slice(5)) as { result: Record<string, never> }).result,
      );
    expect(events[0]).toHaveProperty("task");
    const chunks = events.flatMap((e) =>
      "artifactUpdate" in e
        ? [
            (
              e as never as {
                artifactUpdate: {
                  artifact: { parts: Array<{ text: string }> };
                };
              }
            ).artifactUpdate.artifact.parts[0]?.text,
          ]
        : [],
    );
    expect(chunks.join("")).toBe("Hello");
    const last = events.at(-1) as never as {
      statusUpdate: {
        final: boolean;
        status: { state: string };
        taskId: string;
      };
    };
    expect(last.statusUpdate).toMatchObject({
      final: true,
      taskId: "exec1",
      status: { state: "TASK_STATE_COMPLETED" },
    });
  });
});

describe("A2A §6 deduplication", () => {
  test("the idempotency key is a2a:<tenant>:<messageId>, stable per message and tenant", async () => {
    const h = harness();
    await rpc(h, "SendMessage", message());
    await rpc(h, "SendMessage", message());
    await rpc(h, "SendMessage", message(), { authorization: "Bearer bob" });
    const [a, b, c] = h.calls.map((x) => x.idempotencyKey);
    expect(a).toMatch(/^a2a:[0-9a-f]{32}:m-1$/);
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  test("a message without messageId is invalid", async () => {
    const h = harness();
    const body = (await (
      await rpc(h, "SendMessage", {
        message: { role: "ROLE_USER", parts: [{ text: "x" }] },
      })
    ).json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32602);
    expect(h.calls).toHaveLength(0);
  });

  test("a non-text part is refused", async () => {
    const h = harness();
    const body = (await (
      await rpc(h, "SendMessage", {
        message: { messageId: "m", parts: [{ url: "http://x" }] },
      })
    ).json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32602);
  });
});

describe("A2A §7 state mapping", () => {
  const task = (
    status: Parameters<typeof jobToTask>[0]["status"],
    waiting = false,
    error?: string,
  ) =>
    jobToTask(
      { id: "t", status, ...(error !== undefined ? { error } : {}) },
      "c",
      waiting,
    ).status;

  test("queued → SUBMITTED, running → WORKING, failed → FAILED, cancelled → CANCELED", () => {
    expect(task("queued").state).toBe("TASK_STATE_SUBMITTED");
    expect(task("running").state).toBe("TASK_STATE_WORKING");
    expect(task("failed", false, "boom").state).toBe("TASK_STATE_FAILED");
    expect(task("cancelled").state).toBe("TASK_STATE_CANCELED");
  });

  test("waiting for a human approval is WORKING with a message, never INPUT_REQUIRED", () => {
    const s = task("running", true);
    expect(s.state).toBe("TASK_STATE_WORKING");
    expect(s.message?.parts[0]?.text).toContain("approval");
  });

  test("a policy refusal is REJECTED", async () => {
    const h = harness();
    const body = (await (
      await rpc(h, "SendMessage", message({}, "refused"))
    ).json()) as {
      result: {
        task: {
          status: {
            state: string;
            message?: { parts: Array<{ text: string }> };
          };
        };
      };
    };
    expect(body.result.task.status.state).toBe("TASK_STATE_REJECTED");
    expect(body.result.task.status.message?.parts[0]?.text).toBe(
      "blocked by policy",
    );
  });

  test("a 403 from the pipeline is REJECTED whatever its error type", async () => {
    const h = harness();
    const body = (await (await rpc(h, "SendMessage", message({}, "forbidden"))).json()) as {
      result: { task: { status: { state: string } } };
    };
    expect(body.result.task.status.state).toBe("TASK_STATE_REJECTED");
  });

  test("a budget or execution error is FAILED", async () => {
    const h = harness();
    const body = (await (
      await rpc(h, "SendMessage", message({}, "broke"))
    ).json()) as {
      result: { task: { status: { state: string } } };
    };
    expect(body.result.task.status.state).toBe("TASK_STATE_FAILED");
  });

  test("INPUT_REQUIRED and AUTH_REQUIRED are never produced", async () => {
    const h = harness();
    for (const m of ["open", "refused", "broke"]) {
      const text = await (await rpc(h, "SendMessage", message({}, m))).text();
      expect(text).not.toContain("INPUT_REQUIRED");
      expect(text).not.toContain("AUTH_REQUIRED");
    }
  });
});

describe("A2A §8 not offered in the first iteration", () => {
  test("capability flags say so", async () => {
    const h = harness();
    const card = (await (
      await h.app.fetch(
        new Request("http://atf.test/.well-known/agent-card.json"),
      )
    ).json()) as {
      capabilities: Record<string, boolean>;
    };
    expect(card.capabilities.pushNotifications).toBe(false);
  });

  test("CancelTask answers TaskNotCancelable", async () => {
    const h = harness();
    const body = (await (await rpc(h, "CancelTask", { id: "x" })).json()) as {
      error: { code: number };
    };
    expect(body.error.code).toBe(-32002);
  });

  test("push-notification calls are refused as unsupported", async () => {
    const h = harness();
    for (const m of [
      "CreateTaskPushNotificationConfig",
      "GetTaskPushNotificationConfig",
      "ListTaskPushNotificationConfigs",
      "DeleteTaskPushNotificationConfig",
    ]) {
      const body = (await (await rpc(h, m, {})).json()) as {
        error: { code: number };
      };
      expect(body.error.code).toBe(-32003);
    }
  });

  test("ListTasks and SubscribeToTask are refused, unknown methods are not found", async () => {
    const h = harness();
    for (const m of ["ListTasks", "SubscribeToTask"]) {
      expect(
        ((await (await rpc(h, m, {})).json()) as { error: { code: number } })
          .error.code,
      ).toBe(-32004);
    }
    expect(
      ((await (await rpc(h, "Nope", {})).json()) as { error: { code: number } })
        .error.code,
    ).toBe(-32601);
  });
});
