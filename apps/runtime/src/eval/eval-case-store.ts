// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Saved evaluation cases: in PostgreSQL (`eval_cases`, migrations 65 and 66), else in memory. */
import type { Database } from "../db/database.js";
import type { Assertion } from "./eval-runner.js";
import type { StudioEvalCase } from "./studio-eval-case.js";

export interface EvalCaseStore {
  /** Newest first. */
  list(): Promise<StudioEvalCase[]>;
  add(evalCase: StudioEvalCase): Promise<void>;
  remove(id: string): Promise<boolean>;
}

export class InMemoryEvalCaseStore implements EvalCaseStore {
  private readonly cases = new Map<string, StudioEvalCase>();

  async list(): Promise<StudioEvalCase[]> {
    return [...this.cases.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async add(evalCase: StudioEvalCase): Promise<void> {
    this.cases.set(evalCase.id, evalCase);
  }

  async remove(id: string): Promise<boolean> {
    return this.cases.delete(id);
  }
}

interface EvalCaseRow {
  id: string;
  flow_id: string;
  tenant_id: string;
  prompt: string;
  expected: string;
  assertions: string | null;
  actual: string | null;
  created_by: string;
  created_at: string | Date;
}

const toCase = (row: EvalCaseRow): StudioEvalCase => ({
  id: row.id,
  flowId: row.flow_id,
  tenantId: row.tenant_id,
  prompt: row.prompt,
  // The column is NOT NULL: a case with checks only holds a JSON null.
  ...(row.expected !== "null" ? { expected: JSON.parse(row.expected) as unknown } : {}),
  ...(row.assertions !== null ? { assert: JSON.parse(row.assertions) as Assertion[] } : {}),
  ...(row.actual !== null ? { actual: JSON.parse(row.actual) as unknown } : {}),
  createdBy: row.created_by,
  createdAt: new Date(row.created_at).toISOString(),
});

/**
 * Database errors reach the caller: a case that was not stored must not be
 * reported as saved, and an unreadable table is not an empty one.
 */
export class PostgresEvalCaseStore implements EvalCaseStore {
  constructor(private readonly database: Database) {}

  async list(): Promise<StudioEvalCase[]> {
    // As text: an expected answer that is itself a string like "[1]" must stay a string.
    const rows = await this.database.query<EvalCaseRow>(
      `SELECT id, flow_id, tenant_id, prompt, expected::text AS expected,
              assertions::text AS assertions, actual::text AS actual, created_by, created_at
         FROM eval_cases ORDER BY created_at DESC, id`,
    );
    return rows.map(toCase);
  }

  async add(evalCase: StudioEvalCase): Promise<void> {
    await this.database.query(
      `INSERT INTO eval_cases
         (id, flow_id, tenant_id, prompt, expected, actual, created_by, created_at, assertions)
       VALUES ($1, $2, $3, $4, $5::text::jsonb, $6::text::jsonb, $7, $8, $9::text::jsonb)`,
      [
        evalCase.id,
        evalCase.flowId,
        evalCase.tenantId,
        evalCase.prompt,
        JSON.stringify(evalCase.expected ?? null),
        evalCase.actual === undefined ? null : JSON.stringify(evalCase.actual),
        evalCase.createdBy,
        evalCase.createdAt,
        evalCase.assert === undefined ? null : JSON.stringify(evalCase.assert),
      ],
    );
  }

  async remove(id: string): Promise<boolean> {
    const rows = await this.database.query(
      `DELETE FROM eval_cases WHERE id = $1 RETURNING id`,
      [id],
    );
    return rows.length > 0;
  }
}

/** Durable with a database; without one the cases last until the restart. */
export function createEvalCaseStore(database?: Database): EvalCaseStore {
  return database === undefined
    ? new InMemoryEvalCaseStore()
    : new PostgresEvalCaseStore(database);
}
