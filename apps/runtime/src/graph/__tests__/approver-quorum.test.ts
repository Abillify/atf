// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for the pure approver-quorum logic (ADR 0060, WS05-T09/T10/T11).
 * Covers: deny-wins, `self` (requester may confirm), `other` (a distinct
 * same-tenant principal with the scope), `{ min: n }` (n distinct non-requester
 * subjects, duplicate vote refused with 409), timeout-without-quorum as denial,
 * the capability link satisfying only `self`, service identities never
 * approving, per-approver signature requirement, and the scope union.
 */

import { describe, expect, it } from "bun:test";
import {
	type ApprovalRequester,
	type ApprovalVote,
	type ApproverIdentity,
	acceptVote,
	approverRejection,
	evaluateQuorum,
	principalKey,
	quorumNeeded,
	quorumSummary,
} from "../approver-quorum.js";
import type { EffectiveApproverRule } from "../approver-rule.js";

const selfRule: EffectiveApproverRule = { approvers: "self", scopes: [] };
const otherRule: EffectiveApproverRule = { approvers: "other", scopes: [] };
const min2Rule: EffectiveApproverRule = { approvers: { min: 2 }, scopes: [] };
const min3Rule: EffectiveApproverRule = { approvers: { min: 3 }, scopes: [] };
const scopedOther: EffectiveApproverRule = {
	approvers: "other",
	scopes: ["approvals:finance"],
};
const scopedMin2: EffectiveApproverRule = {
	approvers: { min: 2 },
	scopes: ["approvals:finance", "approvals:payments"],
};

/** A requester with a verified identity (subject + tenant). */
const requester: ApprovalRequester = {
	subject: "req-subject",
	ids: ["requester@example.com"],
	tenant: "tenant-a",
};
/** A requester with no verified identity at all. */
const anonRequester: ApprovalRequester = {};

function vote(
	over: Partial<ApprovalVote> & { decision: "approved" | "denied" },
): ApprovalVote {
	return { at: "2026-12-13T12:00:00.000Z", ...over };
}
const approve = (
	over: Partial<ApproverIdentity> & Partial<ApprovalVote>,
): ApprovalVote => vote({ decision: "approved", ...over });
const deny = (over: Partial<ApproverIdentity> = {}): ApprovalVote =>
	vote({ decision: "denied", ...over });

/** A distinct verified principal in the requester's tenant. */
const colleague = (n: string): ApproverIdentity => ({
	subject: `sub-${n}`,
	ids: [`${n}@example.com`],
	tenant: "tenant-a",
});

describe("quorumNeeded", () => {
	it("needs one for self and other, n for {min:n}", () => {
		expect(quorumNeeded("self")).toBe(1);
		expect(quorumNeeded("other")).toBe(1);
		expect(quorumNeeded({ min: 2 })).toBe(2);
		expect(quorumNeeded({ min: 5 })).toBe(5);
	});
});

describe("principalKey", () => {
	it("prefers the verified subject, then a raw id, then anonymous", () => {
		expect(principalKey({ subject: "s", ids: ["a@x"] })).toBe("s");
		expect(principalKey({ ids: ["a@x"] })).toBe("a@x");
		expect(principalKey({})).toBe("__anonymous__");
	});
});

describe("evaluateQuorum — self", () => {
	it("the requester's own approval settles it", () => {
		const out = evaluateQuorum(selfRule, requester, [
			approve({ subject: "req-subject", ids: ["requester@example.com"] }),
		]);
		expect(out.state).toBe("approved");
		expect(out.received).toBe(1);
	});
	it("an anonymous approval settles a self rule (no identity needed)", () => {
		const out = evaluateQuorum(selfRule, anonRequester, [approve({})]);
		expect(out.state).toBe("approved");
	});
	it("stays pending with no votes", () => {
		expect(evaluateQuorum(selfRule, requester, []).state).toBe("pending");
	});
});

describe("evaluateQuorum — other", () => {
	it("a distinct same-tenant principal settles it", () => {
		const out = evaluateQuorum(otherRule, requester, [
			approve(colleague("rev1")),
		]);
		expect(out.state).toBe("approved");
	});
	it("the requester's own approval does NOT count", () => {
		const out = evaluateQuorum(otherRule, requester, [
			approve({ subject: "req-subject", ids: ["requester@example.com"] }),
		]);
		expect(out.state).toBe("pending");
		expect(out.received).toBe(0);
	});
	it("an anonymous approval does NOT count (satisfies self only)", () => {
		const out = evaluateQuorum(otherRule, requester, [approve({})]);
		expect(out.state).toBe("pending");
	});
	it("a capability-link approval does NOT count", () => {
		const out = evaluateQuorum(otherRule, requester, [
			approve({ ...colleague("rev1"), capabilityLink: true }),
		]);
		expect(out.state).toBe("pending");
	});
	it("a different tenant does NOT count", () => {
		const out = evaluateQuorum(otherRule, requester, [
			approve({ subject: "sub-x", ids: ["x@y"], tenant: "tenant-b" }),
		]);
		expect(out.state).toBe("pending");
	});
	it("a service identity never counts", () => {
		const out = evaluateQuorum(otherRule, requester, [
			approve({ ...colleague("svc"), service: true }),
		]);
		expect(out.state).toBe("pending");
	});
});

describe("evaluateQuorum — scope", () => {
	it("requires every scope of the effective rule", () => {
		const partial = evaluateQuorum(scopedOther, requester, [
			approve({ ...colleague("rev1"), scopes: ["approvals:unrelated"] }),
		]);
		expect(partial.state).toBe("pending");
		const full = evaluateQuorum(scopedOther, requester, [
			approve({
				...colleague("rev1"),
				scopes: ["approvals:finance", "approvals:payments", "extra"],
			}),
		]);
		expect(full.state).toBe("approved");
	});
	it("two principals each holding one scope do NOT combine", () => {
		const out = evaluateQuorum(scopedMin2, requester, [
			approve({ ...colleague("a"), scopes: ["approvals:finance"] }),
			approve({ ...colleague("b"), scopes: ["approvals:payments"] }),
		]);
		expect(out.state).toBe("pending");
	});
});

describe("evaluateQuorum — {min:n}", () => {
	it("needs n distinct non-requester subjects", () => {
		const one = evaluateQuorum(min2Rule, requester, [approve(colleague("a"))]);
		expect(one.state).toBe("pending");
		expect(one.received).toBe(1);
		const two = evaluateQuorum(min2Rule, requester, [
			approve(colleague("a")),
			approve(colleague("b")),
		]);
		expect(two.state).toBe("approved");
		expect(two.received).toBe(2);
		expect(two.counted).toHaveLength(2);
	});
	it("the same subject twice counts once", () => {
		const out = evaluateQuorum(min2Rule, requester, [
			approve(colleague("a")),
			approve(colleague("a")),
		]);
		expect(out.state).toBe("pending");
		expect(out.received).toBe(1);
	});
	it("the requester never counts toward the quorum", () => {
		const out = evaluateQuorum(min2Rule, requester, [
			approve({ subject: "req-subject", ids: ["requester@example.com"] }),
			approve(colleague("a")),
		]);
		expect(out.state).toBe("pending");
		expect(out.received).toBe(1);
	});
	it("min:3 needs three distinct principals", () => {
		const two = evaluateQuorum(min3Rule, requester, [
			approve(colleague("a")),
			approve(colleague("b")),
		]);
		expect(two.state).toBe("pending");
		const three = evaluateQuorum(min3Rule, requester, [
			approve(colleague("a")),
			approve(colleague("b")),
			approve(colleague("c")),
		]);
		expect(three.state).toBe("approved");
	});
});

describe("evaluateQuorum — deny wins (ADR 0060 point 5)", () => {
	it("an eligible denial ends it even before the quorum", () => {
		const out = evaluateQuorum(min3Rule, requester, [
			approve(colleague("a")),
			deny(colleague("b")),
		]);
		expect(out.state).toBe("denied");
		expect(out.deniedBy?.subject).toBe("sub-b");
	});
	it("the requester may deny their own approval", () => {
		const out = evaluateQuorum(otherRule, requester, [
			deny({ subject: "req-subject", ids: ["requester@example.com"] }),
		]);
		expect(out.state).toBe("denied");
	});
	it("a denial from a foreign tenant does not count", () => {
		const out = evaluateQuorum(otherRule, requester, [
			deny({ subject: "x", ids: ["x@y"], tenant: "tenant-b" }),
			approve(colleague("a")),
		]);
		expect(out.state).toBe("approved");
	});
	it("a denial after the quorum was already reached is not reached (approved first)", () => {
		// Fold order matters: the approval that reaches the quorum settles first.
		const out = evaluateQuorum(otherRule, requester, [
			approve(colleague("a")),
			deny(colleague("b")),
		]);
		expect(out.state).toBe("approved");
	});
});

describe("evaluateQuorum — timeout without quorum is a denial", () => {
	it("pending votes become a denial on timeout", () => {
		const out = evaluateQuorum(
			min2Rule,
			requester,
			[approve(colleague("a"))],
			true,
		);
		expect(out.state).toBe("denied");
		expect(out.timedOut).toBe(true);
		expect(out.received).toBe(1);
	});
	it("a reached quorum is not undone by the timeout flag", () => {
		const out = evaluateQuorum(
			otherRule,
			requester,
			[approve(colleague("a"))],
			true,
		);
		expect(out.state).toBe("approved");
	});
});

describe("approverRejection — reasons", () => {
	it("sign_in_required for an anonymous or capability-link approver under other", () => {
		expect(approverRejection(otherRule, requester, {})).toBe(
			"sign_in_required",
		);
		expect(
			approverRejection(otherRule, requester, {
				...colleague("a"),
				capabilityLink: true,
			}),
		).toBe("sign_in_required");
	});
	it("self_not_allowed when the requester tries to satisfy other", () => {
		expect(
			approverRejection(otherRule, requester, {
				subject: "req-subject",
				ids: ["requester@example.com"],
			}),
		).toBe("self_not_allowed");
	});
	it("wrong_tenant across tenants", () => {
		expect(
			approverRejection(otherRule, requester, {
				subject: "s",
				ids: ["s@x"],
				tenant: "tenant-b",
			}),
		).toBe("wrong_tenant");
	});
	it("missing_scope when a required scope is absent", () => {
		expect(
			approverRejection(scopedOther, requester, {
				...colleague("a"),
				scopes: [],
			}),
		).toBe("missing_scope");
	});
	it("service_identity for a service principal even under self", () => {
		expect(
			approverRejection(selfRule, requester, {
				...colleague("svc"),
				service: true,
			}),
		).toBe("service_identity");
	});
	it("an unknown requester never blocks a distinct approver", () => {
		// No verified requester identity → distinctness is unprovable → allowed
		// (matches the pre-ADR-0060 four-eyes behaviour).
		expect(approverRejection(otherRule, anonRequester, colleague("a"))).toBe(
			undefined,
		);
	});
});

describe("acceptVote — admission semantics", () => {
	it("accepts the first eligible approval and settles a self rule", () => {
		const r = acceptVote(
			{ rule: selfRule, requester, decisions: [] },
			approve({ subject: "req-subject" }),
		);
		expect(r.accepted).toBe(true);
		if (r.accepted) expect(r.outcome.state).toBe("approved");
	});
	it("refuses a duplicate vote from the same principal with 409", () => {
		const decisions = [approve(colleague("a"))];
		const r = acceptVote(
			{ rule: min2Rule, requester, decisions },
			approve(colleague("a")),
		);
		expect(r.accepted).toBe(false);
		if (!r.accepted) {
			expect(r.httpStatus).toBe(409);
			expect(r.code).toBe("duplicate_vote");
		}
	});
	it("refuses a second vote after the approval already settled with 409", () => {
		const decisions = [approve(colleague("a"))];
		const r = acceptVote(
			{ rule: otherRule, requester, decisions },
			approve(colleague("b")),
		);
		expect(r.accepted).toBe(false);
		if (!r.accepted) expect(r.httpStatus).toBe(409);
	});
	it("refuses an ineligible approver with 403", () => {
		const r = acceptVote(
			{ rule: otherRule, requester, decisions: [] },
			approve({ subject: "req-subject", ids: ["requester@example.com"] }),
		);
		expect(r.accepted).toBe(false);
		if (!r.accepted) {
			expect(r.httpStatus).toBe(403);
			expect(r.code).toBe("self_not_allowed");
		}
	});
	it("requires a signature on every approving vote when configured", () => {
		const unsigned = acceptVote(
			{
				rule: otherRule,
				requester,
				decisions: [],
				requireSignature: true,
			},
			approve(colleague("a")),
		);
		expect(unsigned.accepted).toBe(false);
		if (!unsigned.accepted) expect(unsigned.code).toBe("signature_required");
		const signed = acceptVote(
			{ rule: otherRule, requester, decisions: [], requireSignature: true },
			approve({ ...colleague("a"), assertion: { credentialId: "k1" } }),
		);
		expect(signed.accepted).toBe(true);
	});
	it("a denial needs no signature and settles immediately", () => {
		const r = acceptVote(
			{ rule: min3Rule, requester, decisions: [], requireSignature: true },
			deny(colleague("a")),
		);
		expect(r.accepted).toBe(true);
		if (r.accepted) expect(r.outcome.state).toBe("denied");
	});
	it("two distinct approvals reach a min:2 quorum on the second", () => {
		const first = acceptVote(
			{ rule: min2Rule, requester, decisions: [] },
			approve(colleague("a")),
		);
		expect(first.accepted).toBe(true);
		if (first.accepted) expect(first.outcome.state).toBe("pending");
		const second = acceptVote(
			{ rule: min2Rule, requester, decisions: [approve(colleague("a"))] },
			approve(colleague("b")),
		);
		expect(second.accepted).toBe(true);
		if (second.accepted) expect(second.outcome.state).toBe("approved");
	});
});

describe("quorumSummary — the 1-of-2 inbox view", () => {
	it("reports needed and received", () => {
		expect(quorumSummary(min2Rule, requester, [])).toEqual({
			needed: 2,
			received: 0,
		});
		expect(
			quorumSummary(min2Rule, requester, [approve(colleague("a"))]),
		).toEqual({ needed: 2, received: 1 });
	});
	it("does not count the requester toward received", () => {
		expect(
			quorumSummary(min2Rule, requester, [
				approve({ subject: "req-subject", ids: ["requester@example.com"] }),
			]),
		).toEqual({ needed: 2, received: 0 });
	});
});
