// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Durable runs (ADR 0056): a second attempt repeats the first, it does not redo it. */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { generateText, streamText } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { createDatabase, type Database } from "../../db/database.js";
import { MIGRATIONS } from "../../db/migrations.js";
import { createApprovalGate, type PendingApproval } from "../../graph/approval-gate.js";
import type { GraphEngineService } from "../../graph/graph-engine/state.js";
import { createJobRecoverySweeper } from "../../graph/job-recovery-sweeper.js";
import { InMemoryJobStore } from "../../graph/job-store.js";
import type { McpWrapperService } from "../../mcp/wrapper/client-service.js";
import type { ToolResult } from "../../mcp/wrapper/tool-proxy.js";
import { createJobRetryRunner, dispatchAsyncJob } from "../../routes/chat/metering.js";
import type { RequestContext } from "../../types/monitoring.js";
import { durableApprovalGate } from "../durable-approvals.js";
import { DurableJobs } from "../durable-jobs.js";
import { DurableRun, decodeResult, encodeResult } from "../durable-run.js";
import { journaledModel } from "../journaled-model.js";
import { journaledTools } from "../journaled-tools.js";
import { type DurableRunStore, InMemoryDurableRunStore, PostgresDurableRunStore } from "../run-store.js";

const secret = "test-transaction-context-secret";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PG_URL = process.env["TEST_POSTGRES_URL"];
const noPostgres = PG_URL === undefined || PG_URL === "";
let db: Database | undefined;

async function dropTables(): Promise<void> {
  for (const t of ["durable_approvals", "durable_steps", "durable_runs"])
    await db?.query(`DROP TABLE IF EXISTS ${t}`);
}

async function emptyDatabase(): Promise<Database> {
  const database = db ?? (await createDatabase(PG_URL ?? ""));
  if (database === undefined) throw new Error("no database");
  db = database;
  await dropTables();
  for (const sql of MIGRATIONS.find((m) => m.version === 61)?.statements ?? []) await database.query(sql);
  return database;
}

afterAll(async () => {
  await dropTables();
  await db?.close();
});

async function attempt(store: DurableRunStore, resuming: boolean, runId = "r1"): Promise<DurableRun> {
  const run = await DurableRun.open(store, { runId, resuming }, () => {});
  if (run === undefined) throw new Error("no run");
  return run;
}

function tools(result: ToolResult | (() => Promise<ToolResult>) = { content: "done" }, readOnly = false) {
  const calls: string[] = [];
  const wrapper = journaledTools({
    getFilteredToolSchema: async () => ({ annotations: { readOnlyHint: readOnly } }),
    callTool: async (server: string, tool: string, args: unknown) => {
      calls.push(`${server}/${tool}:${JSON.stringify(args)}`);
      return typeof result === "function" ? result() : result;
    },
  } as unknown as McpWrapperService);
  const pay = (args: Record<string, unknown>, tool = "pay") =>
    wrapper.callTool("erp", tool, args, { ssoToken: "t" } as never);
  return { calls, pay };
}

describe("journaled tools", () => {
  test("outside a durable run nothing changes", async () => {
    const { calls, pay } = tools();
    await pay({ n: 1 });
    await pay({ n: 1 });
    expect(calls).toHaveLength(2);
  });

  test("a finished call is not repeated, and each repetition within a run counts", async () => {
    const store = new InMemoryDurableRunStore();
    const { calls, pay } = tools();
    await (await attempt(store, false)).execute(async () => {
      await pay({ n: 1 });
      await pay({ n: 1 });
    });
    const results = await (await attempt(store, true)).execute(async () => [
      await pay({ n: 1 }),
      await pay({ n: 1 }),
      await pay({ n: 2 }),
    ]);
    expect(calls).toHaveLength(3);
    expect(results.map((r) => r.content)).toEqual(["done", "done", "done"]);
  });

  test("a write that was interrupted is never made again", async () => {
    const store = new InMemoryDurableRunStore();
    const { calls, pay } = tools(async () => {
      throw new Error("connection lost");
    });
    await (await attempt(store, false)).execute(() => pay({ n: 1 }).catch(() => undefined));
    const again = await (await attempt(store, true)).execute(() => pay({ n: 99 }));
    expect(calls).toHaveLength(1);
    expect(again.isError).toBe(true);
    expect(String(again.content)).toContain("NOT called again");
  });

  test("a write worded differently the second time is stopped once", async () => {
    const store = new InMemoryDurableRunStore();
    const { calls, pay } = tools({ content: "booked 4711" });
    await (await attempt(store, false)).execute(() => pay({ note: "Invoice 7" }));
    await (await attempt(store, true)).execute(async () => {
      const first = await pay({ note: "invoice no. 7" });
      expect(first.isError).toBe(true);
      expect(String(first.content)).toContain("booked 4711");
      await pay({ note: "invoice 8" });
      await pay({ note: "x" }, "other");
    });
    expect(calls).toHaveLength(3);
  });

  test("a failed read is tried again", async () => {
    const store = new InMemoryDurableRunStore();
    const { calls, pay } = tools({ content: "busy", isError: true }, true);
    await (await attempt(store, false)).execute(() => pay({ q: 1 }));
    await (await attempt(store, true)).execute(() => pay({ q: 1 }));
    expect(calls).toHaveLength(2);
  });

  test("two attempts at the same time make a write once", async () => {
    const store = new InMemoryDurableRunStore();
    const { calls, pay } = tools();
    const runs = [await attempt(store, false), await attempt(store, true)];
    await Promise.all(runs.map((run) => run.execute(() => pay({ n: 1 }))));
    expect(calls).toHaveLength(1);
  });

  test("a call the server asks about is journaled once it is approved", async () => {
    const store = new InMemoryDurableRunStore();
    let executed = 0;
    const { pay } = tools({
      content: "",
      resultType: "input_required",
      resolveApproval: async () => {
        executed++;
        return { content: "done" };
      },
    } as unknown as ToolResult);
    const run = await attempt(store, false);
    const asked = await run.execute(() => pay({ n: 1 }));
    expect(await store.steps("r1")).toHaveLength(0);
    await asked.resolveApproval?.({} as never, { decision: "approved" } as never);
    expect(executed).toBe(1);
    expect((await (await attempt(store, true)).execute(() => pay({ n: 1 }))).content).toBe("done");
    expect(executed).toBe(1);
  });
});

describe("journaled model", () => {
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
  const finishReason = { unified: "stop" as const, raw: "stop" };

  test("an answer is repeated at no cost; a new question is asked", async () => {
    const store = new InMemoryDurableRunStore();
    let asked = 0;
    const model = journaledModel(
      new MockLanguageModelV4({
        doGenerate: async () => {
          asked++;
          return { content: [{ type: "text", text: `answer ${asked}` }], finishReason, usage, warnings: [] };
        },
      }),
    );
    const ask = (prompt: string) => generateText({ model, prompt });
    await (await attempt(store, false)).execute(() => ask("a"));
    await (await attempt(store, true)).execute(async () => {
      const a = await ask("a");
      expect(a.text).toBe("answer 1");
      expect(a.usage.totalTokens ?? 0).toBe(0);
      expect((await ask("b")).text).toBe("answer 2");
    });
    expect(asked).toBe(2);
  });

  test("a stream that broke off is not recorded; a complete one is", async () => {
    const store = new InMemoryDurableRunStore();
    let asked = 0;
    const model = journaledModel(
      new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start" as const, id: "1" },
              { type: "text-delta" as const, id: "1", delta: `answer ${++asked}` },
              { type: "text-end" as const, id: "1" },
              ...(asked > 1 ? [{ type: "finish" as const, finishReason, usage }] : []),
            ],
          }),
        }),
      }),
    );
    const ask = async () => streamText({ model, prompt: "a", onError: () => {} }).text;
    await (await attempt(store, false)).execute(() => ask().catch(() => ""));
    expect(await (await attempt(store, true)).execute(ask)).toBe("answer 2");
    expect(await (await attempt(store, true)).execute(ask)).toBe("answer 2");
    expect(asked).toBe(2);
  });

  test("dates and bytes come back as what they were", () => {
    const value = { at: new Date(0), data: new Uint8Array([1, 2]), list: [null, "x"] };
    expect(decodeResult(encodeResult(value))).toEqual(value);
  });
});

describe("a durable job", () => {
  /** One process. Two of them share only what is passed in: the stores. */
  function setup(
    opts: {
      ttlMs?: number;
      timeoutMs?: number;
      store?: DurableRunStore;
      jobs?: InMemoryJobStore;
      think?: () => Promise<unknown>;
    } = {},
  ) {
    const store = opts.store ?? new InMemoryDurableRunStore();
    const jobs = opts.jobs ?? new InMemoryJobStore();
    const durable = new DurableJobs(store);
    const { calls, pay } = tools();
    const base = createApprovalGate({ enabled: true, requireApprovalTools: ["erp/pay"], timeoutMs: opts.timeoutMs ?? 20 });
    if (base === undefined) throw new Error("no gate");
    const gate = durableApprovalGate(base, store, opts.ttlMs ?? 60_000);
    const asked: PendingApproval[] = [];
    const tokens: string[] = [];
    const engine = {
      async executeFlow(_flow: string, _m: unknown, ctx: RequestContext, onChunk: (c: never) => Promise<void>, onDone: (u: never) => Promise<void>) {
        tokens.push(ctx.ssoToken);
        await opts.think?.();
        const decision = await gate.request(
          { executionId: ctx.executionId, nodeId: "n", tool: "erp/pay", args: { n: 1 } },
          (p) => void asked.push(p),
        );
        if (ctx.abortSignal?.aborted === true) throw ctx.abortSignal.reason;
        const text = decision.approved ? String((await pay({ n: 1 })).content) : `denied: ${decision.reason}`;
        await onChunk({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] } as never);
        await onDone({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } as never);
      },
    } as unknown as GraphEngineService;
    const retry = createJobRetryRunner({
      graphEngine: engine,
      jobStore: jobs,
      admission: { admit: async () => ({ allowed: true as const }) },
      leaseMs: 60_000,
      contextSecret: secret,
      durable,
    });
    const submit = async (ctx: Partial<RequestContext> = {}) => {
      const principal = { method: "token", verified: true, claims: {}, tenantId: "t1" };
      let finalized = 0;
      const res = (await dispatchAsyncJob({
        ctx: { get: () => principal, json: (body: unknown) => ({ body }) } as never,
        jobStore: jobs,
        graphEngine: engine,
        flowToRun: "flow",
        messages: [{ role: "user", content: "pay" }],
        requestCtx: { ssoToken: "bearer", executionId: "e1", clientId: "t1", userId: "u1", ...ctx },
        resolvedModel: "flow",
        finalize: async () => void finalized++,
        setRunUsage: () => {},
        jobRecovery: { maxAttempts: 3, leaseMs: 60_000, contextSecret: secret, durable },
      })) as unknown as { body: { id: string } };
      return { id: res.body.id, finalized: () => finalized };
    };
    const firstApproval = (): PendingApproval => {
      const p = asked[0];
      if (p === undefined) throw new Error("nothing was asked");
      return p;
    };
    return { store, jobs, durable, calls, gate, submit, retry, tokens, firstApproval };
  }

  test("waits for a person without holding anything, and continues when they decide", async () => {
    const s = setup();
    const job = await s.submit();
    await wait(80);
    expect(s.jobs.get(job.id)?.status).toBe("waiting_approval");
    expect(s.jobs.listOrphaned(Date.now() + 1e9)).toEqual([]);
    expect(job.finalized()).toBe(0);
    expect(s.calls).toEqual([]);
    expect(await s.durable.resumeDecided(s.jobs, s.retry, 0)).toEqual([]);
    const pending = await s.gate.listPending();
    expect(pending.map((p) => p.id)).toEqual([s.firstApproval().id]);

    expect(await s.gate.resolve(s.firstApproval().id, { approved: true })).toBe(true);
    expect(await s.durable.resumeDecided(s.jobs, s.retry, 60_000)).toEqual([job.id]);
    await wait(30);
    expect(s.jobs.get(job.id)?.status).toBe("completed");
    expect(s.jobs.get(job.id)?.result?.choices[0]?.message.content).toBe("done");
    expect(s.calls).toHaveLength(1);
    expect(s.tokens).toEqual(["bearer", "bearer"]);
    expect(await s.store.resumable(Date.now(), Date.now())).toEqual([]);
  });

  test("a denial reaches the model after the wait", async () => {
    const s = setup();
    const job = await s.submit();
    await wait(80);
    await s.gate.resolve(s.firstApproval().id, { approved: false, reason: "no" });
    await s.durable.resumeDecided(s.jobs, s.retry, 0);
    await wait(30);
    expect(s.jobs.get(job.id)?.result?.choices[0]?.message.content).toBe("denied: no");
    expect(s.calls).toEqual([]);
  });

  test("an approval nobody answers ends as a denial", async () => {
    const s = setup({ ttlMs: 50 });
    const job = await s.submit();
    await wait(100);
    expect(await s.gate.resolve(s.firstApproval().id, { approved: true })).toBe(false);
    expect(await s.durable.resumeDecided(s.jobs, s.retry, 0)).toEqual([job.id]);
    await wait(30);
    expect(s.jobs.get(job.id)?.result?.choices[0]?.message.content).toContain("NOT executed");
    expect(s.calls).toEqual([]);
  });

  test("a process without the caller's token leaves the job alone at first", async () => {
    const s = setup();
    const job = await s.submit();
    await wait(80);
    await s.gate.resolve(s.firstApproval().id, { approved: true });
    const other = new DurableJobs(s.store);
    expect(await other.resumeDecided(s.jobs, s.retry, 60_000)).toEqual([]);
    expect(await other.resumeDecided(s.jobs, s.retry, -1000)).toEqual([job.id]);
  });

  test("a cancelled job does not come back", async () => {
    const s = setup();
    const job = await s.submit();
    await wait(80);
    expect(s.jobs.cancel(job.id)).toBe(true);
    await s.gate.resolve(s.firstApproval().id, { approved: true });
    expect(await s.durable.resumeDecided(s.jobs, s.retry, 0)).toEqual([]);
    expect(s.jobs.get(job.id)?.status).toBe("cancelled");
    expect(s.calls).toEqual([]);
  });

  test("is not run again when its journal was erased", async () => {
    const s = setup();
    const job = await s.submit();
    await wait(80);
    await s.store.close(job.id);
    const record = s.jobs.resume(job.id);
    if (record === undefined) throw new Error("not waiting");
    await s.retry(record);
    expect(s.jobs.get(job.id)?.status).toBe("failed");
    expect(s.tokens).toHaveLength(1);
  });

  test("a tenant without content logging gets no journal", async () => {
    const s = setup();
    const job = await s.submit({ contentLogging: "metadata-only" });
    await wait(80);
    expect(s.jobs.get(job.id)?.durable).toBeUndefined();
    expect(s.jobs.get(job.id)?.status).toBe("completed");
  });

  test("a settled approval keeps its votes and requester in the stored row and the receipt record", async () => {
    const s = setup();
    const job = await s.submit();
    await wait(80);
    const id = s.firstApproval().id;
    const settled = await s.gate.submitDecision(id, {
      approved: true,
      by: "Ann",
      subject: "sub-ann",
      ids: ["ann@example.org"],
      tenant: "t1",
    });
    expect(settled.status).toBe("settled");
    // The final vote is persisted atomically with the decision, so a crash
    // between settle and receipt cannot lose the decider.
    const stored = await s.store.getApproval(id);
    expect(stored?.decisions?.map((v) => v.subject)).toEqual(["sub-ann"]);
    const resolved = await s.gate.getResolved(id);
    expect(resolved?.decisions?.map((v) => v.by)).toEqual(["Ann"]);
    expect(resolved?.requester).toBeDefined();
    expect(resolved?.rule).toEqual({ approvers: "self", scopes: [] });
    expect(await s.durable.resumeDecided(s.jobs, s.retry, 60_000)).toEqual([job.id]);
    await wait(30);
    expect(s.jobs.get(job.id)?.status).toBe("completed");
  });

  for (const kind of ["memory", "postgres"] as const) {
    describe.skipIf(kind === "postgres" && noPostgres)(`a restart during an open approval (${kind})`, () => {
      /** The first process asks and is gone; `next` starts one on the same stores. */
      async function interrupted(opts: { timeoutMs?: number } = {}) {
        const store =
          kind === "memory" ? new InMemoryDurableRunStore() : new PostgresDurableRunStore(await emptyDatabase());
        const jobs = new InMemoryJobStore();
        let modelCalls = 0;
        const start = (timeoutMs?: number) => {
          const model = journaledModel(
            new MockLanguageModelV4({
              doGenerate: async () => {
                modelCalls++;
                return {
                  content: [{ type: "text", text: "pay it" }],
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: {
                    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                  warnings: [],
                };
              },
            }),
          );
          return setup({
            store,
            jobs,
            think: () => generateText({ model, prompt: "what now" }),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
        };
        const first = start(opts.timeoutMs);
        const job = await first.submit();
        await wait(150);
        /**
         * One poll of the resume loop, a moment after the decision: Postgres
         * stamps it in microseconds and the poll asks in whole milliseconds, so
         * in the same millisecond the job is not due yet. The real loop finds it
         * on its next round.
         */
        const poll = async (process: ReturnType<typeof setup>, graceMs: number) => {
          await wait(20);
          return process.durable.resumeDecided(jobs, process.retry, graceMs);
        };
        return { first, job, jobs, store, poll, next: () => start(), modelCalls: () => modelCalls };
      }

      test("a parked job keeps its question and runs once after the decision", async () => {
        const { first, job, jobs, store, poll, next, modelCalls } = await interrupted();
        expect(jobs.get(job.id)?.status).toBe("waiting_approval");

        const second = next();
        const pending = await second.gate.listPending();
        expect(pending.map((p) => p.id)).toEqual([first.firstApproval().id]);
        expect(pending[0]?.args).toEqual({ n: 1 });
        expect(await poll(second, -1000)).toEqual([]);

        const settled = await second.gate.submitDecision(first.firstApproval().id, {
          approved: true,
          by: "Ann",
          subject: "sub-ann",
          tenant: "t1",
        });
        expect(settled.status).toBe("settled");
        // Without the caller's token it first leaves the job to the process that has it.
        expect(await poll(second, 60_000)).toEqual([]);
        expect(await poll(second, -1000)).toEqual([job.id]);
        await wait(100);

        expect(jobs.get(job.id)?.status).toBe("completed");
        expect(jobs.get(job.id)?.result?.choices[0]?.message.content).toBe("done");
        expect([first.calls.length, second.calls.length]).toEqual([0, 1]);
        expect(second.tokens).toEqual([""]);
        expect(modelCalls()).toBe(1);
        expect(await store.open({ runId: job.id, resuming: true })).toBe(false);
      });

      for (const decided of ["before", "after"] as const) {
        test(`a job lost while it still waited runs once, decided ${decided} its recovery`, async () => {
          // The first process never gets to park the job.
          const { first, job, jobs, poll, next, modelCalls } = await interrupted({ timeoutMs: 600_000 });
          expect(jobs.get(job.id)?.status).toBe("running");
          const id = first.firstApproval().id;

          const second = next();
          const decide = async () => expect(await second.gate.resolve(id, { approved: true })).toBe(true);
          if (decided === "before") await decide();
          const sweeper = createJobRecoverySweeper(
            { intervalMs: 1000 },
            { jobStore: jobs, retry: second.retry, clock: () => Date.now() + 120_000 },
          );
          expect((await sweeper.tick()).retried).toEqual([job.id]);
          await wait(150);
          if (decided === "after") {
            expect(jobs.get(job.id)?.status).toBe("waiting_approval");
            // The same question, not a second one.
            expect((await second.gate.listPending()).map((p) => p.id)).toEqual([id]);
            await decide();
            expect(await poll(second, -1000)).toEqual([job.id]);
            await wait(100);
          }

          expect(jobs.get(job.id)?.status).toBe("completed");
          expect([first.calls.length, second.calls.length]).toEqual([0, 1]);
          expect(modelCalls()).toBe(1);
        });
      }
    });
  }
});

describe.skipIf(noPostgres)("durable run stores agree (real Postgres)", () => {
  beforeEach(async () => {
    await emptyDatabase();
  });

  for (const kind of ["memory", "postgres"] as const) {
    test(kind, async () => {
      if (db === undefined) throw new Error("no database");
      const s: DurableRunStore = kind === "memory" ? new InMemoryDurableRunStore() : new PostgresDurableRunStore(db);
      const soon = () => Date.now() + 1000;
      expect(await s.open({ runId: "r", resuming: true })).toBe(false);
      expect(await s.open({ runId: "r", tenantId: "t", resuming: false })).toBe(true);
      expect(await s.open({ runId: "r", resuming: true })).toBe(true);

      expect(await s.startStep("r", { key: "k", label: "l" })).toBe(true);
      expect(await s.startStep("r", { key: "k", label: "l" })).toBe(false);
      expect(await s.steps("r")).toEqual([{ key: "k", label: "l" }]);
      await s.finishStep("r", { key: "k", label: "l", result: "1" });
      await s.finishStep("r", { key: "k2", label: "l", result: "2" });
      expect(await s.steps("r")).toEqual([
        { key: "k", label: "l", result: "1" },
        { key: "k2", label: "l", result: "2" },
      ]);
      await s.dropStep("r", "k");
      expect(await s.steps("r")).toHaveLength(1);

      const ask = (id: string, expiresInMs: number): PendingApproval => ({
        id,
        executionId: "e",
        nodeId: "n",
        tool: "a/b",
        args: {},
        requestedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
      });
      const first = ask("a1", 60_000);
      expect(await s.askApproval("r", "q", first)).toEqual({ pending: first });
      expect((await s.askApproval("r", "q", ask("a2", 60_000))).pending.id).toBe("a1");
      const late = await s.askApproval("r", "q2", ask("a3", -1));
      expect(late.decision?.approved).toBe(false);
      expect((await s.openApprovals(Date.now())).map((p) => p.id)).toEqual(["a1"]);
      expect(await s.claim("r")).toBe(false);
      await s.suspend("r");
      expect(await s.resumable(Date.now(), soon())).toEqual([]);
      expect(await s.decideApproval("a3", { approved: true }, Date.now())).toBeUndefined();
      expect((await s.decideApproval("a1", { approved: true, by: "p" }, Date.now()))?.id).toBe("a1");
      expect(await s.decideApproval("a1", { approved: false }, Date.now())).toBeUndefined();
      expect((await s.askApproval("r", "q", first)).decision).toEqual({ approved: true, by: "p" });
      expect(await s.resumable(Date.now(), Date.now() - 60_000)).toEqual([]);
      expect(await s.resumable(Date.now(), soon())).toEqual(["r"]);
      expect(await Promise.all([s.claim("r"), s.claim("r")])).toContain(false);
      expect(await s.resumable(Date.now(), soon())).toEqual([]);
      await s.purge(Date.now() - 60_000);
      expect(await s.open({ runId: "r", resuming: true })).toBe(true);
      await s.close("r");
      expect(await s.open({ runId: "r", resuming: true })).toBe(false);
      expect(await s.openApprovals(Date.now())).toEqual([]);
    });
  }
});
