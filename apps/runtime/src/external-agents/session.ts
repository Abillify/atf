// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Sessions of external agents (ADR 0049, experimental).
 *
 * A session is the only way an external agent acts through ATF. It carries the
 * owner, the limits, the injection taint and the record of every action; the
 * record becomes signed receipts when the session ends. The agent connects over
 * MCP (`mcp.ts`) and sees the tools of its profile and, with a workspace, tools
 * to read files and propose changes.
 *
 * MCP tools run through `buildAiTools`, the path a flow's own model uses, so
 * egress DLP, tool authorization, argument policies, taint and approvals apply
 * unchanged. Nothing here decides whether a call is allowed.
 *
 * Sessions live in the memory of one process: a restart ends them, which is the
 * safe direction. A session that reaches a limit is closed as failed.
 */

import { createHash, randomUUID } from "node:crypto";
import type { AgentProfile } from "./config.js";
import {
  applyChanges,
  listFiles,
  prepareChanges,
  readFile,
  WorkspaceError,
  type AppliedChange,
  type FileChange,
} from "./workspace.js";
import { buildAiTools } from "../graph/agent-tools.js";
import {
  approvalOwnerKey,
  approvalRequestedBy,
  approvalRequesterIds,
  type ApprovalRegistry,
} from "../graph/approval-gate.js";
import { createExecutionTaint, taintGuardForNode, type ExecutionTaint } from "../graph/execution-taint.js";
import type { ExternalGuardrailClient } from "../graph/external-guardrails.js";
import {
  markTaintFromSearchLabels,
  markTaintFromUntrustedSource,
  reportingValidator,
} from "../graph/injection-findings.js";
import { isRefusedToolOutput } from "../graph/message-mapping.js";
import type { ToolEgressGuardrail } from "../graph/output-guardrails.js";
import { argumentPolicyGuardForRuntime } from "../graph/provenance/enforce.js";
import { actionProofSource } from "../transaction/action-proof.js";
import { createProvenanceRegistry } from "../graph/provenance/registry.js";
import type { ToolAuthzEngine } from "../graph/tool-authz.js";
import type { CompliancePolicy } from "../compliance/policy-schema.js";
import type { McpWrapperService } from "../mcp/mcp-wrapper.js";
import type { ToolOutputValidator } from "../mcp/tool-output-validator.js";
import type { AuditLog } from "../observability/audit-log.js";
import type { Logger } from "../observability/logger.js";
import type { Metrics } from "../observability/metrics.js";
import type { DebugTrace } from "../types/debug-trace.js";
import type { FlowNode } from "../types/flow.js";
import type { RequestContext } from "../types/monitoring.js";

const NODE_ID = "external-agent";
/** MCP clients give up after a minute; a longer action is fetched later. */
const DEFAULT_ACTION_WAIT_MS = 20_000;
const MAX_OPEN_PER_OWNER = 5;
const MAX_PENDING = 10;
const KEEP_CLOSED_MS = 60 * 60_000;

export type SessionState = "active" | "closed" | "failed";

export interface SessionView {
  id: string;
  agent: string;
  state: SessionState;
  reason?: string;
  created_at: string;
  expires_at: string;
  /** `pending`: still running or waiting for an approval. */
  actions: { used: number; pending: number; limit: number };
  tainted: boolean;
  applied_changes: AppliedChange[];
  receipt_id?: string;
}

/** What an operator sees of a session: whose it is, on top of the owner's view. */
export interface AdminSessionView extends SessionView {
  owner: string;
  tenant?: string;
}

/** One action without its arguments and result; those are in the receipts. */
export interface ActionView {
  id: string;
  tool: string;
  started_at: string;
  finished_at?: string;
  /** `stopped`: it had no result yet when the session ended. */
  outcome: "pending" | "stopped" | "success" | "error" | "refused";
}

export interface ProfileView {
  id: string;
  description?: string;
  tools: string[];
  requires_approval: string[];
  required_scopes: string[];
  workspace: boolean;
  caps: AgentProfile["caps"];
}

export interface AgentTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ActionResult {
  isError: boolean;
  /** The platform refused the action, it never ran. */
  refused?: true;
  content: unknown;
}

interface Action {
  id: string;
  tool: string;
  args: unknown;
  startedAt: string;
  finishedAt?: string;
  result?: ActionResult;
  promise: Promise<ActionResult>;
}

interface Session {
  id: string;
  owner: string;
  profile: AgentProfile;
  ctx: RequestContext;
  ended?: { state: "closed" | "failed"; reason?: string; at: number };
  createdAt: number;
  expiresAt: number;
  taint: ExecutionTaint;
  provenance: ReturnType<typeof createProvenanceRegistry>;
  actions: Action[];
  applied: AppliedChange[];
  abort: AbortController;
  receiptId?: string;
  receipt?: Promise<void>;
  timer: ReturnType<typeof setTimeout>;
}

export interface AgentSessionDeps {
  profiles: readonly AgentProfile[];
  mcpWrapper: McpWrapperService;
  logger: Logger;
  metrics: Metrics;
  auditLog?: AuditLog;
  approvalGate?: ApprovalRegistry;
  egress?: ToolEgressGuardrail;
  validator?: ToolOutputValidator;
  externalGuardrails?: ExternalGuardrailClient;
  /** Read per call, so a reloaded policy applies to open sessions. */
  getToolAuthz: () => ToolAuthzEngine | undefined;
  getCompliancePolicy: () => CompliancePolicy | undefined;
  /** An invalid compliance policy is in force: nothing may run. */
  isBlocked?: () => boolean;
  authorizationEnabled: boolean;
  taintMode?: "on-untrusted-source";
  contentTrustOf?: (server: string) => "trusted" | "untrusted";
  /** Issues the signed receipts of an ended session. */
  issueReceipt?: (trace: DebugTrace, ctx: RequestContext, receiptId: string) => Promise<void>;
  actionWaitMs?: number;
}

/** A refusal with the HTTP status of the session routes. */
export class AgentSessionError extends Error {
  constructor(
    readonly status: 403 | 404 | 409 | 429,
    message: string,
  ) {
    super(message);
  }
}

const error = (message: string): ActionResult => ({ isError: true, content: message });
const refusal = (message: string): ActionResult => ({ ...error(message), refused: true });

const FILE_TOOLS: AgentTool[] = [
  {
    name: "workspace_list",
    description: "List the files of the workspace.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "workspace_read",
    description: "Read a text file of the workspace. Returns its content and the hash a change must be based on.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "workspace_propose",
    description:
      "Propose changes to workspace files. A person reviews the diff; the files change only after approval.",
    inputSchema: {
      type: "object",
      properties: {
        changes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              content: { type: ["string", "null"], description: "The complete new content; null deletes the file." },
              base_hash: { type: ["string", "null"], description: "Hash from workspace_read; null for a new file." },
            },
            required: ["path", "content", "base_hash"],
          },
        },
      },
      required: ["changes"],
    },
  },
];

const RESULT_TOOL: AgentTool = {
  name: "action_result",
  description:
    "Get the result of an action that was still running or waiting for approval. Takes the action_id that call returned.",
  inputSchema: { type: "object", properties: { action_id: { type: "string" } }, required: ["action_id"] },
};

function parseChanges(args: Record<string, unknown>): FileChange[] | undefined {
  const changes = args.changes;
  if (!Array.isArray(changes)) return undefined;
  const out: FileChange[] = [];
  for (const c of changes as unknown[]) {
    const { path, content, base_hash } = (c ?? {}) as Record<string, unknown>;
    if (typeof path !== "string") return undefined;
    if (content !== null && typeof content !== "string") return undefined;
    if (base_hash !== null && typeof base_hash !== "string") return undefined;
    out.push({ path, content, base_hash });
  }
  return out;
}

export class AgentSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly profiles: Map<string, AgentProfile>;

  constructor(private readonly deps: AgentSessionDeps) {
    this.profiles = new Map(deps.profiles.map((p) => [p.id, p]));
  }

  profile(id: string): AgentProfile | undefined {
    return this.profiles.get(id);
  }

  /** Opens a session. The caller's right to use the profile is checked before. */
  open(profile: AgentProfile, owner: string, ctx: RequestContext): SessionView {
    this.sweep();
    const mine = [...this.sessions.values()].filter((s) => s.owner === owner && s.ended === undefined);
    if (mine.length >= MAX_OPEN_PER_OWNER) {
      throw new AgentSessionError(429, `At most ${MAX_OPEN_PER_OWNER} sessions may be open at a time.`);
    }
    const id = randomUUID();
    const createdAt = Date.now();
    const lifetime = profile.caps.wallTimeMinutes * 60_000;
    const session: Session = {
      id,
      owner,
      profile,
      ctx: { ...ctx, executionId: id },
      createdAt,
      expiresAt: createdAt + lifetime,
      taint: createExecutionTaint(),
      // What the person told the agent is not known here, so no value counts as
      // coming from them: an argument policy that demands that asks a person.
      provenance: createProvenanceRegistry(),
      actions: [],
      applied: [],
      abort: new AbortController(),
      timer: setTimeout(() => this.end(session, "failed", "time limit reached"), lifetime),
    };
    (session.timer as { unref?: () => void }).unref?.();
    this.sessions.set(id, session);
    this.record(session, "agent_session.open", "success");
    return this.view(session);
  }

  list(owner: string): SessionView[] {
    this.sweep();
    return [...this.sessions.values()].filter((s) => s.owner === owner).map((s) => this.view(s));
  }

  get(id: string, owner: string): SessionView {
    return this.view(this.find(id, owner));
  }

  async close(id: string, owner: string): Promise<SessionView> {
    const session = this.find(id, owner);
    this.end(session, "closed");
    await session.receipt;
    return this.view(session);
  }

  // Operator access. The caller's permission is checked by the admin routes; a
  // `tenant` limits it to the sessions of that tenant.

  profileViews(): ProfileView[] {
    return [...this.profiles.values()].map((p) => ({
      id: p.id,
      ...(p.description !== undefined ? { description: p.description } : {}),
      tools: p.tools,
      requires_approval: p.requiresApproval,
      required_scopes: p.requiredScopes,
      workspace: p.workspace !== undefined,
      caps: p.caps,
    }));
  }

  listAll(tenant?: string): AdminSessionView[] {
    this.sweep();
    return [...this.sessions.values()]
      .filter((s) => tenant === undefined || s.ctx.clientId === tenant)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((s) => this.adminView(s));
  }

  inspect(id: string, tenant?: string): AdminSessionView & { action_log: ActionView[] } {
    const session = this.findAny(id, tenant);
    return {
      ...this.adminView(session),
      action_log: session.actions.map((a) => ({
        id: a.id,
        tool: a.tool,
        started_at: a.startedAt,
        ...(a.finishedAt !== undefined ? { finished_at: a.finishedAt } : {}),
        outcome:
          a.result === undefined
            ? session.ended !== undefined
              ? "stopped"
              : "pending"
            : a.result.refused === true
              ? "refused"
              : a.result.isError
                ? "error"
                : "success",
      })),
    };
  }

  async terminate(id: string, tenant?: string): Promise<AdminSessionView> {
    const session = this.findAny(id, tenant);
    if (session.ended !== undefined) throw new AgentSessionError(409, "The session has ended.");
    this.end(session, "closed", "ended by an operator");
    await session.receipt;
    return this.adminView(session);
  }

  /** The tools of the session, as the agent sees them. `ctx` is the current caller. */
  async tools(id: string, owner: string, ctx: RequestContext): Promise<AgentTool[]> {
    const session = this.findOpen(id, owner);
    const { tools } = await this.mcpTools(session, ctx);
    return [
      ...Object.entries(tools).map(([name, t]) => ({
        name,
        description: typeof t.description === "string" ? t.description : name,
        inputSchema: (t.inputSchema as unknown as { jsonSchema: Record<string, unknown> }).jsonSchema,
      })),
      ...(session.profile.workspace !== undefined ? FILE_TOOLS : []),
      RESULT_TOOL,
    ];
  }

  async call(
    id: string,
    owner: string,
    ctx: RequestContext,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<ActionResult> {
    const session = this.findOpen(id, owner);
    if (tool === RESULT_TOOL.name) {
      const action = session.actions.find((a) => a.id === args.action_id);
      return action === undefined ? error("There is no action with this id.") : this.wait(action);
    }
    if (this.deps.isBlocked?.() === true) return error("Actions are blocked: the compliance policy is invalid.");
    if (session.actions.filter((a) => a.result === undefined).length >= MAX_PENDING) {
      return error("Too many actions are still running. Fetch their results first.");
    }
    if (session.actions.length >= session.profile.caps.actions) {
      this.end(session, "failed", "action limit reached");
      return error("The session reached its action limit and was closed.");
    }
    const action: Action = {
      id: randomUUID(),
      tool,
      args: structuredClone(args),
      startedAt: new Date().toISOString(),
      promise: Promise.resolve(error("")),
    };
    // Recorded before anything runs: the limit counts attempts, not successes.
    session.actions.push(action);
    action.promise = this.run(session, action, ctx, args)
      .catch((err: unknown) => {
        this.deps.logger.warn("external agent action failed", {
          session: session.id,
          tool,
          error: err instanceof Error ? err.message : String(err),
        });
        return error(err instanceof WorkspaceError ? err.message : `The call to ${tool} failed.`);
      })
      .then((result) => {
        // The record of an ended session is already signed.
        if (session.ended !== undefined) return error("The session has ended.");
        action.finishedAt = new Date().toISOString();
        action.result = result;
        this.record(session, "agent_session.action", result.isError ? "error" : "success", { tool });
        return result;
      });
    return this.wait(action);
  }

  // -------------------------------------------------------------------------

  private async run(
    session: Session,
    action: Action,
    ctx: RequestContext,
    args: Record<string, unknown>,
  ): Promise<ActionResult> {
    const root = session.profile.workspace;
    if (root !== undefined && FILE_TOOLS.some((t) => t.name === action.tool)) {
      return this.runFileTool(session, action.tool, ctx, args, root);
    }
    const { tools } = await this.mcpTools(session, ctx);
    const execute = Object.hasOwn(tools, action.tool) ? tools[action.tool]?.execute : undefined;
    if (execute === undefined) return error(`Unknown tool "${action.tool}".`);
    const content: unknown = await (
      execute as (a: Record<string, unknown>, o: unknown) => Promise<unknown>
    )(args, { toolCallId: action.id, messages: [] });
    return {
      isError: (content as { isError?: unknown } | null)?.isError === true,
      ...(isRefusedToolOutput(content) ? { refused: true } : {}),
      content,
    };
  }

  private async runFileTool(
    session: Session,
    tool: string,
    callerCtx: RequestContext,
    args: Record<string, unknown>,
    root: string,
  ): Promise<ActionResult> {
    const ctx = { ...callerCtx, executionId: session.id };
    const path = args.path;
    if (tool === "workspace_read" && typeof path !== "string") return error("path is required.");
    const changes = tool === "workspace_propose" ? parseChanges(args) : undefined;
    if (tool === "workspace_propose" && changes === undefined) return error("changes is not valid.");
    // The same allow/deny policy as any tool, under the server name `workspace`.
    const ref = `workspace/${tool.slice("workspace_".length)}`;
    const authz = this.deps.authorizationEnabled ? this.deps.getToolAuthz() : undefined;
    if (authz?.active === true) {
      for (const path of changes?.map((c) => c.path) ?? [args.path]) {
        const decision = authz.evaluate(ref, { path }, ctx);
        if (!decision.allowed) {
          return refusal(`The call to ${ref} was denied by the authorization policy (rule: ${decision.ruleId}).`);
        }
      }
    }
    if (tool === "workspace_list") return { isError: false, content: await listFiles(root) };
    if (tool === "workspace_read") {
      const file = await readFile(root, path as string);
      // Files are third-party text to the agent: a finding taints the session,
      // and the hash still names the real content.
      const checked = this.validator(session)?.validate(file.content, ref);
      markTaintFromUntrustedSource(this.taintRuntime(session), NODE_ID, ref, file.content);
      return { isError: false, content: { path, hash: file.hash, content: checked?.content ?? file.content } };
    }
    return this.propose(session, ref, ctx, changes ?? [], root);
  }

  /** A change always needs a person; without an approval gate there is none. */
  private async propose(
    session: Session,
    ref: string,
    ctx: RequestContext,
    changes: FileChange[],
    root: string,
  ): Promise<ActionResult> {
    const gate = this.deps.approvalGate;
    if (gate === undefined) return refusal("File changes need an approval, and no approval gate is configured.");
    const prepared = await prepareChanges(root, changes);
    const ownerKey = approvalOwnerKey(ctx);
    const requestedBy = approvalRequestedBy(ctx);
    const { sources, findings } = session.taint;
    const decision = await gate.request({
      executionId: session.id,
      nodeId: NODE_ID,
      tool: ref,
      args: { files: prepared.diffs },
      title: `Agent "${session.profile.id}" wants to change ${prepared.diffs.length} file(s)`,
      message:
        findings.length > 0
          ? `Content the agent read looked like a prompt injection (${findings.join(", ")}). Check that these changes are what you asked for.`
          : sources.length > 0
          ? `The agent has read content that does not count as trusted (${sources.join(", ")}); no attack was detected. Check that these changes are what you asked for.`
          : "Check the changes before they are written.",
      ...(ctx.clientId !== undefined ? { tenantId: ctx.clientId } : {}),
      ...(requestedBy !== undefined ? { requestedBy } : {}),
      ...(ownerKey !== undefined ? { ownerKey } : {}),
      ...approvalRequesterIds(ctx),
    });
    this.deps.metrics.recordCounter("aiperator_approvals_total", {
      decision: decision.approved ? "approved" : "denied",
      tool: ref,
    });
    if (!decision.approved) return refusal(decision.reason ?? "The change was not approved.");
    // The approval may come after the session ended; then nothing is written.
    if (session.ended !== undefined) return error("The session has ended.");
    const files = await applyChanges(root, prepared);
    session.applied.push(...files);
    this.record(session, "agent_session.change", "success", { files: files.map((f) => f.path) });
    return { isError: false, content: { applied: files } };
  }

  private mcpTools(session: Session, callerCtx: RequestContext) {
    const { deps } = this;
    // The caller's current credential, the session's identity.
    const ctx: RequestContext = { ...callerCtx, executionId: session.id };
    const node = {
      id: NODE_ID,
      type: "llm",
      tools: session.profile.tools,
      config: { requiresApproval: session.profile.requiresApproval },
    } as unknown as FlowNode;
    const toolAuthz = deps.authorizationEnabled ? deps.getToolAuthz() : undefined;
    const policy = deps.authorizationEnabled ? deps.getCompliancePolicy() : undefined;
    const runtime = this.taintRuntime(session);
    const taint = taintGuardForNode(runtime, NODE_ID);
    const argumentPolicy = argumentPolicyGuardForRuntime(runtime, NODE_ID);
    const actionProof = actionProofSource(runtime);
    const flowId = `agent/${session.profile.id}`;
    return buildAiTools(
      node,
      deps.mcpWrapper,
      ctx,
      deps.approvalGate !== undefined
        ? {
            gate: deps.approvalGate,
            onDecision: (tool, approved) =>
              deps.metrics.recordCounter("aiperator_approvals_total", {
                decision: approved ? "approved" : "denied",
                tool,
              }),
          }
        : undefined,
      deps.egress !== undefined ? { guardrail: deps.egress } : undefined,
      this.validator(session),
      policy !== undefined ? { policy, flowId } : undefined,
      undefined,
      {
        signal: session.abort.signal,
        flowId,
        ...(deps.externalGuardrails !== undefined ? { externalGuardrails: deps.externalGuardrails } : {}),
        ...(toolAuthz !== undefined ? { toolAuthz } : {}),
        ...(taint !== undefined ? { taint } : {}),
        ...(argumentPolicy !== undefined ? { argumentPolicy } : {}),
        // No information-flow part: an external agent runs no analysed flow.
        ...(actionProof !== undefined ? { actionProof } : {}),
        // Runs after every approval: an action approved too late does not run.
        executeToolCall: async (_id, _ref, _args, execute) =>
          session.ended !== undefined ? { isError: true, error: "session_ended" } : execute(),
        onSearchInjectionLabel: (ref, content, meta) => {
          markTaintFromSearchLabels(runtime, NODE_ID, ref, content);
          markTaintFromUntrustedSource(runtime, NODE_ID, ref, content, meta);
        },
      },
    );
  }

  private taintRuntime(session: Session) {
    const { deps } = this;
    const engine = deps.authorizationEnabled ? deps.getToolAuthz() : undefined;
    return {
      taint: session.taint,
      provenance: session.provenance,
      metrics: deps.metrics,
      ...(engine !== undefined ? { toolAuthzEngine: engine } : {}),
      ...(deps.approvalGate !== undefined ? { approvalGate: deps.approvalGate } : {}),
      ...(deps.taintMode !== undefined ? { taintMode: deps.taintMode } : {}),
      ...(deps.contentTrustOf !== undefined ? { contentTrustOf: deps.contentTrustOf } : {}),
    };
  }

  private validator(session: Session): ToolOutputValidator | undefined {
    return reportingValidator(
      {
        taint: session.taint,
        metrics: this.deps.metrics,
        ...(this.deps.validator !== undefined ? { toolOutputValidator: this.deps.validator } : {}),
      },
      NODE_ID,
    );
  }

  /** The result, or a note to fetch it later when it takes long. */
  private async wait(action: Action): Promise<ActionResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = new Promise<ActionResult>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            isError: false,
            content: {
              status: "pending",
              action_id: action.id,
              message:
                "The action is still running or waits for a person's approval. Call action_result with this action_id. Do not repeat the action.",
            },
          }),
        this.deps.actionWaitMs ?? DEFAULT_ACTION_WAIT_MS,
      );
    });
    try {
      return await Promise.race([action.promise, later]);
    } finally {
      clearTimeout(timer);
    }
  }

  private find(id: string, owner: string): Session {
    const session = this.sessions.get(id);
    // Another owner's session does not exist for this caller.
    if (session === undefined || session.owner !== owner) throw new AgentSessionError(404, "Session not found.");
    if (session.ended === undefined && Date.now() >= session.expiresAt) {
      this.end(session, "failed", "time limit reached");
    }
    return session;
  }

  private findAny(id: string, tenant: string | undefined): Session {
    this.sweep();
    const session = this.sessions.get(id);
    // Another tenant's session does not exist for this operator.
    if (session === undefined || (tenant !== undefined && session.ctx.clientId !== tenant)) {
      throw new AgentSessionError(404, "Session not found.");
    }
    return session;
  }

  private findOpen(id: string, owner: string): Session {
    const session = this.find(id, owner);
    if (session.ended !== undefined) throw new AgentSessionError(409, "The session has ended.");
    return session;
  }

  private end(session: Session, state: "closed" | "failed", reason?: string): void {
    if (session.ended !== undefined) return;
    session.ended = { state, at: Date.now(), ...(reason !== undefined ? { reason } : {}) };
    clearTimeout(session.timer);
    session.abort.abort();
    // Nobody should be asked to approve what can no longer run.
    void this.denyPending(session);
    this.record(session, "agent_session.close", state === "failed" ? "error" : "success", {
      ...(reason !== undefined ? { reason } : {}),
      actions: session.actions.length,
    });
    const issue = this.deps.issueReceipt;
    if (issue === undefined) return;
    const receiptId = randomUUID();
    session.receiptId = receiptId;
    session.receipt = issue(sessionTrace(session), session.ctx, receiptId).catch((err: unknown) => {
      this.deps.logger.warn("external agent receipt failed", {
        session: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private async denyPending(session: Session): Promise<void> {
    const gate = this.deps.approvalGate;
    if (gate === undefined) return;
    try {
      for (const p of await gate.listPending()) {
        if (p.executionId === session.id) {
          await gate.resolve(p.id, { approved: false, reason: "The agent session has ended.", by: "system" });
        }
      }
    } catch (err) {
      this.deps.logger.warn("pending approvals of an ended agent session were not closed", {
        session: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (s.ended === undefined && now >= s.expiresAt) this.end(s, "failed", "time limit reached");
      if (s.ended !== undefined && now - s.ended.at > KEEP_CLOSED_MS) this.sessions.delete(s.id);
    }
  }

  private view(s: Session): SessionView {
    return {
      id: s.id,
      agent: s.profile.id,
      state: s.ended?.state ?? "active",
      ...(s.ended?.reason !== undefined ? { reason: s.ended.reason } : {}),
      created_at: new Date(s.createdAt).toISOString(),
      expires_at: new Date(s.expiresAt).toISOString(),
      actions: {
        used: s.actions.length,
        pending: s.actions.filter((a) => a.result === undefined).length,
        limit: s.profile.caps.actions,
      },
      tainted: s.taint.tainted,
      applied_changes: [...s.applied],
      ...(s.receiptId !== undefined ? { receipt_id: s.receiptId } : {}),
    };
  }

  private adminView(s: Session): AdminSessionView {
    return {
      ...this.view(s),
      owner: s.ctx.userName ?? s.ctx.userEmail ?? ownerId(s),
      ...(s.ctx.clientId !== undefined ? { tenant: s.ctx.clientId } : {}),
    };
  }

  private record(
    s: Session,
    action: string,
    outcome: "success" | "error",
    details: Record<string, unknown> = {},
  ): void {
    this.deps.auditLog?.record({
      actor: ownerId(s),
      action,
      target: `agent/${s.profile.id}`,
      outcome,
      details: { session: s.id, ...details },
    });
    this.deps.metrics.recordCounter("aiperator_agent_session_events_total", {
      event: action.slice("agent_session.".length),
      outcome,
    });
  }
}

/** A stable name for the owner that never contains their credential. */
function ownerId(s: Session): string {
  return s.ctx.userId ?? s.ctx.clientId ?? createHash("sha256").update(s.owner).digest("hex").slice(0, 16);
}

/** The trace the receipts of a session are built from: one node per action. */
function sessionTrace(session: Session): DebugTrace {
  const finishedAt = new Date().toISOString();
  return {
    execution_id: session.id,
    flow_id: `agent/${session.profile.id}`,
    flow_version: null,
    status: session.ended?.state === "failed" ? "error" : "completed",
    started_at: new Date(session.createdAt).toISOString(),
    finished_at: finishedAt,
    context: {},
    input_messages: [],
    nodes: session.actions.map((a, i) => ({
      node_id: `action-${i + 1}`,
      node_type: "tool",
      status: a.result === undefined || a.result.isError ? ("error" as const) : ("completed" as const),
      started_at: a.startedAt,
      finished_at: a.finishedAt ?? finishedAt,
      latency_ms: Math.max(0, Date.parse(a.finishedAt ?? finishedAt) - Date.parse(a.startedAt)),
      tool_calls: [
        {
          id: a.id,
          name: a.tool,
          arguments: a.args,
          result: a.result?.content ?? null,
          is_error: a.result === undefined || a.result.isError,
          ...(a.result?.refused === true ? { refused: true } : {}),
          called_at: a.startedAt,
        },
      ],
    })),
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    errors: [],
    final_response: JSON.stringify({ applied_changes: session.applied }),
  };
}
