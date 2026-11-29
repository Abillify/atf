// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * End-user answer feedback (`src/feedback/execution-feedback.ts`)
 *
 * A thumbs-up/down rating — with optional reason tags and a free-text
 * explanation on negative ratings — that a chat user gives to ONE assistant
 * answer. Feedback is keyed on the execution that produced the answer, the same
 * id the OpenAI-compatible response reports as `chatcmpl-<executionId>` and the
 * replay store keys its snapshot on. That join is the point: the optimizer
 * mines snapshots into eval cases, and with feedback attached it knows which
 * production answers users confirmed and which ones they rejected (and why).
 *
 * One row per (tenant, execution, user): rating again replaces the earlier
 * rating, so a client can store the thumb immediately and add the explanation
 * later without creating a second vote.
 *
 * Tenant-scoped like every other user-derived table: RLS on `tenant_id`
 * (migration 55), subject erasure via the retention service.
 */

import type { Database } from "../db/database.js";
import type { Logger } from "../observability/logger.js";

export type FeedbackRating = "up" | "down";

/** Reason tags a client may attach; anything else is dropped, never stored. */
export const FEEDBACK_REASONS = [
  "wrong_data",
  "incomplete",
  "wrong_action",
  "not_understood",
  "too_long",
  "wrong_language",
  "slow",
  "other",
] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];

export const MAX_FEEDBACK_COMMENT_CHARS = 2000;

export interface ExecutionFeedback {
  tenantId: string;
  executionId: string;
  flowId: string;
  userId: string;
  conversationId?: string;
  assistantId?: string;
  rating: FeedbackRating;
  reasons: FeedbackReason[];
  comment?: string;
  createdAt: string;
  updatedAt: string;
}

export type FeedbackUpsert = Omit<ExecutionFeedback, "createdAt" | "updatedAt">;

export interface FeedbackListFilter {
  flowId?: string;
  tenantId?: string;
  rating?: FeedbackRating;
  /** ISO timestamp; only feedback updated at or after it. */
  since?: string;
  /** Only entries carrying a free-text comment. */
  withComment?: boolean;
  limit?: number;
}

export interface FeedbackSummary {
  flowId: string;
  up: number;
  down: number;
  /** Negative ratings carrying an explanation. */
  downWithComment: number;
  /** Count per reason tag across negative ratings. */
  reasons: Partial<Record<FeedbackReason, number>>;
  lastAt: string | undefined;
}

export interface ExecutionFeedbackStore {
  upsert(entry: FeedbackUpsert): Promise<ExecutionFeedback>;
  get(tenantId: string, executionId: string, userId: string): Promise<ExecutionFeedback | undefined>;
  remove(tenantId: string, executionId: string, userId: string): Promise<boolean>;
  /** Operator plane (optimizer): all ratings for the given executions, across tenants. */
  forExecutions(executionIds: readonly string[]): Promise<Map<string, ExecutionFeedback[]>>;
  /** Operator plane: newest first. */
  list(filter?: FeedbackListFilter): Promise<ExecutionFeedback[]>;
  /** Operator plane: per-flow aggregates. */
  summary(filter?: Pick<FeedbackListFilter, "flowId" | "tenantId" | "since">): Promise<FeedbackSummary[]>;
}

// ---------------------------------------------------------------------------
// Input validation (shared by the route and tests)
// ---------------------------------------------------------------------------

export interface FeedbackInput {
  rating: FeedbackRating;
  reasons: FeedbackReason[];
  comment?: string;
}

/**
 * Normalises a caller-supplied rating payload. Returns an error string for an
 * invalid rating; unknown reasons are dropped and the comment is trimmed,
 * stripped of control characters and capped.
 */
export function parseFeedbackInput(raw: unknown): FeedbackInput | string {
  if (raw === null || typeof raw !== "object") return "body must be an object";
  const r = raw as Record<string, unknown>;
  const rating = r.rating;
  if (rating !== "up" && rating !== "down") return 'rating must be "up" or "down"';
  const reasons = Array.isArray(r.reasons)
    ? [...new Set(r.reasons.filter((x): x is FeedbackReason => typeof x === "string" && (FEEDBACK_REASONS as readonly string[]).includes(x)))]
    : [];
  let comment: string | undefined;
  if (typeof r.comment === "string") {
    const cleaned = stripControlChars(r.comment).trim();
    if (cleaned !== "") comment = cleaned.slice(0, MAX_FEEDBACK_COMMENT_CHARS);
  } else if (r.comment !== undefined && r.comment !== null) {
    return "comment must be a string";
  }
  return { rating, reasons, ...(comment !== undefined ? { comment } : {}) };
}

/** Replaces control characters (except tab and newline) with a space. */
function stripControlChars(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const control = (code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f;
    out += control ? " " : ch;
  }
  return out;
}

function summarise(entries: readonly ExecutionFeedback[]): FeedbackSummary[] {
  const byFlow = new Map<string, FeedbackSummary>();
  for (const e of entries) {
    const s = byFlow.get(e.flowId) ?? { flowId: e.flowId, up: 0, down: 0, downWithComment: 0, reasons: {}, lastAt: undefined };
    if (e.rating === "up") s.up++;
    else {
      s.down++;
      if (e.comment !== undefined) s.downWithComment++;
      for (const reason of e.reasons) s.reasons[reason] = (s.reasons[reason] ?? 0) + 1;
    }
    if (s.lastAt === undefined || e.updatedAt > s.lastAt) s.lastAt = e.updatedAt;
    byFlow.set(e.flowId, s);
  }
  return [...byFlow.values()].sort((a, b) => b.down + b.up - (a.down + a.up));
}

function matches(e: ExecutionFeedback, f: FeedbackListFilter): boolean {
  if (f.flowId !== undefined && e.flowId !== f.flowId) return false;
  if (f.tenantId !== undefined && e.tenantId !== f.tenantId) return false;
  if (f.rating !== undefined && e.rating !== f.rating) return false;
  if (f.since !== undefined && e.updatedAt < f.since) return false;
  if (f.withComment === true && e.comment === undefined) return false;
  return true;
}

// ---------------------------------------------------------------------------
// In-memory store
// ---------------------------------------------------------------------------

export class InMemoryExecutionFeedbackStore implements ExecutionFeedbackStore {
  private readonly rows = new Map<string, ExecutionFeedback>();

  constructor(private readonly maxEntries = 10_000) {}

  private key(tenantId: string, executionId: string, userId: string): string {
    return `${tenantId}\u0001${executionId}\u0001${userId}`;
  }

  async upsert(entry: FeedbackUpsert): Promise<ExecutionFeedback> {
    const k = this.key(entry.tenantId, entry.executionId, entry.userId);
    const now = new Date().toISOString();
    const prev = this.rows.get(k);
    const next: ExecutionFeedback = { ...entry, createdAt: prev?.createdAt ?? now, updatedAt: now };
    this.rows.delete(k);
    this.rows.set(k, next);
    while (this.rows.size > this.maxEntries) {
      const oldest = this.rows.keys().next().value;
      if (oldest === undefined) break;
      this.rows.delete(oldest);
    }
    return next;
  }

  async get(tenantId: string, executionId: string, userId: string): Promise<ExecutionFeedback | undefined> {
    return this.rows.get(this.key(tenantId, executionId, userId));
  }

  async remove(tenantId: string, executionId: string, userId: string): Promise<boolean> {
    return this.rows.delete(this.key(tenantId, executionId, userId));
  }

  async forExecutions(executionIds: readonly string[]): Promise<Map<string, ExecutionFeedback[]>> {
    const wanted = new Set(executionIds);
    const out = new Map<string, ExecutionFeedback[]>();
    for (const e of this.rows.values()) {
      if (!wanted.has(e.executionId)) continue;
      out.set(e.executionId, [...(out.get(e.executionId) ?? []), e]);
    }
    return out;
  }

  async list(filter: FeedbackListFilter = {}): Promise<ExecutionFeedback[]> {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 1000));
    return [...this.rows.values()]
      .filter((e) => matches(e, filter))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, limit);
  }

  async summary(filter: Pick<FeedbackListFilter, "flowId" | "tenantId" | "since"> = {}): Promise<FeedbackSummary[]> {
    return summarise([...this.rows.values()].filter((e) => matches(e, filter)));
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL store (table execution_feedback, migration 55)
// ---------------------------------------------------------------------------

interface FeedbackRow {
  tenant_id: string;
  execution_id: string;
  flow_id: string;
  user_id: string;
  conversation_id: string | null;
  assistant_id: string | null;
  rating: string;
  reasons: unknown;
  comment: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

const COLUMNS =
  "tenant_id, execution_id::text AS execution_id, flow_id, user_id, conversation_id, assistant_id, rating, reasons, comment, created_at, updated_at";

function iso(v: string | Date): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function fromRow(r: FeedbackRow): ExecutionFeedback {
  const reasons = Array.isArray(r.reasons)
    ? r.reasons
    : typeof r.reasons === "string"
      ? (JSON.parse(r.reasons) as unknown[])
      : [];
  return {
    tenantId: r.tenant_id,
    executionId: r.execution_id,
    flowId: r.flow_id,
    userId: r.user_id,
    ...(r.conversation_id !== null ? { conversationId: r.conversation_id } : {}),
    ...(r.assistant_id !== null ? { assistantId: r.assistant_id } : {}),
    rating: r.rating === "up" ? "up" : "down",
    reasons: reasons.filter((x): x is FeedbackReason => typeof x === "string" && (FEEDBACK_REASONS as readonly string[]).includes(x)),
    ...(r.comment !== null ? { comment: r.comment } : {}),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export class PostgresExecutionFeedbackStore implements ExecutionFeedbackStore {
  constructor(
    private readonly db: Database,
    private readonly logger?: Logger,
  ) {}

  /** Tenant-plane writes/reads run under the RLS tenant context. */
  private scoped<T>(tenantId: string, cb: (db: Database) => Promise<T>): Promise<T> {
    return this.db.withTenant ? this.db.withTenant(tenantId, cb) : cb(this.db);
  }

  private operator<T>(cb: (db: Database) => Promise<T>): Promise<T> {
    return this.db.withOperator ? this.db.withOperator(cb) : cb(this.db);
  }

  async upsert(entry: FeedbackUpsert): Promise<ExecutionFeedback> {
    const rows = await this.scoped(entry.tenantId, (db) =>
      // jsonb-cast-ok: `reasons` ($8) is bound as a JSON text and cast explicitly.
      db.query<FeedbackRow>(
        `INSERT INTO execution_feedback
           (tenant_id, execution_id, flow_id, user_id, conversation_id, assistant_id, rating, reasons, comment)
         VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8::text::jsonb, $9)
         ON CONFLICT (tenant_id, execution_id, user_id) DO UPDATE
           SET rating = EXCLUDED.rating,
               reasons = EXCLUDED.reasons,
               comment = EXCLUDED.comment,
               flow_id = EXCLUDED.flow_id,
               conversation_id = EXCLUDED.conversation_id,
               assistant_id = EXCLUDED.assistant_id,
               updated_at = now()
         RETURNING ${COLUMNS}`,
        [
          entry.tenantId,
          entry.executionId,
          entry.flowId,
          entry.userId,
          entry.conversationId ?? null,
          entry.assistantId ?? null,
          entry.rating,
          JSON.stringify(entry.reasons),
          entry.comment ?? null,
        ],
      ),
    );
    const row = rows[0];
    if (row === undefined) throw new Error("feedback upsert returned no row");
    return fromRow(row);
  }

  async get(tenantId: string, executionId: string, userId: string): Promise<ExecutionFeedback | undefined> {
    const rows = await this.scoped(tenantId, (db) =>
      db.query<FeedbackRow>(
        `SELECT ${COLUMNS} FROM execution_feedback
          WHERE tenant_id = $1 AND execution_id = $2::uuid AND user_id = $3`,
        [tenantId, executionId, userId],
      ),
    );
    return rows[0] !== undefined ? fromRow(rows[0]) : undefined;
  }

  async remove(tenantId: string, executionId: string, userId: string): Promise<boolean> {
    const rows = await this.scoped(tenantId, (db) =>
      db.query<{ execution_id: string }>(
        `DELETE FROM execution_feedback
          WHERE tenant_id = $1 AND execution_id = $2::uuid AND user_id = $3
          RETURNING execution_id::text AS execution_id`,
        [tenantId, executionId, userId],
      ),
    );
    return rows.length > 0;
  }

  async forExecutions(executionIds: readonly string[]): Promise<Map<string, ExecutionFeedback[]>> {
    const out = new Map<string, ExecutionFeedback[]>();
    const ids = executionIds.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    if (ids.length === 0) return out;
    try {
      const rows = await this.operator((db) =>
        db.query<FeedbackRow>(
          `SELECT ${COLUMNS} FROM execution_feedback
            WHERE execution_id::text IN (SELECT jsonb_array_elements_text($1::text::jsonb))`,
          [JSON.stringify(ids)],
        ),
      );
      for (const r of rows) {
        const e = fromRow(r);
        out.set(e.executionId, [...(out.get(e.executionId) ?? []), e]);
      }
    } catch (err) {
      // Feedback enriches optimization; it must never break a run.
      this.logger?.warn("Failed to load execution feedback", { error: err instanceof Error ? err.message : String(err) });
    }
    return out;
  }

  private where(filter: FeedbackListFilter): { sql: string; params: unknown[] } {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      clauses.push(sql.replace("?", `$${params.length}`));
    };
    if (filter.flowId !== undefined) add("flow_id = ?", filter.flowId);
    if (filter.tenantId !== undefined) add("tenant_id = ?", filter.tenantId);
    if (filter.rating !== undefined) add("rating = ?", filter.rating);
    if (filter.since !== undefined) add("updated_at >= ?::timestamptz", filter.since);
    if (filter.withComment === true) clauses.push("comment IS NOT NULL");
    return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
  }

  async list(filter: FeedbackListFilter = {}): Promise<ExecutionFeedback[]> {
    const { sql, params } = this.where(filter);
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 1000));
    const rows = await this.operator((db) =>
      db.query<FeedbackRow>(
        `SELECT ${COLUMNS} FROM execution_feedback ${sql}
          ORDER BY updated_at DESC LIMIT ${limit}`,
        params,
      ),
    );
    return rows.map(fromRow);
  }

  async summary(filter: Pick<FeedbackListFilter, "flowId" | "tenantId" | "since"> = {}): Promise<FeedbackSummary[]> {
    const { sql, params } = this.where(filter);
    const [totals, reasons] = await this.operator(async (db) => [
      await db.query<{ flow_id: string; up: number | string; down: number | string; down_with_comment: number | string; last_at: string | Date | null }>(
        `SELECT flow_id,
                count(*) FILTER (WHERE rating = 'up')                          AS up,
                count(*) FILTER (WHERE rating = 'down')                        AS down,
                count(*) FILTER (WHERE rating = 'down' AND comment IS NOT NULL) AS down_with_comment,
                max(updated_at)                                                AS last_at
           FROM execution_feedback ${sql}
          GROUP BY flow_id`,
        params,
      ),
      await db.query<{ flow_id: string; reason: string; n: number | string }>(
        `SELECT flow_id, r.reason, count(*) AS n
           FROM execution_feedback, jsonb_array_elements_text(reasons) AS r(reason)
           ${sql ? `${sql} AND rating = 'down'` : "WHERE rating = 'down'"}
          GROUP BY flow_id, r.reason`,
        params,
      ),
    ]);
    const out = new Map<string, FeedbackSummary>();
    for (const t of totals) {
      out.set(t.flow_id, {
        flowId: t.flow_id,
        up: Number(t.up),
        down: Number(t.down),
        downWithComment: Number(t.down_with_comment),
        reasons: {},
        lastAt: t.last_at !== null ? iso(t.last_at) : undefined,
      });
    }
    for (const r of reasons) {
      const s = out.get(r.flow_id);
      if (s !== undefined && (FEEDBACK_REASONS as readonly string[]).includes(r.reason)) {
        s.reasons[r.reason as FeedbackReason] = Number(r.n);
      }
    }
    return [...out.values()].sort((a, b) => b.down + b.up - (a.down + a.up));
  }
}
