// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the code-mode bridge (ADR-0048, task T5.2).
 *
 * The bridge's whole promise is that a program-issued tool call passes the
 * SAME chain as a `tool` node call and nothing else. These tests drive the
 * NDJSON protocol against a mock sandbox — the mock plays the container: it
 * receives the handshake, emits frames through `onLine`, and reads the host's
 * answer frames. What must hold:
 * - an allowed call runs the chain and answers ok;
 * - a tool outside the allow-list is refused AT the bridge (the chain is
 *   never consulted — no approval request, no MCP call);
 * - an approval-required tool pauses on the gate and a denial answers as a
 *   branchable error;
 * - the per-program call budget and the run budget answer, not crash;
 * - a protocol violation kills the run; unframed stdout is only a log;
 * - only the emitted value reaches the model;
 * - without `config.codeMode` there is no tool at all.
 */

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { ToolSet } from "ai";
import { decodeJwt } from "jose";
import { getTransactionOrchestrator } from "../../transaction/orchestrator.js";
import {
  buildCodeModeTools,
  CODE_MODE_TOOL_NAME,
  parseCodeModeConfig,
  type CodeModeToolHooks,
} from "../code-mode.js";
import { CODE_MODE_MAX_CALLS } from "../../sandbox/tool-program.js";
import { ExecutionBudgetExceededError } from "../execution-budget.js";
import type { FlowNode } from "../../types/flow.js";
import type { ExecRuntime } from "../exec-runtime.js";
import { createToolAuthzEngine } from "../tool-authz.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import type {
  SandboxProgramOutcome,
  SandboxService,
} from "../../sandbox/sandbox-service.js";
import type {
  SandboxRpcHandle,
  SandboxRunResult,
} from "../../sandbox/docker-backend.js";

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

const NODE: FlowNode = {
  id: "n1",
  type: "llm",
  tools: ["crm/create_task"],
  config: { codeMode: { enabled: true, tools: ["crm/create_task"] } },
};

const CALL_FRAME = JSON.stringify({
  id: 1,
  call: "crm/create_task",
  args: { title: "x" },
});

function completedRun(extra?: Partial<SandboxRunResult>): SandboxRunResult {
  return {
    status: "completed",
    stdout: "",
    stderr: "",
    truncated: false,
    durationMs: 5,
    summary: "The program completed.",
    ...extra,
  };
}

interface HarnessOptions {
  runtime?: Record<string, unknown>;
  outcome?: SandboxProgramOutcome;
  toolContent?: unknown;
}

interface Harness {
  hooks: CodeModeToolHooks;
  tools: ToolSet;
  /** Frames the host wrote to the program, parsed, in order. */
  frames: () => Record<string, unknown>[];
  /** Feed one stdout line from the (mock) program to the bridge. */
  feed: (line: string) => Promise<void>;
  /** Resolve the container's `done` promise. */
  finish: (result?: Partial<SandboxRunResult>) => void;
  waitFor: (cond: () => boolean, what: string) => Promise<void>;
  run: (source: string) => Promise<unknown>;
  mcpCalls: () => unknown[];
  killed: () => boolean;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const written: Record<string, unknown>[] = [];
  const mcp: unknown[] = [];
  let killed = false;
  let feedLine: ((line: string) => void) | undefined;
  let finishDone: (result: SandboxRunResult) => void = () => {};
  const done = new Promise<SandboxRunResult>((resolve) => {
    finishDone = resolve;
  });

  const handle: SandboxRpcHandle = {
    writeFrame: (line: string) => {
      written.push(JSON.parse(line) as Record<string, unknown>);
    },
    closeStdin: () => {},
    kill: () => {
      killed = true;
    },
    done,
  };

  const sandbox = {
    available: true,
    writeScript: async (params: { relativePath: string }) => ({
      absolutePath: `/tmp/workspace/${params.relativePath}`,
      relativePath: params.relativePath,
      bytes: 10,
    }),
    executeProgram: (params: { onLine: (line: string) => void }) => {
      feedLine = params.onLine;
      return Promise.resolve(options.outcome ?? { kind: "executed", handle });
    },
  } as unknown as SandboxService;

  const mcpWrapper = {
    listTools: async () => ["crm/create_task"],
    getFilteredToolSchema: async (_s: string, t: string) => ({
      name: t,
      inputSchema: { type: "object", properties: {} },
    }),
    callTool: async (serverName: string, toolName: string, args: unknown) => {
      mcp.push({ serverName, toolName, args });
      return { content: options.toolContent ?? { ok: true } };
    },
  } as unknown as McpWrapperService;

  const runtime = {
    mcpWrapper,
    ctx: { executionId: "exec-1" },
    metrics: { recordCounter: () => {} },
    onToolCall: async () => {},
    onToolResult: async () => {},
    onNodeDiagnostic: () => {},
    ...options.runtime,
  } as unknown as ExecRuntime;

  const hooks: CodeModeToolHooks = {
    runtime,
    node: NODE,
    sandbox,
    scope: { tenantId: "t", userId: "u", assistantId: "a" },
    autonomy: "supervised",
    assistantActive: true,
    allowedTools: ["crm/create_task"],
  };
  const tools = buildCodeModeTools(hooks);

  const waitFor = async (cond: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 500; i += 1) {
      if (cond()) return;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    throw new Error(`timed out waiting for ${what}`);
  };

  const run = async (source: string): Promise<unknown> => {
    const key = Object.keys(tools)[0];
    if (key === undefined) throw new Error("expected the code-mode tool to exist");
    const entry = tools[key];
    if (entry?.execute === undefined) throw new Error("expected execute");
    return entry.execute({ language: "javascript", source }, {
      toolCallId: "call-1",
    } as never);
  };

  return {
    hooks,
    tools,
    frames: () => written.slice(),
    feed: async (line: string) => {
      await waitFor(() => feedLine !== undefined, "executeProgram to start");
      if (feedLine === undefined) throw new Error("unreachable");
      feedLine(line);
    },
    finish: (result) => {
      finishDone(completedRun(result));
    },
    waitFor,
    run,
    mcpCalls: () => mcp.slice(),
    killed: () => killed,
  };
}

// ---------------------------------------------------------------------------
// parseCodeModeConfig — the opt-in gate
// ---------------------------------------------------------------------------

describe("parseCodeModeConfig", () => {
  test("only an explicit opt-in with a non-empty allow-list parses", () => {
    expect(parseCodeModeConfig(undefined)).toBeUndefined();
    expect(parseCodeModeConfig({})).toBeUndefined();
    expect(parseCodeModeConfig({ codeMode: undefined })).toBeUndefined();
    expect(parseCodeModeConfig({ codeMode: "yes" })).toBeUndefined();
    expect(parseCodeModeConfig({ codeMode: [] })).toBeUndefined();
    expect(
      parseCodeModeConfig({ codeMode: { enabled: false, tools: ["a/b"] } }),
    ).toBeUndefined();
    expect(parseCodeModeConfig({ codeMode: { enabled: true } })).toBeUndefined();
    expect(
      parseCodeModeConfig({ codeMode: { enabled: true, tools: [] } }),
    ).toBeUndefined();
    expect(
      parseCodeModeConfig({ codeMode: { enabled: true, tools: ["  "] } }),
    ).toBeUndefined();
    expect(
      parseCodeModeConfig({
        codeMode: { enabled: true, tools: ["crm/create_task"] },
      }),
    ).toEqual({ enabled: true, tools: ["crm/create_task"] });
  });
});

// ---------------------------------------------------------------------------
// The tool exists only through the config field
// ---------------------------------------------------------------------------

describe("buildCodeModeTools", () => {
  test("builds exactly one tool named run_tool_program (key-suffixed if taken)", () => {
    const h = makeHarness();
    const keys = Object.keys(h.tools);
    expect(keys.length).toBe(1);
    expect(keys[0]).toBe(CODE_MODE_TOOL_NAME);
    const withCollision = buildCodeModeTools({
      ...h.hooks,
      existingTools: {
        [CODE_MODE_TOOL_NAME]: h.tools[CODE_MODE_TOOL_NAME] as never,
      },
    });
    expect(Object.keys(withCollision)[0]).not.toBe(CODE_MODE_TOOL_NAME);
  });

  test("the description names the bridged functions and the rules", () => {
    const h = makeHarness();
    const entry = h.tools[CODE_MODE_TOOL_NAME];
    const description = String((entry as { description?: string }).description);
    expect(description).toContain("crm_create_task() → crm/create_task");
    expect(description).toContain("emit(value)");
    expect(description).toContain(String(CODE_MODE_MAX_CALLS));
  });

  test("a non-javascript language is rejected without touching the sandbox", async () => {
    const h = makeHarness();
    const key = Object.keys(h.tools)[0] as string;
    const entry = h.tools[key];
    if (entry?.execute === undefined) throw new Error("expected execute");
    const result = (await entry.execute(
      { language: "python", source: "print(1)" },
      { toolCallId: "c" } as never,
    )) as Record<string, unknown>;
    expect(result.status).toBe("rejected");
    expect(h.mcpCalls().length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The bridged call chain
// ---------------------------------------------------------------------------

describe("bridged calls", () => {
  test("a program call carries a transaction token and settles its invocation", async () => {
    const env = {
      TRANSACTION_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      AGENT_TRANSACTION_ACTION_PROOF: "true",
    };
    const before = Object.keys(env).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    try {
      let seen: { invocationId?: string; transaction?: { token?: string } } | undefined;
      const mcpWrapper = {
        listTools: async () => ["crm/create_task"],
        getFilteredToolSchema: async () => ({
          name: "create_task",
          inputSchema: { type: "object", properties: {} },
        }),
        getTransactionCapabilities: async () => ({
          protocol: "v1",
          issuer: "crm",
          audiences: ["crm"],
          enforcement: "optional",
          signingAlgorithms: ["EdDSA"],
          features: { idempotency: true, budgets: true, compensation: true, evidenceLineage: true },
          maxTokenTtlSeconds: 60,
        }),
        callTool: async (_s: string, _t: string, _a: unknown, _c: unknown, opts: typeof seen) => {
          seen = opts;
          return { content: { ok: true } };
        },
      };
      const h = makeHarness({ runtime: { mcpWrapper } });
      const runPromise = h.run("emit(1);");
      await h.feed(CALL_FRAME);
      await h.waitFor(() => h.frames().length >= 1, "answer frame");
      h.finish();
      await runPromise;
      const claims = decodeJwt(seen?.transaction?.token ?? "") as {
        invocationId?: string;
        actionProof?: { arguments: Array<{ name: string; origin: string }> };
      };
      expect(claims.invocationId).toBe(seen?.invocationId);
      expect(claims.actionProof?.arguments).toMatchObject([{ name: "title", origin: "unknown" }]);
      const record = await getTransactionOrchestrator()?.ledger.get(seen?.invocationId ?? "");
      expect(record?.state).toBe("committed");
    } finally {
      for (const [key, value] of before) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("an allowed call runs the chain, answers ok, and only emit reaches the model", async () => {
    const h = makeHarness({ toolContent: { id: "task-7" } });
    const runPromise = h.run("emit(1);");
    await h.feed(CALL_FRAME);
    await h.waitFor(() => h.frames().length >= 1, "answer frame");
    expect(h.mcpCalls()).toEqual([
      { serverName: "crm", toolName: "create_task", args: { title: "x" } },
    ]);
    // The answer frame goes to the program only — the model never sees it.
    expect(h.frames()[0]).toEqual({ id: 1, ok: true, result: { id: "task-7" } });
    h.feed(JSON.stringify({ result: { done: true } }));
    h.finish();
    const result = (await runPromise) as Record<string, unknown>;
    expect(result.status).toBe("completed");
    expect(result.emitted).toBe('{"done":true}');
    expect(result.calls).toBe(1);
    // Intermediate tool results stay out of the model context.
    expect(JSON.stringify(result)).not.toContain("task-7");
  });

  test("an egress guardrail scrubs bridged args; a block verdict denies the call", async () => {
    // `runtime.toolEgressGuardrail` is the guardrail itself, not the agent
    // path's AgentEgressHooks wrapper — the bridge must call it directly.
    const counters: { name: string; tags: Record<string, string> }[] = [];
    const scrubbing = makeHarness({
      runtime: {
        toolEgressGuardrail: {
          enabled: true,
          mode: "redact",
          scrub: (args: Record<string, unknown>) => ({
            args: { ...args, title: "[redacted]" },
            findings: { email: 1 },
          }),
        },
        metrics: {
          recordCounter: (name: string, tags: Record<string, string>) => {
            counters.push({ name, tags });
          },
        },
      },
    });
    const runPromise = scrubbing.run("emit(1);");
    await scrubbing.feed(CALL_FRAME);
    await scrubbing.waitFor(() => scrubbing.frames().length >= 1, "answer frame");
    const sent = scrubbing.mcpCalls() as { args: Record<string, unknown> }[];
    expect(sent[0]?.args).toEqual({ title: "[redacted]" });
    expect(counters).toContainEqual({
      name: "aiperator_tool_egress_findings_total",
      tags: { tool: "crm/create_task", mode: "redact" },
    });
    scrubbing.feed(JSON.stringify({ result: 1 }));
    scrubbing.finish();
    await runPromise;

    const blocking = makeHarness({
      runtime: {
        toolEgressGuardrail: {
          enabled: true,
          mode: "block",
          scrub: (args: Record<string, unknown>) => ({
            args,
            findings: { secret: 1 },
          }),
        },
      },
    });
    const blockedPromise = blocking.run("emit(1);");
    await blocking.feed(CALL_FRAME);
    await blocking.waitFor(() => blocking.frames().length >= 1, "refusal frame");
    expect(blocking.frames()[0]?.ok).toBe(false);
    expect(String(blocking.frames()[0]?.error)).toContain("sensitive data");
    expect(blocking.mcpCalls().length).toBe(0);
    blocking.feed(JSON.stringify({ result: 1 }));
    blocking.finish();
    await blockedPromise;
  });

  test("a tool outside the allow-list is refused at the bridge, chain untouched", async () => {
    const h = makeHarness();
    const runPromise = h.run("emit(1);");
    await h.feed(
      JSON.stringify({ id: 1, call: "billing/delete_invoice", args: {} }),
    );
    await h.waitFor(() => h.frames().length >= 1, "refusal frame");
    const frame = h.frames()[0];
    expect(frame?.ok).toBe(false);
    expect(String(frame?.error)).toContain("not available to this program");
    // The chain was never consulted: no MCP call, and the refusal names the
    // allow-list so the model can self-correct.
    expect(h.mcpCalls().length).toBe(0);
    expect(String(frame?.error)).toContain("crm/create_task");
    h.feed(JSON.stringify({ result: null }));
    h.finish();
    await runPromise;
  });

  test("an approval-required tool pauses on the gate; a denial answers and stops", async () => {
    let resolveGate: (v: { approved: boolean; reason?: string }) => void =
      () => {};
    const gate = {
      enabled: true,
      requires: (toolRef: string) => toolRef === "crm/create_task",
      request: () =>
        new Promise<{ approved: boolean; reason?: string }>((resolve) => {
          resolveGate = resolve;
        }),
    };
    const h = makeHarness({ runtime: { approvalGate: gate } });
    const runPromise = h.run("emit(1);");
    await h.feed(CALL_FRAME);
    // The run is paused: no answer yet, no MCP call yet — the program waits
    // exactly as a direct tool call would.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.frames().length).toBe(0);
    expect(h.mcpCalls().length).toBe(0);
    resolveGate({ approved: false, reason: "reviewer declined" });
    await h.waitFor(() => h.frames().length >= 1, "denial frame");
    expect(h.frames()[0]?.ok).toBe(false);
    expect(String(h.frames()[0]?.error)).toContain("not approved");
    expect(String(h.frames()[0]?.error)).toContain("Do not retry");
    expect(h.mcpCalls().length).toBe(0);
    h.feed(JSON.stringify({ result: null }));
    h.finish();
    await runPromise;
  });

  test("an approved tool call proceeds through the gate to the server", async () => {
    const gate = {
      enabled: true,
      requires: () => true,
      request: async () => ({ approved: true }),
    };
    const h = makeHarness({ runtime: { approvalGate: gate } });
    const runPromise = h.run("emit(1);");
    await h.feed(CALL_FRAME);
    await h.waitFor(() => h.frames().length >= 1, "answer frame");
    expect(h.frames()[0]?.ok).toBe(true);
    expect(h.mcpCalls().length).toBe(1);
    h.feed(JSON.stringify({ result: null }));
    h.finish();
    await runPromise;
  });

  test("a call the policy forbids is refused without asking a reviewer", async () => {
    let asked = 0;
    const gate = {
      enabled: true,
      requires: () => true,
      request: async () => {
        asked += 1;
        return { approved: true };
      },
    };
    const h = makeHarness({
      runtime: {
        approvalGate: gate,
        toolAuthzEngine: createToolAuthzEngine({
          rules: [{ id: "no-tasks", tool: "crm/create_task", action: "deny" }],
        }),
      },
    });
    const runPromise = h.run("emit(1);");
    await h.feed(CALL_FRAME);
    await h.waitFor(() => h.frames().length === 1, "the refusal frame");
    expect(String(h.frames()[0]?.error)).toContain("denied by the authorization policy");
    expect(asked).toBe(0);
    expect(h.mcpCalls()).toHaveLength(0);
    h.finish();
    await runPromise;
  });

  test("authorizationEnabled: false skips the approval gate entirely", async () => {
    let gateUsed = false;
    const gate = {
      enabled: true,
      requires: () => {
        gateUsed = true;
        return true;
      },
      request: async () => ({ approved: false }),
    };
    const h = makeHarness({
      runtime: { approvalGate: gate, authorizationEnabled: false },
    });
    const runPromise = h.run("emit(1);");
    await h.feed(CALL_FRAME);
    await h.waitFor(() => h.frames().length >= 1, "answer frame");
    expect(gateUsed).toBe(false);
    expect(h.frames()[0]?.ok).toBe(true);
    h.feed(JSON.stringify({ result: null }));
    h.finish();
    await runPromise;
  });
});

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

describe("budgets", () => {
  test("the call past the per-program limit is refused with a readable status", async () => {
    const h = makeHarness();
    const runPromise = h.run("emit(1);");
    for (let i = 1; i <= CODE_MODE_MAX_CALLS; i += 1) {
      await h.feed(
        JSON.stringify({ id: i, call: "crm/create_task", args: { n: i } }),
      );
    }
    await h.waitFor(
      () => h.frames().length >= CODE_MODE_MAX_CALLS,
      "the first 32 answers",
    );
    await h.feed(JSON.stringify({ id: 999, call: "crm/create_task", args: {} }));
    await h.waitFor(
      () => h.frames().length >= CODE_MODE_MAX_CALLS + 1,
      "the over-budget answer",
    );
    const all = h.frames();
    expect(all[CODE_MODE_MAX_CALLS - 1]?.ok).toBe(true);
    const overFrame = all[CODE_MODE_MAX_CALLS];
    expect(overFrame?.ok).toBe(false);
    expect(String(overFrame?.error)).toContain(
      `at most ${CODE_MODE_MAX_CALLS} tool calls`,
    );
    expect(h.mcpCalls().length).toBe(CODE_MODE_MAX_CALLS);
    h.feed(JSON.stringify({ result: null }));
    h.finish();
    await runPromise;
  });

  test("an exhausted run budget answers instead of crashing the run", async () => {
    const budget = {
      check: (): never => {
        throw new ExecutionBudgetExceededError("toolCalls", 5, 5);
      },
      addToolCall: () => {},
    };
    const h = makeHarness({ runtime: { executionBudget: budget } });
    const runPromise = h.run("emit(1);");
    await h.feed(CALL_FRAME);
    await h.waitFor(() => h.frames().length >= 1, "budget frame");
    expect(h.frames()[0]?.ok).toBe(false);
    expect(String(h.frames()[0]?.error)).toContain("toolCalls");
    expect(String(h.frames()[0]?.error)).toContain("5/5");
    expect(String(h.frames()[0]?.error)).toContain("emit(value)");
    // The program survives and can still emit what it has.
    h.feed(JSON.stringify({ result: { partial: true } }));
    h.finish();
    const result = (await runPromise) as Record<string, unknown>;
    expect(result.status).toBe("completed");
    expect(String(result.emitted)).toContain("partial");
  });
});

// ---------------------------------------------------------------------------
// Protocol discipline
// ---------------------------------------------------------------------------

describe("protocol discipline", () => {
  test("an invalid control-shaped frame stops the run and kills the program", async () => {
    const h = makeHarness();
    const runPromise = h.run("emit(1);");
    await h.feed(JSON.stringify({ nonsense: true }));
    await h.waitFor(() => h.killed(), "kill");
    h.finish();
    const result = (await runPromise) as Record<string, unknown>;
    expect(result.status).toBe("protocol_error");
    expect(String(result.message)).toContain("Rewrite it");
  });

  test("unframed stdout is collected as a log, never treated as control", async () => {
    const h = makeHarness();
    const runPromise = h.run("emit(1);");
    await h.feed("a plain print statement");
    await h.feed(JSON.stringify({ log: "structured", level: "warn" }));
    expect(h.killed()).toBe(false);
    h.feed(JSON.stringify({ result: { ok: 1 } }));
    h.finish();
    const result = (await runPromise) as Record<string, unknown>;
    expect(result.status).toBe("completed");
    expect(result.logs).toEqual([
      "[info] a plain print statement",
      "[warn] structured",
    ]);
  });

  test("log collection is bounded and reports truncation", async () => {
    const h = makeHarness();
    const runPromise = h.run("emit(1);");
    for (let i = 0; i < 250; i += 1) {
      await h.feed(JSON.stringify({ log: "x", level: "info" }));
    }
    h.feed(JSON.stringify({ result: null }));
    h.finish();
    const result = (await runPromise) as Record<string, unknown>;
    expect((result.logs as string[]).length).toBe(200);
    expect(result.logs_truncated).toBe(true);
  });

  test("a program error frame surfaces as program_error with logs", async () => {
    const h = makeHarness();
    const runPromise = h.run("emit(1);");
    await h.feed(JSON.stringify({ log: "before the crash", level: "info" }));
    h.feed(JSON.stringify({ error: "TypeError: x is not a function" }));
    h.finish();
    const result = (await runPromise) as Record<string, unknown>;
    expect(result.status).toBe("program_error");
    expect(result.message).toContain("TypeError");
    expect(result.logs).toEqual(["[info] before the crash"]);
  });

  test("a run that finishes without emit reports no_result", async () => {
    const h = makeHarness();
    const runPromise = h.run("const x = 1;");
    h.finish();
    const result = (await runPromise) as Record<string, unknown>;
    expect(result.status).toBe("no_result");
    expect(String(result.message)).toContain("without calling emit");
  });

  test("a timeout run reports its status and summary", async () => {
    const h = makeHarness();
    const runPromise = h.run("while(true){}");
    h.finish({
      status: "timeout",
      summary: "The program ran past its time limit and was stopped.",
    });
    const result = (await runPromise) as Record<string, unknown>;
    expect(result.status).toBe("timeout");
    expect(String(result.message)).toContain("time limit");
  });
});

// ---------------------------------------------------------------------------
// Sandbox refusals
// ---------------------------------------------------------------------------

describe("sandbox refusals", () => {
  test("a refused program returns the refusal detail without running anything", async () => {
    const h = makeHarness({
      outcome: {
        kind: "refused",
        detail: "Code execution is not enabled for this assistant.",
      },
    });
    const result = (await h.run("emit(1);")) as Record<string, unknown>;
    expect(result.status).toBe("refused");
    expect(result.message).toContain("not enabled");
    expect(h.mcpCalls().length).toBe(0);
  });

  test("a denied program (human declined) returns the denial detail", async () => {
    const h = makeHarness({
      outcome: {
        kind: "denied",
        detail: "A human declined to run the program. Do not retry it.",
        timedOut: false,
      },
    });
    const result = (await h.run("emit(1);")) as Record<string, unknown>;
    expect(result.status).toBe("denied");
    expect(result.message).toContain("declined");
  });
});
