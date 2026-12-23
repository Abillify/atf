// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Declarative Tool Authorization Policy Engine (`src/graph/tool-authz.ts`)
 *
 * Provides per-tenant, per-role rules that gate tool calls BEFORE they reach
 * the MCP wrapper. This is distinct from the human-in-the-loop approval gate
 * (which pauses the run and waits for a human reviewer) — tool authz enforces
 * machine-level access-control rules synchronously with no human in the loop.
 *
 * Policy format (loaded from `tool-authz.json` in the flows directory, or
 * supplied programmatically):
 *
 * ```json
 * {
 *   "rules": [
 *     {
 *       "id": "block-refund-above-100",
 *       "tool": "billing/refund",
 *       "match": {
 *         "tenantId": "acme",
 *         "role": "operator"
 *       },
 *       "constraints": {
 *         "amount": { "max": 100 }
 *       },
 *       "action": "deny"
 *     },
 *     {
 *       "id": "allow-search-all",
 *       "tool": "search/*",
 *       "action": "allow"
 *     }
 *   ],
 *   "defaultAction": "allow"
 * }
 * ```
 *
 * Rule evaluation:
 *   1. Rules are evaluated in order; the FIRST match wins.
 *   2. A rule matches when ALL specified `match` fields equal the request
 *      context AND all `constraints` pass.
 *   3. `tool` is a `"server/toolName"` id in which `*` stands for any run of
 *      characters (`"search/*"`, `"crm/delete_*"`).
 *   4. `constraints` maps argument names to `{ min?, max?, allowedValues? }`.
 *      A numeric argument outside `[min, max]` causes the rule to match.
 *      An argument not in `allowedValues` causes the rule to match.
 *   5. If no rule matches, `defaultAction` applies (default: "allow").
 *   6. `argumentRules` (ADR-0047) gate individual arguments by VALUE PROVENANCE:
 *      `{ "arg": "recipient", "requireOrigin": "trusted", "onViolation":
 *      "approval" }` refuses (or asks a human about) a call whose `recipient`
 *      value came from untrusted content (a retrieved document, a tool
 *      result). They are evaluated independently of the allow/deny cascade on
 *      every rule whose tool and context match, and only when the execution
 *      carries a provenance registry — a policy without `argumentRules`
 *      parses, evaluates and hashes bit-identically to the format without them.
 *
 * No `any` at module boundaries.
 */

import { createHash } from "node:crypto";

import { canonicalizeJson } from "@atf/erasure-contract";
import { z } from "zod";
import { globMatches } from "../util/glob.js";
import type { RequestContext } from "../types/monitoring.js";
import {
  originOfArgument,
  type ProvenanceRegistry,
} from "./provenance/registry.js";
import { createCedarToolAuthzEngine } from "./cedar/cedar-engine.js";
import { CedarTranslationError } from "./cedar/cedar-translate.js";
import { CedarUnavailableError } from "./cedar/cedar-engine.js";
import {
  ApproverRuleSchema,
  type ApproverRule,
} from "./approver-rule.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const ConstraintSchema = z.object({
  min: z.number().optional(),
  max: z.number().optional(),
  allowedValues: z.array(z.unknown()).optional(),
});

const MatchSchema = z.object({
  tenantId: z.string().optional(),
  role: z.string().optional(),
  userId: z.string().optional(),
  clientId: z.string().optional(),
});

/**
 * Provenance gate on ONE argument of a matching tool call (ADR-0047).
 * `arg` addresses the argument by name; dotted paths (`filter.tag`) walk
 * nested objects. `requireOrigin` is the only accepted requirement today:
 * the argument (or any string nested in it, or any entity inside it) must
 * trace back to a registered trusted value. A value the registry does not
 * know is `unknown`, which fails `trusted` — the safe side.
 */
const ArgumentRuleSchema = z.object({
  /** Argument name, or a dotted path into a nested argument object. */
  arg: z.string().min(1),
  /** The origin the argument value must carry. Only `trusted` today. */
  requireOrigin: z.literal("trusted"),
  /**
   * What happens on a violation: `deny` refuses the call like a deny rule;
   * `approval` raises a human approval through the existing gate and denies
   * when no gate is configured (fail closed).
   */
  onViolation: z.enum(["approval", "deny"]).default("approval"),
});

const RuleSchema = z.object({
  id: z.string(),
  /** `server/tool` id; `*` stands for any run of characters, e.g. `crm/delete_*`. */
  tool: z.string(),
  /** Subset of request-context fields that must match for this rule to apply. */
  match: MatchSchema.optional(),
  /**
   * Per-argument constraints. A constraint "fires" when the argument VALUE
   * breaches the bound, so "deny if amount > 100" is `{ "amount": { "max": 100 } }`.
   *
   * Whether the rule applies is governed by {@link constraintMode}:
   *   - `"all"` (default, backward compatible): the rule applies only when
   *     EVERY listed constraint is breached.
   *   - `"any"`: the rule applies when AT LEAST ONE constraint is breached —
   *     the intuitive "deny if any limit is exceeded" semantic.
   */
  constraints: z.record(z.string(), ConstraintSchema).optional(),
  /**
   * How multiple `constraints` combine. Default `"all"` preserves the original
   * (AND) behaviour; `"any"` fires the rule as soon as one constraint is
   * breached (OR). Ignored when there are no constraints.
   */
  constraintMode: z.enum(["all", "any"]).optional(),
  /**
   * Per-argument provenance gates (ADR-0047). Evaluated independently of the
   * allow/deny cascade: a rule whose tool and context match contributes its
   * argument rules, and a violation acts with its own `onViolation` semantic.
   * Absent (or empty) means the rule constrains no argument value — the
   * common case, and byte-identical to the format without this field.
   */
  argumentRules: z.array(ArgumentRuleSchema).optional(),
  action: z.enum(["allow", "deny"]),
  /**
   * Who approves a gated call to this rule's tools (ADR 0060). A matching
   * rule contributes this rule to the effective approver rule of the call —
   * independently of whether it allows or denies: `deny` never reaches the
   * approval step, and an `allow` rule can still demand a stricter approver
   * than the flow declares. Absent means the rule says nothing about who
   * approves (byte-identical to the format without this field).
   */
  approval: ApproverRuleSchema.optional(),
  /** Human-readable explanation included in the denial error. */
  reason: z.string().optional(),
});

export const ToolAuthzPolicySchema = z.object({
  rules: z.array(RuleSchema).default([]),
  defaultAction: z.enum(["allow", "deny"]).default("allow"),
  /**
   * `observe` evaluates the whole policy and refuses nothing: what it would
   * have refused is logged and counted. For trying a policy out on live
   * traffic. Absent = `enforce`.
   */
  mode: z.enum(["enforce", "observe"]).optional(),
});

export type ToolAuthzRule = z.infer<typeof RuleSchema>;
export type ToolAuthzPolicy = z.infer<typeof ToolAuthzPolicySchema>;
export type ConstraintSpec = z.infer<typeof ConstraintSchema>;
export type ArgumentRuleSpec = z.infer<typeof ArgumentRuleSchema>;

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export interface AuthzDecision {
  allowed: boolean;
  /** ID of the rule that triggered this decision, or "default". */
  ruleId: string;
  reason?: string;
}

/**
 * One origin gate that a call violates (ADR-0047): which rule asked for
 * the argument, what origin the value actually carries, and what the rule
 * wants to happen about it.
 */
export interface ArgumentViolation {
  ruleId: string;
  /** The addressed argument (name or dotted path), as written in the rule. */
  arg: string;
  /** Origin the value resolved to: `untrusted` or `unknown`. */
  origin: "untrusted" | "unknown";
  /** Registered sources behind the origin, empty for `unknown`. */
  sources: readonly string[];
  onViolation: "approval" | "deny";
}

/**
 * The full record of one rule-addressed argument on a call (T4.6): the
 * origin it resolved to and whether that origin violated the rule. Unlike
 * {@link ArgumentViolation} this also covers arguments that PASSED (a
 * `trusted` origin, `violated: false`), which is what the receipt's
 * `information_flow` attestation needs — a per-call record of every argument
 * an origin policy actually looked at, not just the ones that tripped.
 */
export interface ArgumentEvaluation {
  ruleId: string;
  arg: string;
  origin: "trusted" | "untrusted" | "unknown";
  /** Registered sources behind the origin, empty for `trusted`/`unknown`. */
  sources: readonly string[];
  /** True when the origin failed `requireOrigin` (untrusted or unknown). */
  violated: boolean;
  onViolation: "approval" | "deny";
}

/**
 * One policy rule that applies to a call and carries an approver rule
 * (ADR 0060): the effective rule of the call is the strictest among these
 * plus the flow-level declarations (`approver-rule.ts`).
 */
export interface ApproverRuleMatch {
  ruleId: string;
  rule: ApproverRule;
}

/** How many violations one evaluation reports at most (message-size cap). */
const MAX_REPORTED_VIOLATIONS = 8;

/**
 * Resolve an argument address: a plain name, or a dotted path into nested
 * objects (`filter.tag`). A path that does not exist yields `undefined`,
 * which is NOT a violation — a call that carries no value for the address
 * forwards nothing that could come from untrusted content, the same reading
 * {@link constraintViolated} applies to a missing constrained argument.
 */
function resolveArgAddress(
  args: Record<string, unknown>,
  path: string,
): unknown {
  let current: unknown = args;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

// ---------------------------------------------------------------------------
// Matching helpers
// ---------------------------------------------------------------------------

/** `server/*` also matches a tool that is called `server`. */
export function toolMatches(pattern: string, toolId: string): boolean {
  return (
    globMatches(pattern, toolId) ||
    (pattern.endsWith("/*") && globMatches(pattern.slice(0, -2), toolId))
  );
}

function contextMatches(
  match: z.infer<typeof MatchSchema> | undefined,
  ctx: RequestContext,
): boolean {
  if (match === undefined) return true;
  if (match.tenantId !== undefined && match.tenantId !== ctx.clientId)
    return false;
  if (match.userId !== undefined && match.userId !== ctx.userId) return false;
  if (match.clientId !== undefined && match.clientId !== ctx.clientId)
    return false;
  if (match.role !== undefined && match.role !== ctx.role) return false;
  return true;
}

/**
 * Returns true when the constraint is violated (i.e. the value is out of policy).
 * A missing argument is treated as a pass (not a violation) — the constraint
 * only applies when the arg is present in the call.
 */
function constraintViolated(
  argName: string,
  spec: ConstraintSpec,
  args: Record<string, unknown>,
): boolean {
  if (!(argName in args)) return false;
  const val = args[argName];
  if (typeof val === "number") {
    if (spec.min !== undefined && val < spec.min) return true;
    if (spec.max !== undefined && val > spec.max) return true;
  }
  if (spec.allowedValues !== undefined) {
    const allowed = spec.allowedValues;
    // JSON comparison for primitives and simple values.
    const valStr = JSON.stringify(val);
    if (!allowed.some((a) => JSON.stringify(a) === valStr)) return true;
  }
  return false;
}

/**
 * Decides whether the constraint set is breached for a matching tool call.
 *   - `mode === "all"` (default): breached only when EVERY constraint fires (AND).
 *   - `mode === "any"`: breached when AT LEAST ONE constraint fires (OR).
 * With no constraints the rule fires on context match alone.
 */
function constraintsViolated(
  constraints: Record<string, ConstraintSpec> | undefined,
  args: Record<string, unknown>,
  mode: "all" | "any" = "all",
): boolean {
  if (constraints === undefined) return true; // no constraints → rule fires on context match alone
  const entries = Object.entries(constraints);
  if (entries.length === 0) return true;
  const fired = (e: [string, ConstraintSpec]) =>
    constraintViolated(e[0], e[1], args);
  return mode === "any" ? entries.some(fired) : entries.every(fired);
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export interface ToolAuthzPolicyDescription {
  /** Present only when the policy refuses nothing (see the schema). */
  mode?: "observe";
  active: boolean;
  ruleCount: number;
  defaultAction: "allow" | "deny";
  rules: Array<{
    id: string;
    tool: string;
    action: "allow" | "deny";
    match?: Record<string, string>;
    constraints?: Record<string, ConstraintSpec>;
    constraintMode?: "all" | "any";
    argumentRules?: ArgumentRuleSpec[];
    approval?: ApproverRule;
    reason?: string;
  }>;
}

export interface ToolAuthzEngine {
  /**
   * Evaluate whether the tool call is permitted.
   * Fast path (no policy, or no rules and allow by default): returns `{ allowed: true, ruleId: "default" }`.
   */
  evaluate(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
  ): AuthzDecision;

  /**
   * True when the policy can refuse a call: at least one rule, or
   * `defaultAction: "deny"`. Call sites consult the engine only then.
   */
  readonly active: boolean;

  /**
   * True when at least one rule carries `argumentRules` (ADR-0047). The
   * per-execution provenance registry is built only when this is true, so a
   * run under a rule set without origin policies tracks no values at all.
   */
  readonly hasArgumentRules: boolean;

  /**
   * Provenance gates (ADR-0047) that apply to one call, evaluated against the
   * execution's value registry. Every rule whose `tool` and `match` apply
   * contributes its `argumentRules`, independently of the allow/deny cascade
   * and of `constraints` — an origin gate is not a value bound. A rule that
   * addresses an argument the call does not carry contributes nothing.
   * Returns an empty array when no rule uses `argumentRules`, so a policy
   * without the field costs one pass over the rules and no registry lookup.
   */
  evaluateArguments(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentViolation[];

  /**
   * The full per-argument record of the origin gates that apply to one call
   * (T4.6): every rule-addressed argument the call carries, with its resolved
   * origin and whether it violated the rule — including the arguments that
   * PASSED. This is the source of the receipt's `information_flow`
   * attestation, which needs a complete record of what an origin policy
   * looked at, not just the violations. Returns an empty array when no rule
   * uses `argumentRules`.
   */
  evaluateArgumentsDetailed(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentEvaluation[];

  /**
   * Rules that apply to one call and carry an approver rule (ADR 0060).
   * Like {@link ToolAuthzEngine.evaluateArguments} this is independent of the
   * allow/deny cascade — every matching rule contributes — so the effective
   * approver rule of a call sees every declaration, not just the first.
   * Returns an empty array when no rule uses `approval`.
   */
  approvalRules(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
  ): ApproverRuleMatch[];

  /** Returns a read-only description of the loaded policy (for the dashboard). */
  describe(): ToolAuthzPolicyDescription;

  /**
   * Stable SHA-256 hex digest identifying the policy in force (Decision_Receipt
   * policy hash, Req 15.2). Engines without a real policy return a documented
   * marker string instead of a digest so a receipt never implies a policy that
   * was not loaded.
   */
  policyHash(): string;
}

/**
 * Whether a policy has to be asked at all. An empty rule list with
 * `defaultAction: "deny"` refuses every call, so it must count as active;
 * only an empty list that allows by default decides nothing.
 */
export function policyDecides(
  policy: Pick<ToolAuthzPolicy, "rules" | "defaultAction">,
): boolean {
  return policy.rules.length > 0 || policy.defaultAction === "deny";
}

class ToolAuthzEngineImpl implements ToolAuthzEngine {
  constructor(private readonly policy: ToolAuthzPolicy) {}

  policyHash(): string {
    return createHash("sha256")
      .update(canonicalizeJson(this.policy), "utf8")
      .digest("hex");
  }

  get active(): boolean {
    return policyDecides(this.policy);
  }

  /**
   * True when at least one rule carries `argumentRules` (ADR-0047). This is
   * what opens the provenance registry for an execution: a rule set without
   * the field tracks no values at all.
   */
  get hasArgumentRules(): boolean {
    return this.policy.rules.some(
      (r) => r.argumentRules !== undefined && r.argumentRules.length > 0,
    );
  }

  describe(): ToolAuthzPolicyDescription {
    return {
      active: this.active,
      ruleCount: this.policy.rules.length,
      defaultAction: this.policy.defaultAction,
      rules: this.policy.rules.map((r) => ({
        id: r.id,
        tool: r.tool,
        action: r.action,
        ...(r.match !== undefined
          ? { match: r.match as Record<string, string> }
          : {}),
        ...(r.constraints !== undefined ? { constraints: r.constraints } : {}),
        ...(r.constraintMode !== undefined
          ? { constraintMode: r.constraintMode }
          : {}),
        ...(r.argumentRules !== undefined
          ? { argumentRules: r.argumentRules }
          : {}),
        ...(r.approval !== undefined ? { approval: r.approval } : {}),
        ...(r.reason !== undefined ? { reason: r.reason } : {}),
      })),
    };
  }

  evaluateArguments(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentViolation[] {
    const violations: ArgumentViolation[] = [];
    for (const evaluation of this.eachArgumentEvaluation(
      toolId,
      args,
      ctx,
      registry,
    )) {
      if (!evaluation.violated) continue;
      violations.push({
        ruleId: evaluation.ruleId,
        arg: evaluation.arg,
        origin: evaluation.origin === "untrusted" ? "untrusted" : "unknown",
        sources: evaluation.sources,
        onViolation: evaluation.onViolation,
      });
      if (violations.length >= MAX_REPORTED_VIOLATIONS) break;
    }
    return violations;
  }

  evaluateArgumentsDetailed(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentEvaluation[] {
    return [...this.eachArgumentEvaluation(toolId, args, ctx, registry)];
  }

  /**
   * Shared scan behind {@link evaluateArguments} and
   * {@link evaluateArgumentsDetailed}: one record per rule-addressed
   * argument the call carries, in rule order, including the ones whose
   * origin passed. The caller stops the generator once its report is full.
   */
  *eachArgumentEvaluation(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): Generator<ArgumentEvaluation> {
    for (const rule of this.policy.rules) {
      if (rule.argumentRules === undefined || rule.argumentRules.length === 0)
        continue;
      if (!toolMatches(rule.tool, toolId)) continue;
      if (!contextMatches(rule.match, ctx)) continue;
      for (const argRule of rule.argumentRules) {
        const value = resolveArgAddress(args, argRule.arg);
        // A call that carries no value for the address forwards nothing that
        // could come from untrusted content — not a violation, and nothing
        // to attest either.
        if (value === undefined) continue;
        const info = originOfArgument(registry, value, argRule.arg);
        yield {
          ruleId: rule.id,
          arg: argRule.arg,
          origin: info.origin,
          sources: info.sources,
          violated: info.origin !== "trusted",
          onViolation: argRule.onViolation,
        };
      }
    }
  }

  evaluate(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
  ): AuthzDecision {
    for (const rule of this.policy.rules) {
      if (!toolMatches(rule.tool, toolId)) continue;
      if (!contextMatches(rule.match, ctx)) continue;
      if (
        !constraintsViolated(
          rule.constraints,
          args,
          rule.constraintMode ?? "all",
        )
      )
        continue;
      // Rule matches.
      return {
        allowed: rule.action === "allow",
        ruleId: rule.id,
        reason: rule.reason,
      };
    }
    // No rule matched → use the policy default.
    return {
      allowed: this.policy.defaultAction === "allow",
      ruleId: "default",
    };
  }

  /**
   * Every rule that applies to the call (tool, context and constraints match,
   * as in `evaluate`) and carries an approver rule (ADR 0060), in rule order.
   * Unlike the allow/deny cascade this collects ALL matching rules: the
   * effective approver rule is the strictest of them plus the flow-level
   * declarations, so a later stricter rule is never hidden by an earlier one.
   */
  approvalRules(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
  ): ApproverRuleMatch[] {
    const out: ApproverRuleMatch[] = [];
    for (const rule of this.policy.rules) {
      if (rule.approval === undefined) continue;
      if (!toolMatches(rule.tool, toolId)) continue;
      if (!contextMatches(rule.match, ctx)) continue;
      if (
        !constraintsViolated(
          rule.constraints,
          args,
          rule.constraintMode ?? "all",
        )
      )
        continue;
      out.push({ ruleId: rule.id, rule: rule.approval });
    }
    return out;
  }
}

/** What a policy in observe mode would have done; never argument values. */
export interface ObservedRefusal {
  toolId: string;
  ruleId: string;
  kind: "deny" | "argument";
  /** The argument, for `argument`. */
  arg?: string;
  executionId?: string;
}

/** How many refusals are remembered so that one call is reported once. */
const OBSERVED_MEMORY = 5_000;

/** Runs a policy without letting it refuse anything. */
class ObservingToolAuthzEngine implements ToolAuthzEngine {
  private readonly reported = new Set<string>();
  constructor(
    private readonly inner: ToolAuthzEngine,
    private readonly onObserved?: (refusal: ObservedRefusal) => void,
  ) {}

  get active(): boolean {
    return this.inner.active;
  }
  get hasArgumentRules(): boolean {
    return this.inner.hasArgumentRules;
  }
  policyHash(): string {
    return this.inner.policyHash();
  }
  describe(): ToolAuthzPolicyDescription {
    return { ...this.inner.describe(), mode: "observe" };
  }

  /** A call is evaluated more than once on its way; it counts once. */
  private report(args: Record<string, unknown>, refusal: ObservedRefusal): void {
    const key = createHash("sha256")
      .update(JSON.stringify([refusal, args]), "utf8")
      .digest("hex");
    if (this.reported.has(key)) return;
    if (this.reported.size >= OBSERVED_MEMORY) this.reported.clear();
    this.reported.add(key);
    this.onObserved?.(refusal);
  }

  evaluate(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
  ): AuthzDecision {
    const decision = this.inner.evaluate(toolId, args, ctx);
    if (decision.allowed) return decision;
    this.report(args, {
      toolId,
      ruleId: decision.ruleId,
      kind: "deny",
      executionId: ctx.executionId,
    });
    return { allowed: true, ruleId: decision.ruleId };
  }

  evaluateArguments(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentViolation[] {
    for (const v of this.inner.evaluateArguments(toolId, args, ctx, registry)) {
      this.report(args, {
        toolId,
        ruleId: v.ruleId,
        kind: "argument",
        arg: v.arg,
        executionId: ctx.executionId,
      });
    }
    return [];
  }

  evaluateArgumentsDetailed(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentEvaluation[] {
    // The origin goes on the receipt as it is; nothing was violated, because
    // nothing was enforced.
    return this.inner
      .evaluateArgumentsDetailed(toolId, args, ctx, registry)
      .map((e) => ({ ...e, violated: false }));
  }

  approvalRules(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
  ): ApproverRuleMatch[] {
    // Observe mode refuses nothing, but the approver rule of a matching rule
    // is not a refusal: the call still needs approval under the rule it
    // declares, so the rules pass through unchanged.
    return this.inner.approvalRules(toolId, args, ctx);
  }
}

class NoopToolAuthzEngine implements ToolAuthzEngine {
  readonly active = false;
  readonly hasArgumentRules = false;
  evaluate(): AuthzDecision {
    return { allowed: true, ruleId: "default" };
  }
  evaluateArguments(): ArgumentViolation[] {
    return [];
  }
  evaluateArgumentsDetailed(): ArgumentEvaluation[] {
    return [];
  }
  approvalRules(): ApproverRuleMatch[] {
    return [];
  }
  describe(): ToolAuthzPolicyDescription {
    return { active: false, ruleCount: 0, defaultAction: "allow", rules: [] };
  }
  policyHash(): string {
    return TOOL_AUTHZ_NOOP_MARKER;
  }
}

/**
 * Fail-closed engine used when a policy file is present but could not be parsed
 * and the operator opted into fail-closed mode. Denies EVERY tool call so a
 * broken/corrupt policy degrades to "no tools" rather than "all tools allowed"
 * (which is what a Noop engine would do). It reports `active: true` so the
 * dispatch site actually consults it.
 */
class DenyAllToolAuthzEngine implements ToolAuthzEngine {
  readonly active = true;
  readonly hasArgumentRules = false;
  constructor(private readonly denyReason: string) {}
  evaluate(): AuthzDecision {
    return { allowed: false, ruleId: "fail-closed", reason: this.denyReason };
  }
  evaluateArguments(): ArgumentViolation[] {
    return [];
  }
  evaluateArgumentsDetailed(): ArgumentEvaluation[] {
    return [];
  }
  approvalRules(): ApproverRuleMatch[] {
    // Nothing is allowed under a broken policy, so nobody ever approves under
    // one either.
    return [];
  }
  describe(): ToolAuthzPolicyDescription {
    return { active: true, ruleCount: 0, defaultAction: "deny", rules: [] };
  }
  policyHash(): string {
    return TOOL_AUTHZ_DENY_ALL_MARKER;
  }
}

/**
 * Documented policy-hash markers for engines without a real policy
 * (Decision_Receipt policy provenance, Req 15.2). A receipt carrying a marker
 * states honestly that no rule set was in force, instead of a digest that
 * would imply one.
 */
export const TOOL_AUTHZ_NOOP_MARKER = "atf:tool-authz:noop";
export const TOOL_AUTHZ_DENY_ALL_MARKER = "atf:tool-authz:deny-all";

const FAIL_CLOSED_REASON =
  "tool authorization policy failed to load — denying all tool calls (fail-closed)";

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** Options controlling how a policy-load failure is handled. */
export interface ToolAuthzFactoryOptions {
  /**
   * When true (the default), a malformed/unparseable policy yields a
   * {@link DenyAllToolAuthzEngine} (every tool call denied) instead of a
   * permissive no-op. This aligns tool authorization with the "security fails
   * closed" principle: a broken policy must not silently grant access. Set to
   * `false` only to consciously opt into the legacy fail-open behaviour.
   */
  failClosed?: boolean;
  /**
   * Who takes the decisions (ADR 0051). `native` (the default) is the engine in
   * this file; `cedar` translates the same policy to Cedar and lets Cedar
   * decide. A policy Cedar cannot express exactly is treated like a malformed
   * one; Cedar not loading at all throws, so startup fails.
   */
  engine?: "native" | "cedar";
  /** Told what a policy in observe mode would have refused. */
  onObserved?: (refusal: ObservedRefusal) => void;
}

/** Build the engine for a validated, non-empty policy. */
function buildEngine(
  policy: ToolAuthzPolicy,
  opts: ToolAuthzFactoryOptions,
): { engine: ToolAuthzEngine; error?: string } {
  const built = buildEnforcingEngine(policy, opts);
  // A policy that could not be built denies everything, also in observe mode.
  return policy.mode === "observe" && built.error === undefined
    ? { engine: new ObservingToolAuthzEngine(built.engine, opts.onObserved) }
    : built;
}

function buildEnforcingEngine(
  policy: ToolAuthzPolicy,
  opts: ToolAuthzFactoryOptions,
): { engine: ToolAuthzEngine; error?: string } {
  if (opts.engine !== "cedar") return { engine: new ToolAuthzEngineImpl(policy) };
  try {
    return { engine: createCedarToolAuthzEngine(policy) };
  } catch (err) {
    if (!(err instanceof CedarTranslationError)) throw err;
    return {
      engine:
        opts.failClosed === false
          ? new NoopToolAuthzEngine()
          : new DenyAllToolAuthzEngine(FAIL_CLOSED_REASON),
      error: err.message,
    };
  }
}

/** Public entry point to build the fail-closed engine (e.g. from the loader). */
export function createDenyAllToolAuthzEngine(reason?: string): ToolAuthzEngine {
  return new DenyAllToolAuthzEngine(reason ?? FAIL_CLOSED_REASON);
}

/**
 * Build a ToolAuthzEngine from a raw policy object (already parsed from JSON).
 * Returns a no-op engine when `policy` is undefined, or has no rules and allows
 * by default. When the
 * object fails schema validation, returns a fail-closed deny-all engine by
 * default (secure default); pass `opts.failClosed: false` for a permissive no-op.
 */
export function createToolAuthzEngine(
  policy: unknown,
  opts: ToolAuthzFactoryOptions = {},
): ToolAuthzEngine {
  if (policy === null || policy === undefined) return new NoopToolAuthzEngine();
  const parsed = ToolAuthzPolicySchema.safeParse(policy);
  if (!parsed.success) {
    // Malformed policy: fail closed (deny all) by default; only fail open when
    // the caller explicitly opted out (failClosed === false).
    return opts.failClosed === false
      ? new NoopToolAuthzEngine()
      : new DenyAllToolAuthzEngine(FAIL_CLOSED_REASON);
  }
  if (!policyDecides(parsed.data)) return new NoopToolAuthzEngine();
  return buildEngine(parsed.data, opts).engine;
}

/**
 * Build a ToolAuthzEngine from a raw JSON string.
 * Returns `{ engine, error }` — `error` is set when parsing failed. On failure
 * the engine denies all calls by default (secure default); pass
 * `opts.failClosed: false` for a permissive no-op.
 */
export function createToolAuthzEngineFromJson(
  json: string,
  opts: ToolAuthzFactoryOptions = {},
): { engine: ToolAuthzEngine; error?: string } {
  const failEngine = (): ToolAuthzEngine =>
    opts.failClosed === false
      ? new NoopToolAuthzEngine()
      : new DenyAllToolAuthzEngine(FAIL_CLOSED_REASON);
  try {
    const raw: unknown = JSON.parse(json);
    const parsed = ToolAuthzPolicySchema.safeParse(raw);
    if (!parsed.success) {
      return {
        engine: failEngine(),
        error: parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
      };
    }
    return buildEngine(parsed.data, opts);
  } catch (err) {
    if (err instanceof CedarUnavailableError) throw err;
    return {
      engine: failEngine(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
