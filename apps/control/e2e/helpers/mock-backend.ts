// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * E2E test helper: Mock Backend
 *
 * Intercepts all backend API calls via Playwright's network route API so
 * tests run fully offline without a real backend. Each helper function
 * registers sensible default responses that keep the dashboard functional.
 */

import type { Page } from "@playwright/test";

// Minimal operator JWT (format-only, not cryptographically valid)
export const TEST_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
  "eyJzdWIiOiJ0ZXN0LW9wZXJhdG9yIiwiZW1haWwiOiJvcEBleGFtcGxlLmNvbSIsInJvbGUiOiJhZG1pbiIsImV4cCI6OTk5OTk5OTk5OX0." +
  "fakesignature";

const NOW = "2026-02-01T12:00:00.000Z";

const EVAL_RUN = (id: string, passRate: number, passed: boolean) => ({
  id,
  name: "dispatch",
  source: "manual",
  recordedAt: NOW,
  report: {
    name: "dispatch",
    total: 2,
    passed: passRate * 2,
    failed: 2 - passRate * 2,
    passRate,
    totalCost: 0.01,
    avgLatencyMs: 900,
    cases: [
      { id: "case-1", flow: "dispatch", passed, latencyMs: 900, cost: 0.01, responseText: "The finance team", assertions: [] },
    ],
  },
});

const MATRIX_RUN = {
  id: "matrix-1",
  name: "Dispatch Flow",
  createdBy: "op@example.com",
  createdAt: NOW,
  concurrency: 2,
  failed: 0,
  flows: ["dispatch", "example-flow"],
  status: "completed",
  completed: 1,
  total: 1,
  tasks: [{ id: "case-1", prompt: "Which team handles a billing question?" }],
  cells: [
    {
      id: "cell-1",
      taskId: "case-1",
      flowId: "dispatch",
      traceAvailable: false,
      status: "completed",
      passed: true,
      score: 1,
      responseText: "The finance team",
      executionId: "exec-aabbccdd-1234",
    },
  ],
};

const AGENTS = {
  generatedAt: NOW,
  window: { executions: 40, tenantScoped: false },
  agents: [
    {
      flowId: "dispatch",
      flowName: "Dispatch Flow",
      nodeId: "lead",
      label: "Lead",
      kind: "orchestrator",
      model: "openai/gpt-4o",
      tools: [],
      delegates: ["crm"],
      delegatedBy: [],
      limits: { maxSteps: 8 },
      observed: { runs: 12, errors: 3, avgLatencyMs: 900, p95LatencyMs: 2400, toolCalls: 0, toolErrors: 0, refusedCalls: 0, tokens: 8200, cost: 0.42, lastRunAt: NOW, lastExecutionId: "exec-aabbccdd-1234" },
      evaluation: { passed: 1, failed: 1 },
      checks: [
        { id: "reliability", status: "fail", reason: "error_rate", value: 0.25 },
        { id: "budget", status: "warn", reason: "steps_only" },
        { id: "verification", status: "warn", reason: "missing" },
        { id: "eval", status: "info", reason: "never" },
        { id: "red_team", status: "fail", reason: "bypassed", value: 0.25 },
        { id: "feedback", status: "ok", reason: "negative_rate", value: 0.05 },
      ],
      verdict: "fail",
    },
    {
      flowId: "dispatch",
      flowName: "Dispatch Flow",
      nodeId: "crm",
      label: "CRM worker",
      kind: "worker",
      model: "openai/gpt-4o-mini",
      tools: [
        { ref: "crm/search", readOnly: true, gated: false },
        { ref: "crm/update", readOnly: false, gated: true },
      ],
      delegates: [],
      delegatedBy: ["lead"],
      limits: { maxSteps: 5, maxToolCalls: 10 },
      observed: { runs: 9, errors: 0, avgLatencyMs: 400, p95LatencyMs: 700, toolCalls: 21, toolErrors: 0, refusedCalls: 2, tokens: 4100, cost: 0.05, lastRunAt: NOW, lastExecutionId: "exec-aabbccdd-1234" },
      checks: [
        { id: "budget", status: "ok", reason: "bounded" },
        { id: "approval", status: "ok", reason: "covered" },
        { id: "reliability", status: "ok", reason: "error_rate", value: 0 },
      ],
      verdict: "ok",
    },
  ],
};

const FAILURES = {
  window: { traces_scanned: 40, candidates: 1, returned: 1, tenant_scoped: false },
  executions: [
    {
      execution_id: "exec-aabbccdd-1234",
      flow_id: "dispatch",
      status: "error",
      started_at: NOW,
      finished_at: NOW,
      attribution: {
        class: "tool_error",
        ruleId: "tool-error",
        evidence: [{ nodeId: "crm", signal: "tool_calls.is_error", detail: "crm/update" }],
      },
    },
  ],
  summary: [
    {
      flowId: "dispatch",
      executions: 1,
      classes: [{ class: "tool_error", count: 1, share: 1, exampleExecutionIds: ["exec-aabbccdd-1234"] }],
      nodes: [],
    },
  ],
};

const PROFILE = {
  id: "coder",
  description: "Fixes tickets in the CRM repository.",
  tools: ["crm/search", "crm/update"],
  requires_approval: ["crm/update"],
  required_scopes: ["agents:code"],
  workspace: true,
  caps: { actions: 200, wallTimeMinutes: 60 },
};

const SESSION = {
  id: "7f0e6a52-0000-4000-8000-000000000001",
  agent: "coder",
  state: "active",
  created_at: NOW,
  expires_at: NOW,
  actions: { used: 1, pending: 0, limit: 200 },
  tainted: false,
  applied_changes: [],
  owner: "dev@example.com",
};

export interface MockOptions {
  flows?: Array<{ id: string; name: string }>;
  history?: Array<{
    execution_id: string;
    flow_id: string;
    status: string;
    node_count: number;
    total_latency_ms: number;
    started_at: string;
  }>;
  nodeEvents?: Array<{
    execution_id: string;
    node_id: string;
    status: string;
    start_time: string;
    end_time: string | null;
    latency_ms: number | null;
    prompt?: string;
    response?: string;
    model?: string;
    input_tokens?: number;
    output_tokens?: number;
  }>;
}

export async function mockBackend(page: Page, opts: MockOptions = {}): Promise<void> {
  const flows = opts.flows ?? [
    { id: "example-flow", name: "Example Flow" },
    { id: "dispatch", name: "Dispatch Flow" },
  ];

  const history = opts.history ?? [
    {
      execution_id: "exec-aabbccdd-1234",
      flow_id: "example-flow",
      status: "ok",
      node_count: 3,
      total_latency_ms: 450,
      started_at: new Date().toISOString(),
    },
  ];

  const nodeEvents = opts.nodeEvents ?? [
    {
      execution_id: "exec-aabbccdd-1234",
      node_id: "router",
      status: "completed",
      start_time: new Date(Date.now() - 400).toISOString(),
      end_time: new Date(Date.now() - 350).toISOString(),
      latency_ms: 50,
      model: undefined,
    },
    {
      execution_id: "exec-aabbccdd-1234",
      node_id: "llm-node",
      status: "completed",
      start_time: new Date(Date.now() - 340).toISOString(),
      end_time: new Date(Date.now() - 10).toISOString(),
      latency_ms: 330,
      model: "openai/gpt-4o-mini",
      input_tokens: 120,
      output_tokens: 80,
      prompt: "You are a helpful assistant.\n\nUser: Hello!",
      response: "Hello! How can I help you today?",
    },
  ];

  // Auth config
  await page.route("**/monitoring/auth/config", (route) =>
    route.fulfill({ json: { oidcEnabled: false } })
  );

  // Models / flows list
  await page.route("**/v1/models", (route) =>
    route.fulfill({
      json: {
        object: "list",
        data: flows.map((f) => ({
          id: f.id,
          object: "model",
          created: 1714000000,
          owned_by: "atf",
        })),
      },
    })
  );

  // Flows list.
  // NOTE: the backend flows API resolves to the same origin as the app in
  // CI/prod (relative paths), so this glob also matches the Next.js page
  // navigation to "/flows". Let document (navigation) requests through to the
  // real server so the page HTML loads; only mock the XHR/fetch API call.
  await page.route("**/flows", (route) => {
    if (route.request().resourceType() === "document") {
      return route.continue();
    }
    return route.fulfill({
      json: {
        flows: flows.map((f) => ({
          id: f.id,
          name: f.name,
          source: "file",
          nodeCount: 3,
          edgeCount: 2,
        })),
      },
    });
  });

  // Execution history
  await page.route(/\/monitoring\/history(\?.*)?$/, (route) =>
    route.fulfill({ json: { executions: history } })
  );

  // Node events for a specific execution
  await page.route("**/monitoring/history/**", (route) => {
    route.fulfill({ json: { events: nodeEvents } });
  });

  // Monitoring events (SSE — return empty stream)
  await page.route("**/monitoring/events**", (route) => {
    route.fulfill({
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
      body: ": heartbeat\n\n",
    });
  });

  // Health
  // The glob also matches the page /flows/health; see the note on "**/flows".
  await page.route("**/health", (route) =>
    route.request().resourceType() === "document"
      ? route.continue()
      : route.fulfill({ json: { status: "ok" } })
  );
  await page.route("**/health/ready", (route) =>
    route.fulfill({
      json: {
        status: "ready",
        checks: { database: { status: "unconfigured" }, redis: { status: "unconfigured" }, flows: { status: "ok" } },
      },
    })
  );

  // ---------------------------------------------------------------------
  // Overview tiles (review follow-up F1).
  //
  // The overview reads seven endpoints; without defaults every tile would
  // render as unavailable, which is a real state but a useless fixture. A
  // spec that needs a specific payload registers its own route afterwards —
  // Playwright matches routes in reverse registration order, so a later
  // `page.route()` for the same pattern wins.
  // ---------------------------------------------------------------------
  await page.route("**/monitoring/approvals", (route) =>
    route.fulfill({ json: { pending: [], resolved: [] } })
  );
  await page.route("**/monitoring/flow-health**", (route) =>
    route.fulfill({
      json: {
        generatedAt: new Date().toISOString(),
        flows: flows.map((f) => ({
          id: f.id,
          source: "file",
          version: "1",
          shadowsFile: false,
        })),
        loadFailures: [],
      },
    })
  );
  await page.route("**/optimizer/feedback/summary", (route) =>
    route.fulfill({
      json: {
        flows: [
          { flowId: "support", up: 41, down: 6, downWithComment: 3, reasons: { wrong_data: 4, slow: 2 }, lastAt: "2026-01-01T10:00:00Z" },
        ],
      },
    }),
  );
  await page.route("**/optimizer/feedback?*", (route) =>
    route.fulfill({
      json: {
        feedback: [
          {
            tenantId: "acme",
            executionId: "exec-1",
            flowId: "support",
            userId: "u1",
            rating: "down",
            reasons: ["wrong_data"],
            comment: "The delivery date was wrong.",
            createdAt: "2026-01-01T10:00:00Z",
            updatedAt: "2026-01-01T10:00:00Z",
          },
        ],
      },
    }),
  );
  await page.route("**/flows/experiments", (route) =>
    route.fulfill({
      json: {
        enabled: true,
        experiments: [
          {
            flow: "support",
            variants: [
              { label: "control", version: 3, samples: 120, errorRate: 0.02, meanLatencyMs: 900 },
              { label: "new", version: 4, samples: 118, errorRate: 0.01, meanLatencyMs: 850, meanScore: 0.9 },
            ],
          },
        ],
      },
    }),
  );
  await page.route("**/eval/cases", (route) =>
    route.fulfill({
      json: {
        cases: [
          {
            id: "case-1",
            flowId: "dispatch",
            prompt: "Which team handles a billing question?",
            expected: "The finance team",
            createdBy: "op@example.com",
            tenantId: "default",
            createdAt: NOW,
            assert: [{ type: "toolCalled", name: "crm/search" }, { type: "maxLatencyMs", value: 5000 }],
          },
        ],
      },
    })
  );
  await page.route("**/admin/eval/runs?*", (route) =>
    route.fulfill({
      json: {
        runs: [EVAL_RUN("run-3", 0.5, false), EVAL_RUN("run-2", 1, true), EVAL_RUN("run-1", 0.5, false)],
      },
    })
  );
  await page.route("**/admin/eval/matrix-runs?*", (route) =>
    route.fulfill({ json: { runs: [MATRIX_RUN] } })
  );
  await page.route("**/admin/eval/matrix-runs", (route) =>
    route.fulfill({ status: 202, json: { run: MATRIX_RUN } })
  );
  await page.route("**/admin/eval/matrix-runs/*", (route) =>
    route.fulfill({ json: { run: MATRIX_RUN } })
  );
  await page.route("**/monitoring/agents", (route) => route.fulfill({ json: AGENTS }));
  await page.route("**/monitoring/behaviour**", (route) =>
    route.fulfill({
      json: {
        mode: "observe",
        flows: { "example-flow": { state: "learning", runs: 12, runsNeeded: 89, anomalies: 0 } },
      },
    })
  );
  await page.route("**/monitoring/failure-attribution**", (route) =>
    route.fulfill({ json: FAILURES })
  );
  await page.route("**/monitoring/audit?**", (route) =>
    route.fulfill({
      json: {
        entries: [
          {
            id: 1,
            at: NOW,
            actor: "op@example.com",
            role: "admin",
            action: "flows.publish",
            target: "example-flow",
            outcome: "success",
            details: { version: 2 },
          },
        ],
      },
    })
  );
  await page.route("**/admin/agent-sessions", (route) =>
    route.fulfill({ json: { profiles: [PROFILE], sessions: [SESSION] } })
  );
  await page.route("**/admin/agent-sessions/*", (route) =>
    route.fulfill({
      json: {
        ...SESSION,
        action_log: [{ id: "a1", tool: "crm/search", started_at: NOW, finished_at: NOW, outcome: "success" }],
      },
    })
  );
  await page.route("**/monitoring/posture**", (route) =>
    route.fulfill({
      json: {
        generatedAt: new Date().toISOString(),
        operationalProfile: "production",
        preset: null,
        status: "ok",
        summary: { ok: 30, warn: 0, fail: 0 },
        checks: [],
        productionGate: { fatal: [], warnings: [] },
      },
    })
  );
  await page.route("**/monitoring/providers**", (route) =>
    route.fulfill({
      json: {
        providers: [],
        pools: [],
        global: { queueDepth: 0, activeExecutions: 0 },
      },
    })
  );
  await page.route("**/mcp/servers", (route) =>
    route.fulfill({ json: { servers: [] } })
  );
  await page.route("**/monitoring/services**", (route) =>
    route.fulfill({
      json: {
        services: [
          { name: "Search", kind: "search", url: "https://search.example.com" },
          { name: "Extract", kind: "extract", url: "https://extract.example.com" },
        ],
        mcp: [
          {
            name: "erp",
            url: "http://erp.internal:4000/mcp",
            transport: "http",
            status: "connected",
          },
        ],
      },
    })
  );
  // Read-only knowledge view (ADR 0037): one tenant, one collection, two jobs.
  await page.route("**/monitoring/knowledge/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^.*\/monitoring\/knowledge\//, "");
    const tenantId = "tenant-a";
    const job = (jobId: string, reference: string, status: string) => ({
      jobId,
      reference,
      status,
      pageCount: 12,
      warnings: [],
      progress: { pages: { done: status === "completed" ? 12 : 4, total: 12, failed: 0 } },
      createdAt: NOW,
      updatedAt: NOW,
      collection: "handbook",
    });
    const jobs = [
      job("3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b", "handbook.pdf", "processing"),
      job("9b1c2d3e-0000-4000-8000-000000000002", "faq.pdf", "completed"),
    ];
    if (path === "collections") {
      return route.fulfill({
        json: {
          tenantId,
          collections: [
            {
              collection: "handbook",
              table: "vs_handbook",
              ftsLanguage: "english",
              sparseEnabled: false,
              sparseVocabSize: null,
              quantization: "none",
              vectorSize: 1024,
              embeddingModel: "embed-model",
              embeddingModelRevision: null,
              indexBuildVersion: null,
              indexAlgorithm: "hnsw",
              indexParameters: null,
              created: NOW,
              updatedAt: NOW,
              totalDocs: 1,
              totalChunks: 24,
              allowedUsers: [],
              allowedGroups: [],
            },
          ],
        },
      });
    }
    if (path === "documents") {
      return route.fulfill({
        json: {
          tenantId,
          documents: [
            { reference: "handbook.pdf", title: "Handbook", link: null, source: null, chunks: 24, size: 48_000, modified: NOW },
          ],
          total: 1,
          folders: [],
          files: 1,
        },
      });
    }
    if (path === "summaries") {
      return route.fulfill({
        json: {
          tenantId,
          summaries: [
            { reference: "handbook.pdf", title: "Handbook", link: null, summary: "How the team works.", isSummary: true, modified: NOW },
          ],
          total: 1,
        },
      });
    }
    if (path === "stats") {
      return route.fulfill({
        json: {
          tenantId,
          stats: {
            limit: 50,
            offset: 0,
            ingest_stats: [
              { tenant_id: tenantId, collection: "handbook", operation: "insert", reference: "handbook.pdf", timestamp: NOW, duration_ms: 420, chunks_processed: 24 },
            ],
            search_stats: [],
          },
        },
      });
    }
    if (path === "jobs") {
      return route.fulfill({
        json: {
          tenantId,
          jobs,
          total: jobs.length,
          limit: 50,
          offset: 0,
          summary: {
            total: 2,
            byStatus: { processing: 1, completed: 1 },
            pausedByReason: {},
            active: 1,
            waiting: 0,
            tokensUsed: 1200,
            costUsd: 0.02,
            activePages: null,
            oldestWaitingAt: null,
            generatedAt: NOW,
          },
        },
      });
    }
    const found = jobs.find((j) => path === `jobs/${j.jobId}`);
    return found
      ? route.fulfill({ json: { tenantId, job: found } })
      : route.fulfill({ status: 404, json: { error: { message: "job not found", type: "not_found_error" } } });
  });
  await page.route("**/monitoring/usage**", (route) =>
    route.fulfill({
      json: {
        usage: history.map((execution) => ({
          execution_id: execution.execution_id,
          flow_id: execution.flow_id,
          model: "openai/gpt-4o-mini",
          total_tokens: 200,
          cost: 0.0002,
          created_at: execution.started_at,
        })),
      },
    })
  );

  // Metrics
  await page.route("**/metrics", (route) =>
    route.fulfill({ status: 200, body: "# no metrics in test\n" })
  );

  // Monitoring ticket (for SSE auth)
  await page.route("**/monitoring/ticket", (route) =>
    route.fulfill({ json: { ticket: "test-ticket", expires_in: 60, token_type: "ticket" } })
  );

  // Monitoring auth config
  await page.route("**/monitoring/auth/info", (route) =>
    route.fulfill({ json: { role: "admin" } })
  );
}

/**
 * sessionStorage key the AuthProvider reads the session token from.
 * Must stay in sync with `TOKEN_STORAGE_KEY` in
 * `src/lib/auth/AuthProvider.tsx`.
 */
export const TOKEN_STORAGE_KEY = "aiperator_monitoring_token";

/**
 * Sets the operator token in sessionStorage so the AuthProvider
 * treats the test session as authenticated.
 */
export async function setTestToken(page: Page): Promise<void> {
  await page.addInitScript(
    ({ key, token }) => {
      sessionStorage.setItem(key, token);
    },
    { key: TOKEN_STORAGE_KEY, token: TEST_TOKEN },
  );
}
