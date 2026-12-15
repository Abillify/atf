// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { createHash, randomUUID } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import {
  deadlineSignal,
  DEFAULT_PAGE_SIZE,
  jsonRpcErrorBody,
  MCP_2026_PROTOCOL_VERSION,
  MAX_PAGE_SIZE,
  paginate,
  requestMetadata,
  statelessEnvelope,
  validateStatelessRequest,
} from "@atf/mcp-2026";
import { AuthError, type Authenticator, extractBearer } from "../auth/authenticator.ts";
import type { AuthContext } from "../auth/context.ts";
import { bearerChallenge } from "../auth/well-known.ts";
import type { GovernanceConfig, ServerConfig } from "../config/schema.ts";
import type { MonitorBus } from "../monitor/events.ts";
import type { IdentityRateLimiter } from "../server/identity-rate-limit.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import { validateArgs } from "../tools/validate.ts";
import type { TransactionFabric } from "../transaction/fabric.ts";
import { McpToolDispatcher, protocolToolResult } from "./server.ts";
import type { ApprovalConsumptionStore } from "./approval-store.ts";
import {
  APPROVAL_TOKEN_META_KEY,
  GovernancePolicy,
  approvalOwner,
  mintApprovalToken,
  type GovernancePolicyRef,
} from "./governance.ts";
import { evidenceActionContractHash } from "./evidence-contract.ts";
import {
  REQUIRED_APPROVER_RULE_META_KEY,
  admitGateVote,
  combineGateApproverRules,
  gateQuorumNeeded,
  parseTransmittedApproverRule,
  type GateApprovalVote,
  type GateEffectiveRule,
} from "./approver-rule.ts";
import {
  MemoryPendingApprovalStore,
  type PendingApproval,
  type PendingApprovalStoreLike,
} from "./pending-approval-store.ts";
import { MemoryTaskStore, TaskCapacityError } from "./tasks.ts";

export { MCP_2026_PROTOCOL_VERSION };

/**
 * Keyed methods of the Gate catalog: the `Mcp-Name` header must echo
 * `params.name` (or `params.uri` for `resources/read`), and
 * `approvals/resolve` must echo `params.requestState` in
 * `Mcp-Request-State`.
 */
const GATE_VALIDATION = {
  namedMethods: [
    "tools/call",
    "prompts/get",
    "io.modelcontextprotocol/skills/get",
    "io.modelcontextprotocol/apps/get",
  ],
  resourcesReadKeyed: true,
  approvalsResolveKeyed: true,
} as const;

type Scoped = { requiredScopes: string[] };
type Primitive = Record<string, unknown> & Scoped;
interface StatelessDeps {
  serverConfig: ServerConfig;
  authenticator: Authenticator;
  registry: ToolRegistry;
  bus: MonitorBus;
  identityRateLimiter?: IdentityRateLimiter;
  transactionFabric?: TransactionFabric;
  authorizationEnabled?: boolean;
  policies?: GovernanceConfig;
  /** Shared compiled policy holder, hot-reloaded by `buildApp` (Req 6.3). */
  policyRef?: GovernancePolicyRef;
  /** Shared redeemed-JTI store for approval tokens (Req 6.1). */
  approvalStore?: ApprovalConsumptionStore;
  /**
   * Shared pending-approval store of the 2026 endpoint. Redis-backed when a
   * Redis URL is configured so `approvals/resolve` may hit any replica; the
   * process-local memory store is the fallback for single-replica setups.
   */
  pendingApprovalStore?: PendingApprovalStoreLike;
  resources: Array<Primitive & { uri: string; name: string; text: string }>;
  prompts: Array<Primitive & { name: string; message: string }>;
  skills: Array<Primitive & { name: string }>;
  apps: Array<Primitive & { name: string; resourceUri: string }>;
  tasks: { asyncTools: string[]; ttlMs: number; maxEntries: number };
}
interface Body {
  jsonrpc?: string;
  id?: unknown;
  method?: unknown;
  params?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}
const tokenFingerprint = (token: string | undefined): string | undefined =>
  token ? createHash("sha256").update(token).digest("hex").slice(0, 16) : undefined;
const requestedTool = (body: Body): string | undefined => {
  const name = body.method === "tools/call" ? body.params?.name : undefined;
  return typeof name === "string" && /^[\w.:-]{1,128}$/.test(name) ? name : undefined;
};
const header = (req: Request, name: string) => req.get(name)?.trim() || undefined;
const error = (
  res: Response,
  status: number,
  id: unknown,
  code: number,
  message: string,
) => res.status(status).json(jsonRpcErrorBody(id, code, message));
const visible = <T extends Scoped>(items: T[], scopes: string[], authorizationEnabled = true) =>
  authorizationEnabled
    ? items.filter((item) => item.requiredScopes.every((scope) => scopes.includes(scope)))
    : items;
const publicItem = (item: Record<string, unknown>) => {
  const { requiredScopes: _, text: __, message: ___, ...rest } = item;
  return rest;
};
const envelope = statelessEnvelope;
const valueAt = (values: Record<string, unknown>, path: string): unknown => {
  let current: unknown = values;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
};
function render(template: string, values: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key: string) => {
    const current = valueAt(values, key);
    return current === undefined || current === null ? "" : String(current);
  });
}
const renderValue = (value: unknown, values: Record<string, unknown>): unknown => {
  if (typeof value === "string") {
    const whole = value.match(/^\{\{\s*([\w.-]+)\s*\}\}$/);
    return whole ? valueAt(values, whole[1]!) : render(value, values);
  }
  if (Array.isArray(value)) return value.map((item) => renderValue(item, values));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, renderValue(v, values)]));
  return value;
};

function taskOwner(ctx: {
  method: string;
  subject: string;
  claims: Record<string, unknown>;
  tenantId: string;
  headers: Record<string, string>;
}): string {
  const identity = {
    method: ctx.method,
    issuer: ctx.claims.iss,
    subject: ctx.subject,
    tenant: ctx.tenantId,
  };
  return createHash("sha256").update(JSON.stringify(identity)).digest("base64url");
}

export function createStateless2026Router(deps: StatelessDeps): Router {
  const { serverConfig, authenticator, bus } = deps;
  const store = new MemoryTaskStore(deps.tasks.ttlMs, deps.tasks.maxEntries);
  const pendingStore: PendingApprovalStoreLike =
    deps.pendingApprovalStore ??
    new MemoryPendingApprovalStore(
      deps.policies?.approval.ttlMs ?? 300_000,
      deps.policies?.approval.maxPending ?? 1000,
    );
  const prepareApproval = async (
    dispatcher: McpToolDispatcher,
    ctx: AuthContext,
    tool: string,
    args: Record<string, unknown>,
    evidenceContractHash?: string,
    metadata: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> => {
    const policy = deps.policyRef
      ? deps.policyRef.current
      : deps.policies
        ? new GovernancePolicy(deps.policies, deps.approvalStore)
        : undefined;
    if (!policy) throw new Error("Approval policy is not configured");
    const rule = policy.matchingRule(ctx, tool, deps.registry.accessOf(tool) ?? "read", args);
    const presentation = rule?.approval;
    let lookup: Record<string, unknown> = {};
    if (presentation?.lookup) {
      const executor = deps.registry.getReal(presentation.lookup.tool);
      if (!executor) throw new Error(`Approval lookup tool '${presentation.lookup.tool}' not found`);
      const missing = deps.registry.requiredScopesOf(presentation.lookup.tool).filter((scope) => !ctx.scopes.includes(scope));
      if (missing.length) throw new Error("Approval lookup is not authorized");
      const lookupArgs = renderValue(presentation.lookup.arguments, { args }) as Record<string, unknown>;
      const validation = validateArgs(executor.definition.inputSchema, lookupArgs);
      if (!validation.ok) throw new Error("Approval lookup arguments are invalid");
      // Through the dispatcher so the lookup is subject to policy, rate limit and audit.
      // The caller's transaction token belongs to the gated action (and must stay
      // unconsumed for its later execution), so the lookup runs as read-only
      // approval enrichment outside the TransactionFabric.
      const lookupResult = await dispatcher.callTool(
        { name: presentation.lookup.tool, arguments: lookupArgs },
        undefined,
        false,
        true,
        undefined,
        true,
      );
      if (lookupResult.isError) throw new Error("Approval lookup failed");
      const rows = (lookupResult.structuredContent as { rows?: unknown[] } | undefined)?.rows;
      if (rows && rows.length === 0)
        throw new Error("Approval lookup returned no matching result");
      lookup = (rows?.[0] as Record<string, unknown> | undefined) ?? lookupResult.structuredContent ?? {};
    }
    // ADR 0060 (WS05-T20/T21): the effective approver rule is the strictest
    // of the matched policy rule's declaration, the rule the caller
    // transmitted in request metadata, and the service default (the
    // `requireDifferentApprover` switch). The rule is stored on the pending
    // entry ONLY when a declaration exists — without one the resolver keeps
    // the exact pre-ADR-0060 single-resolver flow.
    const own =
      rule?.approval?.approvers !== undefined
        ? {
            approvers: rule.approval.approvers,
            ...(rule.approval.scope !== undefined ? { scope: rule.approval.scope } : {}),
          }
        : undefined;
    const transmitted = parseTransmittedApproverRule(metadata[REQUIRED_APPROVER_RULE_META_KEY]);
    let effectiveRule: GateEffectiveRule | undefined;
    if (own !== undefined || transmitted !== undefined) {
      effectiveRule = combineGateApproverRules({
        own,
        ...(transmitted !== undefined ? { transmitted } : {}),
        requireDifferentApprover: deps.policies?.approval.requireDifferentApprover === true,
        approverScope: deps.policies?.approval.approverScope ?? "approvals:resolve",
      });
    }
    const pending = await pendingStore.create(
      approvalOwner(ctx),
      ctx.tenantId,
      tool,
      args,
      evidenceContractHash,
      effectiveRule,
    );
    bus.publish({
      tenantId: ctx.tenantId,
      type: "approval_requested",
      username: ctx.username,
      subject: ctx.subject,
      authMethod: ctx.method,
      tool,
      status: "pending",
      meta: { requestState: pending.requestState, expiresAt: new Date(pending.expiresAt).toISOString() },
    });
    const values = {
      args,
      lookup,
      auth: { subject: ctx.subject, username: ctx.username, scopes: ctx.scopes, claims: ctx.claims },
    };
    return {
      type: "approval",
      requestState: pending.requestState,
      title: render(presentation?.title ?? `Approve ${tool}`, values),
      message: render(presentation?.message ?? `Approve execution of '${tool}'?`, values),
      ...(presentation?.fields ? { fields: renderValue(presentation.fields, values) } : {}),
      expiresAt: new Date(pending.expiresAt).toISOString(),
    };
  };
  const router = Router();
  const path = serverConfig.mcp2026.path;
  router.use(path, express.json({ limit: "4mb" }));
  router.post(path, async (req, res) => {
    const body = (req.body ?? {}) as Body;
    const token = extractBearer(req.headers.authorization);
    try {
      const ctx = await authenticator.authenticate(token, req.headers as Record<string, unknown>);
      bus.publish({
        tenantId: ctx.tenantId,
        type: "auth",
        username: ctx.username,
        subject: ctx.subject,
        authMethod: ctx.method,
        status: "ok",
        meta: { scopes: ctx.scopes, claims: ctx.claims, transport: "stateless-http" },
      });
      const validation = validateStatelessRequest(
        (name) => header(req, name),
        body,
        GATE_VALIDATION,
      );
      if (!validation.ok)
        return error(res, 400, body.id, validation.code, validation.message);
      const { method } = validation;
      const params = validation.params;
      const serverInfo = { name: serverConfig.name, version: serverConfig.version };
      const metadata = requestMetadata(
        (name) => header(req, name),
        body,
        params,
      );
      const responseMeta = {
        serverInfo,
        ...(metadata.traceparent !== undefined ? { traceparent: metadata.traceparent } : {}),
        ...(metadata["transaction/id"] !== undefined
          ? { "transaction/id": metadata["transaction/id"] }
          : {}),
      };
      const dispatcher = new McpToolDispatcher(ctx, randomUUID(), deps);
      let result: Record<string, unknown>;
      if (method === "server/discover") {
        const capabilities: Record<string, unknown> = { tools: { list: true, call: true } };
        if (deps.resources.length) capabilities.resources = { list: true, read: true };
        if (deps.prompts.length) capabilities.prompts = { list: true, get: true };
        const extensions: Record<string, unknown> = {};
        if (deps.skills.length)
          extensions["io.modelcontextprotocol/skills"] = { list: true, get: true };
        if (deps.apps.length)
          extensions["io.modelcontextprotocol/apps"] = { list: true, get: true, rendering: false };
        if (deps.tasks.asyncTools.length)
          extensions["io.modelcontextprotocol/tasks"] = {
            get: true,
            cancel: true,
            durable: false,
            states: ["working", "completed", "failed", "cancelled"],
          };
        if (deps.authorizationEnabled !== false && deps.policies)
          extensions["io.modelcontextprotocol/approvals"] = {
            resolve: true,
            list: true,
            get: true,
            resultType: "input_required",
            decisions: ["approved", "denied"],
          };
        result = {
          resultType: "complete",
          protocolVersion: MCP_2026_PROTOCOL_VERSION,
          serverInfo,
          service: {
            name: serverConfig.name,
            version: serverConfig.version,
            endpoint: path,
            transport: "stateless-http",
          },
          features: {
            pagination: {
              cursor: true,
              defaultPageSize: DEFAULT_PAGE_SIZE,
              maxPageSize: MAX_PAGE_SIZE,
            },
            structuredResults: true,
            inputRequired: true,
            requestMetadata: ["transaction", "trace", "deadline"],
          },
          capabilities,
          ...(Object.keys(extensions).length ? { extensions } : {}),
          _meta: responseMeta,
        };
      } else if (method === "tools/list") {
        const page = paginate(
          dispatcher.listTools().sort((a, b) => a.name.localeCompare(b.name)),
          params,
        );
        result = envelope(serverInfo, {
          tools: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        });
      } else if (method === "resources/list" && deps.resources.length) {
        const page = paginate(
          visible(deps.resources, ctx.scopes, deps.authorizationEnabled)
            .map(publicItem)
            .sort((a, b) => String(a.uri).localeCompare(String(b.uri))),
          params,
        );
        result = envelope(serverInfo, {
          resources: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        });
      } else if (method === "resources/read" && deps.resources.length) {
        const item = visible(deps.resources, ctx.scopes, deps.authorizationEnabled).find((x) => x.uri === params.uri);
        if (!item) return error(res, 404, body.id, -32004, "Resource not found");
        result = envelope(serverInfo, {
          contents: [{ uri: item.uri, mimeType: item.mimeType, text: item.text }],
        });
      } else if (method === "prompts/list") {
        const page = paginate(
          visible(deps.prompts, ctx.scopes, deps.authorizationEnabled)
            .map(publicItem)
            .sort((a, b) => String(a.name).localeCompare(String(b.name))),
          params,
        );
        result = envelope(serverInfo, {
          prompts: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        });
      } else if (method === "prompts/get") {
        const item = visible(deps.prompts, ctx.scopes, deps.authorizationEnabled).find((x) => x.name === params.name);
        if (!item) return error(res, 404, body.id, -32004, "Prompt not found");
        result = envelope(serverInfo, {
          description: item.description,
          messages: [
            {
              role: "user",
              content: {
                type: "text",
                text: render(item.message, (params.arguments ?? {}) as Record<string, unknown>),
              },
            },
          ],
        });
      } else if (method === "io.modelcontextprotocol/skills/list") {
        const page = paginate(
          visible(deps.skills, ctx.scopes, deps.authorizationEnabled)
            .map(publicItem)
            .sort((a, b) => String(a.name).localeCompare(String(b.name))),
          params,
        );
        result = envelope(serverInfo, {
          skills: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        });
      } else if (method === "io.modelcontextprotocol/skills/get") {
        const item = visible(deps.skills, ctx.scopes, deps.authorizationEnabled).find((x) => x.name === params.name);
        if (!item) return error(res, 404, body.id, -32004, "Skill not found");
        result = envelope(serverInfo, { skill: publicItem(item) });
      } else if (method === "io.modelcontextprotocol/apps/list") {
        const page = paginate(
          visible(deps.apps, ctx.scopes, deps.authorizationEnabled)
            .map(publicItem)
            .sort((a, b) => String(a.name).localeCompare(String(b.name))),
          params,
        );
        result = envelope(serverInfo, {
          apps: page.items,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        });
      } else if (method === "io.modelcontextprotocol/apps/get") {
        const item = visible(deps.apps, ctx.scopes, deps.authorizationEnabled).find((x) => x.name === params.name);
        if (!item) return error(res, 404, body.id, -32004, "App not found");
        result = envelope(serverInfo, { app: publicItem(item) });
      } else if (method === "io.modelcontextprotocol/tasks/get") {
        const task = store.get(String(params.taskId ?? ""), taskOwner(ctx));
        if (!task) return error(res, 404, body.id, -32004, "Task not found");
        result = envelope(serverInfo, {
          task: {
            taskId: task.id,
            state: task.state,
            createdAt: task.createdAt,
            expiresAt: task.expiresAt,
            ...(task.result ? { result: protocolToolResult(task.result) } : {}),
          },
        });
      } else if (method === "io.modelcontextprotocol/tasks/cancel") {
        const task = store.cancel(String(params.taskId ?? ""), taskOwner(ctx));
        if (!task) return error(res, 404, body.id, -32004, "Task not found");
        result = envelope(serverInfo, {
          task: {
            taskId: task.id,
            state: task.state,
            createdAt: task.createdAt,
            expiresAt: task.expiresAt,
            ...(task.result ? { result: protocolToolResult(task.result) } : {}),
          },
        });
      } else if (
        method === "io.modelcontextprotocol/approvals/resolve" &&
        deps.authorizationEnabled !== false
      ) {
        const decision = params.decision;
        if (decision !== "approved" && decision !== "denied")
          return error(res, 400, body.id, -32602, "decision must be approved or denied");
        if (params.approver !== undefined && (typeof params.approver !== "string" || !params.approver.trim()))
          return error(res, 400, body.id, -32602, "approver must be a non-empty string");
        const signingKey =
          decision === "approved"
            ? deps.policies?.approval.signingKey ||
              process.env.MCPGATE_APPROVAL_SIGNING_KEY ||
              undefined
            : undefined;
        const secret =
          decision === "approved"
            ? deps.policies?.approval.secret || process.env.MCPGATE_APPROVAL_SECRET
            : undefined;
        if (decision === "approved" && !secret && !signingKey)
          return error(res, 503, body.id, -32003, "Approval service is not configured");
        // WHO resolves is the verified identity, never a client-supplied string:
        // `params.approver` is kept only as a display label next to it.
        const resolver = ctx.subject;
        const resolverKey = approvalOwner(ctx);
        const declaredApprover = typeof params.approver === "string" ? params.approver.trim() : undefined;
        const requestState = String(params.requestState);
        const candidate = await pendingStore.peek(requestState);
        if (!candidate || candidate.tenantId !== ctx.tenantId)
          return error(res, 404, body.id, -32004, "Approval request not found or expired");
        if (candidate.rule !== undefined) {
          // ADR 0060 fold path (WS05-T20): the vote is admitted against the
          // effective rule, recorded atomically (one per principal), and the
          // entry settles on the first denial or the quorum of distinct
          // approvals. Only the settling vote mints the one-shot token.
          const rejection = admitGateVote(
            candidate.rule,
            { owner: candidate.owner },
            { key: resolverKey, scopes: ctx.scopes },
            decision,
          );
          if (rejection === "not_visible")
            return error(res, 404, body.id, -32004, "Approval request not found or expired");
          if (rejection === "self_not_allowed")
            return error(
              res,
              403,
              body.id,
              -32003,
              "This approval must be resolved by a different principal than the one that requested it",
            );
          if (rejection === "missing_scope") {
            const missingScope = candidate.rule.scopes.find((scope) => !ctx.scopes.includes(scope));
            return error(
              res,
              403,
              body.id,
              -32003,
              `Resolving approvals requires the scope ${missingScope}`,
            );
          }
          const vote: GateApprovalVote = {
            key: resolverKey,
            subject: resolver,
            tenant: ctx.tenantId,
            scopes: [...ctx.scopes],
            decision,
            at: new Date().toISOString(),
          };
          const recorded = await pendingStore.recordDecision(
            requestState,
            vote,
            gateQuorumNeeded(candidate.rule.approvers),
          );
          // not_found / settled / concurrent all read as "no longer
          // resolvable here" — the same answers the legacy take/claim gives.
          if (recorded.status !== "recorded")
            return error(res, 404, body.id, -32004, "Approval request not found or expired");
          const { outcome } = recorded;
          const auditMeta = {
            requestState,
            decision,
            approver: resolver,
            ...(declaredApprover !== undefined && declaredApprover !== resolver ? { declaredApprover } : {}),
            selfResolved: candidate.owner === resolverKey,
            quorum: { state: outcome.state, needed: outcome.needed, received: outcome.received },
          };
          if (outcome.state === "pending") {
            // Partial quorum: the vote is recorded, the request stays pending
            // for the remaining approvers. `approval_resolved` with status
            // `pending` is the audit record of one counted vote.
            bus.publish({
              tenantId: ctx.tenantId,
              type: "approval_resolved",
              username: ctx.username,
              subject: ctx.subject,
              authMethod: ctx.method,
              tool: candidate.tool,
              status: "pending",
              meta: auditMeta,
            });
            result = envelope(serverInfo, {
              requestState,
              decision,
              quorum: { state: "pending", needed: outcome.needed, received: outcome.received },
            });
          } else if (outcome.state === "denied") {
            bus.publish({
              tenantId: ctx.tenantId,
              type: "approval_resolved",
              username: ctx.username,
              subject: ctx.subject,
              authMethod: ctx.method,
              tool: candidate.tool,
              status: "denied",
              meta: auditMeta,
            });
            await pendingStore.markResolved(requestState, "denied");
            result = envelope(serverInfo, { requestState, decision: "denied" });
          } else {
            if (!secret && !signingKey) throw new Error("Approval service is not configured");
            const approvalToken = await mintApprovalToken({
              subject: candidate.owner,
              tool: candidate.tool,
              argsFingerprint: candidate.fingerprint,
              requestState,
              ...(candidate.evidenceContractHash !== undefined
                ? { evidenceContractHash: candidate.evidenceContractHash }
                : {}),
              approver: resolver,
              approverOwner: resolverKey,
              secret: secret ?? "",
              ...(signingKey !== undefined ? { signingKey } : {}),
              ttlMs: deps.policies?.approval.ttlMs ?? 300_000,
            });
            await pendingStore.markResolved(requestState, "approved", approvalToken);
            bus.publish({
              tenantId: ctx.tenantId,
              type: "approval_resolved",
              username: ctx.username,
              subject: ctx.subject,
              authMethod: ctx.method,
              tool: candidate.tool,
              status: "approved",
              meta: auditMeta,
            });
            result = envelope(serverInfo, {
              requestState,
              decision: "approved",
              approvalToken,
              tokenMetaKey: APPROVAL_TOKEN_META_KEY,
            });
          }
        } else {
          // Legacy single-resolver flow — the exact pre-ADR-0060 behaviour
          // for requests without an approver-rule declaration.
          let pending: PendingApproval | undefined;
          if (deps.policies?.approval.requireDifferentApprover === true) {
            if (candidate.owner === resolverKey)
              return error(
                res,
                403,
                body.id,
                -32003,
                "This approval must be resolved by a different principal than the one that requested it",
              );
            const approverScope = deps.policies.approval.approverScope;
            if (!ctx.scopes.includes(approverScope))
              return error(res, 403, body.id, -32003, `Resolving approvals requires the scope ${approverScope}`);
            pending = await pendingStore.takeForeign(requestState);
          } else {
            pending = await pendingStore.take(requestState, resolverKey);
          }
          if (!pending) return error(res, 404, body.id, -32004, "Approval request not found or expired");
          // Exactly one resolution per request, also across replicas: a second
          // concurrent resolve finds the request already claimed.
          if (!(await pendingStore.claim(pending.requestState, pending.expiresAt)))
            return error(res, 404, body.id, -32004, "Approval request not found or expired");
          bus.publish({
            tenantId: ctx.tenantId,
            type: "approval_resolved",
            username: ctx.username,
            subject: ctx.subject,
            authMethod: ctx.method,
            tool: pending.tool,
            status: decision,
            meta: {
              requestState: pending.requestState,
              decision,
              approver: resolver,
              ...(declaredApprover !== undefined && declaredApprover !== resolver ? { declaredApprover } : {}),
              selfResolved: pending.owner === resolverKey,
            },
          });
          if (decision === "denied") {
            await pendingStore.markResolved(pending.requestState, "denied");
            result = envelope(serverInfo, { requestState: pending.requestState, decision: "denied" });
          } else {
            if (!secret && !signingKey) throw new Error("Approval service is not configured");
            const approvalToken = await mintApprovalToken({
              subject: pending.owner,
              tool: pending.tool,
              argsFingerprint: pending.fingerprint,
              requestState: pending.requestState,
              ...(pending.evidenceContractHash !== undefined
                ? { evidenceContractHash: pending.evidenceContractHash }
                : {}),
              approver: resolver,
              approverOwner: resolverKey,
              secret: secret ?? "",
              ...(signingKey !== undefined ? { signingKey } : {}),
              ttlMs: deps.policies?.approval.ttlMs ?? 300_000,
            });
            // The requester can pick the one-shot token up via approvals/get;
            // the response to the approver stays as-is (backwards compatible).
            await pendingStore.markResolved(pending.requestState, "approved", approvalToken);
            result = envelope(serverInfo, {
              requestState: pending.requestState,
              decision: "approved",
              approvalToken,
              tokenMetaKey: APPROVAL_TOKEN_META_KEY,
            });
          }
        }
      } else if (
        method === "io.modelcontextprotocol/approvals/list" &&
        deps.authorizationEnabled !== false
      ) {
        const approverScope = deps.policies?.approval.approverScope;
        const serviceApprover = deps.policies?.approval.requireDifferentApprover === true
          && approverScope !== undefined
          && ctx.scopes.includes(approverScope);
        const caller = approvalOwner(ctx);
        // Rule-carrying requests (ADR 0060) are visible to every principal
        // that holds all of the rule's scopes — the service switch does not
        // gate them, otherwise a per-rule `{min:2}` would be undiscoverable
        // while `requireDifferentApprover` stays off. Under `self` only the
        // requester resolves, so only the requester sees it.
        const mayApproveEntry = (entry: PendingApproval): boolean => {
          if (entry.rule === undefined) return serviceApprover;
          if (entry.rule.approvers === "self") return false;
          return entry.rule.scopes.every((scope) => ctx.scopes.includes(scope));
        };
        const page = await pendingStore.list(
          ctx.tenantId,
          (entry) => entry.owner === caller || mayApproveEntry(entry),
          params.cursor === undefined ? undefined : String(params.cursor),
        );
        result = envelope(serverInfo, {
          approvals: page.approvals.map((entry) => ({
            requestState: entry.requestState,
            tool: entry.tool,
            owner: entry.owner,
            createdAt: new Date(entry.createdAt).toISOString(),
            expiresAt: new Date(entry.expiresAt).toISOString(),
          })),
          ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
        });
      } else if (
        method === "io.modelcontextprotocol/approvals/get" &&
        deps.authorizationEnabled !== false
      ) {
        const requestState = String(params.requestState ?? "");
        const entry = await pendingStore.lookup(requestState);
        // Foreign tenant or missing permission: no existence disclosure.
        if (!entry || entry.tenantId !== ctx.tenantId || entry.owner !== approvalOwner(ctx))
          return error(res, 404, body.id, -32003, "approval not found");
        const status = entry.expiresAt <= Date.now() ? "expired" : entry.status;
        result = envelope(serverInfo, {
          status,
          ...(status === "approved" && entry.token !== undefined ? { approvalToken: entry.token } : {}),
        });
      } else if (method === "tools/call") {
        const callInput = {
          name: String(params.name),
          arguments: (params.arguments ?? {}) as Record<string, unknown>,
          _meta: metadata,
        };
        const requestDeadlineSignal = deadlineSignal(metadata);
        const run = (signal?: AbortSignal, preflighted = false) => {
          const effectiveSignal =
            signal && requestDeadlineSignal
              ? AbortSignal.any([signal, requestDeadlineSignal])
              : (signal ?? requestDeadlineSignal);
          return dispatcher.callTool(callInput, effectiveSignal, preflighted);
        };
        if (deps.tasks.asyncTools.includes(String(params.name))) {
          const preflight = await dispatcher.preflight(callInput);
          if (preflight?.structuredContent?.code === "APPROVAL_REQUIRED") {
            result = {
              resultType: "input_required",
              content: preflight.content,
              isError: preflight.isError,
              structuredContent: { code: "APPROVAL_REQUIRED" },
              inputRequests: [
                  await prepareApproval(
                    dispatcher,
                    ctx,
                    callInput.name,
                    callInput.arguments,
                    evidenceActionContractHash(
                      callInput._meta,
                      callInput.name,
                      callInput.arguments,
                    ),
                    callInput._meta,
                  ),
                ],
              _meta: { serverInfo },
            };
          } else if (preflight) {
            result = {
              resultType: "complete",
              ...protocolToolResult(preflight),
              _meta: { serverInfo },
            };
          } else {
            const task = store.start(taskOwner(ctx), (signal) => run(signal, true));
            result = {
              resultType: "task",
              task: { taskId: task.id, state: task.state, expiresAt: task.expiresAt },
              _meta: { serverInfo },
            };
          }
        } else {
          const controller = new AbortController();
          const abort = () => controller.abort(new Error("Request aborted"));
          req.once("aborted", abort);
          res.once("close", () => {
            if (!res.writableEnded) abort();
          });
          const call = await run(controller.signal);
          req.off("aborted", abort);
          const approval = call.structuredContent?.code === "APPROVAL_REQUIRED";
          result = approval
            ? {
                resultType: "input_required",
                content: call.content,
                isError: call.isError,
                structuredContent: { code: "APPROVAL_REQUIRED" },
                inputRequests: [
                  await prepareApproval(
                    dispatcher,
                    ctx,
                    callInput.name,
                    callInput.arguments,
                    evidenceActionContractHash(
                      callInput._meta,
                      callInput.name,
                      callInput.arguments,
                    ),
                    callInput._meta,
                  ),
                ],
                _meta: { serverInfo },
              }
            : {
                resultType: "complete",
                ...protocolToolResult(call),
                _meta: { ...call._meta, serverInfo },
              };
        }
      } else return error(res, 404, body.id, -32601, "Method not found");
      res.json({ jsonrpc: "2.0", id: body.id ?? null, result });
    } catch (err) {
      const status =
        err instanceof AuthError ? err.status : err instanceof TaskCapacityError ? 503 : 500;
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof AuthError) {
        if (status === 401)
          res.set(
            "WWW-Authenticate",
            bearerChallenge(serverConfig, authenticator.authConfig, message) ?? "Bearer",
          );
        const fingerprint = tokenFingerprint(token);
        bus.publish({
          type: "auth_failure",
          tool: requestedTool(body),
          status: "error",
          message,
          meta: { ...(fingerprint ? { tokenFingerprint: fingerprint } : {}) },
        });
      } else {
        bus.publish({ type: "error", status: "error", message });
      }
      error(res, status, body.id, status === 503 ? -32003 : -32603, message);
    }
  });
  router.get(path, (_req, res) => error(res, 405, null, -32600, "Method not allowed"));
  router.delete(path, (_req, res) => error(res, 405, null, -32600, "Method not allowed"));
  (router as Router & { clearTasks?: () => void }).clearTasks = () => {
    store.clear();
    pendingStore.clear?.();
  };
  return router;
}
