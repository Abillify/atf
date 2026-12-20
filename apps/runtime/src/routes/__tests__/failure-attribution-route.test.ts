// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Integration tests for the failure-attribution route (ADR 0079, WS25-T06/T07).
 * The headline contract is tenant separation: a caller whose verified JWT
 * names tenant A must never see tenant B's executions — ids included.
 */
import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { createFailureAttributionRouter } from "../failure-attribution.js";
import { createOperatorAuthorizer } from "../../middleware/operator-rbac.js";
import type { JwtVerifier } from "../../middleware/jwt-verifier.js";
import type {
  TraceAnalysis,
  TraceAnalyzer,
} from "../../graph/trace-analyzer.js";
import { InMemoryDebugTraceStore } from "../../monitoring/debug-trace-store.js";
import {
  InMemoryExecutionFeedbackStore,
  type FeedbackUpsert,
} from "../../feedback/execution-feedback.js";
import type { DebugNodeTrace, DebugTrace } from "../../types/debug-trace.js";

const JWT_A = "aaa.aaa.aaa";
const JWT_B = "bbb.bbb.bbb";

/** Verifier that trusts exactly the two tenant tokens below. */
const verifier = {
  enabled: true,
  verify: async (t: string) => t === JWT_A || t === JWT_B,
  decodePayload: (t: string) =>
    t === JWT_A
      ? { role: "viewer", tenant_id: "tenant-a" }
      : t === JWT_B
        ? { role: "viewer", client_id: "tenant-b" }
        : { role: "viewer" },
} as unknown as JwtVerifier;

const operatorAuth = createOperatorAuthorizer({
  authRequired: true,
  jwtVerifier: verifier,
  tokens: [{ token: "shared-tok", role: "admin" }],
});

function node(overrides: Partial<DebugNodeTrace> = {}): DebugNodeTrace {
  return {
    node_id: "answer",
    node_type: "llm",
    status: "completed",
    started_at: "2026-12-20T10:00:00.000Z",
    finished_at: "2026-12-20T10:00:02.000Z",
    latency_ms: 2000,
    tool_calls: [],
    ...overrides,
  };
}

function trace(
  executionId: string,
  jwtClaims: Record<string, unknown>,
  overrides: Partial<DebugTrace> = {},
): DebugTrace {
  return {
    execution_id: executionId,
    flow_id: "my-flow",
    status: "error",
    started_at: "2026-12-20T10:00:00.000Z",
    finished_at: "2026-12-20T10:00:04.000Z",
    context: { jwt_claims: jwtClaims },
    input_messages: [{ role: "user", content: "Frage" }],
    nodes: [node()],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    errors: [],
    ...overrides,
  };
}

function buildStore(traces: DebugTrace[]): InMemoryDebugTraceStore {
  const store = new InMemoryDebugTraceStore();
  for (const t of traces) store.startTrace(t);
  return store;
}

function appWith(
  debugStore: InMemoryDebugTraceStore,
  feedbackStore?: InMemoryExecutionFeedbackStore,
  traceAnalyzer?: TraceAnalyzer,
): Hono {
  const app = new Hono();
  app.route(
    "/",
    createFailureAttributionRouter({
      debugStore,
      ...(feedbackStore !== undefined ? { feedbackStore } : {}),
      ...(traceAnalyzer !== undefined ? { traceAnalyzer } : {}),
      operatorAuth,
    }),
  );
  return app;
}

/** Stub analyzer recording which executions it was asked about (WS25-T07). */
function stubAnalyzer(opts: { fail?: boolean } = {}) {
  const calls: string[] = [];
  const analyzer: TraceAnalyzer = {
    async analyze(executionId: string): Promise<TraceAnalysis | undefined> {
      calls.push(executionId);
      if (opts.fail === true) throw new Error("model unavailable");
      return {
        executionId,
        flowId: "my-flow",
        status: "error",
        summary: "Antwort passt nicht zur gestellten Frage",
        rootCause: "Formulierung des Prompts mehrdeutig",
        findings: [
          {
            category: "logic",
            severity: "warn",
            nodeId: "answer",
            observation: "Antwort ignoriert die Zeitangabe der Frage",
            evidence: "keine Fehlerdiagnostik im Trace",
          },
        ],
        suggestions: [],
        metrics: {
          nodeCount: 1,
          totalLatencyMs: 2000,
          totalCost: 0,
          totalTokens: 15,
          errorNodeCount: 0,
          diagnosticCounts: { info: 0, warn: 0, error: 0 },
          toolCallCount: 0,
          toolErrorCount: 0,
          groundednessFailures: 0,
        },
      };
    },
  };
  return { analyzer, calls };
}

const asA = { Authorization: `Bearer ${JWT_A}` };
const asB = { Authorization: `Bearer ${JWT_B}` };
const asShared = { Authorization: "Bearer shared-tok" };

interface ResponseBody {
  window: {
    traces_scanned: number;
    candidates: number;
    returned: number;
    tenant_scoped: boolean;
    refined?: number;
    refine_errors?: number;
  };
  executions: {
    execution_id: string;
    flow_id: string;
    attribution?: { class: string; ruleId: string };
    refined_hint?: {
      summary: string;
      root_cause?: string;
      findings: { node_id?: string; observation: string }[];
    };
  }[];
  summary: { flowId: string; executions: number }[];
}

const ids = (body: ResponseBody) => body.executions.map((e) => e.execution_id);

async function get(app: Hono, headers: Record<string, string>, query = "") {
  const res = await app.request(`/monitoring/failure-attribution${query}`, {
    headers,
  });
  return { res, body: (await res.json()) as ResponseBody };
}

describe("GET /monitoring/failure-attribution — tenant separation", () => {
  const store = () =>
    buildStore([
      trace("aaaaaaaa-0000-4000-8000-000000000001", { tenant_id: "tenant-a" }),
      trace("bbbbbbbb-0000-4000-8000-000000000001", { client_id: "tenant-b" }),
      trace("00000000-0000-4000-8000-000000000001", {}),
    ]);

  it("tenant lives in the trace's recorded jwt_claims", async () => {
    // A trace whose context carries no claims at all belongs to `default` —
    // never to whichever tenant happens to ask.
    const store = buildStore([
      trace("99999999-0000-4000-8000-000000000001", {}, { context: {} }),
    ]);
    const { body } = await get(appWith(store), asA);
    expect(ids(body)).toEqual([]);
  });

  it("rejects an unauthenticated caller", async () => {
    const res = await appWith(store()).request(
      "/monitoring/failure-attribution",
    );
    expect(res.status).toBe(401);
  });

  it("Mandant A sieht keine Ausführungen von Mandant B", async () => {
    const { res, body } = await get(appWith(store()), asA);
    expect(res.status).toBe(200);
    expect(body.window.tenant_scoped).toBe(true);
    expect(ids(body)).toEqual(["aaaaaaaa-0000-4000-8000-000000000001"]);
    // Neither B's nor the default tenant's execution leaks into A's view.
    expect(JSON.stringify(body)).not.toContain("bbbbbbbb");
    expect(JSON.stringify(body)).not.toContain("00000000-0000");
  });

  it("Mandant B sieht nur die eigenen Ausführungen", async () => {
    const { body } = await get(appWith(store()), asB);
    expect(ids(body)).toEqual(["bbbbbbbb-0000-4000-8000-000000000001"]);
  });

  it("ein verifizierter Viewer ohne Tenant-Claim ist Operator und sieht das Fenster", async () => {
    // Boundary of the design: scoping comes from a tenant claim on the
    // VERIFIED token. A monitoring viewer whose IdP token names no tenant is
    // an operator, not a tenant user — they keep the whole window, like the
    // shared operator token below.
    const operatorAuthNoTenant = createOperatorAuthorizer({
      authRequired: true,
      jwtVerifier: {
        enabled: true,
        verify: async () => true,
        decodePayload: () => ({ role: "viewer" }),
      } as unknown as JwtVerifier,
    });
    const app = new Hono();
    app.route(
      "/",
      createFailureAttributionRouter({
        debugStore: store(),
        operatorAuth: operatorAuthNoTenant,
      }),
    );
    const { body } = await get(app, { Authorization: `Bearer ${JWT_A}` });
    expect(body.window.tenant_scoped).toBe(false);
    expect(ids(body)).toHaveLength(3);
  });

  it("ein Cross-Tenant-Operator (Shared-Token) sieht das ganze Fenster", async () => {
    const { body } = await get(appWith(store()), asShared);
    expect(body.window.tenant_scoped).toBe(false);
    expect(ids(body)).toHaveLength(3);
  });
});

describe("GET /monitoring/failure-attribution — selection", () => {
  it("picks error, failed-groundedness and negative feedback only", async () => {
    const feedback = new InMemoryExecutionFeedbackStore();
    const downRow: FeedbackUpsert = {
      tenantId: "default",
      executionId: "cccccccc-0000-4000-8000-000000000003",
      flowId: "my-flow",
      userId: "u1",
      rating: "down",
      reasons: ["wrong_data"],
    };
    await feedback.upsert(downRow);
    const store = buildStore([
      // 1: error status → candidate.
      trace("cccccccc-0000-4000-8000-000000000001", {}),
      // 2: completed but groundedness failed → candidate.
      trace("cccccccc-0000-4000-8000-000000000002", {}, {
        status: "completed",
        nodes: [node({ groundedness: { score: 0.2, passed: false, checked_sentences: 3, unsupported: [] } })],
      }),
      // 3: completed, grounded, but thumbs-down → candidate.
      trace("cccccccc-0000-4000-8000-000000000003", {}, { status: "completed" }),
      // 4: clean success, no feedback → NOT a candidate.
      trace("cccccccc-0000-4000-8000-000000000004", {}, { status: "completed" }),
    ]);
    const { body } = await get(appWith(store, feedback), asShared);
    expect(ids(body).sort()).toEqual([
      "cccccccc-0000-4000-8000-000000000001",
      "cccccccc-0000-4000-8000-000000000002",
      "cccccccc-0000-4000-8000-000000000003",
    ]);
    expect(body.window.candidates).toBe(3);
  });

  it("filters by flowId and since", async () => {
    const store = buildStore([
      trace("11111111-0000-4000-8000-000000000001", {}, { flow_id: "other" }),
      trace("22222222-0000-4000-8000-000000000001", {}, {
        started_at: "2026-12-19T10:00:00.000Z",
      }),
      trace("33333333-0000-4000-8000-000000000001", {}),
    ]);
    const flow = await get(appWith(store), asShared, "?flowId=my-flow");
    expect(ids(flow.body).sort()).toEqual([
      "22222222-0000-4000-8000-000000000001",
      "33333333-0000-4000-8000-000000000001",
    ]);
    const since = await get(
      appWith(store),
      asShared,
      "?since=2026-12-20T00:00:00.000Z",
    );
    // The 19th's run drops out; the other-flow run from the 20th stays —
    // since filters time only, flowId filters flow.
    expect(ids(since.body).sort()).toEqual([
      "11111111-0000-4000-8000-000000000001",
      "33333333-0000-4000-8000-000000000001",
    ]);
  });

  it("rejects a malformed since", async () => {
    const res = await appWith(buildStore([])).request(
      "/monitoring/failure-attribution?since=yesterday",
      { headers: asShared },
    );
    expect(res.status).toBe(400);
  });

  it("honours limit and reports the window honestly", async () => {
    const store = buildStore([
      trace("44444444-0000-4000-8000-000000000001", {}),
      trace("44444444-0000-4000-8000-000000000002", {}),
    ]);
    const { body } = await get(appWith(store), asShared, "?limit=1");
    expect(body.window.candidates).toBe(2);
    expect(body.window.returned).toBe(1);
    expect(body.executions).toHaveLength(1);
  });

  it("carries the attribution and the aggregate summary", async () => {
    const store = buildStore([
      trace("55555555-0000-4000-8000-000000000001", {}, {
        nodes: [
          node({
            diagnostics: [
              {
                at: "2026-12-20T10:00:01.000Z",
                level: "warn",
                code: "tool_loop_blocked",
                message: "loop",
              },
            ],
          }),
        ],
      }),
    ]);
    const { body } = await get(appWith(store), asShared);
    const exec = body.executions[0];
    expect(exec).toBeDefined();
    const summary = body.summary[0];
    expect(summary?.flowId).toBe("my-flow");
    expect(summary?.executions).toBe(1);
  });
});

describe("GET /monitoring/failure-attribution — refine=true (WS25-T07)", () => {
  /** One `unknown` (error, no signals) and one `tool_loop` execution. */
  const store = () =>
    buildStore([
      trace("77777777-0000-4000-8000-000000000001", {}),
      trace("77777777-0000-4000-8000-000000000002", {}, {
        nodes: [
          node({
            diagnostics: [
              {
                at: "2026-12-20T10:00:01.000Z",
                level: "warn",
                code: "tool_loop_blocked",
                message: "loop",
              },
            ],
          }),
        ],
      }),
    ]);

  it("ohne refine ruft der Analyzer nie", async () => {
    const { analyzer, calls } = stubAnalyzer();
    const { body } = await get(appWith(store(), undefined, analyzer), asShared);
    expect(calls).toEqual([]);
    expect(body.window.refined).toBeUndefined();
    for (const exec of body.executions) expect(exec.refined_hint).toBeUndefined();
  });

  it("verfeinert nur unknown und laesst die Klasse unveraendert", async () => {
    const { analyzer, calls } = stubAnalyzer();
    const { res, body } = await get(
      appWith(store(), undefined, analyzer),
      asShared,
      "?refine=true",
    );
    expect(res.status).toBe(200);
    // Only the unknown execution is sent to the model — never a classified one.
    expect(calls).toEqual(["77777777-0000-4000-8000-000000000001"]);
    const unknown = body.executions.find(
      (e) => e.execution_id === "77777777-0000-4000-8000-000000000001",
    );
    const loop = body.executions.find(
      (e) => e.execution_id === "77777777-0000-4000-8000-000000000002",
    );
    expect(unknown?.attribution?.class).toBe("unknown");
    expect(unknown?.refined_hint?.summary).toContain("Antwort passt nicht");
    expect(unknown?.refined_hint?.root_cause).toBe(
      "Formulierung des Prompts mehrdeutig",
    );
    expect(unknown?.refined_hint?.findings[0]?.node_id).toBe("answer");
    // The hint is advisory: the counted class stays unknown, tool_loop untouched.
    expect(loop?.attribution?.class).toBe("tool_loop");
    expect(loop?.refined_hint).toBeUndefined();
    expect(body.window.refined).toBe(1);
    expect(body.window.refine_errors).toBe(0);
  });

  it("Aggregation ist mit und ohne refine identisch", async () => {
    const { analyzer } = stubAnalyzer();
    const plain = await get(appWith(store()), asShared);
    const refined = await get(
      appWith(store(), undefined, analyzer),
      asShared,
      "?refine=true",
    );
    expect(refined.body.summary).toEqual(plain.body.summary);
  });

  it("ein Modellfehler laesst die deterministische Attribution erhalten", async () => {
    const { analyzer } = stubAnalyzer({ fail: true });
    const { res, body } = await get(
      appWith(store(), undefined, analyzer),
      asShared,
      "?refine=true",
    );
    expect(res.status).toBe(200);
    const unknown = body.executions.find(
      (e) => e.execution_id === "77777777-0000-4000-8000-000000000001",
    );
    expect(unknown?.attribution?.class).toBe("unknown");
    expect(unknown?.refined_hint).toBeUndefined();
    expect(body.window.refined).toBe(0);
    expect(body.window.refine_errors).toBe(1);
  });

  it("refine=true ohne konfigurierten Analyzer ist 503", async () => {
    const res = await appWith(store()).request(
      "/monitoring/failure-attribution?refine=true",
      { headers: asShared },
    );
    expect(res.status).toBe(503);
  });
});
