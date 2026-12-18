// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * handlers/mcp-tool-spans.ts
 *
 * Server-side MCP spans for every tool dispatch (WS-22-T10, ADR 0076 §5).
 *
 * The Runtime already wraps each tool call it makes in an `execute_tool` span
 * (`apps/runtime/src/graph/graph-engine/tool-spans.ts`). A client that talks
 * to this MCP server directly — without the Runtime in front — produced no
 * tool-level telemetry at all, so a backend saw the HTTP server span but not
 * which tool ran or how it ended. This module closes that gap following the
 * `mcp.server` convention (ADR 0076 §5): span name `tools/call <tool>`, kind
 * SERVER, attributes `mcp.method.name` and `mcp.tool.name` — deliberately
 * **not** a custom ATF `execute_tool` name, so a GenAI-aware backend that
 * also sees the Runtime's client-side `execute_tool` span counts one tool
 * call, not two. The outcome model is shared with the Runtime (ADR 0076 §2):
 * the ATF-namespaced `atf.tool.outcome` (`ok` | `error` | `policy-denied` |
 * `approval-pending`) and, for genuine failures only, `error.type` set to a
 * stable code — never the error message, which can carry user data ("No
 * content, ever").
 *
 * The outcome model is duplicated from the Runtime's `gen-ai-semconv.ts` /
 * `graph-engine/tool-spans.ts` on purpose: apps/search must not import from
 * apps/runtime, and the shared contract is ADR 0076 itself, not a module.
 */

import type { SpanContext, Tracer } from "@atf/observability";
import { AccessDeniedError } from "../access-scope.js";
import { isTransactionError } from "../transaction-context.js";

/** The `atf.tool.outcome` attribute key (ATF-namespaced, ADR 0076 §2). */
export const TOOL_OUTCOME_ATTR = "atf.tool.outcome";

/** The MCP-convention attribute keys this module writes (ADR 0076 §5). */
const MCP_METHOD_NAME = "mcp.method.name";
const MCP_TOOL_NAME = "mcp.tool.name";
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
  /** The MCP tool name — becomes `mcp.tool.name` and the span-name suffix. */
  toolName: string;
  /** Parent span context (the HTTP server span), when tracing is active. */
  parent?: SpanContext;
}

/**
 * Starts a `tools/call <tool>` span (ADR 0076 §5: MCP-server convention,
 * SERVER kind), runs the dispatch, records `atf.tool.outcome` and — only for
 * genuine failures — `error.type`, then ends the span. The dispatch's result
 * and thrown errors pass through unchanged; content (arguments, results,
 * messages) is never written.
 */
export async function runWithToolSpan<T>(
  tracer: Tracer,
  opts: SearchToolSpanOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const span = tracer.startSpan(`tools/call ${opts.toolName}`, {
    kind: "server",
    ...(opts.parent !== undefined ? { parent: opts.parent } : {}),
    attributes: {
      [MCP_METHOD_NAME]: "tools/call",
      [MCP_TOOL_NAME]: opts.toolName,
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
    // A refusal is not a fault: policy-denied spans keep status ok and carry
    // no error.type (ADR 0076 §2, same rule as the Runtime wrapper).
    if (outcome === "error") {
      span.setAttribute(ERROR_TYPE, code);
      span.setStatus("error");
    } else {
      span.setStatus("ok");
    }
    span.end();
    throw err;
  }
}
