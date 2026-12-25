// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Response shapes of the Runtime's evaluation endpoints (runtime `src/eval/`). */

/** A structured check; the Runtime knows more types than the form offers. */
export interface EvalAssertion {
  type: string;
  value?: string | number;
  pattern?: string;
  name?: string;
  min?: number;
  max?: number;
}

/** `GET /eval/cases` */
export interface EvalCase {
  id: string;
  flowId: string;
  prompt: string;
  expected?: unknown;
  assert?: EvalAssertion[];
  actual?: unknown;
  createdBy: string;
  tenantId: string;
  createdAt: string;
}

export interface EvalAssertionResult {
  assertion: EvalAssertion;
  passed: boolean;
  detail?: string;
  score?: number;
}

export interface EvalCaseResult {
  id: string;
  flow: string;
  passed: boolean;
  latencyMs: number;
  cost: number;
  responseText: string;
  assertions: EvalAssertionResult[];
  score?: number;
  error?: string;
}

/** `GET /admin/eval/runs` */
export interface EvalRunRecord {
  id: string;
  name: string;
  source: "ci" | "manual";
  recordedAt: string;
  report: {
    name: string;
    total: number;
    passed: number;
    failed: number;
    passRate: number;
    totalCost: number;
    avgLatencyMs: number;
    avgScore?: number;
    cases: EvalCaseResult[];
  };
}

export type MatrixStatus = "queued" | "running" | "completed" | "failed";

export interface MatrixTask {
  id: string;
  prompt: string;
  expected?: string;
  assert?: EvalAssertion[];
}

export interface MatrixCell {
  id: string;
  taskId: string;
  flowId: string;
  status: MatrixStatus;
  executionId?: string;
  flowVersion?: string | null;
  responseText?: string;
  score?: number;
  passed?: boolean;
  assertions?: EvalAssertionResult[];
  latencyMs?: number;
  cost?: number;
  error?: string;
  traceAvailable: boolean;
}

/** `GET /admin/eval/matrix-runs/{id}` */
export interface MatrixRun {
  id: string;
  name: string;
  status: MatrixStatus;
  createdBy: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  concurrency: number;
  total: number;
  completed: number;
  failed: number;
  tasks: MatrixTask[];
  flows: string[];
  cells: MatrixCell[];
}
