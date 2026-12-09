// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { TOKEN_KEY, type AuthContext } from "../../middleware/auth.js";
import { MemoryStoreFactory } from "../../db/store/index.js";
import { createBatchRouter } from "../batch.js";
import { BatchRunner } from "../../batch/batch-runner.js";
import {
  BatchStores,
  MAX_BATCH_LINES,
  parseBatchInput,
  type BatchRecord,
  type StoredBatch,
  type StoredFile,
} from "../../batch/batch-store.js";

interface Harness {
  app: Hono<AuthContext>;
  stores: BatchStores;
  calls: Array<{ model: string; auth: string | null }>;
  setNow(ms: number): void;
}

/**
 * The batch routes plus a stand-in chat endpoint whose answer depends on the
 * `model` of the request: `ok`, `limited` (429), `throw` (connection error),
 * `slow` (waits until aborted).
 */
function harness(): Harness {
  const calls: Harness["calls"] = [];
  let clock = Date.now();
  const factory = new MemoryStoreFactory();
  const stores = new BatchStores(
    factory.keyValue<string, StoredFile>("batch-files"),
    factory.keyValue<string, StoredBatch>("batches"),
  );
  const app = new Hono<AuthContext>();
  app.use("*", async (ctx, next) => {
    const auth = ctx.req.header("authorization") ?? "";
    ctx.set(TOKEN_KEY, auth.replace(/^Bearer /, ""));
    await next();
  });
  app.post("/v1/chat/completions", async (ctx) => {
    const body = (await ctx.req.json()) as { model: string; stream?: boolean };
    calls.push({ model: body.model, auth: ctx.req.header("authorization") ?? null });
    if (body.model === "advance") clock += 25 * 60 * 60 * 1000;
    if (body.model === "limited") {
      return ctx.json({ error: { message: "rate limited", type: "rate_limit_error" } }, 429);
    }
    if (body.model === "slow") {
      await new Promise<void>((resolve) => ctx.req.raw.signal.addEventListener("abort", () => resolve()));
      return ctx.json({ error: { message: "aborted" } }, 499 as never);
    }
    return ctx.json({
      id: "chatcmpl-1",
      object: "chat.completion",
      stream: body.stream ?? null,
      choices: [{ index: 0, message: { role: "assistant", content: `answer from ${body.model}` }, finish_reason: "stop" }],
    });
  });
  const runner = new BatchRunner(
    stores,
    async (request) => {
      // A transport failure (no HTTP answer at all) for the `throw` model.
      const body = (await request.clone().json()) as { model: string };
      if (body.model === "throw") throw new Error("upstream connection lost");
      return app.fetch(request);
    },
    undefined,
    () => clock,
  );
  app.route("/", createBatchRouter({ stores, runner, now: () => clock }));
  return { app, stores, calls, setNow: (ms) => (clock = ms) };
}

const line = (customId: string, model: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    custom_id: customId,
    method: "POST",
    url: "/v1/chat/completions",
    body: { model, messages: [{ role: "user", content: "hi" }], ...extra },
  });

async function upload(h: Harness, content: string, token = "tok-a", purpose = "batch"): Promise<Response> {
  const form = new FormData();
  form.set("purpose", purpose);
  form.set("file", new File([content], "in.jsonl", { type: "application/jsonl" }));
  return h.app.request("/v1/files", { method: "POST", body: form, headers: { Authorization: `Bearer ${token}` } });
}

async function createBatch(h: Harness, fileId: string, token = "tok-a", extra: Record<string, unknown> = {}): Promise<Response> {
  return h.app.request("/v1/batches", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ input_file_id: fileId, endpoint: "/v1/chat/completions", completion_window: "24h", ...extra }),
  });
}

async function getBatch(h: Harness, id: string, token = "tok-a"): Promise<BatchRecord> {
  const res = await h.app.request(`/v1/batches/${id}`, { headers: { Authorization: `Bearer ${token}` } });
  return (await res.json()) as BatchRecord;
}

async function settled(h: Harness, id: string, token = "tok-a", statuses = ["completed", "cancelled", "failed", "expired"]): Promise<BatchRecord> {
  for (let i = 0; i < 200; i += 1) {
    const batch = await getBatch(h, id, token);
    if (statuses.includes(batch.status)) return batch;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("batch did not settle");
}

async function ownerOfBatch(h: Harness, id: string): Promise<string> {
  const entry = await h.stores.batches.get(id);
  if (entry === undefined) throw new Error("batch missing");
  return entry.owner;
}

async function content(h: Harness, fileId: string, token = "tok-a"): Promise<Array<Record<string, unknown>>> {
  const res = await h.app.request(`/v1/files/${fileId}/content`, { headers: { Authorization: `Bearer ${token}` } });
  return (await res.text()).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function submit(h: Harness, lines: string[], token = "tok-a"): Promise<BatchRecord> {
  const file = (await (await upload(h, lines.join("\n"), token)).json()) as { id: string };
  return (await (await createBatch(h, file.id, token)).json()) as BatchRecord;
}

describe("a batch with three lines", () => {
  test("runs every line as a chat request and writes the OpenAI-format result file", async () => {
    const h = harness();
    const created = await submit(h, [line("r1", "ok"), line("r2", "ok"), line("r3", "ok")]);
    expect(created).toMatchObject({ object: "batch", endpoint: "/v1/chat/completions", completion_window: "24h" });
    expect(created.request_counts).toEqual({ total: 3, completed: 0, failed: 0 });

    const done = await settled(h, created.id);
    expect(done.status).toBe("completed");
    expect(done.request_counts).toEqual({ total: 3, completed: 3, failed: 0 });
    expect(done.error_file_id).toBeNull();
    expect(done.completed_at).not.toBeNull();

    const output = await content(h, done.output_file_id as string);
    expect(output.map((o) => o.custom_id).sort()).toEqual(["r1", "r2", "r3"]);
    for (const o of output) {
      expect(o.id).toMatch(/^batch_req_/);
      expect(o.error).toBeNull();
      // Lines never stream, even though the body did not say so.
      expect(o.response).toMatchObject({ status_code: 200, body: { object: "chat.completion", stream: false } });
    }
  });

  test("lines carry the submitter's credentials, and streaming is forced off", async () => {
    const h = harness();
    const created = await submit(h, [line("r1", "ok")], "secret-token");
    await settled(h, created.id, "secret-token");
    expect(h.calls).toEqual([{ model: "ok", auth: "Bearer secret-token" }]);
    const serialized = JSON.stringify(await h.stores.batches.get(created.id));
    expect(serialized).not.toContain("secret-token");
  });
});

describe("errors per line", () => {
  test("an HTTP error stays in the output file with its status, an execution error goes to the error file", async () => {
    const h = harness();
    const created = await submit(h, [line("good", "ok"), line("limited", "limited"), line("broken", "throw")]);
    const done = await settled(h, created.id);
    expect(done.status).toBe("completed");
    expect(done.request_counts).toEqual({ total: 3, completed: 1, failed: 2 });

    const output = await content(h, done.output_file_id as string);
    const byId = Object.fromEntries(output.map((o) => [o.custom_id as string, o]));
    expect(byId.limited).toMatchObject({ response: { status_code: 429 } });
    expect(byId.good).toBeDefined();

    const errors = await content(h, done.error_file_id as string);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ custom_id: "broken", response: null });
    expect(errors[0]).toMatchObject({ error: { code: "request_failed" } });
  });
});

describe("cancellation", () => {
  test("stops the running lines, skips the rest and keeps what finished", async () => {
    const h = harness();
    const lines = [line("done", "ok"), ...Array.from({ length: 8 }, (_, i) => line(`s${i}`, "slow"))];
    const created = await submit(h, lines);
    // Wait until the slow lines are in flight.
    for (let i = 0; i < 200 && h.calls.filter((c) => c.model === "slow").length < 1; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const res = await h.app.request(`/v1/batches/${created.id}/cancel`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-a" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as BatchRecord).status).toBe("cancelling");

    const done = await settled(h, created.id);
    expect(done.status).toBe("cancelled");
    expect(done.cancelled_at).not.toBeNull();
    const errors = await content(h, done.error_file_id as string);
    expect(errors.every((e) => (e.error as { code: string }).code === "batch_cancelled")).toBe(true);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(done.request_counts.total).toBe(9);
    expect(done.request_counts.completed + done.request_counts.failed).toBe(9);
  });

  test("a finished batch cannot be cancelled", async () => {
    const h = harness();
    const created = await submit(h, [line("r1", "ok")]);
    await settled(h, created.id);
    const res = await h.app.request(`/v1/batches/${created.id}/cancel`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-a" },
    });
    expect(res.status).toBe(409);
  });
});

describe("validation", () => {
  test.each([
    ["not json", "{oops", "invalid_json_line"],
    ["duplicate custom_id", `${line("a", "ok")}\n${line("a", "ok")}`, "duplicate_custom_id"],
    ["wrong url", JSON.stringify({ custom_id: "a", method: "POST", url: "/v1/embeddings", body: {} }), "invalid_url"],
    ["wrong method", JSON.stringify({ custom_id: "a", method: "GET", url: "/v1/chat/completions", body: {} }), "invalid_method"],
    ["missing custom_id", JSON.stringify({ method: "POST", url: "/v1/chat/completions", body: {} }), "invalid_custom_id"],
    ["streaming", line("a", "ok", { stream: true }), "streaming_unsupported"],
    ["no body", JSON.stringify({ custom_id: "a", method: "POST", url: "/v1/chat/completions" }), "invalid_body"],
    ["empty", "\n\n", "empty_file"],
  ])("%s is rejected with a 400 naming the problem", async (_name, content, code) => {
    const h = harness();
    const file = (await (await upload(h, content)).json()) as { id: string };
    const res = await createBatch(h, file.id);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
  });

  test("the error names the line", async () => {
    const h = harness();
    const file = (await (await upload(h, `${line("a", "ok")}\n{oops`)).json()) as { id: string };
    const res = await createBatch(h, file.id);
    expect(((await res.json()) as { error: { line: number } }).error.line).toBe(2);
  });

  test("too many requests", () => {
    const content = Array.from({ length: MAX_BATCH_LINES + 1 }, (_, i) => line(`r${i}`, "ok")).join("\n");
    expect(parseBatchInput(content)).toMatchObject({ error: { code: "too_many_requests" } });
  });

  test("bad batch parameters", async () => {
    const h = harness();
    const file = (await (await upload(h, line("a", "ok"))).json()) as { id: string };
    expect((await createBatch(h, file.id, "tok-a", { endpoint: "/v1/embeddings" })).status).toBe(400);
    expect((await createBatch(h, file.id, "tok-a", { completion_window: "1h" })).status).toBe(400);
    expect((await createBatch(h, file.id, "tok-a", { metadata: { a: 1 } })).status).toBe(400);
    expect((await createBatch(h, "file_missing")).status).toBe(404);
  });

  test("only purpose=batch uploads are accepted", async () => {
    const h = harness();
    expect((await upload(h, line("a", "ok"), "tok-a", "assistants")).status).toBe(400);
  });

  test("metadata is echoed", async () => {
    const h = harness();
    const file = (await (await upload(h, line("a", "ok"))).json()) as { id: string };
    const created = (await (await createBatch(h, file.id, "tok-a", { metadata: { job: "nightly" } })).json()) as BatchRecord;
    expect(created.metadata).toEqual({ job: "nightly" });
  });
});

describe("ownership and files", () => {
  test("another credential sees neither files nor batches", async () => {
    const h = harness();
    const file = (await (await upload(h, line("a", "ok"))).json()) as { id: string };
    const created = (await (await createBatch(h, file.id)).json()) as BatchRecord;
    await settled(h, created.id);
    const other = { Authorization: "Bearer tok-b" };
    expect((await h.app.request(`/v1/files/${file.id}`, { headers: other })).status).toBe(404);
    expect((await h.app.request(`/v1/files/${file.id}/content`, { headers: other })).status).toBe(404);
    expect((await h.app.request(`/v1/batches/${created.id}`, { headers: other })).status).toBe(404);
    expect((await h.app.request(`/v1/batches/${created.id}/cancel`, { method: "POST", headers: other })).status).toBe(404);
    expect((await createBatch(h, file.id, "tok-b")).status).toBe(404);
    expect((await h.app.request(`/v1/files/${file.id}`, { method: "DELETE", headers: other })).status).toBe(404);
  });

  test("the owner can read and delete a file", async () => {
    const h = harness();
    const meta = (await (await upload(h, line("a", "ok"))).json()) as { id: string; purpose: string; bytes: number };
    expect(meta).toMatchObject({ purpose: "batch" });
    const auth = { Authorization: "Bearer tok-a" };
    expect((await h.app.request(`/v1/files/${meta.id}`, { headers: auth })).status).toBe(200);
    const del = await h.app.request(`/v1/files/${meta.id}`, { method: "DELETE", headers: auth });
    expect(await del.json()).toEqual({ id: meta.id, object: "file", deleted: true });
    expect((await h.app.request(`/v1/files/${meta.id}`, { headers: auth })).status).toBe(404);
  });
});

describe("interrupted batches", () => {
  test("a running batch nobody touches any more is reported failed", async () => {
    const h = harness();
    const created = await submit(h, [line("a", "slow")]);
    for (let i = 0; i < 200 && h.calls.length < 1; i += 1) await new Promise((r) => setTimeout(r, 5));
    // The runner of another (dead) process: simulate by a batch record no local runner owns.
    const orphan: StoredBatch = {
      batch: { ...(await getBatch(h, created.id)), id: "batch_orphan", status: "in_progress" },
      owner: await ownerOfBatch(h, created.id),
      touchedAt: Date.now(),
    };
    await h.stores.putBatch(orphan);
    expect((await getBatch(h, "batch_orphan")).status).toBe("in_progress");
    h.setNow(Date.now() + 11 * 60 * 1000);
    const after = await getBatch(h, "batch_orphan");
    expect(after.status).toBe("failed");
    expect(after.errors?.data.map((e) => e.code)).toEqual(["interrupted"]);
    // Clean up the live slow batch.
    await h.app.request(`/v1/batches/${created.id}/cancel`, { method: "POST", headers: { Authorization: "Bearer tok-a" } });
    await settled(h, created.id);
  });
});

describe("completion window", () => {
  test("lines not started before the window closes are expired, not run", async () => {
    const h = harness();
    // Four lines start at once; the first one moves the clock past the window,
    // so the two queued behind them never reach the chat endpoint.
    const lines = [line("a", "advance"), line("b", "ok"), line("c", "ok"), line("d", "ok"), line("e", "ok"), line("f", "ok")];
    const created = await submit(h, lines);
    const done = await settled(h, created.id);
    expect(done.status).toBe("expired");
    expect(done.expired_at).not.toBeNull();
    expect(h.calls).toHaveLength(4);
    const errors = await content(h, done.error_file_id as string);
    expect(errors.map((e) => e.custom_id).sort()).toEqual(["e", "f"]);
    expect(errors.every((e) => (e.error as { code: string }).code === "batch_expired")).toBe(true);
    expect(done.request_counts).toEqual({ total: 6, completed: 4, failed: 2 });
  });
});
