// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Configurable token limits + usage analytics (`src/observability/token-limits.ts`).
 *
 * Two concerns live here:
 *
 *  1. {@link TokenLimitStore} — CRUD for operator-configured limit rules. A rule
 *     caps total tokens (prompt+completion) AND/OR cost (EUR, T14.6) for a scope
 *     (global / a user / a flow / an API key / a tenant / a provider), optionally
 *     narrowed to a single model, over a period. A period is either ROLLING
 *     (measured back from now — the original semantics) or CALENDAR (aligned to
 *     wall-clock boundaries in a configured timezone). Persisted in `token_limits`
 *     (durable) or in memory. Per-key / per-provider RATE caps (RPM/TPM, T14.6)
 *     live on the same rule and are enforced by the request rate limiter.
 *
 *  2. {@link UsageAnalytics} — read-only aggregation over `cost_ledger`. Powers
 *     both the per-limit consumption view (how much of each limit is used in its
 *     window) and a free-range time-series (tokens/cost bucketed by hour/day/week).
 *
 * These are OPERATOR-PLANE reads/writes: the usage aggregation spans tenants by
 * design (like {@link PostgresCostStore.snapshot}) and, under enforced RLS, must
 * run via a BYPASSRLS role (see docs/adr/0005-tenant-data-isolation.md).
 *
 * {@link TokenLimitEnforcer} is the admission-time read of these rules: it fails
 * a request once a scope's token OR cost cap is reached. Provider-scope rules act
 * as a pool FILTER (an over-budget provider is skipped while another member is
 * available), so admission only fails on a provider rule when every candidate
 * provider is exhausted.
 */

import crypto from "node:crypto";
import type { Database } from "../db/database.js";
import { policyFlowId } from "../graph/versioned-flow-id.js";
import { alertingActive, emitAlert } from "../alerting/alert-dispatcher.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Window a limit is measured over (rolling: back from now; calendar: aligned). */
export type LimitPeriod = "day" | "week" | "month";
/**
 * How a {@link LimitPeriod} is anchored. `rolling` measures back from `now`
 * (the original semantics); `calendar` aligns to wall-clock boundaries in a
 * configured timezone (midnight Monday for a week, the 1st for a month).
 */
export type LimitPeriodKind = "rolling" | "calendar";
/** What a limit applies to. */
export type LimitScopeType =
  | "global"
  | "user"
  | "flow"
  | "apiKey"
  | "tenant"
  | "provider";
/** Time-series bucket granularity. */
export type UsageBucket = "hour" | "day" | "week";

/** Rolling window length per period, in milliseconds. */
const PERIOD_MS: Record<LimitPeriod, number> = {
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000,
};

const LIMIT_PERIODS: readonly LimitPeriod[] = ["day", "week", "month"];
const LIMIT_PERIOD_KINDS: readonly LimitPeriodKind[] = ["rolling", "calendar"];
const LIMIT_SCOPES: readonly LimitScopeType[] = [
  "global",
  "user",
  "flow",
  "apiKey",
  "tenant",
  "provider",
];
const USAGE_BUCKETS: readonly UsageBucket[] = ["hour", "day", "week"];

export function isLimitPeriod(v: unknown): v is LimitPeriod {
  return (
    typeof v === "string" && (LIMIT_PERIODS as readonly string[]).includes(v)
  );
}
export function isLimitPeriodKind(v: unknown): v is LimitPeriodKind {
  return (
    typeof v === "string" &&
    (LIMIT_PERIOD_KINDS as readonly string[]).includes(v)
  );
}
export function isLimitScopeType(v: unknown): v is LimitScopeType {
  return (
    typeof v === "string" && (LIMIT_SCOPES as readonly string[]).includes(v)
  );
}
export function isUsageBucket(v: unknown): v is UsageBucket {
  return (
    typeof v === "string" && (USAGE_BUCKETS as readonly string[]).includes(v)
  );
}

/** Weekday abbreviations of `Intl.DateTimeFormat` (en-GB), Sunday first. */
const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
}

/** Calendar fields of the instant `ts` as seen in `timeZone`. */
function zoneParts(ts: number, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(ts));
  const get = (type: string): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    weekday: WEEKDAY_INDEX[get("weekday")] ?? 0,
  };
}

/**
 * UTC offset (ms, local − UTC) of `timeZone` at the instant `ts`, derived from
 * the full wall-clock reading (date AND time), so sub-day offsets are exact.
 */
function wallClockOffset(ts: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ts));
  const get = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  // Some ICU versions report midnight as hour 24.
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return asUtc - ts;
}

/**
 * UTC epoch ms of local midnight on `year`-`month`-`day` in `timeZone`.
 * Starts from a UTC guess and corrects once with the wall-clock offset — exact
 * except across a DST transition that skips local midnight, where the result
 * is the nearest existing instant (limits are soft by design).
 */
function zonedMidnightUtc(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): number {
  const target = Date.UTC(year, month - 1, day);
  const first = target - wallClockOffset(target, timeZone);
  return target - wallClockOffset(first, timeZone);
}

/**
 * Start of the window for a period. `rolling` measures back from `now`
 * (unchanged original semantics); `calendar` returns the wall-clock boundary
 * (timezone-aware) that contains `now`: local midnight for a day, local
 * midnight of the Monday of the current ISO week for a week, and the 1st of
 * the current month for a month.
 */
export function periodWindowStart(
  period: LimitPeriod,
  now: number = Date.now(),
  periodKind: LimitPeriodKind = "rolling",
  timeZone: string = "UTC",
): Date {
  if (periodKind === "rolling") {
    return new Date(now - PERIOD_MS[period]);
  }
  const p = zoneParts(now, timeZone);
  if (period === "day") {
    return new Date(zonedMidnightUtc(p.year, p.month, p.day, timeZone));
  }
  if (period === "week") {
    // ISO week: Monday-first. (weekday+6)%7 = days since Monday.
    const daysSinceMonday = (p.weekday + 6) % 7;
    const monday = new Date(
      zonedMidnightUtc(p.year, p.month, p.day, timeZone),
    );
    monday.setUTCDate(monday.getUTCDate() - daysSinceMonday);
    // Stepping across a DST boundary can shift the wall clock; re-align.
    const back = zoneParts(monday.getTime(), timeZone);
    return new Date(zonedMidnightUtc(back.year, back.month, back.day, timeZone));
  }
  return new Date(zonedMidnightUtc(p.year, p.month, 1, timeZone));
}

/** A configured limit rule. */
export interface TokenLimit {
  id: string;
  scopeType: LimitScopeType;
  /** user_id / flow_id / api_key_id / tenant_id / provider the limit applies to; null for a global limit. */
  scopeId: string | null;
  /** Model the limit applies to; null = all models. */
  model: string | null;
  period: LimitPeriod;
  /** How the period is anchored. Defaults to `rolling` (original semantics). */
  periodKind: LimitPeriodKind;
  /** Max total tokens (prompt+completion) allowed in the window. */
  limitTokens: number;
  /**
   * Max total cost allowed in the window, in the configured display currency.
   * 0 = no cost cap (the value every pre-existing rule gets).
   */
  limitCost: number;
  /**
   * Max requests per minute (sliding 60s window). 0 = unset. Only meaningful
   * for the `apiKey` and `provider` scopes, where the rate counters run.
   */
  limitRpm: number;
  /** Max tokens per minute (sliding 60s window). 0 = unset. Same scopes as RPM. */
  limitTpm: number;
  createdAt: string;
  updatedAt: string;
}

/** Fields accepted when creating/updating a limit. */
export interface TokenLimitInput {
  scopeType: LimitScopeType;
  scopeId?: string | null;
  model?: string | null;
  period: LimitPeriod;
  /** Omitted = `rolling`, keeping the original window semantics. */
  periodKind?: LimitPeriodKind | undefined;
  /** 0 = no token cap. At least one of limitTokens/limitCost must be > 0. */
  limitTokens: number;
  /** Omitted/0 = no cost cap. */
  limitCost?: number | undefined;
  /** Omitted/0 = unset. Valid for apiKey/provider scopes only. */
  limitRpm?: number | undefined;
  /** Omitted/0 = unset. Valid for apiKey/provider scopes only. */
  limitTpm?: number | undefined;
}

/** Summed token/cost usage. */
export interface TokenUsageTotals {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
}

/** A limit paired with its current consumption in the period window. */
export interface LimitConsumption extends TokenLimit {
  used: TokenUsageTotals;
  /** used.totalTokens / limitTokens (0 when the limit is 0). May exceed 1. */
  usedFraction: number;
  /** ISO start of the rolling window the usage was summed over. */
  windowStart: string;
}

/** One point of a usage time-series. */
export interface UsageSeriesPoint {
  /** ISO timestamp of the bucket start. */
  bucket: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
}

/** Narrows a usage aggregation to a scope/model. */
export interface UsageFilter {
  scopeType?: LimitScopeType;
  scopeId?: string | null;
  model?: string | null;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Validates + normalises raw input into a {@link TokenLimitInput}. */
export function parseLimitInput(
  raw: unknown,
): { ok: true; value: TokenLimitInput } | { ok: false; error: string } {
  if (raw === null || typeof raw !== "object") {
    return { ok: false, error: "Body must be a JSON object." };
  }
  const r = raw as Record<string, unknown>;
  if (!isLimitScopeType(r.scopeType)) {
    return {
      ok: false,
      error:
        "scopeType must be one of global|user|flow|apiKey|tenant|provider.",
    };
  }
  if (!isLimitPeriod(r.period)) {
    return { ok: false, error: "period must be one of day|week|month." };
  }
  const scopeType = r.scopeType;
  const period = r.period;
  const periodKind = r.periodKind === undefined ? "rolling" : r.periodKind;
  if (!isLimitPeriodKind(periodKind)) {
    return { ok: false, error: "periodKind must be one of rolling|calendar." };
  }

  // Scoped limits need a scopeId; a global limit must not carry one.
  const rawScopeId = r.scopeId;
  let scopeId: string | null = null;
  if (scopeType === "global") {
    scopeId = null;
  } else {
    if (typeof rawScopeId !== "string" || rawScopeId.trim() === "") {
      return {
        ok: false,
        error: `scopeId is required for a ${scopeType} limit.`,
      };
    }
    scopeId = rawScopeId.trim();
  }

  const rawModel = r.model;
  const model =
    rawModel === undefined || rawModel === null || rawModel === ""
      ? null
      : typeof rawModel === "string"
        ? rawModel.trim()
        : null;

  // Token and cost caps are both optional individually, but a rule must cap
  // at least one of them. Pre-existing callers always send limitTokens > 0.
  const limitTokens = r.limitTokens === undefined ? 0 : Number(r.limitTokens);
  if (!Number.isFinite(limitTokens) || limitTokens < 0) {
    return { ok: false, error: "limitTokens must be a non-negative number." };
  }
  const limitCost = r.limitCost === undefined ? 0 : Number(r.limitCost);
  if (!Number.isFinite(limitCost) || limitCost < 0) {
    return { ok: false, error: "limitCost must be a non-negative number." };
  }
  if (limitTokens === 0 && limitCost === 0) {
    return {
      ok: false,
      error: "At least one of limitTokens / limitCost must be positive.",
    };
  }

  // Rate limits: optional, apiKey/provider scopes only — the per-minute
  // counters exist for those scopes alone. 0/unset = no rate cap.
  const rateAllowed = scopeType === "apiKey" || scopeType === "provider";
  const parseRate = (
    field: "limitRpm" | "limitTpm",
  ): { ok: true; value: number } | { ok: false; error: string } => {
    const v = r[field] === undefined ? 0 : Number(r[field]);
    if (!Number.isFinite(v) || v < 0) {
      return { ok: false, error: `${field} must be a non-negative number.` };
    }
    if (v > 0 && !rateAllowed) {
      return {
        ok: false,
        error: `${field} is only supported for apiKey and provider scopes.`,
      };
    }
    return { ok: true, value: Math.floor(v) };
  };
  const rpm = parseRate("limitRpm");
  if (!rpm.ok) return rpm;
  const tpm = parseRate("limitTpm");
  if (!tpm.ok) return tpm;

  return {
    ok: true,
    value: {
      scopeType,
      scopeId,
      model,
      period,
      periodKind,
      limitTokens: Math.floor(limitTokens),
      limitCost,
      limitRpm: rpm.value,
      limitTpm: tpm.value,
    },
  };
}

// ---------------------------------------------------------------------------
// Limit store
// ---------------------------------------------------------------------------

/** CRUD contract for limit rules. */
export interface TokenLimitStore {
  list(): Promise<TokenLimit[]>;
  /** Creates a rule, or updates the existing rule for the same combo (upsert). */
  upsert(input: TokenLimitInput): Promise<TokenLimit>;
  /** Updates a rule by id. Returns null when the id is unknown. */
  update(id: string, input: TokenLimitInput): Promise<TokenLimit | null>;
  /** Deletes a rule by id. Returns false when the id is unknown. */
  remove(id: string): Promise<boolean>;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Same-combo check (NULL-safe), used by the in-memory upsert. */
function sameCombo(
  a: TokenLimit | (TokenLimit & object),
  b: TokenLimitInput,
): boolean {
  return (
    a.scopeType === b.scopeType &&
    (a.scopeId ?? null) === (b.scopeId ?? null) &&
    (a.model ?? null) === (b.model ?? null) &&
    a.period === b.period &&
    a.periodKind === (b.periodKind ?? "rolling")
  );
}

/** Normalised optional-numeric input for the limit fields added in T14.6. */
function optionalCap(v: number | undefined): number {
  return v ?? 0;
}

/** In-memory limit store (dev / no-DB). Config is lost on restart. */
export class InMemoryTokenLimitStore implements TokenLimitStore {
  private readonly byId = new Map<string, TokenLimit>();

  async list(): Promise<TokenLimit[]> {
    return [...this.byId.values()].sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : -1,
    );
  }

  async upsert(input: TokenLimitInput): Promise<TokenLimit> {
    for (const existing of this.byId.values()) {
      if (sameCombo(existing, input)) {
        const updated: TokenLimit = {
          ...existing,
          limitTokens: input.limitTokens,
          limitCost: optionalCap(input.limitCost),
          limitRpm: optionalCap(input.limitRpm),
          limitTpm: optionalCap(input.limitTpm),
          updatedAt: nowIso(),
        };
        this.byId.set(existing.id, updated);
        return updated;
      }
    }
    const ts = nowIso();
    const limit: TokenLimit = {
      id: crypto.randomUUID(),
      scopeType: input.scopeType,
      scopeId: input.scopeId ?? null,
      model: input.model ?? null,
      period: input.period,
      periodKind: input.periodKind ?? "rolling",
      limitTokens: input.limitTokens,
      limitCost: optionalCap(input.limitCost),
      limitRpm: optionalCap(input.limitRpm),
      limitTpm: optionalCap(input.limitTpm),
      createdAt: ts,
      updatedAt: ts,
    };
    this.byId.set(limit.id, limit);
    return limit;
  }

  async update(id: string, input: TokenLimitInput): Promise<TokenLimit | null> {
    const existing = this.byId.get(id);
    if (existing === undefined) return null;
    const updated: TokenLimit = {
      ...existing,
      scopeType: input.scopeType,
      scopeId: input.scopeId ?? null,
      model: input.model ?? null,
      period: input.period,
      periodKind: input.periodKind ?? "rolling",
      limitTokens: input.limitTokens,
      limitCost: optionalCap(input.limitCost),
      limitRpm: optionalCap(input.limitRpm),
      limitTpm: optionalCap(input.limitTpm),
      updatedAt: nowIso(),
    };
    this.byId.set(id, updated);
    return updated;
  }

  async remove(id: string): Promise<boolean> {
    return this.byId.delete(id);
  }
}

interface LimitRow {
  id: string;
  scope_type: string;
  scope_id: string | null;
  model: string | null;
  period: string;
  period_kind: string;
  limit_tokens: number | string;
  limit_cost: number | string | null;
  limit_rpm: number | string | null;
  limit_tpm: number | string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function rowToLimit(r: LimitRow): TokenLimit {
  return {
    id: r.id,
    scopeType: r.scope_type as LimitScopeType,
    scopeId: r.scope_id,
    model: r.model,
    period: r.period as LimitPeriod,
    periodKind: r.period_kind === "calendar" ? "calendar" : "rolling",
    limitTokens: Number(r.limit_tokens),
    limitCost: Number(r.limit_cost ?? 0),
    limitRpm: Number(r.limit_rpm ?? 0),
    limitTpm: Number(r.limit_tpm ?? 0),
    createdAt:
      r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    updatedAt:
      r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at,
  };
}

/** Postgres-backed durable limit store. */
export class PostgresTokenLimitStore implements TokenLimitStore {
  constructor(private readonly db: Database) {}

  async list(): Promise<TokenLimit[]> {
    const rows = await this.db.query<LimitRow>(
      `SELECT id, scope_type, scope_id, model, period, period_kind,
              limit_tokens, limit_cost, limit_rpm, limit_tpm,
              created_at, updated_at
         FROM token_limits
        ORDER BY scope_type, scope_id NULLS FIRST, model NULLS FIRST, period`,
    );
    return rows.map(rowToLimit);
  }

  async upsert(input: TokenLimitInput): Promise<TokenLimit> {
    // Find an existing rule for the same combo (NULL-safe) and update it,
    // otherwise insert. Two statements, but limit writes are rare and this
    // avoids ON CONFLICT against an expression index.
    const existing = await this.db.query<LimitRow>(
      `SELECT id, scope_type, scope_id, model, period, period_kind,
              limit_tokens, limit_cost, limit_rpm, limit_tpm,
              created_at, updated_at
         FROM token_limits
        WHERE scope_type = $1
          AND scope_id IS NOT DISTINCT FROM $2
          AND model IS NOT DISTINCT FROM $3
          AND period = $4
          AND period_kind = $5`,
      [
        input.scopeType,
        input.scopeId ?? null,
        input.model ?? null,
        input.period,
        input.periodKind ?? "rolling",
      ],
    );
    const found = existing[0];
    if (found !== undefined) {
      const updated = await this.update(found.id, input);
      // update() only returns null on a concurrent delete; fall through to insert.
      if (updated !== null) return updated;
    }
    const id = crypto.randomUUID();
    const rows = await this.db.query<LimitRow>(
      `INSERT INTO token_limits (id, scope_type, scope_id, model, period, period_kind,
                                limit_tokens, limit_cost, limit_rpm, limit_tpm)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, scope_type, scope_id, model, period, period_kind,
                 limit_tokens, limit_cost, limit_rpm, limit_tpm,
                 created_at, updated_at`,
      [
        id,
        input.scopeType,
        input.scopeId ?? null,
        input.model ?? null,
        input.period,
        input.periodKind ?? "rolling",
        input.limitTokens,
        input.limitCost ?? 0,
        input.limitRpm ?? 0,
        input.limitTpm ?? 0,
      ],
    );
    const row = rows[0];
    if (row === undefined) {
      // Unreachable: the INSERT ... RETURNING above always yields one row.
      throw new Error("Failed to read back newly created token limit.");
    }
    return rowToLimit(row);
  }

  async update(id: string, input: TokenLimitInput): Promise<TokenLimit | null> {
    const rows = await this.db.query<LimitRow>(
      `UPDATE token_limits
          SET scope_type = $2, scope_id = $3, model = $4, period = $5,
              period_kind = $6, limit_tokens = $7, limit_cost = $8,
              limit_rpm = $9, limit_tpm = $10, updated_at = now()
        WHERE id = $1
       RETURNING id, scope_type, scope_id, model, period, period_kind,
                 limit_tokens, limit_cost, limit_rpm, limit_tpm,
                 created_at, updated_at`,
      [
        id,
        input.scopeType,
        input.scopeId ?? null,
        input.model ?? null,
        input.period,
        input.periodKind ?? "rolling",
        input.limitTokens,
        input.limitCost ?? 0,
        input.limitRpm ?? 0,
        input.limitTpm ?? 0,
      ],
    );
    return rows[0] !== undefined ? rowToLimit(rows[0]) : null;
  }

  async remove(id: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      `DELETE FROM token_limits WHERE id = $1 RETURNING id`,
      [id],
    );
    return rows.length > 0;
  }
}

// ---------------------------------------------------------------------------
// Usage analytics (aggregation over cost_ledger)
// ---------------------------------------------------------------------------

/** Read-only token/cost aggregation for the dashboard. */
/** Per-model token/cost breakdown, keyed by "<provider>/<model>". */
export interface ModelUsageBreakdown {
  promptTokens: number;
  completionTokens: number;
  cost: number;
}

export interface UsageAnalytics {
  /** Sum of usage matching `filter` since `sinceIso` (and before `untilIso`). */
  totals(
    filter: UsageFilter,
    sinceIso: string,
    untilIso?: string,
  ): Promise<TokenUsageTotals>;
  /** Bucketed time-series over a free [from, to) range. */
  series(
    opts: { fromIso: string; toIso: string; bucket: UsageBucket } & UsageFilter,
  ): Promise<UsageSeriesPoint[]>;
  /** Distinct model names seen in the ledger (for the model picker). */
  distinctModels(): Promise<string[]>;
  /**
   * Per-model token/cost totals since `sinceIso`, keyed by "<provider>/<model>".
   * Durable (survives restarts, shared cluster-wide) — the source the dashboard
   * should prefer over the in-memory-only `Metrics.summary()` breakdown, which
   * resets on restart and does not aggregate across replicas.
   */
  byModel(sinceIso: string): Promise<Record<string, ModelUsageBreakdown>>;
}

function num(v: number | string | null | undefined): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/**
 * Appends scope/model predicates to a WHERE clause, pushing bound params.
 * Each scope filters by the matching `cost_ledger` column; `global` adds
 * nothing. `tenant` maps to `tenant_id`, `apiKey` to `api_key_id` (T14.6).
 */
function appendFilter(filter: UsageFilter, params: unknown[]): string {
  const clauses: string[] = [];
  if (
    filter.scopeType === "user" &&
    filter.scopeId != null &&
    filter.scopeId !== ""
  ) {
    params.push(filter.scopeId);
    clauses.push(`user_id = $${params.length}`);
  }
  if (
    filter.scopeType === "flow" &&
    filter.scopeId != null &&
    filter.scopeId !== ""
  ) {
    params.push(filter.scopeId);
    // A canary or A/B version runs as `<flow>@<version>` but uses up the limit
    // of its flow.
    const param = `$${params.length}`;
    clauses.push(`(flow_id = ${param} OR starts_with(flow_id, ${param} || '@'))`);
  }
  if (
    filter.scopeType === "tenant" &&
    filter.scopeId != null &&
    filter.scopeId !== ""
  ) {
    params.push(filter.scopeId);
    clauses.push(`tenant_id = $${params.length}`);
  }
  if (
    filter.scopeType === "apiKey" &&
    filter.scopeId != null &&
    filter.scopeId !== ""
  ) {
    params.push(filter.scopeId);
    clauses.push(`api_key_id = $${params.length}`);
  }
  if (
    filter.scopeType === "provider" &&
    filter.scopeId != null &&
    filter.scopeId !== ""
  ) {
    params.push(filter.scopeId);
    clauses.push(`provider = $${params.length}`);
  }
  if (filter.model != null && filter.model !== "") {
    params.push(filter.model);
    clauses.push(`model = $${params.length}`);
  }
  return clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "";
}

interface TotalsRow {
  p: number | string | null;
  c: number | string | null;
  cost: number | string | null;
}

/** Postgres implementation over `cost_ledger`. */
export class PostgresUsageAnalytics implements UsageAnalytics {
  constructor(private readonly db: Database) {}

  async totals(
    filter: UsageFilter,
    sinceIso: string,
    untilIso?: string,
  ): Promise<TokenUsageTotals> {
    const params: unknown[] = [sinceIso];
    let where = `created_at >= $1`;
    if (untilIso !== undefined) {
      params.push(untilIso);
      where += ` AND created_at < $${params.length}`;
    }
    where += appendFilter(filter, params);
    const rows = await this.db.query<TotalsRow>(
      `SELECT COALESCE(SUM(prompt_tokens), 0) AS p,
              COALESCE(SUM(completion_tokens), 0) AS c,
              COALESCE(SUM(cost), 0) AS cost
         FROM cost_ledger
        WHERE ${where}`,
      params,
    );
    const r = rows[0];
    const promptTokens = num(r?.p);
    const completionTokens = num(r?.c);
    return {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      cost: num(r?.cost),
    };
  }

  async series(
    opts: { fromIso: string; toIso: string; bucket: UsageBucket } & UsageFilter,
  ): Promise<UsageSeriesPoint[]> {
    // bucket is validated by the caller against the UsageBucket allowlist, so
    // it is safe to bind as date_trunc's first argument.
    const params: unknown[] = [opts.bucket, opts.fromIso, opts.toIso];
    let where = `created_at >= $2 AND created_at < $3`;
    where += appendFilter(opts, params);
    const rows = await this.db.query<{ ts: string | Date } & TotalsRow>(
      `SELECT date_trunc($1, created_at) AS ts,
              COALESCE(SUM(prompt_tokens), 0) AS p,
              COALESCE(SUM(completion_tokens), 0) AS c,
              COALESCE(SUM(cost), 0) AS cost
         FROM cost_ledger
        WHERE ${where}
        GROUP BY ts
        ORDER BY ts ASC`,
      params,
    );
    return rows.map((r) => {
      const promptTokens = num(r.p);
      const completionTokens = num(r.c);
      return {
        bucket: r.ts instanceof Date ? r.ts.toISOString() : String(r.ts),
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        cost: num(r.cost),
      };
    });
  }

  async distinctModels(): Promise<string[]> {
    const rows = await this.db.query<{ model: string }>(
      `SELECT DISTINCT model FROM cost_ledger
        WHERE model IS NOT NULL AND model <> ''
        ORDER BY model`,
    );
    return rows.map((r) => r.model);
  }

  async byModel(sinceIso: string): Promise<Record<string, ModelUsageBreakdown>> {
    const rows = await this.db.query<{
      provider: string | null;
      model: string | null;
      p: number | string | null;
      c: number | string | null;
      cost: number | string | null;
    }>(
      `SELECT provider, model,
              COALESCE(SUM(prompt_tokens), 0) AS p,
              COALESCE(SUM(completion_tokens), 0) AS c,
              COALESCE(SUM(cost), 0) AS cost
         FROM cost_ledger
        WHERE created_at >= $1 AND model IS NOT NULL AND model <> ''
        GROUP BY provider, model`,
      [sinceIso],
    );
    const out: Record<string, ModelUsageBreakdown> = {};
    for (const r of rows) {
      const key = r.provider ? `${r.provider}/${r.model}` : String(r.model);
      out[key] = {
        promptTokens: num(r.p),
        completionTokens: num(r.c),
        cost: num(r.cost),
      };
    }
    return out;
  }
}

/** No-data analytics used when no database is configured. */
export class EmptyUsageAnalytics implements UsageAnalytics {
  async totals(): Promise<TokenUsageTotals> {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cost: 0 };
  }
  async series(): Promise<UsageSeriesPoint[]> {
    return [];
  }
  async distinctModels(): Promise<string[]> {
    return [];
  }
  async byModel(): Promise<Record<string, ModelUsageBreakdown>> {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Service — limits + their current consumption
// ---------------------------------------------------------------------------

/** Options for {@link TokenLimitService}. */
export interface TokenLimitServiceOptions {
  /**
   * IANA time zone used to anchor CALENDAR periods (T14.6). Defaults to
   * `LIMITS_TIMEZONE` / UTC. Ignored by rolling periods.
   */
  timeZone?: string | undefined;
}

/** Combines the limit store with usage analytics for the dashboard. */
export class TokenLimitService {
  readonly timeZone: string;

  constructor(
    readonly store: TokenLimitStore,
    readonly analytics: UsageAnalytics,
    options?: TokenLimitServiceOptions,
  ) {
    this.timeZone = options?.timeZone ?? "UTC";
  }

  /** Every configured limit paired with its consumption in its period window. */
  async listWithConsumption(): Promise<LimitConsumption[]> {
    const limits = await this.store.list();
    const now = Date.now();
    return Promise.all(
      limits.map(async (limit) => {
        const windowStart = periodWindowStart(
          limit.period,
          now,
          limit.periodKind,
          this.timeZone,
        );
        const used = await this.analytics.totals(
          {
            scopeType: limit.scopeType,
            scopeId: limit.scopeId,
            model: limit.model,
          },
          windowStart.toISOString(),
        );
        const usedFraction =
          limit.limitTokens > 0 ? used.totalTokens / limit.limitTokens : 0;
        return {
          ...limit,
          used,
          usedFraction,
          windowStart: windowStart.toISOString(),
        };
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// Enforcement
// ---------------------------------------------------------------------------

/** Identity of the request being admitted, for limit matching. */
export interface EnforcementRequest {
  userId?: string | undefined;
  flowId?: string | undefined;
  /** Tenant (client) id of the request — matched by `tenant`-scope limits. */
  tenantId?: string | undefined;
  /**
   * API-key id attributed to the request (T14.6) — matched by `apiKey`-scope
   * limits. Undefined for key-less requests, which then never match a
   * key-scoped limit.
   */
  apiKeyId?: string | undefined;
  /**
   * Providers the request may route to (from the flow / pool definition).
   * Provider-scope limits apply when one of them is exhausted — the
   * provider-budget FILTER (skip, not fail) lives in the pool; this admission
   * check only fires when EVERY candidate provider is over budget.
   */
  providers?: readonly string[];
  /**
   * Models the request may use (from the flow definition). Model-specific
   * limits are only enforced when the model is in this set; omit/empty to
   * enforce model-agnostic limits only.
   */
  models?: readonly string[];
}

/** A limit that blocked a request, with the numbers behind the decision. */
export interface LimitViolation {
  limit: TokenLimit;
  usedTokens: number;
  limitTokens: number;
  /** Which cap fired: the token cap or the cost cap (T14.6). */
  dimension: "tokens" | "cost";
  /** Cost used in the window (EUR). */
  usedCost: number;
  /** The cost cap that fired (0 when the token cap fired). */
  limitCost: number;
  windowStart: string;
}

/**
 * Admission-time enforcement of configured token limits — the write-side twin
 * of {@link TokenLimitService}. Semantics mirror {@link BudgetService}:
 *
 *  - SOFT: checked once at admission, so a single in-flight request may push a
 *    scope slightly over its limit; it never interrupts an admitted run.
 *  - FAIL-OPEN: any error computing consumption admits the request (a metrics/DB
 *    blip must never block traffic).
 *
 * A limit applies to a request when its scope matches (global, or user/flow with
 * the matching id) AND its model is either "all" (null) or one of the request's
 * candidate {@link EnforcementRequest.models}.
 */
export class TokenLimitEnforcer {
  constructor(private readonly service: TokenLimitService) {}

  /** Whether any limit exists at all (lets callers skip the check cheaply). */
  private async hasAnyLimit(): Promise<boolean> {
    const limits = await this.service.store.list();
    return limits.length > 0;
  }

  /**
   * Returns the first fully-consumed limit that applies to the request, or null
   * when the request is within every applicable limit (or none is configured).
   * A limit fires on its token cap OR its cost cap (T14.6), whichever is set
   * and exhausted first.
   *
   * Provider-scope limits are the exception: they are a pool FILTER (an
   * over-budget provider is skipped while other members are available), so
   * admission only fails when EVERY candidate provider of the request is over
   * budget.
   */
  async check(request: EnforcementRequest): Promise<LimitViolation | null> {
    if (!(await this.hasAnyLimit())) return null;
    const consumptions = await this.service.listWithConsumption();
    if (alertingActive()) for (const c of consumptions) alertOnBudget(c);
    const exhaustedProviders = new Map<string, LimitConsumption>();
    for (const c of consumptions) {
      if (c.model !== null && !(request.models ?? []).includes(c.model))
        continue;
      if (!isExhausted(c)) continue;
      if (c.scopeType === "provider") {
        if (c.scopeId !== null) exhaustedProviders.set(c.scopeId, c);
        continue;
      }
      if (!scopeApplies(c, request)) continue;
      return violationFrom(c);
    }
    const providers = request.providers ?? [];
    if (
      providers.length > 0 &&
      providers.every((provider) => exhaustedProviders.has(provider))
    ) {
      for (const provider of providers) {
        const exhausted = exhaustedProviders.get(provider);
        if (exhausted !== undefined) return violationFrom(exhausted);
      }
    }
    return null;
  }
}

/** Fractions of a limit that raise a `budget_threshold` alert. */
const BUDGET_ALERT_THRESHOLDS = [0.8, 1] as const;

/**
 * Reports a limit that reached 80 % or 100 % of its token or cost cap. The
 * dispatcher's cooldown keeps a busy limit from producing one message per
 * request.
 */
function alertOnBudget(c: LimitConsumption): void {
  const tokenShare = c.limitTokens > 0 ? c.used.totalTokens / c.limitTokens : 0;
  const costShare = c.limitCost > 0 ? c.used.cost / c.limitCost : 0;
  const utilization = Math.max(tokenShare, costShare);
  let crossed: number | undefined;
  for (const threshold of BUDGET_ALERT_THRESHOLDS) {
    if (utilization >= threshold) crossed = threshold;
  }
  if (crossed === undefined) return;
  const scope = c.scopeId === null ? c.scopeType : `${c.scopeType}:${c.scopeId}`;
  emitAlert({
    type: "budget_threshold",
    severity: crossed >= 1 ? "critical" : "warning",
    key: `limit:${c.id}:${crossed}`,
    summary: `Limit ${scope} used ${Math.round(utilization * 100)} % of its ${tokenShare >= costShare ? "token" : "cost"} budget.`,
    fields: {
      scope: c.scopeType,
      scope_id: c.scopeId ?? "",
      period: c.period,
      threshold: crossed,
      utilization: Math.round(utilization * 10_000) / 10_000,
    },
  });
}

/** Whether a consumption reached its token cap or its cost cap. */
function isExhausted(c: LimitConsumption): boolean {
  return (
    (c.limitTokens > 0 && c.used.totalTokens >= c.limitTokens) ||
    (c.limitCost > 0 && c.used.cost >= c.limitCost)
  );
}

/** Build the violation record for an exhausted consumption. */
function violationFrom(c: LimitConsumption): LimitViolation {
  const tokenExhausted =
    c.limitTokens > 0 && c.used.totalTokens >= c.limitTokens;
  return {
    limit: {
      id: c.id,
      scopeType: c.scopeType,
      scopeId: c.scopeId,
      model: c.model,
      period: c.period,
      periodKind: c.periodKind,
      limitTokens: c.limitTokens,
      limitCost: c.limitCost,
      limitRpm: c.limitRpm,
      limitTpm: c.limitTpm,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    },
    dimension: tokenExhausted ? "tokens" : "cost",
    usedTokens: c.used.totalTokens,
    limitTokens: c.limitTokens,
    usedCost: c.used.cost,
    limitCost: c.limitCost,
    windowStart: c.windowStart,
  };
}

/** Whether a limit's scope matches the request identity. */
function scopeApplies(
  limit: Pick<TokenLimit, "scopeType" | "scopeId">,
  request: EnforcementRequest,
): boolean {
  switch (limit.scopeType) {
    case "global":
      return true;
    case "user":
      return request.userId !== undefined && limit.scopeId === request.userId;
    case "flow":
      return (
        request.flowId !== undefined && limit.scopeId === policyFlowId(request.flowId)
      );
    case "tenant":
      return (
        request.tenantId !== undefined && limit.scopeId === request.tenantId
      );
    case "apiKey":
      return (
        request.apiKeyId !== undefined && limit.scopeId === request.apiKeyId
      );
    case "provider":
      // Handled by the all-providers-exhausted rule in check() — a single
      // over-budget provider never blocks admission on its own.
      return false;
  }
}

/** A human-readable one-line description of a limit (for error messages/logs). */
export function describeLimit(limit: TokenLimit): string {
  const scope =
    limit.scopeType === "global"
      ? "global"
      : `${limit.scopeType} '${limit.scopeId ?? ""}'`;
  const model = limit.model === null ? "all models" : `model '${limit.model}'`;
  const period =
    limit.periodKind === "calendar"
      ? `per calendar ${limit.period}`
      : `per ${limit.period}`;
  return `${scope} · ${model} · ${period}`;
}
