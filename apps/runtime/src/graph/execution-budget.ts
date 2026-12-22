// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-execution budgets (flow-level `budgets` block).
 *
 * One {@link ExecutionBudget} instance lives on the `ExecRuntime` for the
 * lifetime of a single flow execution. Counters are fed at the token and
 * tool-call accumulation sites; {@link ExecutionBudget.check} is called
 * BEFORE the next LLM or tool call — a call already in flight is never
 * aborted. When a limit is reached a call throws
 * {@link ExecutionBudgetExceededError}, which the engine catches to finish
 * the execution gracefully with `finishReason: "budget_exceeded"` (the text
 * produced so far is returned, no 500).
 *
 * Distinct from the transaction-level `BudgetExceededError` in
 * `src/transaction/budget.ts`, which bounds a transaction coordinator's
 * dimensions — the two must not be conflated.
 */

import type { FlowExecutionBudget } from "../types/flow.js";

/** A part of a budget handed to another agent; undefined = not limited. */
export interface BudgetSlice {
  readonly tokens?: number;
  readonly toolCalls?: number;
  /** Time runs for everyone at once, so it is passed on whole, not split. */
  readonly wallMs?: number;
}

/** Budget dimension that a check enforces. */
export type ExecutionBudgetKind = "tokens" | "toolCalls" | "wallMs";

/**
 * Thrown by {@link ExecutionBudget.check} when a dimension's limit is
 * reached. Carries the dimension, the configured limit and the usage
 * observed at check time for the diagnostic text.
 */
export class ExecutionBudgetExceededError extends Error {
  constructor(
    readonly kind: ExecutionBudgetKind,
    readonly limit: number,
    readonly used: number,
  ) {
    super(`Execution budget ${kind} exceeded: ${used}/${limit}`);
    this.name = "ExecutionBudgetExceededError";
  }
}

/**
 * Recognizes a per-execution budget failure even when an SDK or transport
 * has copied the error into a plain object and lost its prototype (same
 * duck-typing pattern as `isBudgetExceededError` for transaction budgets).
 */
/**
 * The budget error behind `error`: the error itself, or its `cause` (the AI
 * SDK and the stream consumer wrap errors thrown inside a model call).
 */
export function executionBudgetErrorOf(
  error: unknown,
): ExecutionBudgetExceededError | undefined {
  if (isExecutionBudgetExceededError(error)) return error;
  const cause = error instanceof Error ? error.cause : undefined;
  if (isExecutionBudgetExceededError(cause)) return cause;
  const nested = cause instanceof Error ? cause.cause : undefined;
  return isExecutionBudgetExceededError(nested) ? nested : undefined;
}
export function isExecutionBudgetExceededError(
  error: unknown,
): error is ExecutionBudgetExceededError {
  if (error instanceof ExecutionBudgetExceededError) return true;
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    name?: unknown;
    message?: unknown;
    kind?: unknown;
    limit?: unknown;
    used?: unknown;
  };
  return (
    candidate.name === "ExecutionBudgetExceededError" &&
    typeof candidate.message === "string" &&
    candidate.message.startsWith("Execution budget ") &&
    (candidate.kind === "tokens" ||
      candidate.kind === "toolCalls" ||
      candidate.kind === "wallMs") &&
    typeof candidate.limit === "number" &&
    typeof candidate.used === "number"
  );
}

/**
 * Counters and limits for one flow execution.
 *
 * The wall-clock origin is the construction time (i.e. the start of the
 * execution); the clock is injectable so tests can advance time without
 * sleeping.
 */
export class ExecutionBudget {
  private readonly maxTokens?: number;
  private readonly maxToolCalls?: number;
  private readonly maxWallMs?: number;
  private readonly now: () => number;
  private readonly startedAtMs: number;
  private tokens = 0;
  private toolCalls = 0;

  constructor(
    limits: FlowExecutionBudget,
    /** Injectable clock (e.g. `() => fakeNow`); defaults to `Date.now`. */
    now: () => number = Date.now,
    /** Budget this one is part of: usage counts there too, its limits hold too. */
    private readonly parent?: ExecutionBudget,
  ) {
    this.maxTokens = limits.maxTokens;
    this.maxToolCalls = limits.maxToolCalls;
    this.maxWallMs = limits.maxWallMs;
    this.now = now;
    this.startedAtMs = now();
  }

  /** Adds tokens consumed by a completed LLM call. */
  addTokens(n: number): void {
    if (n <= 0) return;
    this.tokens += n;
    this.parent?.addTokens(n);
  }

  /** Records one MCP/tool call against the tool-call budget. */
  addToolCall(): void {
    this.toolCalls += 1;
    this.parent?.addToolCall();
  }

  /** What is left in each limited dimension, over this budget and its parents. */
  private remaining(): BudgetSlice {
    const outer = this.parent?.remaining();
    const left = (limit: number | undefined, used: number, above?: number) => {
      const own = limit === undefined ? undefined : Math.max(0, limit - used);
      if (own === undefined) return above;
      return above === undefined ? own : Math.min(own, above);
    };
    const tokens = left(this.maxTokens, this.tokens, outer?.tokens);
    const toolCalls = left(this.maxToolCalls, this.toolCalls, outer?.toolCalls);
    const wallMs = left(this.maxWallMs, this.usedWallMs, outer?.wallMs);
    return {
      ...(tokens !== undefined ? { tokens } : {}),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
      ...(wallMs !== undefined ? { wallMs } : {}),
    };
  }

  /**
   * Sets a share of what is left aside for another agent and counts it as used.
   * Undefined when nothing is left to give.
   */
  reserveShare(share: number): BudgetSlice | undefined {
    const left = this.remaining();
    const slice: BudgetSlice = {
      ...(left.tokens !== undefined ? { tokens: Math.floor(left.tokens * share) } : {}),
      ...(left.toolCalls !== undefined
        ? { toolCalls: Math.floor(left.toolCalls * share) }
        : {}),
      ...(left.wallMs !== undefined ? { wallMs: left.wallMs } : {}),
    };
    if (slice.tokens === 0 || slice.wallMs === 0) return undefined;
    this.book(slice.tokens ?? 0, slice.toolCalls ?? 0);
    return slice;
  }

  /** Replaces a slice by the reported usage; without a report it stays spent. */
  settle(slice: BudgetSlice, used?: { tokens: number; toolCalls: number }): void {
    if (used === undefined) return;
    this.book(
      used.tokens - (slice.tokens ?? 0),
      used.toolCalls - (slice.toolCalls ?? 0),
    );
  }

  private book(tokens: number, toolCalls: number): void {
    this.tokens += tokens;
    this.toolCalls += toolCalls;
    this.parent?.book(tokens, toolCalls);
  }

  /** Sum of prompt + completion tokens observed so far. */
  get usedTokens(): number {
    return this.tokens;
  }

  /** Number of tool calls observed so far. */
  get usedToolCalls(): number {
    return this.toolCalls;
  }

  /** Wall-clock milliseconds since the execution started. */
  get usedWallMs(): number {
    return this.now() - this.startedAtMs;
  }

  /**
   * Throws {@link ExecutionBudgetExceededError} when the given dimension's
   * limit is reached or exceeded; a no-op when the dimension has no limit.
   * Call this BEFORE starting the next LLM or tool call.
   */
  check(kind: ExecutionBudgetKind, pendingTokens = 0): void {
    this.parent?.check(kind, pendingTokens);
    if (kind === "tokens" && this.maxTokens !== undefined) {
      // `pendingTokens`: usage of a model call that is still running (the
      // finished steps of a multi-step tool loop), not yet added.
      const used = this.tokens + Math.max(0, pendingTokens);
      if (used >= this.maxTokens) {
        throw new ExecutionBudgetExceededError("tokens", this.maxTokens, used);
      }
      return;
    }
    if (kind === "toolCalls" && this.maxToolCalls !== undefined) {
      if (this.toolCalls >= this.maxToolCalls) {
        throw new ExecutionBudgetExceededError(
          "toolCalls",
          this.maxToolCalls,
          this.toolCalls,
        );
      }
      return;
    }
    if (kind === "wallMs" && this.maxWallMs !== undefined) {
      const used = this.usedWallMs;
      if (used >= this.maxWallMs) {
        throw new ExecutionBudgetExceededError("wallMs", this.maxWallMs, used);
      }
    }
  }
}
