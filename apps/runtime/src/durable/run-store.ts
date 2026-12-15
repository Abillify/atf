// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Where durable runs (ADR 0056) keep their journal. */

import type { Database } from "../db/database.js";
import type {
  ApprovalDecision,
  PendingApproval,
} from "../graph/approval-gate.js";
import type { ApprovalVote } from "../graph/approver-quorum.js";

export interface JournalStep {
  /** `<kind>:<hash of the input>:<occurrence>` */
  key: string;
  /** What the step called, e.g. `erp/pay`. */
  label: string;
  /** Present once the step's outcome is known. */
  result?: string;
}

export interface DurableRunStore {
  /** Registers a run, or finds it; false when its journal was erased. */
  open(run: {
    runId: string;
    tenantId?: string;
    userId?: string;
    /** The run existed before, so its journal must too. */
    resuming: boolean;
  }): Promise<boolean>;
  steps(runId: string): Promise<JournalStep[]>;
  /** False when the step was already started, by this or another attempt. */
  startStep(
    runId: string,
    step: { key: string; label: string },
  ): Promise<boolean>;
  finishStep(runId: string, step: Required<JournalStep>): Promise<void>;
  dropStep(runId: string, key: string): Promise<void>;

  /** Finds the approval of this step, or records `pending` as its approval. */
  askApproval(
    runId: string,
    key: string,
    pending: PendingApproval,
  ): Promise<{ pending: PendingApproval; decision?: ApprovalDecision }>;
  /**
   * First decision wins. Undefined when no durable approval `id` is open.
   * `finalVote` is the settling vote itself: when given, it is appended to
   * the stored `pending.decisions` in the same atomic step, so the durable
   * evidence shows EVERY decider — the receipt built after a restart (or on
   * another replica) sees the complete quorum, not only the earlier partial
   * votes (ADR 0060 point 7).
   */
  decideApproval(
    id: string,
    decision: ApprovalDecision,
    nowMs: number,
    finalVote?: ApprovalVote,
  ): Promise<PendingApproval | undefined>;
  openApprovals(nowMs: number): Promise<PendingApproval[]>;
  /** The stored question by id, open or settled; undefined when unknown. */
  getApproval(id: string): Promise<PendingApproval | undefined>;
  /**
   * Atomically records one quorum vote on the open approval (ADR 0060).
   * Returns the pending with the vote appended, or undefined when the
   * approval is settled or expired — a vote never lands on a settled row.
   * Callers evaluate the quorum on the returned pending, so concurrent
   * votes from several replicas are all persisted and counted exactly once
   * per principal by the pure quorum logic.
   */
  appendApprovalVote(
    id: string,
    vote: ApprovalVote,
    nowMs: number,
  ): Promise<PendingApproval | undefined>;

  /** The run waits for a person and holds no resources meanwhile. */
  suspend(runId: string): Promise<void>;
  /** Suspended runs with nothing left to wait for, idle since `idleSinceMs`. */
  resumable(nowMs: number, idleSinceMs: number): Promise<string[]>;
  /** Claims a suspended run; true for exactly one caller. */
  claim(runId: string): Promise<boolean>;
  /** The run settled: forget it. */
  close(runId: string): Promise<void>;
  /** Forgets runs that began before `beforeMs`. */
  purge(beforeMs: number): Promise<void>;
}

/** An approval nobody answered in time counts as denied. */
const EXPIRED: ApprovalDecision = {
  approved: false,
  timedOut: true,
  reason: "Nobody decided in time. The action was NOT executed.",
};

function expired(pending: PendingApproval, nowMs: number): boolean {
  return (
    pending.expiresAt !== undefined && Date.parse(pending.expiresAt) <= nowMs
  );
}

interface MemoryRun {
  steps: Map<string, JournalStep>;
  approvals: Map<
    string,
    { pending: PendingApproval; decision?: ApprovalDecision }
  >;
  suspended: boolean;
  idleSince: number;
  createdAt: number;
}

/** For tests, and the reference for {@link PostgresDurableRunStore}. */
export class InMemoryDurableRunStore implements DurableRunStore {
  private readonly runs = new Map<string, MemoryRun>();

  private run(runId: string): MemoryRun {
    const run = this.runs.get(runId);
    if (run === undefined) throw new Error(`durable run ${runId} is not open`);
    return run;
  }

  async open(run: Parameters<DurableRunStore["open"]>[0]): Promise<boolean> {
    if (this.runs.has(run.runId)) return true;
    if (run.resuming) return false;
    this.runs.set(run.runId, {
      steps: new Map(),
      approvals: new Map(),
      suspended: false,
      idleSince: Date.now(),
      createdAt: Date.now(),
    });
    return true;
  }
  async steps(runId: string): Promise<JournalStep[]> {
    return [...this.run(runId).steps.values()].map((s) => ({ ...s }));
  }
  async startStep(
    runId: string,
    step: { key: string; label: string },
  ): Promise<boolean> {
    const { steps } = this.run(runId);
    if (steps.has(step.key)) return false;
    steps.set(step.key, { ...step });
    return true;
  }
  async finishStep(runId: string, step: Required<JournalStep>): Promise<void> {
    this.run(runId).steps.set(step.key, { ...step });
  }
  async dropStep(runId: string, key: string): Promise<void> {
    this.run(runId).steps.delete(key);
  }
  async askApproval(runId: string, key: string, pending: PendingApproval) {
    const { approvals } = this.run(runId);
    const known = approvals.get(key) ?? { pending };
    approvals.set(key, known);
    return known.decision === undefined && expired(known.pending, Date.now())
      ? { ...known, decision: EXPIRED }
      : known;
  }
  async decideApproval(
    id: string,
    decision: ApprovalDecision,
    nowMs: number,
    finalVote?: ApprovalVote,
  ) {
    for (const run of this.runs.values()) {
      for (const a of run.approvals.values()) {
        if (a.pending.id !== id || a.decision !== undefined) continue;
        if (expired(a.pending, nowMs)) return undefined;
        if (finalVote !== undefined) {
          a.pending = {
            ...a.pending,
            decisions: [...(a.pending.decisions ?? []), finalVote],
          };
        }
        a.decision = decision;
        run.idleSince = nowMs;
        return a.pending;
      }
    }
    return undefined;
  }
  async openApprovals(nowMs: number): Promise<PendingApproval[]> {
    return [...this.runs.values()].flatMap((run) =>
      [...run.approvals.values()]
        .filter((a) => a.decision === undefined && !expired(a.pending, nowMs))
        .map((a) => a.pending),
    );
  }
  async getApproval(id: string): Promise<PendingApproval | undefined> {
    for (const run of this.runs.values()) {
      for (const a of run.approvals.values()) {
        if (a.pending.id === id) return a.pending;
      }
    }
    return undefined;
  }
  async appendApprovalVote(
    id: string,
    vote: ApprovalVote,
    nowMs: number,
  ): Promise<PendingApproval | undefined> {
    for (const run of this.runs.values()) {
      for (const a of run.approvals.values()) {
        if (a.pending.id !== id) continue;
        if (a.decision !== undefined || expired(a.pending, nowMs))
          return undefined;
        a.pending = {
          ...a.pending,
          decisions: [...(a.pending.decisions ?? []), vote],
        };
        return a.pending;
      }
    }
    return undefined;
  }
  async suspend(runId: string): Promise<void> {
    const run = this.run(runId);
    run.suspended = true;
    run.idleSince = Date.now();
  }
  async resumable(nowMs: number, idleSinceMs: number): Promise<string[]> {
    return [...this.runs]
      .filter(
        ([, run]) =>
          run.suspended &&
          run.idleSince <= idleSinceMs &&
          [...run.approvals.values()].every(
            (a) => a.decision !== undefined || expired(a.pending, nowMs),
          ),
      )
      .map(([runId]) => runId);
  }
  async claim(runId: string): Promise<boolean> {
    const run = this.runs.get(runId);
    if (run?.suspended !== true) return false;
    run.suspended = false;
    return true;
  }
  async close(runId: string): Promise<void> {
    this.runs.delete(runId);
  }
  async purge(beforeMs: number): Promise<void> {
    for (const [id, run] of this.runs)
      if (run.createdAt < beforeMs) this.runs.delete(id);
  }
}

/** Tables `durable_runs`, `durable_steps`, `durable_approvals` (migration 61). */
export class PostgresDurableRunStore implements DurableRunStore {
  constructor(private readonly db: Database) {}

  async open(run: Parameters<DurableRunStore["open"]>[0]): Promise<boolean> {
    if (run.resuming) {
      const rows = await this.db.query(
        `SELECT 1 FROM durable_runs WHERE run_id = $1`,
        [run.runId],
      );
      return rows.length > 0;
    }
    await this.db.query(
      `INSERT INTO durable_runs (run_id, tenant_id, user_id) VALUES ($1, $2, $3)
       ON CONFLICT (run_id) DO NOTHING`,
      [run.runId, run.tenantId ?? null, run.userId ?? null],
    );
    return true;
  }

  async steps(runId: string): Promise<JournalStep[]> {
    const rows = await this.db.query<{
      step_key: string;
      label: string;
      result: string | null;
    }>(
      `SELECT step_key, label, result FROM durable_steps WHERE run_id = $1 ORDER BY seq`,
      [runId],
    );
    return rows.map((r) => ({
      key: r.step_key,
      label: r.label,
      ...(r.result !== null ? { result: r.result } : {}),
    }));
  }

  async startStep(
    runId: string,
    step: { key: string; label: string },
  ): Promise<boolean> {
    const rows = await this.db.query(
      `INSERT INTO durable_steps (run_id, step_key, label) VALUES ($1, $2, $3)
       ON CONFLICT (run_id, step_key) DO NOTHING RETURNING 1`,
      [runId, step.key, step.label],
    );
    return rows.length > 0;
  }

  async finishStep(runId: string, step: Required<JournalStep>): Promise<void> {
    await this.db.query(
      `INSERT INTO durable_steps (run_id, step_key, label, result) VALUES ($1, $2, $3, $4)
       ON CONFLICT (run_id, step_key) DO UPDATE SET result = EXCLUDED.result`,
      [runId, step.key, step.label, step.result],
    );
  }

  async dropStep(runId: string, key: string): Promise<void> {
    await this.db.query(
      `DELETE FROM durable_steps WHERE run_id = $1 AND step_key = $2`,
      [runId, key],
    );
  }

  async askApproval(runId: string, key: string, pending: PendingApproval) {
    await this.db.query(
      `INSERT INTO durable_approvals (run_id, step_key, approval_id, pending, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (run_id, step_key) DO NOTHING`,
      [
        runId,
        key,
        pending.id,
        JSON.stringify(pending),
        pending.expiresAt ?? null,
      ],
    );
    const rows = await this.db.query<{
      pending: string;
      decision: string | null;
    }>(
      `SELECT pending, decision FROM durable_approvals WHERE run_id = $1 AND step_key = $2`,
      [runId, key],
    );
    const row = rows[0];
    if (row === undefined) throw new Error(`durable run ${runId} is gone`);
    const known = JSON.parse(row.pending) as PendingApproval;
    if (row.decision !== null)
      return {
        pending: known,
        decision: JSON.parse(row.decision) as ApprovalDecision,
      };
    return expired(known, Date.now())
      ? { pending: known, decision: EXPIRED }
      : { pending: known };
  }

  async decideApproval(
    id: string,
    decision: ApprovalDecision,
    nowMs: number,
    finalVote?: ApprovalVote,
  ) {
    // The settling vote joins the stored evidence in the same statement that
    // claims the row, so a crash between the two can never lose it.
    const rows =
      finalVote === undefined
        ? await this.db.query<{ run_id: string; pending: string }>(
            `UPDATE durable_approvals SET decision = $2
              WHERE approval_id = $1 AND decision IS NULL
                AND (expires_at IS NULL OR expires_at > $3)
              RETURNING run_id, pending`,
            [id, JSON.stringify(decision), new Date(nowMs).toISOString()],
          )
        : await this.db.query<{ run_id: string; pending: string }>(
            `UPDATE durable_approvals
                SET decision = $2,
                    pending = jsonb_set(
                      pending::jsonb, '{decisions}',
                      coalesce(pending::jsonb -> 'decisions', '[]'::jsonb)
                        || $4::text::jsonb
                    )::text
              WHERE approval_id = $1 AND decision IS NULL
                AND (expires_at IS NULL OR expires_at > $3)
              RETURNING run_id, pending`,
            [
              id,
              JSON.stringify(decision),
              new Date(nowMs).toISOString(),
              JSON.stringify(finalVote),
            ],
          );
    const row = rows[0];
    if (row === undefined) return undefined;
    await this.db.query(
      `UPDATE durable_runs SET idle_since = now() WHERE run_id = $1`,
      [row.run_id],
    );
    return JSON.parse(row.pending) as PendingApproval;
  }

  async openApprovals(nowMs: number): Promise<PendingApproval[]> {
    const rows = await this.db.query<{ pending: string }>(
      `SELECT pending FROM durable_approvals
        WHERE decision IS NULL AND (expires_at IS NULL OR expires_at > $1)
        ORDER BY expires_at LIMIT 500`,
      [new Date(nowMs).toISOString()],
    );
    return rows.map((r) => JSON.parse(r.pending) as PendingApproval);
  }

  async getApproval(id: string): Promise<PendingApproval | undefined> {
    const rows = await this.db.query<{ pending: string }>(
      `SELECT pending FROM durable_approvals WHERE approval_id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : (JSON.parse(row.pending) as PendingApproval);
  }

  async appendApprovalVote(
    id: string,
    vote: ApprovalVote,
    nowMs: number,
  ): Promise<PendingApproval | undefined> {
    // One statement, so concurrent voters on any replica each append to the
    // row the previous one wrote — no read-modify-write race. The vote is
    // counted per principal by the pure quorum logic, never twice here.
    const rows = await this.db.query<{ pending: string }>(
      `UPDATE durable_approvals
          SET pending = jsonb_set(
                pending::jsonb, '{decisions}',
                coalesce(pending::jsonb -> 'decisions', '[]'::jsonb)
                  || $2::text::jsonb
              )::text
        WHERE approval_id = $1 AND decision IS NULL
          AND (expires_at IS NULL OR expires_at > $3)
        RETURNING pending`,
      [id, JSON.stringify(vote), new Date(nowMs).toISOString()],
    );
    const row = rows[0];
    return row === undefined
      ? undefined
      : (JSON.parse(row.pending) as PendingApproval);
  }

  async suspend(runId: string): Promise<void> {
    await this.db.query(
      `UPDATE durable_runs SET suspended = TRUE, idle_since = now() WHERE run_id = $1`,
      [runId],
    );
  }

  async resumable(nowMs: number, idleSinceMs: number): Promise<string[]> {
    const rows = await this.db.query<{ run_id: string }>(
      `SELECT r.run_id FROM durable_runs r
        WHERE r.suspended AND r.idle_since <= $2
          AND NOT EXISTS (
            SELECT 1 FROM durable_approvals a
             WHERE a.run_id = r.run_id AND a.decision IS NULL
               AND (a.expires_at IS NULL OR a.expires_at > $1))
        LIMIT 100`,
      [new Date(nowMs).toISOString(), new Date(idleSinceMs).toISOString()],
    );
    return rows.map((r) => r.run_id);
  }

  async claim(runId: string): Promise<boolean> {
    const rows = await this.db.query(
      `UPDATE durable_runs SET suspended = FALSE
        WHERE run_id = $1 AND suspended RETURNING 1`,
      [runId],
    );
    return rows.length > 0;
  }

  async close(runId: string): Promise<void> {
    await this.db.query(`DELETE FROM durable_runs WHERE run_id = $1`, [runId]);
  }

  async purge(beforeMs: number): Promise<void> {
    await this.db.query(`DELETE FROM durable_runs WHERE created_at < $1`, [
      new Date(beforeMs).toISOString(),
    ]);
  }
}
