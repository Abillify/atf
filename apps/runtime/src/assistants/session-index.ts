// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Optional Vectorsearch projection for assistant session events and snapshots.
 * The database/session store remains authoritative; this adapter never offers a
 * local-search fallback. Failed indexing is reported to its caller but does not
 * invalidate a committed assistant turn.
 */
import crypto from "node:crypto";
import type { McpWrapperService } from "../mcp/mcp-wrapper.js";
import type { AgentExecutionContext } from "../types/monitoring.js";
import type { AssistantScope } from "./types.js";
import {
  getTransactionOrchestrator,
  type TransactionInvocation,
} from "../transaction/orchestrator.js";
import { shouldIssueTransaction } from "../transaction/capabilities.js";

export interface AssistantSessionIndex {
  ingestEvent(input: {
    scope: AssistantScope;
    conversationId: string;
    documentId: string;
    content: string;
    kind: "event" | "snapshot";
    sequence: number;
    token: string;
  }): Promise<void>;
  search(input: {
    scope: AssistantScope;
    query: string;
    conversationId?: string;
    limit?: number;
    token: string;
  }): Promise<unknown>;
}

/**
 * Ledger evidence for one projection dispatch. Both the projection payload and
 * the peer's result content are assistant session text; recording them in the
 * invocation ledger would copy user content outside the session store, so only
 * the outcome is kept.
 */
function projectionEvidence(projected: boolean): { projected: boolean } {
  return { projected };
}

/**
 * Default Vectorsearch collection for assistant session projections.
 *
 * Underscore, not hyphen: Vectorsearch collection names must match
 * `^[a-zA-Z][a-zA-Z0-9_]*$` (`apps/search/src/collection-ddl.ts`) because each
 * collection becomes a `vc_<name>` table. A hyphenated name is rejected with
 * `INVALID_COLLECTION_NAME`, so every projection through the default would fail
 * before reaching storage. `assistant_sessions` is also the name already in use
 * by existing deployments (`vc_assistant_sessions`).
 */
const DEFAULT_SESSION_COLLECTION = "assistant_sessions";

/** Uses the configured MCP wrapper, preserving Vectorsearch ACL and hybrid retrieval. */
export class McpAssistantSessionIndex implements AssistantSessionIndex {
  constructor(
    private readonly mcp: McpWrapperService,
    private readonly serverName = "vectorsearch",
    private readonly collection = DEFAULT_SESSION_COLLECTION,
  ) {}

  async ingestEvent(input: Parameters<AssistantSessionIndex["ingestEvent"]>[0]): Promise<void> {
    // The transaction budget is keyed by execution id and its usage is never
    // released, so each dispatch needs its own id: a reused one accumulates usage
    // across documents until minting fails permanently.
    const dispatchId = crypto.randomUUID();
    const context = this.context(
      input.scope,
      input.token,
      `session-index:${input.documentId}:${dispatchId}`,
    );
    const metadata = {
      tenant_id: input.scope.tenantId,
      user_id: input.scope.userId,
      assistant_id: input.scope.assistantId,
      conversation_id: input.conversationId,
      sequence: input.sequence,
      kind: input.kind,
    };
    const args = {
      collection: this.collection,
      reference: input.documentId,
      requesting_user: input.scope.userId,
      content: input.content,
      metadata,
    };
    // The invocation ledger enforces at-most-once per id; the projection is
    // replayed (event then snapshot) for the same document, so the id must be
    // unique per dispatch. Vectorsearch upserts on `reference`, keeping the
    // projection itself idempotent without a shared ledger claim.
    const invocationId = `assistant-session:${input.documentId}:${dispatchId}`;
    const transactionInvocation = await this.beginTransaction(context, "ingest", invocationId, args);
    let result: Awaited<ReturnType<McpWrapperService["callTool"]>>;
    try {
      result = await this.mcp.callTool(this.serverName, "ingest", args, context, {
        invocationId,
        ...(transactionInvocation?.transaction !== undefined
          ? { transaction: transactionInvocation.transaction }
          : {}),
      });
    } catch (error) {
      await transactionInvocation?.complete("failed", error);
      throw error;
    }
    await transactionInvocation?.complete(
      result.isError === true ? "failed" : "committed",
      projectionEvidence(result.isError !== true),
    );
    if (result.isError === true) throw new Error("Vectorsearch session ingest failed.");
  }

  async search(input: Parameters<AssistantSessionIndex["search"]>[0]): Promise<unknown> {
    // Shared by every caller, so a fixed execution id would exhaust the
    // transaction budget for all sessions at once. See `ingestEvent`.
    const dispatchId = crypto.randomUUID();
    const context = this.context(input.scope, input.token, `session-search:${dispatchId}`);
    const args = {
      collection: this.collection,
      query: input.query,
      requesting_user: input.scope.userId,
      hybrid: true,
      limit: Math.min(Math.max(input.limit ?? 20, 1), 100),
      filter: {
        tenant_id: input.scope.tenantId,
        user_id: input.scope.userId,
        assistant_id: input.scope.assistantId,
        ...(input.conversationId !== undefined ? { conversation_id: input.conversationId } : {}),
      },
    };
    const invocationId = `assistant-session-search:${dispatchId}`;
    const transactionInvocation = await this.beginTransaction(context, "search", invocationId, args);
    let result: Awaited<ReturnType<McpWrapperService["callTool"]>>;
    try {
      result = await this.mcp.callTool(this.serverName, "search", args, context, {
        invocationId,
        ...(transactionInvocation?.transaction !== undefined
          ? { transaction: transactionInvocation.transaction }
          : {}),
      });
    } catch (error) {
      await transactionInvocation?.complete("failed", error);
      throw error;
    }
    await transactionInvocation?.complete(
      result.isError === true ? "failed" : "committed",
      projectionEvidence(result.isError !== true),
    );
    if (result.isError === true) throw new Error("Vectorsearch session search failed.");
    return result.content;
  }

  /**
   * Mints a v1 transaction envelope for the Vectorsearch projection under the
   * same rules as flow tool dispatch. Negotiation errors deliberately propagate:
   * swallowing them would silently downgrade the call to an unauthenticated one
   * and defeat `AGENT_TRANSACTION_ENFORCEMENT=required`. Callers already treat a
   * failed projection as a warning, so failing closed costs the projection and
   * never the assistant turn.
   */
  private async beginTransaction(
    context: AgentExecutionContext,
    toolName: string,
    invocationId: string,
    payload: unknown,
  ): Promise<TransactionInvocation | undefined> {
    const orchestrator = getTransactionOrchestrator();
    if (orchestrator === undefined) return undefined;
    const enabled = await shouldIssueTransaction(this.mcp, this.serverName, process.env, {
      authToken: context.ssoToken,
      ...(context.requestParams !== undefined ? { requestParams: context.requestParams } : {}),
    });
    if (!enabled) return undefined;
    // A tokenExchange peer authenticates the EXCHANGED subject, not the caller's
    // login `sub`, and its session differs too. Binding the wrong identity makes
    // the peer reject every call with TRANSACTION_IDENTITY_MISMATCH, so the
    // envelope has to carry exactly what the peer will verify.
    const targetUserId = await this.mcp.targetSubject?.(
      this.serverName,
      context.ssoToken,
      context.requestParams,
    );
    return await orchestrator.begin(context, this.serverName, `${this.serverName}/${toolName}`, invocationId, {
      payload: { action: payload },
      // Defensive: `context()` carries no authenticated session id today, so this
      // only matters if that ever changes. A tokenExchange peer would reject a
      // session it cannot resolve, mirroring the flow tool dispatch rule.
      bindSession: this.mcp.forwardsCallerSession?.(this.serverName) ?? true,
      ...(targetUserId !== undefined ? { userId: targetUserId } : {}),
    });
  }

  private context(scope: AssistantScope, token: string, executionId: string): AgentExecutionContext {
    return { ssoToken: token, executionId, clientId: scope.tenantId, userId: scope.userId };
  }
}
