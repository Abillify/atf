// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration tests for POST /v1/responses (OpenAI Responses API)
 *
 * Uses a mock FlowRegistry and GraphEngineService (no real LLM calls). Covers:
 *  - 400 validation (missing model, missing/empty input, invalid JSON)
 *  - 404 when the flow is not found
 *  - Non-streaming happy path → `response` object with output_text
 *  - Structured `input` items (system + user) translation
 *  - Streaming (stream: true) → typed SSE events incl. response.completed
 *  - Tool-call passthrough surfaced as a function_call output item
 */

import { describe, it, expect } from "bun:test";
import { Hono } from "hono";
import { createResponsesRouter } from "../responses.js";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import type { GraphEngineService } from "../../graph/graph-engine.js";
import type { ChatMessage, ChatCompletionChunk } from "../../types/openai.js";
import type { RequestContext } from "../../types/monitoring.js";
import type { FlowDefinition } from "../../types/flow.js";
import { TOKEN_KEY } from "../../middleware/auth.js";
import type { AuthContext } from "../../middleware/auth.js";
import { InMemoryJobStore, type JobStatus } from "../../graph/job-store.js";
import type { ChatRouterOptions } from "../chat/metering.js";
import { hasJobAbortController } from "../chat/job-cancellation.js";

const MOCK_FLOW: FlowDefinition = {
  id: "mock-flow",
  name: "Mock Flow",
  nodes: [{ id: "n1", type: "llm", label: "LLM Node" }],
  edges: [],
};

function mockRegistry(flows: FlowDefinition[] = [MOCK_FLOW]): FlowRegistry {
  const map = new Map<string, FlowDefinition>(flows.map((f) => [f.id, f]));
  return {
    get: (id: string) => map.get(id),
    list: () => [...map.values()],
  } as unknown as FlowRegistry;
}

type OnChunk = (chunk: ChatCompletionChunk) => Promise<void>;
type OnDone = (usage: {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}) => Promise<void>;

function mockEngine(
  opts: {
    onChunk?: (
      send: OnChunk,
      done: OnDone,
      flowId: string,
      messages: ChatMessage[],
    ) => Promise<void>;
    /** Full replacement for the execution body — receives the request context. */
    run?: (
      ctx: RequestContext,
      send: OnChunk,
      done: OnDone,
    ) => Promise<void>;
    capture?: { messages?: ChatMessage[] };
  } = {},
): GraphEngineService {
  const zeroUsage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  return {
    buildGraph: () => {
      throw new Error("not used in route tests");
    },
    invalidateCache: () => {},
    hasCapacity: () => true,
    getQueueState: () => ({
      active: 0,
      waiting: 0,
      available: 50,
      queueLimit: 0,
    }),
    executeFlow: async (
      flowId: string,
      messages: ChatMessage[],
      ctx: RequestContext,
      onChunk: OnChunk,
      onDone: OnDone,
    ) => {
      if (opts.capture) opts.capture.messages = messages;
      if (opts.run) {
        await opts.run(ctx, onChunk, onDone);
      } else if (opts.onChunk) {
        await opts.onChunk(onChunk, onDone, flowId, messages);
      } else {
        await onChunk({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1000000,
          model: flowId,
          choices: [
            { index: 0, delta: { content: "Hallo!" }, finish_reason: null },
          ],
        });
        await onDone(zeroUsage);
      }
    },
  } as GraphEngineService;
}

function buildApp(
  registry: FlowRegistry = mockRegistry(),
  engine: GraphEngineService = mockEngine(),
  options?: ChatRouterOptions,
): Hono<AuthContext> {
  const app = new Hono<AuthContext>();
  app.use("*", async (ctx, next) => {
    ctx.set(TOKEN_KEY, "header.payload.sig");
    await next();
  });
  app.route("/", createResponsesRouter(registry, engine, undefined, undefined, undefined, options));
  return app;
}

function post(body: unknown): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /v1/responses — validation", () => {
  it("400 on invalid JSON", async () => {
    const res = await buildApp().fetch(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      }),
    );
    expect(res.status).toBe(400);
  });

  it("400 when model is missing", async () => {
    const res = await buildApp().fetch(post({ input: "hi" }));
    expect(res.status).toBe(400);
  });

  it("400 when input is empty", async () => {
    const res = await buildApp().fetch(post({ model: "mock-flow", input: "" }));
    expect(res.status).toBe(400);
  });

  it("404 when the flow is not found", async () => {
    const res = await buildApp().fetch(
      post({ model: "does-not-exist", input: "hi" }),
    );
    expect(res.status).toBe(404);
  });
});

describe("POST /v1/responses — non-streaming", () => {
  it("returns a Responses object with output_text (string input)", async () => {
    const res = await buildApp().fetch(
      post({ model: "mock-flow", input: "hallo" }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.output_text).toBe("Hallo!");
    const output = body.output as Array<Record<string, unknown>>;
    expect(output[0]?.type).toBe("message");
    const content = output[0]?.content as Array<Record<string, unknown>>;
    expect(content[0]?.type).toBe("output_text");
    expect(content[0]?.text).toBe("Hallo!");
    const usage = body.usage as Record<string, number>;
    expect(usage.input_tokens).toBe(3);
    expect(usage.output_tokens).toBe(2);
    expect(usage.total_tokens).toBe(5);
  });

  it("translates structured input items (system + user) to messages", async () => {
    const capture: { messages?: ChatMessage[] } = {};
    const app = buildApp(mockRegistry(), mockEngine({ capture }));
    const res = await app.fetch(
      post({
        model: "mock-flow",
        input: [
          { role: "system", content: [{ type: "input_text", text: "test" }] },
          { role: "user", content: [{ type: "input_text", text: "hallo" }] },
        ],
      }),
    );
    expect(res.status).toBe(200);
    expect(capture.messages).toEqual([
      { role: "system", content: "test" },
      { role: "user", content: "hallo" },
    ]);
  });

  it("prepends instructions as a system message", async () => {
    const capture: { messages?: ChatMessage[] } = {};
    const app = buildApp(mockRegistry(), mockEngine({ capture }));
    await app.fetch(
      post({ model: "mock-flow", input: "hi", instructions: "Be terse." }),
    );
    expect(capture.messages?.[0]).toEqual({
      role: "system",
      content: "Be terse.",
    });
    expect(capture.messages?.[1]).toEqual({ role: "user", content: "hi" });
  });

  it("surfaces model tool calls as a function_call output item", async () => {
    const engine = mockEngine({
      onChunk: async (send, done, flowId) => {
        await send({
          id: "c",
          object: "chat.completion.chunk",
          created: 1,
          model: flowId,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    id: "call_1",
                    type: "function",
                    index: 0,
                    function: { name: "get_weather", arguments: '{"city":"B"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        await done({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
      },
    });
    const res = await buildApp(mockRegistry(), engine).fetch(
      post({ model: "mock-flow", input: "weather?" }),
    );
    const body = (await res.json()) as Record<string, unknown>;
    const output = body.output as Array<Record<string, unknown>>;
    const fnCall = output.find((o) => o.type === "function_call");
    expect(fnCall).toBeDefined();
    expect(fnCall?.call_id).toBe("call_1");
    expect(fnCall?.name).toBe("get_weather");
    expect(fnCall?.arguments).toBe('{"city":"B"}');
  });
});

describe("POST /v1/responses — streaming", () => {
  it("emits typed SSE events ending in response.completed", async () => {
    const res = await buildApp().fetch(
      post({ model: "mock-flow", input: "hallo", stream: true }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: response.created");
    expect(text).toContain("event: response.output_text.delta");
    expect(text).toContain("event: response.completed");
    // The delta carries the streamed token.
    expect(text).toContain('"delta":"Hallo!"');
  });
});

// ---------------------------------------------------------------------------
// Background execution (T14.13) — submit / poll / cancel
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `GET /v1/responses/:id` until the rendered status matches. */
async function waitForStatus(
  app: Hono<AuthContext>,
  id: string,
  expected: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 400; i++) {
    const res = await app.request(`/v1/responses/${id}`);
    if (res.status === 200) {
      const body = (await res.json()) as Record<string, unknown>;
      if (body.status === expected) return body;
    } else {
      await res.body?.cancel();
    }
    await sleep(5);
  }
  throw new Error(`timed out waiting for response ${id} to become "${expected}"`);
}

async function submitBackground(
  app: Hono<AuthContext>,
): Promise<string> {
  const res = await app.fetch(
    post({ model: "mock-flow", input: "langsam", background: true }),
  );
  expect(res.status).toBe(202);
  const body = (await res.json()) as Record<string, unknown>;
  // Wire compatibility (R1): the accepted body keeps the chat job shape.
  expect(body.object).toBe("chat.completion.job");
  expect(body.status).toBe("queued");
  const id = body.id;
  if (typeof id !== "string") throw new Error("expected a job id in the 202 body");
  return id;
}

describe("/v1/responses — background execution (T14.13)", () => {
  it("background without a job store keeps the synchronous behaviour", async () => {
    const res = await buildApp().fetch(
      post({ model: "mock-flow", input: "hallo", background: true }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.output_text).toBe("Hallo!");
  });

  it("GET /v1/responses/:id renders a queued job from the store", async () => {
    const store = new InMemoryJobStore();
    store.create({ id: "job-static", model: "mock-flow" });
    const app = buildApp(mockRegistry(), mockEngine(), { jobStore: store });
    const res = await app.request("/v1/responses/job-static");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBe("job-static");
    expect(body.object).toBe("response");
    expect(body.status).toBe("queued");
    expect(body.output).toEqual([]);
  });

  it("background submit → poll in_progress → completed with output_text", async () => {
    const store = new InMemoryJobStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const engine = mockEngine({
      run: async (_ctx, send, done) => {
        await gate;
        await send({
          id: "chatcmpl-bg",
          object: "chat.completion.chunk",
          created: 1000000,
          model: "mock-flow",
          choices: [
            { index: 0, delta: { content: "Fertig." }, finish_reason: null },
          ],
        });
        await done({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
      },
    });
    const app = buildApp(mockRegistry(), engine, { jobStore: store });
    const id = await submitBackground(app);

    await waitForStatus(app, id, "in_progress");
    release();
    const done = await waitForStatus(app, id, "completed");
    expect(done.output_text).toBe("Fertig.");
    expect(done.model).toBe("mock-flow");
    expect((store.get(id) as { status: JobStatus }).status).toBe("completed");
  });

  it("a failing background run surfaces as status failed with an error", async () => {
    const store = new InMemoryJobStore();
    const engine = mockEngine({
      run: async () => {
        throw new Error("provider exploded");
      },
    });
    const app = buildApp(mockRegistry(), engine, { jobStore: store });
    const id = await submitBackground(app);
    const failed = await waitForStatus(app, id, "failed");
    const error = failed.error as Record<string, unknown>;
    expect(error.code).toBe("server_error");
    expect(String(error.message)).toContain("provider exploded");
  });

  it("POST /v1/responses/:id/cancel aborts the local attempt and stays cancelled", async () => {
    const store = new InMemoryJobStore();
    const engine = mockEngine({
      run: (ctx) =>
        new Promise<void>((_resolve, reject) => {
          const signal = ctx.abortSignal;
          if (signal === undefined) {
            reject(new Error("test requires an abort signal"));
            return;
          }
          signal.addEventListener("abort", () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error("aborted"),
            );
          });
        }),
    });
    const app = buildApp(mockRegistry(), engine, { jobStore: store });
    const id = await submitBackground(app);

    // Wait until the attempt registers its cancellation controller.
    for (let i = 0; i < 400 && !hasJobAbortController(id); i++) await sleep(5);
    expect(hasJobAbortController(id)).toBe(true);

    const res = await app.request(`/v1/responses/${id}/cancel`, {
      method: "POST",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("cancelled");
    expect(body.id).toBe(id);

    // The store flip is terminal: the aborted attempt's late fail() must not
    // overwrite it, and the attempt's controller is unregistered on settle.
    for (let i = 0; i < 400 && hasJobAbortController(id); i++) await sleep(5);
    expect(hasJobAbortController(id)).toBe(false);
    expect((store.get(id) as { status: JobStatus }).status).toBe("cancelled");

    // Cancelling again is an idempotent 200 with the same terminal state.
    const again = await app.request(`/v1/responses/${id}/cancel`, {
      method: "POST",
    });
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as Record<string, unknown>;
    expect(againBody.status).toBe("cancelled");
  });

  it("unknown ids and foreign-owned jobs answer 404 without leaking existence", async () => {
    const store = new InMemoryJobStore();
    store.create({ id: "job-foreign", model: "mock-flow", owner: "other-tenant" });
    const app = buildApp(mockRegistry(), mockEngine(), { jobStore: store });

    const unknown = await app.request("/v1/responses/job-unknown");
    expect(unknown.status).toBe(404);
    const unknownBody = (await unknown.json()) as {
      error: { type: string };
    };
    expect(unknownBody.error.type).toBe("not_found_error");

    const foreign = await app.request("/v1/responses/job-foreign");
    expect(foreign.status).toBe(404);

    const foreignCancel = await app.request("/v1/responses/job-foreign/cancel", {
      method: "POST",
    });
    expect(foreignCancel.status).toBe(404);
    // The foreign job is untouched.
    expect((store.get("job-foreign") as { status: JobStatus }).status).toBe(
      "queued",
    );
  });

  it("without a job store the polling routes are not registered", async () => {
    const app = buildApp();
    const res = await app.request("/v1/responses/anything");
    // Falls through to the router's default 404 — no handler, no store access.
    expect(res.status).toBe(404);
  });
});
