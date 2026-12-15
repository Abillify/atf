// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Static scan of approver rules over the loaded flows (ADR 0060 Punkt 8,
 * WS05-T14/T27/T28). The production gate cannot see flow content, and the
 * flow parser cannot see the deployment config — this module is where both
 * meet: it takes the loaded flows, the global approval patterns, the
 * tool-authorization rules and the service default, and reports the
 * configurations that cannot work or are dangerously weak:
 *
 *   - `{min:n}` while the approval gate is disabled → the rule can never be
 *     enforced, so it fails at load (ADR 0060 Punkt 8, T28).
 *   - `{min:n}` with more than one replica and no Redis → the quorum state
 *     cannot be held across replicas (T14). Fatal in production, a warning
 *     elsewhere, like the other cluster-state findings.
 *   - a `scope` nobody can hold: when the deployment declares its operator
 *     role mapping, a scope outside that mapping is unsatisfiable and fails
 *     at load (T28). Without a declared mapping the check is skipped — it is
 *     not statically verifiable then (ANNAHME).
 *   - a tool that is not declared read-only, reachable from tainted input
 *     (the flow has a retrieval node), whose effective rule is only `self` →
 *     the requester could approve their own tainted write (T27). Warning;
 *     `APPROVAL_ENFORCEMENT_LEVEL=strict` makes it fatal in production.
 *
 * Pure: the caller supplies everything (config fields, loaded flows, policy
 * rules, optional tool inventory). Without a tool inventory every tool
 * counts as a write tool — the same fail-safe reading the taint boundary
 * applies to tools without annotations.
 */

import type { AppConfig } from "../config/schema.js";
import {
	type ApproverRule,
	approvalPatternMatches,
	nodeEntryPatterns,
	normalizeNodeApprovalEntries,
	rank,
	resolveEffectiveRule,
	serviceDefaultApproverRule,
} from "./approver-rule.js";
import { toolMatches } from "./tool-authz.js";

/** A tool as the scan sees it (subset of the MCP inventory). */
export interface ScannableTool {
	readonly id: string;
	readonly annotations?: {
		readonly readOnlyHint?: boolean;
		readonly destructiveHint?: boolean;
	};
}

/** A flow node as the scan sees it (subset of `FlowNode`). */
export interface ScannableNode {
	readonly id: string;
	readonly type: string;
	readonly tools?: readonly string[];
	readonly config?: Record<string, unknown>;
}

/** A loaded flow as the scan sees it (subset of `FlowDefinition`). */
export interface ScannableFlow {
	readonly id: string;
	readonly nodes: readonly ScannableNode[];
	/** Directed edges; tainted content flows source → target. */
	readonly edges?: readonly { source: string; target: string }[];
}

/** Everything the scan needs; derived from config + loaded state by the caller. */
export interface ApprovalRuleScanInput {
	readonly flows: readonly ScannableFlow[];
	/** `APPROVAL_REQUIRE_TOOLS`. */
	readonly globalPatterns: readonly string[];
	/** Tool-authorization rules that carry an approver rule (from `describe()`). */
	readonly toolAuthzRules: ReadonlyArray<{
		ruleId: string;
		tool: string;
		approval?: ApproverRule;
	}>;
	/** The service default (ADR 0060 Punkt 2). */
	readonly serviceDefault: ApproverRule;
	readonly approvalGateEnabled: boolean;
	readonly replicas: number;
	readonly redisUrlSet: boolean;
	readonly isProduction: boolean;
	/** `APPROVAL_ENFORCEMENT_LEVEL`: how the tainted-write finding is graded. */
	readonly enforcementLevel: "warn" | "strict";
	/**
	 * Authority strings the OIDC role mapping can grant (`OPERATOR_ROLE_MAP`
	 * keys). Undefined when the deployment declares no mapping — then the
	 * scope check is not statically possible and is skipped.
	 */
	readonly declaredScopes?: readonly string[];
	/** MCP tool inventory; without it every tool counts as a write tool. */
	readonly tools?: readonly ScannableTool[];
}

export type ApprovalRuleFindingRule =
	| "min_without_gate"
	| "min_without_shared_store"
	| "unreachable_scope"
	| "self_on_tainted_write";

export interface ApprovalRuleFinding {
	rule: ApprovalRuleFindingRule;
	/** Where it was declared: `flow/node`, `tool-authz:<ruleId>`. */
	path: string;
	message: string;
	/** True when the deployment must not start (load error / strict level). */
	fatal: boolean;
}

/** The read-only reading the taint boundary uses: declared read-only and not destructive. */
function isReadOnlyTool(
	id: string,
	inventory: readonly ScannableTool[] | undefined,
): boolean {
	if (inventory === undefined) return false;
	const info = inventory.find((t) => t.id === id);
	return (
		info?.annotations?.readOnlyHint === true &&
		info.annotations.destructiveHint !== true
	);
}

/** Expand a node tool pattern against the inventory; unknown patterns stay as they are. */
function expandToolPatterns(
	pattern: string,
	inventory: readonly ScannableTool[] | undefined,
): string[] {
	if (inventory === undefined) return [pattern];
	const hits = inventory
		.filter((t) => toolMatches(pattern, t.id))
		.map((t) => t.id);
	// A pattern naming no known tool is still callable verbatim (dynamic
	// servers); judge it as written, fail-safe.
	return hits.length > 0 ? hits : [pattern];
}

/**
 * Node ids a retrieval result can reach: the retrieval nodes themselves and
 * everything transitively downstream over the directed edges.
 */
function taintedNodeIds(flow: ScannableFlow): Set<string> {
	const sources = flow.nodes
		.filter((n) => n.type === "retrieval")
		.map((n) => n.id);
	const out = new Set(sources);
	const queue = [...sources];
	while (queue.length > 0) {
		const current = queue.pop() as string;
		for (const edge of flow.edges ?? []) {
			if (edge.source === current && !out.has(edge.target)) {
				out.add(edge.target);
				queue.push(edge.target);
			}
		}
	}
	return out;
}

/**
 * All findings over the given state. Deterministic order: declarations in
 * input order (flows, then policy), then the tainted-write sweep per flow.
 */
export function scanApprovalRules(
	input: ApprovalRuleScanInput,
): ApprovalRuleFinding[] {
	const findings: ApprovalRuleFinding[] = [];
	const seen = new Set<string>();
	const push = (f: ApprovalRuleFinding): void => {
		const key = `${f.rule}|${f.path}`;
		if (seen.has(key)) return;
		seen.add(key);
		findings.push(f);
	};

	// Every approver-rule declaration with its location.
	const declarations: { rule: ApproverRule; path: string }[] = [];
	for (const flow of input.flows) {
		for (const node of flow.nodes) {
			const entries = normalizeNodeApprovalEntries(
				node.config?.requiresApproval,
			);
			if (entries === undefined) continue;
			for (const entry of entries) {
				if (typeof entry !== "string" && entry.approval !== undefined) {
					declarations.push({
						rule: entry.approval,
						path: `${flow.id}/${node.id}`,
					});
				}
			}
		}
	}
	for (const rule of input.toolAuthzRules) {
		if (rule.approval !== undefined) {
			declarations.push({
				rule: rule.approval,
				path: `tool-authz:${rule.ruleId}`,
			});
		}
	}

	for (const d of declarations) {
		if (typeof d.rule.approvers === "object") {
			const min = d.rule.approvers.min;
			if (!input.approvalGateEnabled) {
				push({
					rule: "min_without_gate",
					path: d.path,
					message:
						`"${d.path}" declares approvers {min: ${min}} but the approval gate is ` +
						"disabled (APPROVAL_GATE_ENABLED) — the rule can never be enforced. " +
						"Enable the gate or remove the rule.",
					fatal: true,
				});
			}
			if (input.replicas > 1 && !input.redisUrlSet) {
				push({
					rule: "min_without_shared_store",
					path: d.path,
					message:
						`"${d.path}" declares approvers {min: ${min}} while REPLICAS=${input.replicas} ` +
						"and REDIS_URL is unset — a multi-person quorum cannot be held across " +
						"replicas without a shared store. Set REDIS_URL or run a single replica.",
					fatal: input.isProduction,
				});
			}
		}
		if (
			d.rule.scope !== undefined &&
			input.declaredScopes !== undefined &&
			!input.declaredScopes.includes(d.rule.scope)
		) {
			push({
				rule: "unreachable_scope",
				path: d.path,
				message:
					`"${d.path}" requires scope "${d.rule.scope}", but no authority of this ` +
					"deployment's role mapping (OPERATOR_ROLE_MAP) grants it — nobody could " +
					"ever approve. Fix the scope or the role mapping.",
				fatal: true,
			});
		}
	}

	// Tainted-write sweep (T27): a retrieval node puts untrusted content in
	// front of every node reachable from it; a gated write tool there whose
	// effective rule is only `self` lets the requester approve their own
	// tainted write. Only GATED tools are judged — an ungated tool carries no
	// approver rule at all, which is the separate (pre-existing) question of
	// whether the tool needs approval, not who gives it. ANNAHME: the retrieval
	// node is the taint source and edges the only reachability the static scan
	// checks — tool-produced taint mid-run is a runtime property the scan
	// cannot see, and the runtime enforces the approval in both cases anyway.
	for (const flow of input.flows) {
		const tainted = taintedNodeIds(flow);
		if (tainted.size === 0) continue;
		for (const node of flow.nodes) {
			if (node.tools === undefined || !tainted.has(node.id)) continue;
			const nodeEntries =
				normalizeNodeApprovalEntries(node.config?.requiresApproval) ?? [];
			const nodePatterns = nodeEntryPatterns(nodeEntries);
			for (const pattern of node.tools) {
				for (const toolId of expandToolPatterns(pattern, input.tools)) {
					if (isReadOnlyTool(toolId, input.tools)) continue;
					const gated =
						nodePatterns.some((p) => approvalPatternMatches(toolId, p)) ||
						input.globalPatterns.some((p) => approvalPatternMatches(toolId, p));
					if (!gated) continue;
					const authzRules = input.toolAuthzRules
						.filter(
							(r) => r.approval !== undefined && toolMatches(r.tool, toolId),
						)
						.map((r) => ({
							ruleId: r.ruleId,
							rule: r.approval as ApproverRule,
						}));
					const { rule } = resolveEffectiveRule(toolId, {
						nodeEntries,
						globalPatterns: input.globalPatterns,
						toolAuthzRules: authzRules,
						serviceDefault: input.serviceDefault,
					});
					if (rank({ approvers: rule.approvers }) === 0) {
						push({
							rule: "self_on_tainted_write",
							path: `${flow.id}/${node.id}`,
							message:
								`Flow "${flow.id}" node "${node.id}" can call "${toolId}" (not ` +
								"declared read-only) after retrieved content reached the model, " +
								"but the effective approver rule is `self` — the requester could " +
								"approve their own tainted write. Give the tool a stricter rule " +
								"(approvers: other / {min: n}) or set " +
								"APPROVAL_REQUIRE_DIFFERENT_APPROVER=true.",
							fatal: input.isProduction && input.enforcementLevel === "strict",
						});
					}
				}
			}
		}
	}

	return findings;
}

/** The config fields the scan derives its deployment view from. */
export type ApprovalRuleScanConfig = Pick<
	AppConfig,
	| "appEnv"
	| "approvalGateEnabled"
	| "approvalRequireTools"
	| "approvalRequireDifferentApprover"
	| "approvalEnforcementLevel"
	| "replicas"
	| "redisUrl"
	| "operatorRoleMap"
>;

/**
 * Derive the deployment half of the scan input from the loaded config, so
 * callers (startup, tests) pass only the state the config cannot know
 * (flows, policy rules, tool inventory).
 */
export function buildApprovalRuleScanInput(params: {
	config: ApprovalRuleScanConfig;
	flows: readonly ScannableFlow[];
	toolAuthzRules: ApprovalRuleScanInput["toolAuthzRules"];
	toolInventory?: readonly ScannableTool[];
}): ApprovalRuleScanInput {
	const { config } = params;
	return {
		flows: params.flows,
		globalPatterns: config.approvalRequireTools ?? [],
		toolAuthzRules: params.toolAuthzRules,
		serviceDefault: serviceDefaultApproverRule(
			config.approvalRequireDifferentApprover,
		),
		approvalGateEnabled: config.approvalGateEnabled === true,
		replicas: config.replicas ?? 1,
		redisUrlSet: config.redisUrl !== undefined,
		isProduction: config.appEnv === "production",
		enforcementLevel: config.approvalEnforcementLevel ?? "warn",
		...(config.operatorRoleMap !== undefined
			? { declaredScopes: Object.keys(config.operatorRoleMap) }
			: {}),
		...(params.toolInventory !== undefined
			? { tools: params.toolInventory }
			: {}),
	};
}
