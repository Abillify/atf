// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * handlers/mcp-tool-spans.ts
 *
 * Server-side `execute_tool` spans for every MCP tool dispatch (WS-22-T10,
 * ADR 0076).
 *
 * The Runtime already wraps each tool call it makes in an `execute_tool` span
 * (`apps/runtime/src/graph/graph-engine/tool-spans.ts`). A client that talks
 * to this MCP server directly — without the Runtime in front — produced no
 * tool-level telemetry at all, so a GenAI-aware backend saw the HTTP server
 * span but not which tool ran or how it ended. This module closes that gap
 * with the same span name (`execute_tool vectorsearch/<tool>`) and the same
 * attribute names as the Runtime side (ADR 0076): `gen_ai.operation.name`,
 * `gen_ai.tool.name`, `gen_ai.tool.type` and the ATF-namespaced
 * `atf.tool.outcome` (`ok` | `error` | `policy-denied` | `approval-pending`).
 * A genuine failure additionally sets `error.type` to a stable code — never
 * the error message, which can carry user data ("No content, ever").
 *
 * The attribute names and the outcome model are duplicated from the Runtime's
 * `gen-ai-semconv.ts` / `graph-engine/tool-spans.ts` on purpose:
 * apps/search must not import from apps/runtime, and the shared contract is
 * ADR 0076 itself, not a module.
 */

import type { SpanContext, Tracer } from "@atf/observability";
import { AccessDeniedError } from "../access-scope.js";
import { isTransactionError } from "../transaction-context.js";

/** Tool category per the GenAI conventions (same values as the Runtime). */
export type GenAiToolType = "function" | "extension" | "datastore";

/** The `atf.tool.outcome` attribute key (ATF-namespaced, ADR 0076 §2). */
export const TOOL_OUTCOME_ATTR = "atf.tool.outcome";

/** The GenAI attribute keys this module writes (names per ADR 0076). */
const GEN_AI_OPERATION = "gen_ai.operation.name";
const GEN_AI_TOOL_NAME = "gen_ai.tool.name";
const GEN_AI_TOOL_TYPE = "gen_ai.tool.type";
const ERROR_TYPE = "error.type";

/** The four tool outcomes ADR 0076 defines. */
export type ToolOutcome = "ok" | "error" | "policy-denied" | "approval-pending";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Classify the outcome of a returned tool result (a thrown error is handled
 * by {@link thrownOutcome}): an MCP `isError` result is `error`, an
 * MCP-2026 `input_required` continuation is `approval-pending`, anything
 * else is `ok`.
 */
export function classifyToolOutcome(result: unknown): ToolOutcome {
  if (!isRecord(result)) return "ok";
  if (result.resultType === "input_required") return "approval-pending";
  if (result.isError !== true) return "ok";
  return "error";
}

/** The stable error code of an `isError` result, for `error.type`. */
function errorCodeOf(result: unknown): string {
  return isRecord(result) && typeof result.error === "string"
    ? result.error
    : "_OTHER";
}

/**
 * Classify a thrown error. A governance refusal — a missing/insufficient
 * scope (`AccessDeniedError`) or an authentication/authorization transaction
 * rejection — is `policy-denied`: the tool never acted, so there is a refusal
 * to report but no fault. Everything else is `error`. The code is always
 * stable (error code or class name), never the message.
 */
export function thrownOutcome(err: unknown): {
  outcome: ToolOutcome;
  code: string;
} {
  if (err instanceof AccessDeniedError) {
    return { outcome: "policy-denied", code: err.code };
  }
  if (isTransactionError(err)) {
    const refusal =
      err.body.category === "authentication" ||
      err.body.category === "authorization";
    return {
      outcome: refusal ? "policy-denied" : "error",
      code: err.body.code,
    };
  }
  return {
    outcome: "error",
    code:
      err instanceof Error && err.constructor.name.length > 0
        ? err.constructor.name
        : "_OTHER",
  };
}

/** Inputs to {@link runWithToolSpan}. */
export interface SearchToolSpanOptions {
  /** The MCP tool ref (`server/tool`) — becomes `gen_ai.tool.name`. */
  toolRef: string;
  /** Parent span context (the HTTP server span), when tracing is active. */
  parent?: SpanContext;
  /** Tool category; defaults to `extension` (MCP server tool). */
  toolType?: GenAiToolType;
}

/**
 * Starts an `execute_tool` span (ADR 0076: INTERNAL kind, name
 * `execute_tool {gen_ai.tool.name}`), runs the dispatch, records
 * `atf.tool.outcome` and — only for genuine failures — `error.type`, then
 * ends the span. The dispatch's result and thrown errors pass through
 * unchanged; content (arguments, results, messages) is never written.
 */
export async function runWithToolSpan<T>(
  tracer: Tracer,
  opts: SearchToolSpanOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const span = tracer.startSpan(`execute_tool ${opts.toolRef}`, {
    kind: "internal",
    ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
    attributes: {
      [GEN_AI_OPERATION]: "execute_tool",
      [GEN_AI_TOOL_NAME]: opts.toolRef,
      [GEN_AI_TOOL_TYPE]: opts.toolType ?? "extension",
    },
  });
  try {
    const result = await fn();
    const outcome = classifyToolOutcome(result);
    span.setAttribute(TOOL_OUTCOME_ATTR, outcome);
    if (outcome === "error") {
      span.setAttribute(ERROR_TYPE, errorCodeOf(result));
      span.setStatus("error");
    } else {
      span.setStatus("ok");
    }
    span.end();
    return result;
  } catch (err) {
    const { outcome, code } = thrownOutcome(err);
    span.setAttribute(TOOL_OUTCOME_ATTR, outcome);
    span.setAttribute(ERROR_TYPE, code);
    // A refusal is not a fault: policy-denied spans keep status ok
    // (ADR 0076 §2, same rule as the Runtime wrapper).
    if (outcome === "error") span.setStatus("error");
    else span.setStatus("ok");
    span.end();
    throw err;
  }
}
