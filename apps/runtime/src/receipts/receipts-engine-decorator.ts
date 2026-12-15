// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Decision_Receipt engine decorator (Req 15.1, 15.2, 15.6).
 *
 * Wraps the RAW graph engine (below the PII vault in the decorator stack) so
 * that after every execution — success or failure — the sealed Debug_Trace is
 * turned into signed Decision_Receipts: one `chat_completion` receipt plus one
 * `tool_call` receipt per tool call. Because this decorator sits INSIDE
 * `withPiiVault`, the trace it reads still carries vault placeholders rather
 * than raw PII, and the vault's per-execution action summary (types + counts,
 * no values) is still readable for the PII proof.
 *
 * Receipt issuance is best-effort by design: a receipt failure (missing
 * trace, signing error) logs a warning and never breaks the user's request.
 * The receipts themselves are fail-loud at startup instead — a malformed
 * `RECEIPT_SIGNING_KEY` prevents boot (see `signing-key.ts`).
 */

import { randomUUID } from "node:crypto";

import type {
  GraphEngineService,
  CompiledAgentGraph,
} from "../graph/graph-engine/state.js";
import type { RequestContext } from "../types/monitoring.js";
import type {
  ChatMessage,
  ChatCompletionChunk,
  TokenUsage,
} from "../types/openai.js";
import type { MonitoringServiceInterface } from "../monitoring/monitoring-service.js";
import type { FlowGuardrailOverride } from "../graph/flow-guardrail-resolver.js";
import type { FlowDefinition } from "../types/flow.js";
import type { DebugTraceStore } from "../monitoring/debug-trace-store.js";
import type { PiiVault } from "../graph/pii-vault.js";
import type { ApprovalRegistry } from "../graph/approval-gate.js";
import type { Logger } from "../observability/logger.js";

import {
  buildReceiptPayloads,
  signReceiptPayload,
  sha256Canonical,
  COMPLIANCE_NONE_MARKER,
  type ReceiptBuildContext,
} from "./receipt-builder.js";
import {
  commitReceiptPayload,
  newReceiptSalt,
  type ReceiptSaltStore,
} from "./commitments.js";
import type { ReceiptStore } from "./receipt-store.js";
import type { ReceiptSigningKey } from "./signing-key.js";
import type { DebugTrace } from "../types/debug-trace.js";
import type { DecisionReceiptKind } from "./types.js";
import type { TransparencyLog } from "./transparency-log.js";

/** Collaborators the decorator consults per execution (all hot-reload safe). */
export interface DecisionReceiptDeps {
  /** Sealed traces are read from here after the inner execution finishes. */
  debugTraceStore: DebugTraceStore;
  /** Where signed receipts are published for routes / header lookup. */
  receiptStore: ReceiptStore;
  /** Ed25519 signing key (parsed at startup). */
  signingKey: ReceiptSigningKey;
  logger: Logger;
  /** Current tool-authz policy hash (from the live ToolAuthzEngine). */
  getToolAuthzHash: () => string;
  /** Current compliance policy object; undefined when none is loaded. */
  getCompliancePolicy: () => unknown;
  /** Resolve the flow definition for the prompt-template hash; undefined when unknown. */
  getFlowDefinition: (flowId: string) => FlowDefinition | undefined;
  /**
   * Content digest of the flow AI-BOM in force for a flow (ADR-0069 D6),
   * bound into the receipt as `aibom_digest`. Optional: absent or undefined
   * → receipts keep their pre-AI-BOM bytes. Best-effort — the implementation
   * swallows its own errors rather than failing receipt issuance.
   */
  getAibomDigest?: (flowId: string) => string | undefined;
  /** PII vault for the per-execution tokenization proof, when enabled. */
  vault?: PiiVault;
  /** Approval registry for the approval chain, when enabled. */
  approvalGate?: ApprovalRegistry;
  /**
   * RFC-6962 transparency log (Req 15.3): every signed receipt is appended
   * so inclusion proofs become possible. Optional — without it the receipts
   * are still signed and stored, just not anchored in a Merkle tree.
   */
  transparencyLog?: TransparencyLog;
  /** Holds the salts that make the receipts checkable, until erasure. */
  saltStore?: ReceiptSaltStore;
}

async function resolvedApprovalsFor(
  gate: ApprovalRegistry | undefined,
  executionId: string,
) {
  if (gate === undefined) return [];
  try {
    const resolved = await gate.listResolved();
    return resolved.filter((a) => a.executionId === executionId);
  } catch {
    return [];
  }
}

/**
 * Build, sign and store the receipts for one finished execution. Never
 * throws — every failure degrades to a warning so receipt issuance cannot
 * take down the chat path.
 */
async function issueReceipts(
  engineFlowId: string,
  ctx: RequestContext,
  deps: DecisionReceiptDeps,
): Promise<void> {
  let trace: DebugTrace | undefined;
  try {
    trace = deps.debugTraceStore.getTrace(ctx.executionId);
  } catch (err) {
    deps.logger.warn("decision receipt issuance failed", {
      executionId: ctx.executionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  if (trace === undefined) {
    deps.logger.warn("decision receipt skipped: no debug trace for execution", {
      executionId: ctx.executionId,
    });
    return;
  }
  await issueTraceReceipts(trace, engineFlowId, ctx, deps);
}

/**
 * The receipts of one finished trace. `kind` renames the parent receipt for a
 * trace that is not a chat completion. Never throws.
 */
export async function issueTraceReceipts(
  trace: DebugTrace,
  engineFlowId: string,
  ctx: RequestContext,
  deps: Omit<DecisionReceiptDeps, "debugTraceStore">,
  kind?: DecisionReceiptKind,
): Promise<void> {
  const { receiptStore, signingKey, logger } = deps;
  try {
    const flowDefinition = deps.getFlowDefinition(trace.flow_id ?? engineFlowId);
    const compliancePolicy = deps.getCompliancePolicy();
    // AI-BOM binding (ADR-0069 D6): a failing computation must never cost the
    // execution its receipts — degrade to no binding with a warning.
    let aibomDigest: string | undefined;
    if (deps.getAibomDigest !== undefined) {
      try {
        aibomDigest = deps.getAibomDigest(trace.flow_id ?? engineFlowId);
      } catch (err) {
        logger.warn("AI-BOM digest for receipt binding failed", {
          executionId: ctx.executionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const buildCtx: ReceiptBuildContext = {
      // The chat route pre-generates the parent receipt id so the
      // `X-ATF-Receipt` header can be sent before the run finishes (Req 15.4);
      // fall back to a fresh UUID for engines called without that plumbing.
      receiptId: ctx.decisionReceiptId ?? randomUUID(),
      tenantId: ctx.clientId ?? null,
      promptTemplateHash:
        flowDefinition === undefined
          ? null
          : sha256Canonical(flowDefinition),
      toolAuthzHash: deps.getToolAuthzHash(),
      complianceHash:
        compliancePolicy === undefined
          ? COMPLIANCE_NONE_MARKER
          : sha256Canonical(compliancePolicy),
      piiSummary:
        deps.vault !== undefined
          ? deps.vault.getActionSummary(ctx.executionId)
          : undefined,
      approvals: await resolvedApprovalsFor(deps.approvalGate, ctx.executionId),
      // Inherited by the tool-call children via the context spread in
      // buildReceiptPayloads.
      ...(aibomDigest !== undefined ? { aibomDigest } : {}),
    };
    const salt = newReceiptSalt();
    const committed = buildReceiptPayloads(trace, buildCtx).map((p, i) =>
      commitReceiptPayload(i === 0 && kind !== undefined ? { ...p, kind } : p, salt),
    );
    const payloads = committed.map((c) => c.payload);
    const research = Object.fromEntries(
      trace.nodes.flatMap((n) =>
        n.research?.documents === undefined ? [] : [[n.node_id, n.research.documents]],
      ),
    );
    await deps.saltStore
      ?.put({
        executionId: trace.execution_id,
        tenantId: ctx.clientId ?? null,
        subjects: [
          ...new Set(
            [
              ctx.userId,
              ctx.userEmail,
              ctx.userName,
              ...buildCtx.approvals.map((a) => a.by),
            ].filter((s): s is string => s !== undefined && s !== ""),
          ),
        ],
        disclosure: {
          salt,
          names: Object.assign({}, ...committed.map((c) => c.names)),
          ...(Object.keys(research).length > 0 ? { research } : {}),
        },
      })
      .catch((err: unknown) => {
        // The receipts are still valid; nobody can check their hashes.
        logger.warn("decision receipt salt not stored", {
          executionId: ctx.executionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    for (const payload of payloads) {
      const signed = await signReceiptPayload(
        payload,
        signingKey.privateKey,
        signingKey.kid,
      );
      receiptStore.put(signed);
      // Append-only transparency log: a failing append must not lose the
      // receipt (it stays in receiptStore) — degrade to a warning, matching
      // the best-effort issuance contract of this decorator.
      if (deps.transparencyLog !== undefined) {
        try {
          await deps.transparencyLog.append(
            payload.receipt_id,
            signed.coseBytes,
          );
        } catch (err) {
          logger.warn("decision receipt transparency-log append failed", {
            executionId: ctx.executionId,
            receiptId: payload.receipt_id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    logger.debug("decision receipts issued", {
      executionId: ctx.executionId,
      count: payloads.length,
      receiptId: payloads[0]?.receipt_id,
    });
  } catch (err) {
    logger.warn("decision receipt issuance failed", {
      executionId: ctx.executionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Wrap `engine` so every {@link GraphEngineService.executeFlow} produces
 * signed Decision_Receipts after the run finishes. All other methods delegate
 * unchanged (mirroring the `withPiiVault` decorator shape).
 */
export function withDecisionReceipts(
  engine: GraphEngineService,
  deps: DecisionReceiptDeps,
): GraphEngineService {
  return {
    buildGraph(
      flow: FlowDefinition,
      knownToolIds?: Set<string>,
    ): CompiledAgentGraph {
      return engine.buildGraph(flow, knownToolIds);
    },

    async executeFlow(
      flowId: string,
      messages: ChatMessage[],
      ctx: RequestContext,
      onChunk: (chunk: ChatCompletionChunk) => Promise<void>,
      onDone: (usage: TokenUsage) => Promise<void>,
      monitoring?: MonitoringServiceInterface,
      guardrailOverride?: FlowGuardrailOverride,
      onFinalResponse?: (response: string) => void | Promise<void>,
    ): Promise<void> {
      try {
        await engine.executeFlow(
          flowId,
          messages,
          ctx,
          onChunk,
          onDone,
          monitoring,
          guardrailOverride,
          onFinalResponse,
        );
      } finally {
        // The engine seals the trace (finishTrace) before both the success
        // return and the error throw, so the trace is complete here either
        // way. Issuance itself never throws.
        await issueReceipts(flowId, ctx, deps);
      }
    },

    invalidateCache(flowId: string): void {
      engine.invalidateCache(flowId);
    },

    hasCapacity(): boolean {
      return engine.hasCapacity();
    },

    getQueueState() {
      return engine.getQueueState();
    },

    ...(engine.setDebugStore !== undefined
      ? { setDebugStore: engine.setDebugStore.bind(engine) }
      : {}),
    ...(engine.setToolAuthzEngine !== undefined
      ? { setToolAuthzEngine: engine.setToolAuthzEngine.bind(engine) }
      : {}),
    ...(engine.setCompliancePolicy !== undefined
      ? { setCompliancePolicy: engine.setCompliancePolicy.bind(engine) }
      : {}),
  };
}
