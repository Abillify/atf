// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Approver quorum resolution (`src/graph/approver-quorum.ts`, ADR 0060)
 *
 * A pending approval with a per-tool approver rule (see `approver-rule.ts`)
 * is no longer settled by a single decision: under `other` or `{ min: n }`
 * it accumulates votes until the quorum is reached, the first eligible denial
 * ends it immediately, and a timeout without quorum is a denial (ADR 0060
 * point 5). This module holds that logic in one pure function so the Runtime
 * gate, the Redis-backed distributed registry (same evaluation, applied
 * atomically inside a Lua script) and `atf-verify` (receipt checking) all
 * answer the same question the same way. No I/O, no config reads.
 *
 * Identity rules (ADR 0060 point 4), enforced here and nowhere else:
 *   - Requester and approver are compared by VERIFIED subject and tenant —
 *     the caller passes only what an auth layer verified, never a body field.
 *   - A principal counts once, keyed by its verified subject.
 *   - An approver without a verified subject (the one-click capability link,
 *     the unauthenticated open plane) satisfies only `self`.
 *   - A service identity (the Runtime relaying to a Gate, an integration
 *     key) is never an approver, not even under `self`.
 *
 * No `any` at module boundaries. The WebAuthn assertion is carried as an
 * opaque `{ credentialId }` so this module stays free of the signature
 * verifier's types — verification happens before a vote is admitted.
 */

import type { EffectiveApproverRule } from "./approver-rule.js";

// ---------------------------------------------------------------------------
// Identities and votes
// ---------------------------------------------------------------------------

/**
 * Who opened an approval, as far as verified identity knows it. `subject` is
 * the stable verified-subject hash (`approvalSubjectFields`); `ids` are the
 * verified raw identifiers (subject id, e-mail) as recorded on the request.
 * Both are optional: a requester with no verified identity proves nothing, so
 * no approver can be proven distinct from it (matching the pre-ADR-0060
 * four-eyes behaviour, where an unknown requester never blocked a decision).
 */
export interface ApprovalRequester {
	readonly subject?: string;
	readonly ids?: readonly string[];
	readonly tenant?: string;
}

/**
 * The verified identity behind one decision attempt. Only ever built by a
 * route from what the auth middleware verified — never from the request body.
 * `capabilityLink` marks the one-click approval link (a bearer-less
 * capability token); `service` marks a service/integration identity.
 */
export interface ApproverIdentity {
	/** Verified-subject hash in the same space as {@link ApprovalRequester.subject}. */
	readonly subject?: string;
	/** Verified raw identifiers (sub, e-mail), lowercased. */
	readonly ids?: readonly string[];
	readonly tenant?: string;
	/** Authority strings the principal holds (OIDC groups/roles) — for `scope`. */
	readonly scopes?: readonly string[];
	/** One-click capability link: satisfies `self` only (ADR 0060 point 4). */
	readonly capabilityLink?: boolean;
	/** Service identity (relay, integration key): never an approver. */
	readonly service?: boolean;
}

/** One recorded decision on a pending approval (ADR 0060 point 9 state). */
export interface ApprovalVote {
	/** Verified-subject hash of the decider, when a verified identity decided. */
	readonly subject?: string;
	/** Verified raw identifiers of the decider, lowercased. */
	readonly ids?: readonly string[];
	readonly tenant?: string;
	/** Authority strings the decider held — needed to re-check `scope` later. */
	readonly scopes?: readonly string[];
	readonly decision: "approved" | "denied";
	/** ISO-8601 time of this decision (per-approver time, ADR 0060 point 7). */
	readonly at: string;
	/** WebAuthn credential that signed this vote, when signatures are required. */
	readonly assertion?: { readonly credentialId: string };
	/** One-click capability link: satisfies `self` only (ADR 0060 point 4). */
	readonly capabilityLink?: boolean;
	/** Service identity (relay, integration key): never an approver. */
	readonly service?: boolean;
	/** Display name for the audit trail. */
	readonly by?: string;
	/** How the decision arrived (chat / control / link / open / system). */
	readonly via?: string;
}

// ---------------------------------------------------------------------------
// Eligibility (ADR 0060 points 1, 4)
// ---------------------------------------------------------------------------

/** True when the two identities are provably the same verified principal. */
function samePrincipal(
	a: { subject?: string; ids?: readonly string[] },
	b: { subject?: string; ids?: readonly string[] },
): boolean {
	if (a.subject !== undefined && a.subject === b.subject) return true;
	const aIds = a.ids ?? [];
	const bIds = b.ids ?? [];
	return bIds.some((id) => aIds.includes(id));
}

/**
 * Stable dedup key for a principal: the verified-subject hash, else the first
 * verified raw id, else the anonymous marker. A principal counts once under
 * this key however many tokens it holds (ADR 0060 point 4).
 */
export function principalKey(identity: {
	subject?: string;
	ids?: readonly string[];
}): string {
	if (identity.subject !== undefined) return identity.subject;
	const first = (identity.ids ?? [])[0];
	return first ?? "__anonymous__";
}

/** Why an identity may not cast an approving vote (403 reasons, T09/T10). */
export type ApproverRejection =
	| "service_identity"
	| "sign_in_required"
	| "self_not_allowed"
	| "wrong_tenant"
	| "missing_scope";

/**
 * Whether an identity may cast an APPROVING vote under the rule. Denials are
 * checked separately ({@link denialEligible}) — refusing is fail-closed and
 * needs no scope.
 */
export function approverRejection(
	rule: EffectiveApproverRule,
	requester: ApprovalRequester,
	identity: ApproverIdentity,
): ApproverRejection | undefined {
	// A service identity never approves — not even `self` (ADR 0060 point 4).
	if (identity.service === true) return "service_identity";
	const needsOther = rule.approvers !== "self";
	const hasVerifiedSubject =
		identity.subject !== undefined || (identity.ids?.length ?? 0) > 0;
	if (needsOther) {
		// Capability links and unauthenticated planes satisfy only `self`.
		if (identity.capabilityLink === true || !hasVerifiedSubject)
			return "sign_in_required";
		if (requester.subject !== undefined || (requester.ids?.length ?? 0) > 0) {
			if (samePrincipal(requester, identity)) return "self_not_allowed";
		}
		// Tenant equality is provable only when both sides carry a verified tenant.
		if (
			requester.tenant !== undefined &&
			identity.tenant !== undefined &&
			requester.tenant !== identity.tenant
		)
			return "wrong_tenant";
	}
	// All scopes of the effective rule are required together (point 3).
	const held = identity.scopes;
	for (const scope of rule.scopes) {
		if (held === undefined || !held.includes(scope)) return "missing_scope";
	}
	return undefined;
}

/**
 * Whether a denial counts. Fail-closed is never gated on scope or four-eyes:
 * any principal of the same verified tenant (or an unprovable tenant) may
 * refuse, including the requester. A service identity may still not act as a
 * human approver channel — its relayed denials arrive through the settle path
 * (`resolve`), not as votes.
 */
export function denialEligible(
	requester: ApprovalRequester,
	identity: ApproverIdentity,
): boolean {
	if (identity.service === true) return false;
	return !(
		requester.tenant !== undefined &&
		identity.tenant !== undefined &&
		requester.tenant !== identity.tenant
	);
}

// ---------------------------------------------------------------------------
// Quorum evaluation (pure fold over the recorded votes)
// ---------------------------------------------------------------------------

/** How many approving votes the rule needs at all. */
export function quorumNeeded(
	approvers: EffectiveApproverRule["approvers"],
): number {
	if (approvers === "self" || approvers === "other") return 1;
	return approvers.min;
}

/** The outcome of {@link evaluateQuorum}. */
export interface QuorumOutcome {
	/** `pending` until the quorum is reached or a denial/timeout settles it. */
	state: "pending" | "approved" | "denied";
	/** Approvals the rule needs in total. */
	needed: number;
	/** Distinct eligible approvals counted so far (0 while pending). */
	received: number;
	/** Keys of the counted approvers (evidence, dedup). */
	counted: string[];
	/** Set when denied: the denial that ended it. */
	deniedBy?: ApprovalVote;
	/** Set when denied by timeout without quorum. */
	timedOut?: boolean;
}

/**
 * Fold the recorded votes in order: the first eligible denial ends it
 * (deny-wins, ADR 0060 point 5); eligible approvals count once per principal
 * key until the quorum is reached. Votes are expected to have been admitted
 * by {@link acceptVote} (or the Redis equivalent), which enforces the same
 * eligibility — the checks here are defence-in-depth, so a hand-built or
 * replicated vote list can never over-count.
 */
export function evaluateQuorum(
	rule: EffectiveApproverRule,
	requester: ApprovalRequester,
	decisions: readonly ApprovalVote[],
	timedOut: boolean = false,
): QuorumOutcome {
	const needed = quorumNeeded(rule.approvers);
	const counted: string[] = [];
	for (const vote of decisions) {
		if (vote.decision === "denied") {
			if (denialEligible(requester, vote)) {
				return {
					state: "denied",
					needed,
					received: counted.length,
					counted,
					deniedBy: vote,
				};
			}
			continue;
		}
		const rejection = approverRejection(rule, requester, vote);
		if (rejection !== undefined) continue;
		const key = principalKey(vote);
		if (counted.includes(key)) continue;
		counted.push(key);
		if (counted.length >= needed) {
			return { state: "approved", needed, received: counted.length, counted };
		}
	}
	if (timedOut) {
		return {
			state: "denied",
			needed,
			received: counted.length,
			counted,
			timedOut: true,
		};
	}
	return { state: "pending", needed, received: counted.length, counted };
}

// ---------------------------------------------------------------------------
// Vote admission (the 403/409 semantics of the decision routes, T09/T15)
// ---------------------------------------------------------------------------

/** Why a decision attempt was refused (HTTP status in parentheses). */
export type VoteRejectionCode =
	| ApproverRejection
	| "duplicate_vote"
	| "signature_required";

export type VoteAcceptance =
	| { accepted: true; outcome: QuorumOutcome }
	| { accepted: false; httpStatus: 403 | 409; code: VoteRejectionCode };

/**
 * Admit one decision attempt over the votes recorded so far.
 *
 * - A principal that already voted (either way) is refused with 409 — a
 *   duplicate vote "counts once, is rejected with 409" (plan WS05-T09).
 * - An approving vote from an ineligible identity is refused with 403
 *   ({@link approverRejection}); the confirmation page turns that into
 *   "requires sign-in" for the capability link (ADR 0060 point 4).
 * - Where signatures are required, every approving vote must carry its own
 *   assertion ({@link requireSignature}); the assertion itself is verified
 *   by the caller before admission.
 * - Denials are fail-closed: any same-tenant principal may deny (403 only on
 *   a provably foreign tenant or a service identity).
 */
export function acceptVote(
	inputs: {
		rule: EffectiveApproverRule;
		requester: ApprovalRequester;
		decisions: readonly ApprovalVote[];
		/** True when the deployment requires signed approvals (ADR 0055). */
		requireSignature?: boolean;
	},
	vote: ApprovalVote,
): VoteAcceptance {
	const current = evaluateQuorum(
		inputs.rule,
		inputs.requester,
		inputs.decisions,
	);
	if (current.state !== "pending") {
		// Settled between listing and deciding — the route answers 409.
		return {
			accepted: false,
			httpStatus: 409,
			code: "duplicate_vote",
		};
	}
	const key = principalKey(vote);
	const alreadyVoted = inputs.decisions.some((d) => principalKey(d) === key);
	if (alreadyVoted) {
		return { accepted: false, httpStatus: 409, code: "duplicate_vote" };
	}
	if (vote.decision === "approved") {
		const rejection = approverRejection(inputs.rule, inputs.requester, vote);
		if (rejection !== undefined) {
			return { accepted: false, httpStatus: 403, code: rejection };
		}
		if (inputs.requireSignature === true && vote.assertion === undefined) {
			return { accepted: false, httpStatus: 403, code: "signature_required" };
		}
	} else if (!denialEligible(inputs.requester, vote)) {
		return { accepted: false, httpStatus: 403, code: "wrong_tenant" };
	}
	const outcome = evaluateQuorum(inputs.rule, inputs.requester, [
		...inputs.decisions,
		vote,
	]);
	return { accepted: true, outcome };
}

/**
 * The `required` / `received` view of a pending approval for the APIs and the
 * inbox ("1 of 2", ADR 0060 Consequences).
 */
export function quorumSummary(
	rule: EffectiveApproverRule,
	requester: ApprovalRequester,
	decisions: readonly ApprovalVote[],
): { needed: number; received: number } {
	const outcome = evaluateQuorum(rule, requester, decisions);
	return { needed: outcome.needed, received: outcome.received };
}
