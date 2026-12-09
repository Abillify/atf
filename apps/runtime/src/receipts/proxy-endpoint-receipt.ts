// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Decision_Receipts for the governed proxy endpoints (T14.14).
 *
 * A proxy call has no flow and no graph execution, so the engine decorator in
 * `receipts-engine-decorator.ts` never sees it. The governance promise of
 * ATF nevertheless holds for these endpoints, so each call is attested the same
 * way a chat completion is: a sealed {@link DebugTrace} is assembled in memory
 * from what actually happened upstream, and the SHARED receipt builder turns it
 * into the standard payload, CBOR encoding and COSE_Sign1 signature. Nothing in
 * the receipt format is forked — a verifier sees one model, one cost block and
 * one set of policy hashes, only with `kind: "proxy_endpoint"`.
 *
 * The trace is deliberately NOT written to the `DebugTraceStore`: that store is
 * a bounded ring buffer feeding the operator's recent-trace view, and flooding
 * it with proxy traffic would evict real flow executions. The builder only
 * needs the trace object itself.
 *
 * Issuance never throws — every failure degrades to a warning, matching the
 * best-effort contract of the chat path.
 *
 * No `any` at module boundaries.
 */

import { randomUUID } from "node:crypto";
import type { ProxyEndpointKind } from "../config/proxy-endpoints.js";
import type { Logger } from "../observability/logger.js";
import type { PiiVault } from "../graph/pii-vault.js";
import type { DebugTrace } from "../types/debug-trace.js";
import {
  COMPLIANCE_NONE_MARKER,
  buildReceiptPayloads,
  sha256Canonical,
  signReceiptPayload,
  type ReceiptBuildContext,
} from "./receipt-builder.js";
import type { ReceiptStore } from "./receipt-store.js";
import type { ReceiptSigningKey } from "./signing-key.js";
import type { TransparencyLog } from "./transparency-log.js";

/** Services needed to attest one proxy call. Mirrors `DecisionReceiptDeps`. */
export interface ProxyEndpointReceiptDeps {
  receiptStore: ReceiptStore;
  signingKey: ReceiptSigningKey;
  logger: Logger;
  /** Current tool-authz policy hash (from the live ToolAuthzEngine). */
  getToolAuthzHash: () => string;
  /** Current compliance policy object; undefined when none is loaded. */
  getCompliancePolicy: () => unknown;
  /** RFC-6962 transparency log, when enabled. */
  transparencyLog?: TransparencyLog;
  /** PII vault for the tokenization proof of this execution, when enabled. */
  vault?: PiiVault;
}

/** What actually happened upstream, as the receipt should attest it. */
export interface ProxyEndpointReceiptInput {
  /** Which endpoint served the request; also the receipt's flow-less marker. */
  endpoint: ProxyEndpointKind;
  /** Execution id tying the receipt to the request. */
  executionId: string;
  /** Tenant (client id) scope, when the request was authenticated. */
  tenantId: string | null;
  /** Mapped provider instance name. */
  provider: string;
  /** Model the upstream was asked for. */
  model: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  /** Estimated cost in the configured currency, 0 when unpriced. */
  cost: number;
  startedAt: string;
  finishedAt: string;
  status: "completed" | "error";
  /**
   * Canonical, PII-free rendering of the upstream answer (content appears only
   * as digests). Hashed into `response_hash`, so the receipt binds the answer
   * without carrying it.
   */
  responseView?: string;
  /** Failure reason, recorded as the node error for an errored call. */
  errorMessage?: string;
}

/** Assemble the in-memory trace a proxy call is attested from. */
export function buildProxyEndpointTrace(
  input: ProxyEndpointReceiptInput,
): DebugTrace {
  const latencyMs = Math.max(
    0,
    Date.parse(input.finishedAt) - Date.parse(input.startedAt),
  );
  const status = input.status === "error" ? "error" : "completed";
  return {
    execution_id: input.executionId,
    // No flow backs a proxy call; the endpoint name is the closest analogue and
    // keeps the receipt attributable without inventing a flow id.
    flow_id: `proxy/${input.endpoint}`,
    flow_version: null,
    status,
    started_at: input.startedAt,
    finished_at: input.finishedAt,
    context: {},
    input_messages: [],
    nodes: [
      {
        node_id: "proxy",
        node_type: "llm",
        status,
        started_at: input.startedAt,
        finished_at: input.finishedAt,
        latency_ms: latencyMs,
        model: `${input.provider}/${input.model}`,
        input_tokens: input.usage.promptTokens,
        output_tokens: input.usage.completionTokens,
        cost: input.cost,
        tool_calls: [],
        ...(input.errorMessage !== undefined
          ? { error_message: input.errorMessage, error_type: "proxy_upstream" }
          : {}),
      },
    ],
    usage: {
      prompt_tokens: input.usage.promptTokens,
      completion_tokens: input.usage.completionTokens,
      total_tokens: input.usage.totalTokens,
    },
    errors:
      input.errorMessage === undefined
        ? []
        : [{ message: input.errorMessage, type: "proxy_upstream" }],
    ...(input.responseView !== undefined
      ? { final_response: input.responseView, final_node_id: "proxy" }
      : {}),
  };
}

/**
 * Build, sign and store the receipt for one proxy call. Returns the receipt id,
 * or `undefined` when issuance failed (already logged) — a missing receipt must
 * never change the HTTP answer the client gets.
 */
export async function issueProxyEndpointReceipt(
  deps: ProxyEndpointReceiptDeps,
  input: ProxyEndpointReceiptInput,
): Promise<string | undefined> {
  const { receiptStore, signingKey, logger } = deps;
  try {
    const trace = buildProxyEndpointTrace(input);
    const compliancePolicy = deps.getCompliancePolicy();
    const buildCtx: ReceiptBuildContext = {
      receiptId: randomUUID(),
      tenantId: input.tenantId,
      // There is no prompt template behind a proxy call, and the builder
      // documents a null hash rather than a fabricated digest.
      promptTemplateHash: null,
      toolAuthzHash: deps.getToolAuthzHash(),
      complianceHash:
        compliancePolicy === undefined
          ? COMPLIANCE_NONE_MARKER
          : sha256Canonical(compliancePolicy),
      piiSummary:
        deps.vault !== undefined
          ? deps.vault.getActionSummary(input.executionId)
          : undefined,
      approvals: [],
    };
    const payloads = buildReceiptPayloads(trace, buildCtx).map((payload) => ({
      ...payload,
      kind: "proxy_endpoint" as const,
    }));
    for (const payload of payloads) {
      const signed = await signReceiptPayload(
        payload,
        signingKey.privateKey,
        signingKey.kid,
      );
      receiptStore.put(signed);
      if (deps.transparencyLog !== undefined) {
        try {
          await deps.transparencyLog.append(payload.receipt_id, signed.coseBytes);
        } catch (err) {
          logger.warn("proxy receipt transparency-log append failed", {
            executionId: input.executionId,
            receiptId: payload.receipt_id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    return payloads[0]?.receipt_id;
  } catch (err) {
    logger.warn("proxy endpoint receipt issuance failed", {
      executionId: input.executionId,
      endpoint: input.endpoint,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
