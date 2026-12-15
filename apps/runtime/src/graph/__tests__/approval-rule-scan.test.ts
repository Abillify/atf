// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for the approver-rule production scan (ADR 0060 Punkt 8,
 * WS05-T14/T27/T28). Covers: `{min:n}` without an active gate (load error),
 * `{min:n}` across replicas without Redis (fatal only in production), a scope
 * the role mapping cannot grant (load error, skipped without a mapping), and
 * the tainted-write finding — warn by default, fatal under
 * `APPROVAL_ENFORCEMENT_LEVEL=strict` in production, only for gated tools,
 * never for a tool declared read-only, and only along the directed edges
 * from a retrieval node.
 */

import { describe, expect, it } from "bun:test";
import {
	type ApprovalRuleScanInput,
	type ScannableFlow,
	approverRuleIdentityView,
	approverRulesDigest,
	buildApprovalRuleReport,
	buildApprovalRuleScanInput,
	scanApprovalRules,
} from "../approval-rule-scan.js";
import type { ApproverRule } from "../approver-rule.js";

/** A deployment that flags nothing, so each test turns one thing on. */
function baseInput(
	overrides: Partial<ApprovalRuleScanInput> = {},
): ApprovalRuleScanInput {
	return {
		flows: [],
		globalPatterns: [],
		toolAuthzRules: [],
		serviceDefault: { approvers: "self" },
		approvalGateEnabled: true,
		replicas: 1,
		redisUrlSet: true,
		isProduction: false,
		enforcementLevel: "warn",
		...overrides,
	};
}

/** A flow: retrieval → agent (with tools), plus an isolated branch node. */
function taintedFlow(
	agentConfig: Record<string, unknown>,
	tools: readonly string[],
): ScannableFlow {
	return {
		id: "flow-a",
		nodes: [
			{ id: "retrieve", type: "retrieval" },
			{ id: "agent", type: "agent", tools, config: agentConfig },
			{ id: "other", type: "agent", tools, config: agentConfig },
		],
		edges: [{ source: "retrieve", target: "agent" }],
	};
}

const min2: ApproverRule = { approvers: { min: 2 } };

describe("scanApprovalRules — load errors", () => {
	it("reports {min:n} while the gate is disabled as fatal", () => {
		const findings = scanApprovalRules(
			baseInput({
				approvalGateEnabled: false,
				flows: [
					{
						id: "f",
						nodes: [
							{
								id: "n",
								type: "agent",
								config: {
									requiresApproval: [{ tool: "erp/write", approval: min2 }],
								},
							},
						],
					},
				],
			}),
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.rule).toBe("min_without_gate");
		expect(findings[0]?.path).toBe("f/n");
		expect(findings[0]?.fatal).toBe(true);
	});

	it("reports a tool-authorization {min:n} without a gate too", () => {
		const findings = scanApprovalRules(
			baseInput({
				approvalGateEnabled: false,
				toolAuthzRules: [{ ruleId: "r1", tool: "erp/write", approval: min2 }],
			}),
		);
		expect(findings.map((f) => f.path)).toEqual(["tool-authz:r1"]);
	});

	it("does not flag `self` or `other` while the gate is disabled", () => {
		const findings = scanApprovalRules(
			baseInput({
				approvalGateEnabled: false,
				flows: [
					{
						id: "f",
						nodes: [
							{
								id: "n",
								type: "agent",
								config: {
									requiresApproval: [
										{ tool: "a", approval: { approvers: "self" } },
										{ tool: "b", approval: { approvers: "other" } },
									],
								},
							},
						],
					},
				],
			}),
		);
		expect(findings).toHaveLength(0);
	});

	it("flags {min:n} across replicas without Redis, fatal only in production", () => {
		const flow: ScannableFlow = {
			id: "f",
			nodes: [
				{
					id: "n",
					type: "agent",
					config: { requiresApproval: [{ tool: "erp/write", approval: min2 }] },
				},
			],
		};
		const dev = scanApprovalRules(
			baseInput({ flows: [flow], replicas: 3, redisUrlSet: false }),
		);
		expect(dev).toHaveLength(1);
		expect(dev[0]?.rule).toBe("min_without_shared_store");
		expect(dev[0]?.fatal).toBe(false);

		const prod = scanApprovalRules(
			baseInput({
				flows: [flow],
				replicas: 3,
				redisUrlSet: false,
				isProduction: true,
			}),
		);
		expect(prod[0]?.fatal).toBe(true);

		// Single replica or a shared store clears the finding.
		expect(
			scanApprovalRules(baseInput({ flows: [flow], replicas: 1 })),
		).toHaveLength(0);
		expect(
			scanApprovalRules(baseInput({ flows: [flow], replicas: 3, redisUrlSet: true })),
		).toHaveLength(0);
	});

	it("flags a scope the role mapping cannot grant, and skips the check without one", () => {
		const flow: ScannableFlow = {
			id: "f",
			nodes: [
				{
					id: "n",
					type: "agent",
					config: {
						requiresApproval: [
							{ tool: "erp/write", approval: { approvers: "other", scope: "approvals:finance" } },
						],
					},
				},
			],
		};
		const unreachable = scanApprovalRules(
			baseInput({ flows: [flow], declaredScopes: ["approvals:ops"] }),
		);
		expect(unreachable).toHaveLength(1);
		expect(unreachable[0]?.rule).toBe("unreachable_scope");
		expect(unreachable[0]?.fatal).toBe(true);

		expect(
			scanApprovalRules(
				baseInput({ flows: [flow], declaredScopes: ["approvals:finance"] }),
			),
		).toHaveLength(0);
		// No declared mapping → not statically verifiable → skipped.
		expect(scanApprovalRules(baseInput({ flows: [flow] }))).toHaveLength(0);
	});
});

describe("scanApprovalRules — tainted write with only `self`", () => {
	const agentOnlySelf = { requiresApproval: ["erp/write"] };

	it("warns when a gated non-read-only tool downstream of retrieval keeps `self`", () => {
		const findings = scanApprovalRules(
			baseInput({ flows: [taintedFlow(agentOnlySelf, ["erp/write"])] }),
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.rule).toBe("self_on_tainted_write");
		expect(findings[0]?.path).toBe("flow-a/agent");
		expect(findings[0]?.fatal).toBe(false);
	});

	it("is fatal in production under the strict enforcement level only", () => {
		const flow = taintedFlow(agentOnlySelf, ["erp/write"]);
		expect(
			scanApprovalRules(baseInput({ flows: [flow], isProduction: true }))[0]
				?.fatal,
		).toBe(false);
		expect(
			scanApprovalRules(
				baseInput({
					flows: [flow],
					isProduction: true,
					enforcementLevel: "strict",
				}),
			)[0]?.fatal,
		).toBe(true);
		// strict outside production stays a warning.
		expect(
			scanApprovalRules(
				baseInput({ flows: [flow], enforcementLevel: "strict" }),
			)[0]?.fatal,
		).toBe(false);
	});

	it("does not flag a tool the effective rule raises above `self`", () => {
		const flow = taintedFlow(
			{
				requiresApproval: [
					{ tool: "erp/write", approval: { approvers: "other" } },
				],
			},
			["erp/write"],
		);
		expect(scanApprovalRules(baseInput({ flows: [flow] }))).toHaveLength(0);
	});

	it("honours a tool-authorization rule that matches the tool", () => {
		const flow = taintedFlow(agentOnlySelf, ["erp/write"]);
		expect(
			scanApprovalRules(
				baseInput({
					flows: [flow],
					toolAuthzRules: [
						{ ruleId: "r", tool: "erp/*", approval: { approvers: { min: 2 } } },
					],
				}),
			),
		).toHaveLength(0);
	});

	it("skips a tool declared read-only", () => {
		const flow = taintedFlow(agentOnlySelf, ["erp/write"]);
		const findings = scanApprovalRules(
			baseInput({
				flows: [flow],
				tools: [{ id: "erp/write", annotations: { readOnlyHint: true } }],
			}),
		);
		expect(findings).toHaveLength(0);
	});

	it("treats a read-only hint with destructiveHint as a write", () => {
		const flow = taintedFlow(agentOnlySelf, ["erp/write"]);
		const findings = scanApprovalRules(
			baseInput({
				flows: [flow],
				tools: [
					{ id: "erp/write", annotations: { readOnlyHint: true, destructiveHint: true } },
				],
			}),
		);
		expect(findings.map((f) => f.rule)).toEqual(["self_on_tainted_write"]);
	});

	it("judges every tool as a write when there is no inventory (fail-safe)", () => {
		const flow = taintedFlow(agentOnlySelf, ["erp/write"]);
		const findings = scanApprovalRules(baseInput({ flows: [flow] }));
		expect(findings.map((f) => f.rule)).toEqual(["self_on_tainted_write"]);
	});

	it("does not flag an ungated tool on a tainted node", () => {
		// The node gates a different tool; erp/write is not gated at all.
		const flow = taintedFlow({ requiresApproval: ["erp/other"] }, ["erp/write"]);
		expect(scanApprovalRules(baseInput({ flows: [flow] }))).toHaveLength(0);
	});

	it("flags a tool gated only by the global pattern list", () => {
		const flow = taintedFlow({}, ["erp/write"]);
		const findings = scanApprovalRules(
			baseInput({ flows: [flow], globalPatterns: ["erp/write"] }),
		);
		expect(findings.map((f) => f.rule)).toEqual(["self_on_tainted_write"]);
	});

	it("follows only the directed edges from retrieval", () => {
		// `other` has the same tools but no edge from retrieval → not tainted.
		const findings = scanApprovalRules(
			baseInput({ flows: [taintedFlow(agentOnlySelf, ["erp/write"])] }),
		);
		expect(findings.map((f) => f.path)).toEqual(["flow-a/agent"]);
	});

	it("reaches a node transitively downstream of retrieval", () => {
		const flow: ScannableFlow = {
			id: "flow-b",
			nodes: [
				{ id: "retrieve", type: "retrieval" },
				{ id: "mid", type: "agent" },
				{
					id: "tail",
					type: "agent",
					tools: ["erp/write"],
					config: { requiresApproval: ["erp/write"] },
				},
			],
			edges: [
				{ source: "retrieve", target: "mid" },
				{ source: "mid", target: "tail" },
			],
		};
		const findings = scanApprovalRules(baseInput({ flows: [flow] }));
		expect(findings.map((f) => f.path)).toEqual(["flow-b/tail"]);
	});

	it("flags nothing when the flow has no retrieval node", () => {
		const flow: ScannableFlow = {
			id: "flow-c",
			nodes: [
				{
					id: "agent",
					type: "agent",
					tools: ["erp/write"],
					config: { requiresApproval: ["erp/write"] },
				},
			],
		};
		expect(scanApprovalRules(baseInput({ flows: [flow] }))).toHaveLength(0);
	});

	it("does not flag a flow whose service default is already `other`", () => {
		const flow = taintedFlow(agentOnlySelf, ["erp/write"]);
		const findings = scanApprovalRules(
			baseInput({ flows: [flow], serviceDefault: { approvers: "other" } }),
		);
		expect(findings).toHaveLength(0);
	});

	it("reports each tainted node once even when several tools match", () => {
		const flow = taintedFlow(agentOnlySelf, ["erp/write", "erp/write_all"]);
		const findings = scanApprovalRules(
			baseInput({ flows: [flow], globalPatterns: ["erp/*"] }),
		);
		expect(findings).toHaveLength(1);
	});
});

describe("buildApprovalRuleScanInput", () => {
	it("derives the deployment half from the config", () => {
		const input = buildApprovalRuleScanInput({
			config: {
				appEnv: "production",
				approvalGateEnabled: true,
				approvalRequireTools: ["erp/*"],
				approvalRequireDifferentApprover: true,
				approvalEnforcementLevel: "strict",
				replicas: 2,
				redisUrl: "redis://x",
				operatorRoleMap: { "approvals:finance": "admin" },
			},
			flows: [],
			toolAuthzRules: [],
		});
		expect(input.isProduction).toBe(true);
		expect(input.approvalGateEnabled).toBe(true);
		expect(input.globalPatterns).toEqual(["erp/*"]);
		expect(input.serviceDefault).toEqual({ approvers: "other" });
		expect(input.enforcementLevel).toBe("strict");
		expect(input.replicas).toBe(2);
		expect(input.redisUrlSet).toBe(true);
		expect(input.declaredScopes).toEqual(["approvals:finance"]);
		expect(input.tools).toBeUndefined();
	});

	it("defaults to warn, self and a single replica", () => {
		const input = buildApprovalRuleScanInput({
			config: {},
			flows: [],
			toolAuthzRules: [],
		});
		expect(input.isProduction).toBe(false);
		expect(input.approvalGateEnabled).toBe(false);
		expect(input.serviceDefault).toEqual({ approvers: "self" });
		expect(input.enforcementLevel).toBe("warn");
		expect(input.replicas).toBe(1);
		expect(input.redisUrlSet).toBe(false);
		expect(input.declaredScopes).toBeUndefined();
	});
});

describe("buildApprovalRuleReport", () => {
	const tools = [
		{ id: "erp/write" },
		{ id: "crm/send_email", annotations: { readOnlyHint: false, destructiveHint: true } },
		{ id: "crm/read_contact", annotations: { readOnlyHint: true } },
	];

	it("gives every inventory tool a row, ungated ones on the service default", () => {
		const report = buildApprovalRuleReport(
			baseInput({ tools, serviceDefault: { approvers: "self" } }),
		);
		expect(report.serviceDefault).toEqual({ approvers: "self" });
		expect(report.entries.map((e) => e.tool)).toEqual([
			"crm/read_contact",
			"crm/send_email",
			"erp/write",
		]);
		const write = report.entries.find((e) => e.tool === "erp/write");
		expect(write?.gated).toBe(false);
		expect(write?.fromServiceDefault).toBe(true);
		expect(write?.rule).toEqual({ approvers: "self", scopes: [] });
		expect(write?.declarations).toEqual([]);
	});

	it("carries inventory annotations through", () => {
		const report = buildApprovalRuleReport(baseInput({ tools }));
		const email = report.entries.find((e) => e.tool === "crm/send_email");
		expect(email?.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
		});
		const read = report.entries.find((e) => e.tool === "crm/read_contact");
		expect(read?.annotations).toEqual({ readOnlyHint: true });
	});

	it("names the node declaration with its flow/node path", () => {
		const flow: ScannableFlow = {
			id: "billing",
			nodes: [
				{
					id: "pay",
					type: "agent",
					config: {
						requiresApproval: [{ tool: "erp/write", approval: min2 }],
					},
				},
			],
		};
		const report = buildApprovalRuleReport(baseInput({ tools, flows: [flow] }));
		const write = report.entries.find((e) => e.tool === "erp/write");
		expect(write?.gated).toBe(true);
		expect(write?.fromServiceDefault).toBe(false);
		expect(write?.rule).toEqual({ approvers: { min: 2 }, scopes: [] });
		expect(write?.declarations).toEqual([
			{
				origin: "node",
				path: "billing/pay",
				pattern: "erp/write",
				rule: min2,
			},
		]);
	});

	it("takes the strictest rule across flows and lists every declaration", () => {
		const flows: ScannableFlow[] = [
			{
				id: "a",
				nodes: [
					{
						id: "n",
						type: "agent",
						config: { requiresApproval: [{ tool: "erp/write", approval: { approvers: "other" } }] },
					},
				],
			},
			{
				id: "b",
				nodes: [
					{
						id: "m",
						type: "agent",
						config: {
							requiresApproval: [
								{ tool: "erp/write", approval: { approvers: { min: 2 }, scope: "approvals:finance" } },
							],
						},
					},
				],
			},
		];
		const report = buildApprovalRuleReport(baseInput({ tools, flows }));
		const write = report.entries.find((e) => e.tool === "erp/write");
		expect(write?.rule).toEqual({
			approvers: { min: 2 },
			scopes: ["approvals:finance"],
		});
		expect(write?.declarations.map((d) => d.path)).toEqual(["a/n", "b/m"]);
	});

	it("merges the global list and tool-authz rules into one view", () => {
		const report = buildApprovalRuleReport(
			baseInput({
				tools,
				globalPatterns: ["crm/*"],
				toolAuthzRules: [
					{ ruleId: "r1", tool: "crm/send_email", approval: { approvers: "other" } },
				],
			}),
		);
		const email = report.entries.find((e) => e.tool === "crm/send_email");
		expect(email?.gated).toBe(true);
		expect(email?.rule).toEqual({ approvers: "other", scopes: [] });
		expect(email?.declarations).toEqual([
			{ origin: "global", path: "APPROVAL_REQUIRE_TOOLS", pattern: "crm/*" },
			{ origin: "tool-authz", path: "tool-authz:r1", ruleId: "r1", rule: { approvers: "other" } },
		]);
	});

	it("keeps a declared pattern with no inventory hit as its own row", () => {
		const report = buildApprovalRuleReport(
			baseInput({ tools, globalPatterns: ["dyn/anything"] }),
		);
		const dyn = report.entries.find((e) => e.tool === "dyn/anything");
		expect(dyn).toBeDefined();
		expect(dyn?.gated).toBe(true);
		// Gated but rule-less: the service default decides who approves.
		expect(dyn?.fromServiceDefault).toBe(true);
		expect(report.globalPatterns).toEqual(["dyn/anything"]);
	});

	it("expands a glob pattern over the inventory instead of a verbatim row", () => {
		const report = buildApprovalRuleReport(
			baseInput({ tools, globalPatterns: ["crm/*"] }),
		);
		expect(report.entries.map((e) => e.tool)).toEqual([
			"crm/read_contact",
			"crm/send_email",
			"erp/write",
		]);
		for (const tool of ["crm/read_contact", "crm/send_email"]) {
			const entry = report.entries.find((e) => e.tool === tool);
			expect(entry?.gated).toBe(true);
			expect(entry?.declarations[0]?.pattern).toBe("crm/*");
		}
	});
});

describe("approverRuleIdentityView / approverRulesDigest (WS14-T07)", () => {
	const flow: ScannableFlow = {
		id: "flow-a",
		nodes: [
			{
				id: "agent",
				type: "agent",
				config: {
					requiresApproval: [
						{ tool: "erp/write", approval: { approvers: "other", scope: "claims" } },
					],
				},
			},
		],
	};

	it("names exactly the declared patterns, never an inventory-only tool", () => {
		const view = approverRuleIdentityView(
			baseInput({
				flows: [flow],
				globalPatterns: ["crm/send_email"],
				toolAuthzRules: [
					{ ruleId: "r1", tool: "erp/write", approval: { approvers: { min: 2 } } },
				],
			}),
		);
		expect(view.schema).toBe("atf:approver-rules:v1");
		expect(view.serviceDefault).toEqual({ approvers: "self" });
		expect(view.entries.map((e) => e.tool)).toEqual([
			"crm/send_email",
			"erp/write",
		]);
	});

	it("folds every source into the effective rule (strictest, scope union)", () => {
		const view = approverRuleIdentityView(
			baseInput({
				flows: [flow],
				toolAuthzRules: [
					{ ruleId: "r1", tool: "erp/write", approval: { approvers: { min: 2 } } },
				],
			}),
		);
		const write = view.entries.find((e) => e.tool === "erp/write");
		// `{min:2}` (rank 3) beats `other` (rank 2); the scopes union over both.
		expect(write?.approvers).toEqual({ min: 2 });
		expect(write?.scopes).toEqual(["claims"]);
		expect(write?.fromServiceDefault).toBe(false);
	});

	it("marks a rule-less pattern as decided by the service default", () => {
		const view = approverRuleIdentityView(
			baseInput({ globalPatterns: ["dyn/anything"] }),
		);
		expect(view.entries).toEqual([
			{
				tool: "dyn/anything",
				approvers: "self",
				scopes: [],
				fromServiceDefault: true,
			},
		]);
	});

	it("is inventory-independent: the same config digests identically with tools", () => {
		const config = baseInput({
			flows: [flow],
			globalPatterns: ["crm/*"],
			toolAuthzRules: [],
		});
		const withoutTools = approverRulesDigest(config);
		// A full scan input (a live server passes its inventory) is assignable
		// to the identity input; the digest must ignore the tools entirely.
		const withToolsInput: ApprovalRuleScanInput = {
			...config,
			tools: [
				{ id: "crm/send_email" },
				{ id: "crm/read_contact" },
				{ id: "erp/write" },
				{ id: "unrelated/tool" },
			],
		};
		expect(approverRulesDigest(withToolsInput)).toBe(withoutTools);
		expect(withoutTools).toMatch(/^[0-9a-f]{64}$/);
	});

	it("changes when any declaration changes", () => {
		const before = approverRulesDigest(
			baseInput({ flows: [flow], serviceDefault: { approvers: "self" } }),
		);
		const otherDefault = approverRulesDigest(
			baseInput({ flows: [flow], serviceDefault: { approvers: "other" } }),
		);
		const stricter = approverRulesDigest(
			baseInput({
				globalPatterns: ["erp/write"],
				serviceDefault: { approvers: "self" },
			}),
		);
		const added = approverRulesDigest(
			baseInput({
				flows: [flow],
				globalPatterns: ["extra/tool"],
				serviceDefault: { approvers: "self" },
			}),
		);
		expect(new Set([before, otherDefault, stricter, added]).size).toBe(4);
	});

	it("accepts a full scan input (deployment fields ignored)", () => {
		const full = baseInput({ flows: [flow] });
		const narrow = approverRuleIdentityView({
			flows: full.flows,
			globalPatterns: full.globalPatterns,
			toolAuthzRules: full.toolAuthzRules,
			serviceDefault: full.serviceDefault,
		});
		expect(approverRuleIdentityView(full)).toEqual(narrow);
	});
});
