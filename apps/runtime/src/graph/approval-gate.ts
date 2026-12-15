// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Human-in-the-loop approval gate (`src/graph/approval-gate.ts`)
 *
 * Turns the platform from an autonomous chatbot into a *trusted actuator*: a
 * tool call flagged as consequential (e.g. a payment or collections action, a calendar
 * deletion, a ticket creation) does not execute until a human approves it.
 *
 * Flow:
 *   1. A node declares which of its tools require approval, or an operator
 *      configures a global list (`requiresApproval`).
 *   2. When the agent loop / tool node is about to invoke such a tool, it calls
 *      {@link ApprovalRegistry.request}. This registers a pending approval,
 *      surfaces it to the client/dashboard (via the engine's
 *      `approval_required` SSE chunk), and returns a Promise.
 *   3. A reviewer calls `POST /v1/approvals/:id` → {@link ApprovalRegistry.resolve},
 *      which settles the Promise. If nobody answers within the timeout the
 *      request auto-resolves to *deny* (fail-closed: a consequential action is
 *      never taken on silence).
 *
 * The registry is in-process (per replica): the Promise a run awaits lives on
 * the replica that opened its stream. `distributed-approval.ts` lets a reviewer
 * decide on any replica.
 *
 * The decision logic ({@link toolRequiresApproval}) is pure and exported, so
 * matching is fully unit-testable. No `any` at module boundaries.
 */

import crypto from "node:crypto";
import type { Logger } from "../observability/logger.js";
import {
  type ApprovalRequester,
  type ApprovalVote,
  acceptVote,
  quorumSummary,
  type VoteRejectionCode,
} from "./approver-quorum.js";
import {
  type ApproverRule,
  type ApproverRuleSource,
  approvalPatternMatches,
  type EffectiveApproverRule,
  nodeEntryPatterns,
  normalizeNodeApprovalEntries,
  serviceDefaultApproverRule,
  strictest,
} from "./approver-rule.js";

// ---------------------------------------------------------------------------
// Decision logic (pure)
// ---------------------------------------------------------------------------

/**
 * Decides whether a tool reference requires approval. A tool matches when it is
 * listed (by full ref `server/tool`, bare name, or `server/*` / `*` wildcard)
 * in either the node-level list or the global list. A pattern containing `*`
 * elsewhere is a glob (`*` = any run of characters): one with a `/` is matched
 * against the full ref (`erp/update_*`), one without against the bare
 * tool name (`update_*`, `*_case`).
 */
export function toolRequiresApproval(
  toolRef: string,
  nodeList: readonly string[] | undefined,
  globalList: readonly string[] | undefined,
): boolean {
  const patterns = [...(nodeList ?? []), ...(globalList ?? [])];
  if (patterns.length === 0) return false;
  return patterns.some((p) => approvalPatternMatches(toolRef, p));
}

/**
 * Reads a node's `config.requiresApproval` into a list of patterns. Accepts
 * the classic string form and the per-tool rule form `{ tool, approval }`
 * (ADR 0060) — both gate the tool the same way, the object form additionally
 * carries who approves (see `approver-rule.ts`). Returns undefined when not
 * configured.
 */
export function nodeApprovalList(
  config: Record<string, unknown> | undefined,
): string[] | undefined {
  const entries = normalizeNodeApprovalEntries(config?.requiresApproval);
  if (entries === undefined) return undefined;
  const list = nodeEntryPatterns(entries);
  return list.length > 0 ? list : undefined;
}

/**
 * Derives the display name of the end user who triggered an approval from the
 * request context, preferring the human-readable name, then email, then the
 * stable id. Returns undefined for anonymous requests (no usable identity), so
 * the caller can omit the field rather than persist a placeholder.
 */
export function approvalRequestedBy(ctx: {
  userName?: string;
  userEmail?: string;
  userId?: string;
}): string | undefined {
  const candidate = ctx.userName ?? ctx.userEmail ?? ctx.userId;
  const trimmed = candidate?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

/**
 * Caller-scoping key for an approval: SHA-256 of the end user's bearer token
 * (never the token itself). Recorded on the pending record so the caller-scoped
 * approvals API can list/decide exactly the approvals opened by the SAME
 * caller, without exposing anyone else's. Returns undefined for anonymous
 * callers (empty bearer), which keeps their approvals operator-plane-only.
 */
export function approvalOwnerKey(ctx: {
  ssoToken?: string;
}): string | undefined {
  const token = ctx.ssoToken;
  if (token === undefined || token === "") return undefined;
  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * The identities (subject id, e-mail) of the person whose request opened an
 * approval, for the four-eyes check. Compared, never displayed. Empty object
 * for a caller without an identity.
 */
export function approvalRequesterIds(ctx: {
  userEmail?: string;
  userId?: string;
  approvalSubject?: string;
}): { requesterIds?: string[]; ownerSubject?: string } {
  const ids = [ctx.userId, ctx.userEmail]
    .map((id) => id?.trim().toLowerCase())
    .filter((id): id is string => id !== undefined && id !== "");
  return {
    ...(ids.length > 0 ? { requesterIds: [...new Set(ids)] } : {}),
    ...(ctx.approvalSubject !== undefined
      ? { ownerSubject: ctx.approvalSubject }
      : {}),
  };
}

/**
 * Hash of a verified identity, or nothing when the token names no subject.
 * Only call it with claims the auth middleware has verified.
 */
export function approvalSubjectFields(
  claims: Record<string, unknown> | null | undefined,
  tenantId: string | undefined,
): { approvalSubject?: string } {
  const sub = claims?.sub;
  if (typeof sub !== "string" || sub === "") return {};
  const iss = typeof claims?.iss === "string" ? claims.iss : "";
  return {
    approvalSubject: crypto
      .createHash("sha256")
      .update(JSON.stringify([iss, tenantId ?? "", sub]))
      .digest("hex"),
  };
}

/**
 * True when the decider is the person who opened the approval: the same bearer,
 * or a verified identity among the requester's. An unknown identity on either
 * side proves nothing and answers false.
 */
export function isSelfApproval(
  pending: Pick<ApprovalRequest, "requesterIds" | "ownerKey"> | undefined,
  decider: { subjects?: readonly string[]; bearerKey?: string },
): boolean {
  if (pending === undefined) return false;
  if (pending.ownerKey !== undefined && pending.ownerKey === decider.bearerKey)
    return true;
  const requester = new Set(pending.requesterIds ?? []);
  return (decider.subjects ?? []).some((s) =>
    requester.has(s.trim().toLowerCase()),
  );
}

// ---------------------------------------------------------------------------
// Approval records
// ---------------------------------------------------------------------------

export interface ApprovalRequest {
  /** Id to use, when the approval already has one (durable runs). */
  id?: string;
  /** Execution this approval belongs to. */
  executionId: string;
  /** Node that wants to call the tool. */
  nodeId: string;
  /** Full tool reference (`server/tool`). */
  tool: string;
  /** Arguments the model/flow wants to pass (credentials are never included). */
  args: Record<string, unknown>;
  /** Optional server-provided display data, rendered as escaped local UI text. */
  title?: string;
  message?: string;
  fields?: Array<{ name: string; label: string; value: unknown }>;
  /** Server-side expiry hint (ISO-8601); the local gate still fails closed. */
  expiresAt?: string;
  /** Tenant on whose behalf the action would run, when known. */
  tenantId?: string;
  /**
   * Display name of the end user whose request triggered this approval (from
   * the request context: userName → userEmail → userId). Used as the decision's
   * `by` on the open operator plane (no RBAC), where the reviewer IS that same
   * user clicking the in-chat widget — so the UI shows the real person instead
   * of the generic "anonymous" fallback.
   */
  requestedBy?: string;
  /**
   * Per-request auto-deny timeout override in ms — e.g. from a
   * compliance-policy.yaml `approvalRules[].timeoutMs` (ADR-0009). Falls back
   * to the registry's global {@link ApprovalRegistry.timeoutMs} when omitted.
   * Bounded 1s–1h by the policy schema when it's the source; callers setting
   * it directly are responsible for a sane value.
   */
  timeoutMs?: number;
  /**
   * Caller-scoping key: SHA-256 of the end user's bearer token, recorded at
   * request time. Never the token itself. The caller-scoped approvals API
   * (`GET /v1/approvals/mine`) matches it against the hash of the requesting
   * caller's bearer, so a user can only ever see and decide their OWN pending
   * approvals — unlike the operator plane, which sees all.
   */
  ownerKey?: string;
  /** Verified identity of the requester, hashed ({@link approvalSubjectFields}). */
  ownerSubject?: string;
  /** See {@link approvalRequesterIds}. */
  requesterIds?: string[];
  /**
   * Effective approver rule for this call (ADR 0060, WS05-T08). Resolved by
   * the caller from every matching declaration (node, global list, tool-authz,
   * Gate) via `resolveEffectiveRule`; the gate falls back to the service
   * default when the caller passes none.
   */
  rule?: EffectiveApproverRule;
  /** Declarations the rule was derived from — evidence (ADR 0060 point 7). */
  ruleSources?: ApproverRuleSource[];
}

export interface PendingApproval extends ApprovalRequest {
  id: string;
  requestedAt: string;
  /**
   * Decisions recorded so far under the pending rule (ADR 0060 point 9).
   * Absent/empty until the first vote; the registry appends admitted votes
   * here so the inbox can show partial quorums ("1 of 2").
   */
  decisions?: ApprovalVote[];
}

/** A WebAuthn assertion, base64url (see `security/approval-signature.ts`). */
export interface ApprovalSignature {
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

export interface ApprovalDecision {
  approved: boolean;
  /** Proof of who approved, where signed approvals are required. */
  signature?: ApprovalSignature;
  /** Optional human-readable reason (shown to the model as the tool result). */
  reason?: string;
  /** Identifier of the reviewer who decided (for the audit trail). */
  by?: string;
  /** True when the decision came from the timeout auto-deny, not a human. */
  timedOut?: boolean;
  /**
   * Verified-subject hash of the decider (same space as
   * {@link ApprovalRequest.ownerSubject}). Routes set it ONLY from claims the
   * auth middleware verified — never from the request body (ADR 0060 point 4).
   */
  subject?: string;
  /** Verified raw identifiers of the decider (sub, e-mail), lowercased. */
  ids?: string[];
  /** Verified tenant of the decider, when known. */
  tenant?: string;
  /** Authority strings (OIDC groups/roles) the decider holds — for `scope`. */
  scopes?: string[];
  /** Decided through the one-click capability link: satisfies `self` only. */
  capabilityLink?: boolean;
  /**
   * Decided by a service identity (Runtime relaying to a Gate, integration
   * key). Never counts as an approver (ADR 0060 point 4); relayed denials
   * still settle through {@link ApprovalRegistry.resolve}.
   */
  service?: boolean;
}

/**
 * Outcome of {@link ApprovalRegistry.submitDecision} — one decision attempt
 * under the pending rule. `recorded` means the vote counts but the quorum is
 * not reached yet (partial quorum, "1 of 2"); `rejected` carries the HTTP
 * status the decision route must answer with (403 ineligible identity /
 * sign-in, 409 duplicate or already-settled, 503 cluster contention).
 */
export type ApprovalDecisionOutcome =
  | { status: "settled"; approved: boolean; received: number; needed: number }
  | { status: "recorded"; received: number; needed: number }
  | {
      status: "rejected";
      httpStatus: 403 | 409 | 503;
      code: VoteRejectionCode | "already_resolved" | "contention";
      message: string;
    }
  | { status: "unknown" };

/** Human-readable text for a rejection code (routes answer with it). */
export function approvalRejectionMessage(code: VoteRejectionCode): string {
  switch (code) {
    case "sign_in_required":
      return (
        "This approval requires a stricter rule than a one-click link can satisfy — " +
        "sign in with an account that is not the requester."
      );
    case "self_not_allowed":
      return (
        "self-approval is not allowed for this tool (approver rule `other`/`min`): " +
        "a different principal must decide."
      );
    case "wrong_tenant":
      return "The approver must belong to the same tenant as the request.";
    case "missing_scope":
      return "The approver does not hold every scope the approval rule requires.";
    case "service_identity":
      return "Service identities cannot approve; a verified human principal must decide.";
    case "signature_required":
      return "This approval requires a WebAuthn signature from the approver's own key.";
    case "duplicate_vote":
      return "This principal has already decided this approval; each principal counts once.";
  }
}

/**
 * Per-approver decision evidence for the audit trail (ADR 0060 point 7):
 * who decided, how and when. Readable names are fine here — the audit log
 * is internal, unlike a receipt, which seals hashes.
 */
export function auditDecisionEvidence(
  decisions: readonly ApprovalVote[] | undefined,
): { by: string; decision: "approved" | "denied"; at: string }[] {
  return (decisions ?? []).map((v) => ({
    by: v.by ?? v.subject ?? "unknown",
    decision: v.decision,
    at: v.at,
  }));
}

/**
 * A decision that has already been made, retained briefly so a UI (e.g. the
 * in-chat approval widget) can re-render the final state after the pending
 * record is gone. Bounded in number; not a durable audit record.
 */
export interface ResolvedApproval {
  id: string;
  approved: boolean;
  signature?: ApprovalSignature;
  /** Full tool reference, when known (may be empty on a non-owning replica). */
  tool?: string;
  /** Node that requested the approval — used to map the decision onto a graph node. */
  nodeId?: string;
  /** Execution the approval belonged to — used to scope the decision to one run. */
  executionId?: string;
  /**
   * Caller-scoping key mirrored from {@link ApprovalRequest.ownerKey} —
   * SHA-256 of the bearer that triggered the execution. Retained so a
   * caller-scoped consumer (the AG-UI resume run, ADR 0072 decision 4) can
   * still recognise a settled approval as its own after the pending record
   * is gone. Absent where the producing layer did not carry it (distributed
   * mirrors); such records stay invisible to caller-scoped reads.
   */
  ownerKey?: string;
  /**
   * Arguments the tool was to be called with (credentials are never included).
   * Retained so a dashboard can disambiguate multiple same-tool calls in one
   * node (e.g. eight cancel_booking calls) by matching on the exact args.
   */
  args?: Record<string, unknown>;
  /** Reviewer identifier, when known. */
  by?: string;
  /** True when the decision was the timeout auto-deny. */
  timedOut?: boolean;
  /** ISO-8601 timestamp when the approval was originally requested (mirrors PendingApproval.requestedAt). */
  requestedAt?: string;
  decidedAt: string;
  /**
   * Effective approver rule that was in force (ADR 0060 point 7) — audit,
   * debug trace and receipt name it together with {@link ruleSources} and
   * {@link decisions}.
   */
  rule?: EffectiveApproverRule;
  /** Declarations the rule was derived from (evidence). */
  ruleSources?: ApproverRuleSource[];
  /** Every recorded decision with its time (per-approver evidence). */
  decisions?: ApprovalVote[];
  /**
   * The requester side of the quorum comparison (verified subject/ids/tenant,
   * ADR 0060 point 4). Retained so `atf-verify` can re-evaluate the sealed
   * votes against the sealed rule offline — without the requester, a
   * self-approval cannot be excluded from the evidence.
   */
  requester?: ApprovalRequester;
}

/** Sink invoked when a new approval is requested (wired to SSE + audit). */
export type ApprovalListener = (pending: PendingApproval) => void;

/**
 * Sink invoked when a partial quorum changes under a rule (ADR 0060
 * Consequences: inboxes show "1 of 2"). Wired to the SSE `approval_progress`
 * event (WS05-T16) where a stream is open.
 */
export type ApprovalProgressListener = (
  pending: PendingApproval,
  summary: { received: number; needed: number },
) => void;

/**
 * The requester identity of a pending approval, in the space the quorum logic
 * compares ({@link ApprovalRequester}). Built only from the verified fields
 * the request carried.
 */
export function approvalRequesterOf(
  pending: Pick<ApprovalRequest, "ownerSubject" | "requesterIds" | "tenantId">,
): ApprovalRequester {
  return {
    ...(pending.ownerSubject !== undefined
      ? { subject: pending.ownerSubject }
      : {}),
    ...(pending.requesterIds !== undefined
      ? { ids: pending.requesterIds }
      : {}),
    ...(pending.tenantId !== undefined ? { tenant: pending.tenantId } : {}),
  };
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

interface Waiter {
  pending: PendingApproval;
  resolve: (decision: ApprovalDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ApprovalRegistry {
  enabled: boolean;
  /** Present when an approval needs a signature (ADR 0055). */
  readonly verifier?: import("../security/approval-signature.js").ApprovalVerifier;
  /** Patterns from the global config (used together with per-node lists). */
  readonly globalPatterns: readonly string[];
  /**
   * The service-level default approver rule (ADR 0060 point 2): what
   * {@link request} falls back to when a caller passes no resolved rule.
   * Exposed so request sites resolve their effective rule against the SAME
   * default the gate applies — otherwise a `min:2` service default would be
   * invisible to `resolveEffectiveRule` and the recorded rule sources.
   */
  readonly serviceDefaultRule?: ApproverRule;
  /**
   * Auto-deny timeout in milliseconds. Exposed so a UI (e.g. the in-chat
   * approval widget) can render an accurate countdown that ends exactly when
   * the gate fail-closes the pending request.
   */
  readonly timeoutMs: number;
  /** Whether the given tool (for a node) needs approval. */
  requires(
    toolRef: string,
    nodeConfig: Record<string, unknown> | undefined,
  ): boolean;
  /**
   * Registers a pending approval and resolves once a decision is made (or the
   * timeout auto-denies). The `notify` callback is invoked synchronously with
   * the created pending record so the caller can surface it (SSE chunk).
   */
  request(
    req: ApprovalRequest,
    notify?: ApprovalListener,
  ): Promise<ApprovalDecision>;
  /** Resolves a pending approval. Returns false when the id is unknown/settled. */
  resolve(id: string, decision: ApprovalDecision): boolean | Promise<boolean>;
  /**
   * Submits one decision attempt under the pending approval's rule (ADR 0060).
   * Unlike {@link resolve}, which settles the approval with the given decision
   * (the timeout, system and cross-replica broadcast paths use it), this
   * admits a vote: it refuses ineligible identities (403), duplicate votes
   * (409), and reports a partial quorum as `recorded` until the rule is
   * satisfied. Routes use it; the first denial settles the approval.
   */
  submitDecision(
    id: string,
    decision: ApprovalDecision,
  ): Promise<ApprovalDecisionOutcome>;
  /**
   * Settles the local waiter with the cluster's recorded votes (ADR 0060
   * point 7): the distributed registry calls this when a broadcast settles
   * an approval this replica owns, so the resolved record — and with it the
   * receipt — carries every vote, not just the settling one. Falls back to
   * {@link resolve} where absent.
   */
  settleWithVotes?(
    id: string,
    decision: ApprovalDecision,
    votes: readonly ApprovalVote[],
  ): boolean | Promise<boolean>;
  /**
   * Mirrors the cluster's recorded votes onto the local pending record
   * without settling it (ADR 0060 T13): a vote admitted through the Redis
   * mirror must still show up in this replica's countdown evidence. Returns
   * false when this replica does not own the waiter.
   */
  syncVotes?(id: string, votes: readonly ApprovalVote[]): boolean;
  /**
   * Optional progress hook for partial quorums (SSE `approval_progress`,
   * WS05-T16). Set once at wiring time; the registry calls it whenever an
   * admitted vote changes the received/needed counts without settling.
   */
  setProgressListener?(listener: ApprovalProgressListener): void;
  /** Lists currently-pending approvals (newest first). */
  listPending(): PendingApproval[] | Promise<PendingApproval[]>;
  /**
   * Lists recently-resolved decisions (newest first). Bounded/best-effort —
   * intended for dashboards (e.g. colouring graph nodes by approval outcome),
   * not as a durable audit record.
   */
  listResolved(): ResolvedApproval[] | Promise<ResolvedApproval[]>;
  /**
   * Returns a recently-resolved decision for re-rendering (e.g. the in-chat
   * approval widget after the pending record is gone), or undefined when the
   * id is unknown or no longer retained.
   */
  getResolved(
    id: string,
  ): ResolvedApproval | undefined | Promise<ResolvedApproval | undefined>;
}

/**
 * The rule a gated call is decided under: the caller's resolved effective
 * rule when there is one, otherwise the service default (ADR 0060 point 2).
 * Exported so the durable and distributed layers derive the same rule for a
 * pending record they persisted or mirror.
 */
export function effectiveRuleOf(
  resolved: EffectiveApproverRule | undefined,
  serviceDefault: ApproverRule,
): EffectiveApproverRule {
  return (
    resolved ??
    strictest([serviceDefault]) ?? {
      approvers: serviceDefault.approvers,
      scopes: serviceDefault.scope !== undefined ? [serviceDefault.scope] : [],
    }
  );
}

/**
 * Build the quorum vote a decision attempt represents. The identity fields
 * come from the verified claims the route put on the decision; the assertion
 * carries the WebAuthn credential id when the approval was signed. Shared by
 * the registry and the durable/distributed layers so a vote looks the same
 * wherever it was cast.
 */
export function voteFromDecision(
  decision: ApprovalDecision,
  at: string,
): ApprovalVote {
  return {
    decision: decision.approved ? "approved" : "denied",
    at,
    ...(decision.subject !== undefined ? { subject: decision.subject } : {}),
    ...(decision.ids !== undefined ? { ids: decision.ids } : {}),
    ...(decision.tenant !== undefined ? { tenant: decision.tenant } : {}),
    ...(decision.scopes !== undefined ? { scopes: decision.scopes } : {}),
    ...(decision.capabilityLink === true ? { capabilityLink: true } : {}),
    ...(decision.service === true ? { service: true } : {}),
    ...(decision.by !== undefined ? { by: decision.by } : {}),
    ...(decision.signature !== undefined
      ? { assertion: { credentialId: decision.signature.credentialId } }
      : {}),
  };
}

/**
 * The optional quorum members a decorator must forward so a wrapped gate
 * stays a full {@link ApprovalRegistry}: the vote path and the progress hook.
 * Spread into every decorator's object literal.
 */
export function forwardQuorum(
  gate: ApprovalRegistry,
): Pick<
  ApprovalRegistry,
  "submitDecision" | "setProgressListener" | "settleWithVotes" | "syncVotes"
> {
  return {
    submitDecision: (id, decision) => gate.submitDecision(id, decision),
    ...(gate.setProgressListener !== undefined
      ? {
          setProgressListener: (listener: ApprovalProgressListener) =>
            gate.setProgressListener?.(listener),
        }
      : {}),
    ...(gate.settleWithVotes !== undefined
      ? {
          settleWithVotes: (
            id: string,
            decision: ApprovalDecision,
            votes: readonly ApprovalVote[],
          ) => gate.settleWithVotes?.(id, decision, votes) ?? false,
        }
      : {}),
    ...(gate.syncVotes !== undefined
      ? {
          syncVotes: (id: string, votes: readonly ApprovalVote[]) =>
            gate.syncVotes?.(id, votes) ?? false,
        }
      : {}),
  };
}

/**
 * The gate a side-effect-free run (shadow, replay) sees: every approval is
 * denied at once, so no reviewer is asked to approve an action that is only a
 * re-run, and the gated tool is never called. Everything else delegates.
 */
export function sideEffectFreeApprovalGate(
  gate: ApprovalRegistry,
): ApprovalRegistry {
  return {
    get enabled() {
      return gate.enabled;
    },
    get globalPatterns() {
      return gate.globalPatterns;
    },
    get serviceDefaultRule() {
      return gate.serviceDefaultRule;
    },
    get timeoutMs() {
      return gate.timeoutMs;
    },
    requires: (toolRef, nodeConfig) => gate.requires(toolRef, nodeConfig),
    request: async () => ({
      approved: false,
      reason:
        "Not requested: side effects are suppressed in shadow and replay runs.",
    }),
    resolve: (id, decision) => gate.resolve(id, decision),
    ...forwardQuorum(gate),
    listPending: () => gate.listPending(),
    listResolved: () => gate.listResolved(),
    getResolved: (id) => gate.getResolved(id),
  };
}

/** Deterministic JSON (sorted object keys) for argument fingerprints. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "undefined";
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(",")}}`;
}

/**
 * Top-level argument keys that carry the model's free-text explanation, not
 * the action itself (e.g. an ERP `update_record.reason`, shown on the card).
 * The model rephrases them on every retry, so they must not make an otherwise
 * identical write look like a new call (N-33 regression, 2026-11-30: a denied
 * `update_record` came back 3.3 s later with a reworded `reason`).
 */
const RATIONALE_ARG_KEYS: ReadonlySet<string> = new Set([
  "reason",
  "rationale",
  "justification",
]);

/** Arguments that identify the action: rationale keys removed (top level only). */
function actionArgs(args: unknown): unknown {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (!RATIONALE_ARG_KEYS.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

/** How long a human denial blocks an identical call in the same execution. */
const DENIAL_MEMORY_MS = 30 * 60 * 1000;
const DENIAL_MEMORY_CAP = 2000;

/**
 * Makes approvals idempotent per logical call — (executionId, tool, args),
 * where free-text rationale args (`reason`, …) do not count.
 *
 * One approval lets exactly one call run. Only a denial is shared.
 *
 * N-33: after a denial the model emitted the same write call three times in
 * one step; each became its own pending approval, so a user who had just said
 * "no" got three fresh cards and could approve exactly what they rejected.
 *
 *  - An identical call while one is pending waits for that decision without a
 *    card of its own. It never runs: a denial applies to it too, and an
 *    approval covers only the call the reviewer saw (its rationale args may
 *    differ from the joined call's).
 *  - An identical call after a human denial/timeout in the same execution is
 *    denied at once, without asking again.
 *
 * Calls without an executionId pass through unchanged.
 */
export function idempotentApprovalGate(
  gate: ApprovalRegistry,
  logger?: Logger,
): ApprovalRegistry {
  const inFlight = new Map<string, Promise<ApprovalDecision>>();
  const denied = new Map<string, { until: number; by?: string }>();
  const keyOf = (req: ApprovalRequest): string | undefined =>
    req.executionId === undefined || req.executionId === ""
      ? undefined
      : `${req.executionId}\u0000${req.tool}\u0000${stableJson(actionArgs(req.args ?? {}))}`;

  return {
    get enabled() {
      return gate.enabled;
    },
    get globalPatterns() {
      return gate.globalPatterns;
    },
    get serviceDefaultRule() {
      return gate.serviceDefaultRule;
    },
    get timeoutMs() {
      return gate.timeoutMs;
    },
    ...forwardQuorum(gate),
    requires: (toolRef, nodeConfig) => gate.requires(toolRef, nodeConfig),
    request(req, notify) {
      const key = keyOf(req);
      if (key === undefined) return gate.request(req, notify);
      const now = Date.now();
      const prior = denied.get(key);
      if (prior !== undefined) {
        if (prior.until > now) {
          logger?.info(
            "Approval not re-requested: identical call already denied",
            {
              tool: req.tool,
              executionId: req.executionId,
            },
          );
          return Promise.resolve({
            approved: false,
            reason:
              "This exact action was already declined by the user in this run. It was NOT executed and must not be requested again.",
            ...(prior.by !== undefined ? { by: prior.by } : {}),
          });
        }
        denied.delete(key);
      }
      const joined = inFlight.get(key);
      if (joined !== undefined) {
        logger?.info("Approval joined: identical call already pending", {
          tool: req.tool,
          executionId: req.executionId,
        });
        return joined.then((decision) =>
          decision.approved
            ? {
                approved: false,
                reason:
                  "An identical call in this run was approved and runs once. This duplicate was NOT executed; use the result of the other call.",
                ...(decision.by !== undefined ? { by: decision.by } : {}),
              }
            : decision,
        );
      }
      const p = gate.request(req, notify).then((decision) => {
        inFlight.delete(key);
        if (!decision.approved) {
          if (denied.size >= DENIAL_MEMORY_CAP) {
            const oldest = denied.keys().next().value;
            if (oldest !== undefined) denied.delete(oldest);
          }
          denied.set(key, {
            until: Date.now() + DENIAL_MEMORY_MS,
            ...(decision.by !== undefined ? { by: decision.by } : {}),
          });
        }
        return decision;
      });
      inFlight.set(key, p);
      // Never leave a stale entry behind on rejection.
      p.catch(() => inFlight.delete(key));
      return p;
    },
    resolve: (id, decision) => gate.resolve(id, decision),
    listPending: () => gate.listPending(),
    listResolved: () => gate.listResolved(),
    getResolved: (id) => gate.getResolved(id),
  };
}

class ApprovalRegistryImpl implements ApprovalRegistry {
  readonly enabled = true;
  private readonly waiters = new Map<string, Waiter>();
  /** Bounded log of recently-resolved decisions, for UI re-rendering. */
  private readonly resolvedLog = new Map<string, ResolvedApproval>();
  private static readonly RESOLVED_CAP = 500;
  /** Notified on every partial-quorum change (SSE `approval_progress`). */
  private progress: ApprovalProgressListener | undefined;

  constructor(
    readonly globalPatterns: readonly string[],
    readonly timeoutMs: number,
    private readonly logger?: Logger,
    /** Default rule for a call whose caller resolved none (ADR 0060 point 2). */
    readonly serviceDefaultRule: ApproverRule = serviceDefaultApproverRule(
      false,
    ),
  ) {}

  setProgressListener(listener: ApprovalProgressListener): void {
    this.progress = listener;
  }

  requires(
    toolRef: string,
    nodeConfig: Record<string, unknown> | undefined,
  ): boolean {
    return toolRequiresApproval(
      toolRef,
      nodeApprovalList(nodeConfig),
      this.globalPatterns,
    );
  }

  request(
    req: ApprovalRequest,
    notify?: ApprovalListener,
  ): Promise<ApprovalDecision> {
    const id = req.id ?? crypto.randomUUID();
    const effectiveTimeoutMs = req.timeoutMs ?? this.timeoutMs;
    const requestedMs = Date.now();
    // The gate auto-denies at requestedAt + effectiveTimeoutMs. Expose that as
    // expiresAt so clients count down to the REAL deadline (a per-rule
    // timeoutMs differs from the global one clients would otherwise assume).
    // A server-provided hint can only shorten it, never extend it.
    const gateExpiryMs = requestedMs + effectiveTimeoutMs;
    const hintMs =
      req.expiresAt !== undefined ? Date.parse(req.expiresAt) : Number.NaN;
    const expiresMs = Number.isFinite(hintMs)
      ? Math.min(hintMs, gateExpiryMs)
      : gateExpiryMs;
    // The effective rule travels with the pending record (WS05-T08). A caller
    // that resolved one (node + global + tool-authz + Gate via
    // resolveEffectiveRule) wins; otherwise the service default applies, so a
    // deployment without per-tool rules behaves exactly as before.
    const rule = effectiveRuleOf(req.rule, this.serviceDefaultRule);
    const pending: PendingApproval = {
      ...req,
      id,
      requestedAt: new Date(requestedMs).toISOString(),
      expiresAt: new Date(expiresMs).toISOString(),
      rule,
      ...(req.ruleSources !== undefined
        ? { ruleSources: req.ruleSources }
        : {
            ruleSources: [
              {
                origin: "service-default" as const,
                rule: this.serviceDefaultRule,
              },
            ],
          }),
      decisions: [],
    };

    return new Promise<ApprovalDecision>((resolve) => {
      const settle = (decision: ApprovalDecision): void => {
        const w = this.waiters.get(id);
        if (w === undefined) return; // already settled
        clearTimeout(w.timer);
        this.waiters.delete(id);
        this.retainResolved(pending, decision);
        resolve(decision);
      };

      const timer = setTimeout(() => {
        // A timeout before the quorum is a denial (ADR 0060 point 5). The
        // votes recorded so far stay in the evidence.
        this.logger?.warn("Approval timed out — auto-denying", {
          id,
          tool: req.tool,
          executionId: req.executionId,
          received: pending.decisions?.length ?? 0,
        });
        settle({
          approved: false,
          reason: `Approval timed out after ${effectiveTimeoutMs}ms — action denied.`,
          timedOut: true,
        });
      }, effectiveTimeoutMs);
      // Don't keep the event loop alive solely for a pending approval.
      if (typeof timer === "object" && "unref" in timer) {
        (timer as { unref: () => void }).unref();
      }

      this.waiters.set(id, { pending, resolve: settle, timer });
      this.logger?.info("Approval requested", {
        id,
        tool: req.tool,
        nodeId: req.nodeId,
        executionId: req.executionId,
      });
      if (notify !== undefined) {
        try {
          notify(pending);
        } catch {
          /* listener must never break the request path */
        }
      }
    });
  }

  resolve(id: string, decision: ApprovalDecision): boolean {
    const w = this.waiters.get(id);
    if (w === undefined) return false;
    this.logger?.info("Approval resolved", {
      id,
      approved: decision.approved,
      by: decision.by,
    });
    w.resolve(decision);
    return true;
  }

  /**
   * Settle with the cluster's votes: the votes replace the local list (the
   * distributed mirror is the source of truth for who voted), so the
   * retained evidence shows every approver with their time.
   */
  settleWithVotes(
    id: string,
    decision: ApprovalDecision,
    votes: readonly ApprovalVote[],
  ): boolean {
    const w = this.waiters.get(id);
    if (w === undefined) return false;
    w.pending.decisions = [...votes];
    w.resolve(decision);
    return true;
  }

  syncVotes(id: string, votes: readonly ApprovalVote[]): boolean {
    const w = this.waiters.get(id);
    if (w === undefined) return false;
    w.pending.decisions = [...votes];
    return true;
  }

  /**
   * Admit one vote under the pending rule (ADR 0060 point 9). The pure
   * quorum logic decides whether the vote settles the approval, is only
   * recorded (partial quorum), or is refused with the status the route must
   * answer. Signatures are enforced by the signed gate wrapping this one.
   */
  async submitDecision(
    id: string,
    decision: ApprovalDecision,
  ): Promise<ApprovalDecisionOutcome> {
    const w = this.waiters.get(id);
    if (w === undefined) return { status: "unknown" };
    const pending = w.pending;
    const rule = pending.rule ?? { approvers: "self" as const, scopes: [] };
    const requester = approvalRequesterOf(pending);
    const decisions = pending.decisions ?? [];
    const vote = voteFromDecision(decision, new Date().toISOString());
    const acceptance = acceptVote({ rule, requester, decisions }, vote);
    if (!acceptance.accepted) {
      this.logger?.warn("Approval decision refused", {
        id,
        code: acceptance.code,
        tool: pending.tool,
      });
      return {
        status: "rejected",
        httpStatus: acceptance.httpStatus,
        code: acceptance.code,
        message: approvalRejectionMessage(acceptance.code),
      };
    }
    const { outcome } = acceptance;
    if (outcome.state === "pending") {
      pending.decisions = [...decisions, vote];
      const summary = { received: outcome.received, needed: outcome.needed };
      if (this.progress !== undefined) {
        try {
          this.progress(pending, summary);
        } catch {
          /* a listener must never break the decision path */
        }
      }
      return { status: "recorded", ...summary };
    }
    const approved = outcome.state === "approved";
    // The settling vote is evidence too: append it before the settle so the
    // retained record (and the receipt built from it) shows EVERY decider
    // with their time, not just the earlier partial-quorum votes.
    pending.decisions = [...decisions, vote];
    w.resolve({
      approved,
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      ...(decision.signature !== undefined
        ? { signature: decision.signature }
        : {}),
      ...(decision.by !== undefined ? { by: decision.by } : {}),
      ...(approved
        ? {}
        : {
            reason:
              decision.reason ??
              "A reviewer denied this action. It was NOT executed and must not be retried.",
          }),
    });
    this.logger?.info("Approval settled by quorum", {
      id,
      approved,
      received: outcome.received,
      needed: outcome.needed,
      by: decision.by,
    });
    return {
      status: "settled",
      approved,
      received: outcome.received,
      needed: outcome.needed,
    };
  }

  listPending(): PendingApproval[] {
    return [...this.waiters.values()]
      .map((w) => w.pending)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  getResolved(id: string): ResolvedApproval | undefined {
    return this.resolvedLog.get(id);
  }

  listResolved(): ResolvedApproval[] {
    return [...this.resolvedLog.values()].sort((a, b) =>
      b.decidedAt.localeCompare(a.decidedAt),
    );
  }

  /** Records a settled decision in the bounded log (drops the oldest at cap). */
  private retainResolved(
    pending: PendingApproval,
    decision: ApprovalDecision,
  ): void {
    if (this.resolvedLog.size >= ApprovalRegistryImpl.RESOLVED_CAP) {
      const oldest = this.resolvedLog.keys().next().value;
      if (oldest !== undefined) this.resolvedLog.delete(oldest);
    }
    // Evidence (ADR 0060 point 7): the rule that applied, where it came from,
    // and every decision that was cast with its time — including a timeout,
    // which keeps the partial quorum that never settled. A plain (non-quorum)
    // settle carries its decision only on `decision`, so a single vote is
    // synthesised from it — except for the timeout auto-deny, where nobody
    // voted and the `timedOut` flag is the evidence.
    const recorded = pending.decisions ?? [];
    const allDecisions =
      recorded.length > 0
        ? recorded
        : decision.timedOut === true
          ? undefined
          : [voteFromDecision(decision, new Date().toISOString())];
    const requester = approvalRequesterOf(pending);
    this.resolvedLog.set(pending.id, {
      id: pending.id,
      approved: decision.approved,
      tool: pending.tool,
      nodeId: pending.nodeId,
      executionId: pending.executionId,
      ...(pending.ownerKey !== undefined ? { ownerKey: pending.ownerKey } : {}),
      args: pending.args,
      ...(decision.signature !== undefined
        ? { signature: decision.signature }
        : {}),
      ...(decision.by !== undefined ? { by: decision.by } : {}),
      ...(decision.timedOut === true ? { timedOut: true } : {}),
      requestedAt: pending.requestedAt,
      decidedAt: new Date().toISOString(),
      ...(pending.rule !== undefined ? { rule: pending.rule } : {}),
      ...(pending.ruleSources !== undefined
        ? { ruleSources: pending.ruleSources }
        : {}),
      ...(allDecisions !== undefined ? { decisions: allDecisions } : {}),
      requester,
    });
  }
}

export interface ApprovalGateConfig {
  enabled?: boolean;
  /** Tool patterns that always require approval (full ref, bare, `server/*`, `*`). */
  requireApprovalTools?: string[];
  /** Auto-deny after this many ms with no human decision. Default 30000 (30 s). */
  timeoutMs?: number;
  /**
   * Service default rule (ADR 0060 point 2) — derived by the caller from
   * `APPROVAL_REQUIRE_DIFFERENT_APPROVER` via
   * {@link serviceDefaultApproverRule}. Applies to every gated call whose
   * caller resolved no explicit rule. Default `self`.
   */
  serviceDefaultRule?: ApproverRule;
}

/**
 * Builds an {@link ApprovalRegistry}, or undefined when disabled. Enabled
 * whenever `enabled` is true OR a non-empty global tool list is configured.
 */
export function createApprovalGate(
  config: ApprovalGateConfig,
  logger?: Logger,
): ApprovalRegistry | undefined {
  const patterns = config.requireApprovalTools ?? [];
  if (config.enabled !== true && patterns.length === 0) return undefined;
  const timeoutMs = config.timeoutMs ?? 30_000;
  logger?.info("Human-in-the-loop approval gate enabled", {
    globalPatterns: patterns,
    timeoutMs,
    serviceDefault: config.serviceDefaultRule?.approvers ?? "self",
  });
  return new ApprovalRegistryImpl(
    patterns,
    timeoutMs,
    logger,
    config.serviceDefaultRule,
  );
}

/** Re-exported so callers can build the service default without importing the
 * rule module twice. */
export { quorumSummary, serviceDefaultApproverRule };
