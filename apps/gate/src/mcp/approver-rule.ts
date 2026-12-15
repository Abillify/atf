// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Approver rule per tool on the Gate (`src/mcp/approver-rule.ts`, ADR 0060).
 *
 * Mirror of the Runtime's `graph/approver-rule.ts` / `graph/approver-quorum.ts`
 * semantics, shaped for Gate identities: the requester is the `approvalOwner`
 * hash stored on the pending entry, a resolver is identified by the same hash
 * of its VERIFIED auth context — never by a body field. The strictest
 * declaration wins (`self` < `other` < `{min:2}` < …) and the scopes of all
 * contributing declarations are required together; the service-level
 * `requireDifferentApprover` is the default rule (ADR 0060 point 2), so a
 * Gate without per-rule configuration behaves exactly as before.
 *
 * Everything here is pure — no I/O, no store access — so the fold and the
 * admission checks are unit-testable and reusable by the stateless router,
 * the pending-approval stores (the Redis variant re-runs the same fold inside
 * a Lua script) and receipt checking. No `any` at module boundaries.
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// Rule model (ADR 0060 point 1)
// ---------------------------------------------------------------------------

/** `self` | `other` | `{ min: n }` — who may satisfy the approval. */
export const GateApproversSchema = z.union([
  z.literal("self"),
  z.literal("other"),
  z.object({ min: z.number().int().min(2).max(5) }).strict(),
]);

export type GateApprovers = z.infer<typeof GateApproversSchema>;

/** One declaration: who approves, plus an optional required scope. */
export const GateApproverRuleSchema = z
  .object({
    approvers: GateApproversSchema,
    scope: z.string().min(1).optional(),
  })
  .strict();

export type GateApproverRule = z.infer<typeof GateApproverRuleSchema>;

/** The combined rule stored on a pending approval and evaluated on votes. */
export interface GateEffectiveRule {
  approvers: GateApprovers;
  /** All contributing scopes, required together. Sorted for stable evidence. */
  scopes: string[];
}

export const GateEffectiveRuleSchema = z
  .object({
    approvers: GateApproversSchema,
    scopes: z.array(z.string().min(1)).default([]),
  })
  .strict();

/** Strictness order as a number: `self`=0, `other`=1, `{min:n}`=n. */
export function gateRuleRank(rule: { approvers: GateApprovers }): number {
  if (rule.approvers === "self") return 0;
  if (rule.approvers === "other") return 1;
  return rule.approvers.min;
}

/** Approving votes the rule needs in total. */
export function gateQuorumNeeded(approvers: GateApprovers): number {
  if (approvers === "self" || approvers === "other") return 1;
  return approvers.min;
}

/**
 * Combine every declaration matching a gated call into the effective rule:
 * the strictest `approvers` wins, the scopes of ALL declarations are required
 * together (ADR 0060 point 3). The service default (the
 * `requireDifferentApprover` switch, ADR 0060 point 2) always participates,
 * so a tool without any per-rule declaration behaves exactly as the switch
 * did: `self` off, `other` (+ the approver scope) on.
 */
export function combineGateApproverRules(input: {
  /** The matched policy rule's `approval.approvers` declaration, if any. */
  own?: GateApproverRule | undefined;
  /** The rule the caller (e.g. the Runtime) transmitted for this call, if any. */
  transmitted?: GateEffectiveRule | undefined;
  /** Service default from `policies.approval.requireDifferentApprover`. */
  requireDifferentApprover: boolean;
  /** Scope the service default `other` requires. */
  approverScope: string;
}): GateEffectiveRule {
  const declarations: GateApproverRule[] = [];
  if (input.own !== undefined) declarations.push(input.own);
  if (input.transmitted !== undefined)
    declarations.push({ approvers: input.transmitted.approvers });
  declarations.push(
    input.requireDifferentApprover
      ? { approvers: "other", scope: input.approverScope }
      : { approvers: "self" },
  );
  let best = declarations[0] as GateApproverRule;
  const scopes = new Set<string>();
  for (const scope of input.transmitted?.scopes ?? []) scopes.add(scope);
  for (const declaration of declarations) {
    if (gateRuleRank(declaration) > gateRuleRank(best)) best = declaration;
    if (declaration.scope !== undefined) scopes.add(declaration.scope);
  }
  return { approvers: best.approvers, scopes: [...scopes].sort() };
}

/**
 * Parse the rule a caller transmits in request metadata
 * (`transaction/requiredApproverRule`, a JSON string or object). Invalid or
 * absent input yields `undefined` — a malformed transmission never widens who
 * may approve; the Gate then applies its own rule (fail closed to the
 * stricter of what it can verify).
 */
export function parseTransmittedApproverRule(
  value: unknown,
): GateEffectiveRule | undefined {
  let candidate: unknown = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return undefined;
    }
  }
  const parsed = GateEffectiveRuleSchema.safeParse(candidate);
  return parsed.success ? { approvers: parsed.data.approvers, scopes: parsed.data.scopes } : undefined;
}

/** The `_meta` key the Runtime uses to transmit its required rule (WS05-T21). */
export const REQUIRED_APPROVER_RULE_META_KEY = "transaction/requiredApproverRule";

// ---------------------------------------------------------------------------
// Votes and the quorum fold (ADR 0060 points 4, 5, 9)
// ---------------------------------------------------------------------------

/** One recorded decision on a pending approval. */
export interface GateApprovalVote {
  /** `approvalOwner` hash of the resolver — the stable verified-principal key. */
  key: string;
  /** Verified subject (display/audit only; the key decides). */
  subject: string;
  tenant: string;
  /** Scopes the resolver held at decision time. */
  scopes: string[];
  decision: "approved" | "denied";
  /** ISO-8601 time of this decision. */
  at: string;
}

/** How many distinct eligible approvals counted and what the rule needs. */
export interface GateQuorumOutcome {
  state: "pending" | "approved" | "denied";
  needed: number;
  received: number;
  counted: string[];
}

/**
 * Fold the recorded votes in order: the first denial ends it (deny-wins,
 * ADR 0060 point 5); approvals count once per principal key until the quorum
 * is reached. Only admitted votes are ever stored (the router refuses
 * ineligible ones before recording), so the fold is defence-in-depth: a
 * replicated or hand-built list can never over-count.
 */
export function evaluateGateQuorum(
  rule: GateEffectiveRule,
  decisions: readonly GateApprovalVote[],
): GateQuorumOutcome {
  const needed = gateQuorumNeeded(rule.approvers);
  const counted: string[] = [];
  for (const vote of decisions) {
    if (vote.decision === "denied")
      return { state: "denied", needed, received: counted.length, counted };
    if (counted.includes(vote.key)) continue;
    counted.push(vote.key);
    if (counted.length >= needed)
      return { state: "approved", needed, received: counted.length, counted };
  }
  return { state: "pending", needed, received: counted.length, counted };
}

// ---------------------------------------------------------------------------
// Vote admission on Gate identities (ADR 0060 point 4)
// ---------------------------------------------------------------------------

/** Why a resolver may not cast this decision (HTTP status in parentheses). */
export type GateVoteRejection =
  /** 404 — under `self` only the requester resolves; others do not see it. */
  | "not_visible"
  /** 403 — the requester may not approve its own request under `other`/`min`. */
  | "self_not_allowed"
  /** 403 — a scope of the effective rule is missing. */
  | "missing_scope";

/**
 * Whether the resolver may record this decision. Identity is the verified
 * `approvalOwner` hash compared to the entry's owner hash — never a body
 * field. Denials are fail-closed: the requester may refuse its own request
 * and no scope is needed to refuse; only the tenant check (in the router,
 * before this call) applies.
 */
export function admitGateVote(
  rule: GateEffectiveRule,
  entry: { owner: string },
  resolver: { key: string; scopes: readonly string[] },
  decision: "approved" | "denied",
): GateVoteRejection | undefined {
  if (rule.approvers === "self") {
    // Pre-ADR-0060 `requireDifferentApprover: false` semantics: only the
    // requester (the owner hash) resolves; anyone else does not see it.
    return resolver.key === entry.owner ? undefined : "not_visible";
  }
  if (resolver.key === entry.owner) {
    // The requester may still refuse its own request (deny-wins), but never
    // approve it under `other` or `{min:n}`.
    return decision === "denied" ? undefined : "self_not_allowed";
  }
  for (const scope of rule.scopes) {
    if (!resolver.scopes.includes(scope)) return "missing_scope";
  }
  return undefined;
}
