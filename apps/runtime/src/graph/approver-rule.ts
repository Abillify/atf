// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Approver rule per tool (`src/graph/approver-rule.ts`, ADR 0060)
 *
 * Whether the person who triggered a tool call may approve it used to be one
 * switch per service. This module models the replacement: a rule per tool
 * saying WHO approves — `self` (the requester may confirm), `other` (one
 * principal besides the requester) or `{ min: n }` (n distinct principals,
 * none of them the requester) — plus an optional `scope` restricting who may
 * approve at all.
 *
 * A call can be gated by several declarations at once (the node's
 * `requiresApproval`, the global tool list, a tool-authorization rule, and
 * the service default derived from `APPROVAL_REQUIRE_DIFFERENT_APPROVER`).
 * The strictest matching rule wins and the scopes of all matching rules are
 * required together (ADR 0060 point 3); the resolution also returns every
 * contributing source so the audit entry and the receipt can name the rule
 * and where it came from (ADR 0060 point 7).
 *
 * Everything here is pure — no I/O, no config reads — so matching and
 * ranking are fully unit-testable and reusable by the Runtime gate, the
 * Gate, the Control UI and `atf-verify`. No `any` at module boundaries.
 */

import { z } from "zod";
import { globMatches } from "../util/glob.js";

// ---------------------------------------------------------------------------
// Rule model (ADR 0060 point 1)
// ---------------------------------------------------------------------------

/**
 * A two-or-more-persons rule. `min` is bounded 2–5: one approver besides the
 * requester is exactly `other` (so `{min:1}` would be a second spelling of
 * it), and a quorum above five is a governance smell an operator should not
 * configure by accident.
 */
export const ApproverMinSchema = z
  .object({
    min: z
      .number()
      .int()
      .min(2)
      .max(5)
      .describe("Number of distinct approvers required, none of them the requester."),
  })
  .strict();

/** `self` | `other` | `{ min: n }` — who may satisfy the approval. */
export const ApproversSchema = z.union([
  z
    .literal("self")
    .describe("The requester may confirm. Guards against mistakes, not against the requester."),
  z
    .literal("other")
    .describe("One principal other than the requester, same tenant, holding the scope."),
  ApproverMinSchema.describe("n distinct principals, none of them the requester."),
]);

/** Who approves one gated tool call (ADR 0060 point 1). */
export const ApproverRuleSchema = z
  .object({
    approvers: ApproversSchema,
    /**
     * Optional: who may approve at all (an authority string from the OIDC
     * roles mapping). When several rules match, all their scopes are required
     * together (ADR 0060 point 3).
     */
    scope: z.string().min(1).optional(),
  })
  // Unknown keys (a misspelled `scope`) would silently widen who may approve.
  .strict();

export type ApproverMin = z.infer<typeof ApproverMinSchema>;
export type Approvers = z.infer<typeof ApproversSchema>;
export type ApproverRule = z.infer<typeof ApproverRuleSchema>;

// ---------------------------------------------------------------------------
// Ranking and combination (ADR 0060 point 3)
// ---------------------------------------------------------------------------

/**
 * Strictness order `self` < `other` < `{min:2}` < `{min:3}` … as a number:
 * `self`=0, `other`=1, `{min:n}`=n. Higher is stricter; the values are
 * totally ordered, so `strictest` never has to break a tie between different
 * rule kinds.
 */
export function rank(rule: ApproverRule): number {
  if (rule.approvers === "self") return 0;
  if (rule.approvers === "other") return 1;
  return rule.approvers.min;
}

/** The rule that applies once several declarations were combined. */
export interface EffectiveApproverRule {
  /** The strictest `approvers` among the contributing rules. */
  approvers: Approvers;
  /**
   * Every scope the contributing rules named, required together
   * (ADR 0060 point 3). Deduplicated and sorted for stable evidence hashes.
   */
  scopes: string[];
}

/**
 * The strictest rule of a set, with the union of all their scopes. An empty
 * set has no rule — the caller falls back to the service default (see
 * {@link serviceDefaultApproverRule} and {@link resolveEffectiveRule}).
 */
export function strictest(
  rules: readonly ApproverRule[],
): EffectiveApproverRule | undefined {
  if (rules.length === 0) return undefined;
  let best = rules[0] as ApproverRule;
  const scopes = new Set<string>();
  for (const rule of rules) {
    if (rank(rule) > rank(best)) best = rule;
    if (rule.scope !== undefined) scopes.add(rule.scope);
  }
  return { approvers: best.approvers, scopes: [...scopes].sort() };
}

/**
 * The service default (ADR 0060 point 2): `other` where
 * `APPROVAL_REQUIRE_DIFFERENT_APPROVER` / `requireDifferentApprover` is on,
 * `self` otherwise. A tool without any rule behaves exactly as the global
 * switch behaved before per-tool rules existed.
 */
export function serviceDefaultApproverRule(
  requireDifferentApprover: boolean | undefined,
): ApproverRule {
  return { approvers: requireDifferentApprover === true ? "other" : "self" };
}

// ---------------------------------------------------------------------------
// Pattern matching (shared with the approval gate)
// ---------------------------------------------------------------------------

/**
 * Whether an approval pattern matches a tool ref. A tool matches when the
 * pattern is the full ref (`server/tool`), the bare name (`tool`),
 * `server/*`, or a glob (`*` = any run of characters): a pattern containing
 * `/` matches against the full ref (`erp/update_*`), one without against the
 * bare tool name (`update_*`, `*_case`). This is the single source of the
 * matching semantics used by `toolRequiresApproval` and the approver-rule
 * resolution, so a declaration can never gate a tool for one and not the
 * other.
 */
export function approvalPatternMatches(
  toolRef: string,
  pattern: string,
): boolean {
  const p = pattern.trim();
  if (p === "") return false;
  if (p === "*") return true;
  if (p === toolRef) return true;
  const parts = toolRef.split("/");
  const serverName = parts.length >= 2 ? (parts[0] ?? "") : "";
  const bareName = parts.length >= 2 ? parts.slice(1).join("/") : toolRef;
  if (p === bareName) return true;
  if (serverName !== "" && p === `${serverName}/*`) return true;
  if (p.includes("*")) {
    const subject = p.includes("/") ? toolRef : bareName;
    if (globMatches(p, subject)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Node-level declarations (`config.requiresApproval`)
// ---------------------------------------------------------------------------

/**
 * One entry of a node's `config.requiresApproval`: the classic bare pattern
 * (string), or a pattern with its own approver rule
 * (`{ tool, approval }`, ADR 0060 point 1). A flow written before per-tool
 * rules parses as before.
 */
export const NodeApprovalEntrySchema = z.union([
  z.string().min(1),
  z
    .object({
      tool: z.string().min(1).describe("Tool ref or pattern, same matching as the string form."),
      approval: ApproverRuleSchema.optional().describe(
        "Who approves this tool; absent = the service default.",
      ),
    })
    // A typo like `{ tool, approvers }` must fail loudly: silently dropping
    // the unknown key would gate the tool with the service default and the
    // operator would believe the stricter rule applies (ADR 0060).
    .strict(),
]);

export type NodeApprovalEntry = z.infer<typeof NodeApprovalEntrySchema>;

/**
 * Normalises a node's `config.requiresApproval` (string[] or the object
 * form) into entries. Returns undefined when the value is absent or not a
 * non-empty array — the same "not configured" reading `nodeApprovalList`
 * used before. Invalid entries are dropped here (the flow parser's schema
 * validation rejects them at load; this function must never throw on
 * runtime data).
 */
export function normalizeNodeApprovalEntries(
  raw: unknown,
): NodeApprovalEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: NodeApprovalEntry[] = [];
  for (const item of raw) {
    const parsed = NodeApprovalEntrySchema.safeParse(item);
    if (parsed.success) entries.push(parsed.data);
  }
  return entries.length > 0 ? entries : undefined;
}

/** The tool patterns of normalised entries (string form and `tool` field). */
export function nodeEntryPatterns(
  entries: readonly NodeApprovalEntry[],
): string[] {
  return entries.map((e) => (typeof e === "string" ? e : e.tool));
}

// ---------------------------------------------------------------------------
// Resolution across sources (ADR 0060 points 2, 3, 7)
// ---------------------------------------------------------------------------

/** Where a contributing declaration came from (evidence, ADR 0060 point 7). */
export type ApproverRuleOrigin =
  | "node"
  | "global"
  | "tool-authz"
  | "service-default";

/** One declaration that matched the tool, for the audit/receipt evidence. */
export interface ApproverRuleSource {
  origin: ApproverRuleOrigin;
  /** The pattern that matched (absent for the service default). */
  pattern?: string;
  /** The tool-authorization rule id, when the source is a policy rule. */
  ruleId?: string;
  /**
   * The rule this source contributes. Absent for a declaration that only
   * requires approval without saying who (a bare pattern, the global list):
   * such a source explains WHY the call is gated, not who approves.
   */
  rule?: ApproverRule;
}

/** Everything the resolver knows about one tool call's gating. */
export interface ApproverRuleInputs {
  /** The node's `config.requiresApproval`, normalised. */
  nodeEntries?: readonly NodeApprovalEntry[];
  /** Patterns from the global list (`APPROVAL_REQUIRE_TOOLS`). */
  globalPatterns?: readonly string[];
  /**
   * Tool-authorization rules that matched this call and carry an approver
   * rule (their tool/context/constraint matching already happened in the
   * engine — only genuinely matching rules are passed).
   */
  toolAuthzRules?: ReadonlyArray<{ ruleId: string; rule: ApproverRule }>;
  /** The service default ({@link serviceDefaultApproverRule}). */
  serviceDefault: ApproverRule;
}

/** The outcome of {@link resolveEffectiveRule}. */
export interface ResolvedApproverRule {
  /** The rule that applies to the call. */
  rule: EffectiveApproverRule;
  /** True when no explicit rule matched and the service default applies. */
  fromServiceDefault: boolean;
  /**
   * Every declaration that matched, in the order node → global → tool-authz
   * → service-default, for the audit entry, the debug trace and the receipt
   * (ADR 0060 point 7). The service default is listed only when it applies.
   */
  sources: ApproverRuleSource[];
}

/**
 * The effective approver rule for one tool call: the strictest rule among all
 * matching declarations, with the union of their scopes; the service default
 * when none carries a rule (ADR 0060 points 2–3). A Gate never relaxes what
 * the Runtime asked for — callers combine rules through this function, never
 * by picking one side.
 */
export function resolveEffectiveRule(
  toolRef: string,
  inputs: ApproverRuleInputs,
): ResolvedApproverRule {
  const sources: ApproverRuleSource[] = [];
  const explicit: ApproverRule[] = [];

  for (const entry of inputs.nodeEntries ?? []) {
    const pattern = typeof entry === "string" ? entry : entry.tool;
    if (!approvalPatternMatches(toolRef, pattern)) continue;
    const rule = typeof entry === "string" ? undefined : entry.approval;
    sources.push({
      origin: "node",
      pattern,
      ...(rule !== undefined ? { rule } : {}),
    });
    if (rule !== undefined) explicit.push(rule);
  }
  for (const pattern of inputs.globalPatterns ?? []) {
    if (!approvalPatternMatches(toolRef, pattern)) continue;
    sources.push({ origin: "global", pattern });
  }
  for (const authz of inputs.toolAuthzRules ?? []) {
    sources.push({
      origin: "tool-authz",
      ruleId: authz.ruleId,
      rule: authz.rule,
    });
    explicit.push(authz.rule);
  }

  const combined = strictest(explicit);
  if (combined !== undefined) {
    return { rule: combined, fromServiceDefault: false, sources };
  }
  sources.push({ origin: "service-default", rule: inputs.serviceDefault });
  const fallback = strictest([inputs.serviceDefault]);
  // `strictest` of one rule is never undefined; the assertion keeps the type
  // honest without weakening anything.
  if (fallback === undefined) {
    throw new Error("service default must produce a rule");
  }
  return { rule: fallback, fromServiceDefault: true, sources };
}

/**
 * The debug-trace projection of a resolved rule (ADR 0060 point 7,
 * WS05-T18): the rule that applied and the declarations it was derived
 * from, in the shape `DebugToolCall.approval_rule` carries. Pure — every
 * request site calls it right after {@link resolveEffectiveRule} so the
 * trace, the audit entry and the receipt name the same rule.
 */
export function approverRuleTrace(
  resolved: ResolvedApproverRule,
): NonNullable<
  import("../types/debug-trace.js").DebugToolCall["approval_rule"]
> {
  return {
    approvers: resolved.rule.approvers,
    scopes: resolved.rule.scopes,
    sources: resolved.sources,
  };
}
