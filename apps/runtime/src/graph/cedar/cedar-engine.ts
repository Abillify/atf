// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tool-authorization engine whose decisions are taken by Cedar (ADR 0051,
 * `TOOL_AUTHZ_ENGINE=cedar`). It reads the same JSON policy as the native
 * engine, translates it once at load (`cedar-translate.ts`) and asks Cedar for
 * every decision. Facts that exist only at run time (the request context, the
 * value-provenance lookups) are gathered here and handed to Cedar as context;
 * Cedar decides what they mean. A failure of Cedar, or an evaluation error in a
 * policy, is a denial.
 */

import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { canonicalizeJson } from "@atf/erasure-contract";
import type * as CedarWasm from "@cedar-policy/cedar-wasm/nodejs";
import type { RequestContext } from "../../types/monitoring.js";
import { originOfArgument, type ProvenanceRegistry } from "../provenance/registry.js";
import type {
  ArgumentEvaluation,
  ArgumentViolation,
  ApproverRuleMatch,
  AuthzDecision,
  ToolAuthzEngine,
  ToolAuthzPolicy,
  ToolAuthzPolicyDescription,
} from "../tool-authz.js";
import {
  decimalContextValues,
  jsonKey,
  translateToolAuthzPolicy,
  type CedarPolicySets,
} from "./cedar-translate.js";

type Cedar = typeof CedarWasm;

/** Cedar could not be loaded or does not work; startup must fail (fail-closed). */
export class CedarUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CedarUnavailableError";
  }
}

const MAX_REPORTED_VIOLATIONS = 8;
const CEDAR_DENY_RULE_ID = "cedar-error";

let cached: Cedar | undefined;

/** Load the Cedar WASM module once and prove it can decide a request. */
export function loadCedar(): Cedar {
  if (cached !== undefined) return cached;
  try {
    const cedar = createRequire(import.meta.url)("@cedar-policy/cedar-wasm/nodejs") as Cedar;
    const probe = cedar.isAuthorized({
      principal: { type: "User", id: "probe" },
      action: { type: "Action", id: "call" },
      resource: { type: "Tool", id: "probe" },
      context: {},
      policies: { staticPolicies: "permit (principal, action, resource);" },
      entities: [],
    });
    if (probe.type !== "success" || probe.response.decision !== "allow") {
      throw new Error("self-test did not allow a permit-all policy");
    }
    cached = cedar;
    return cedar;
  } catch (err) {
    throw new CedarUnavailableError(
      `TOOL_AUTHZ_ENGINE=cedar but the Cedar module could not be loaded: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
}

function resolveArgAddress(args: Record<string, unknown>, path: string): unknown {
  let current: unknown = args;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function setId(prefix: string, set: Record<string, string>): string {
  const digest = createHash("sha256").update(canonicalizeJson(set), "utf8").digest("hex").slice(0, 24);
  return `${prefix}:${digest}`;
}

class CedarToolAuthzEngine implements ToolAuthzEngine {
  private readonly sets: CedarPolicySets;
  private readonly decisionId: string;
  private readonly appliesId: string | undefined;
  private readonly violationsId: string | undefined;
  private readonly approverRulesId: string | undefined;
  private readonly addresses: string[];

  constructor(
    private readonly policy: ToolAuthzPolicy,
    private readonly cedar: Cedar,
  ) {
    this.sets = translateToolAuthzPolicy(policy);
    this.decisionId = this.preparse("decision", this.sets.decision);
    const hasArgs = Object.keys(this.sets.argumentViolations).length > 0;
    this.appliesId = hasArgs ? this.preparse("applies", this.sets.argumentApplies) : undefined;
    this.violationsId = hasArgs ? this.preparse("violations", this.sets.argumentViolations) : undefined;
    this.approverRulesId =
      Object.keys(this.sets.approverRules).length > 0
        ? this.preparse("approvers", this.sets.approverRules)
        : undefined;
    this.addresses = [...new Set(policy.rules.flatMap((r) => (r.argumentRules ?? []).map((a) => a.arg)))];
  }

  private preparse(prefix: string, set: Record<string, string>): string {
    const id = setId(prefix, set);
    const answer = this.cedar.preparsePolicySet(id, { staticPolicies: set });
    if (answer.type !== "success") {
      throw new CedarUnavailableError(
        `translated tool-authorization policy is not valid Cedar: ${answer.errors.map((e) => e.message).join("; ")}`,
      );
    }
    return id;
  }

  get active(): boolean {
    return this.policy.rules.length > 0 || this.policy.defaultAction === "deny";
  }

  get hasArgumentRules(): boolean {
    return this.addresses.length > 0;
  }

  policyHash(): string {
    // The hash of the source policy, as in the native engine, so receipts do not
    // change with the engine: the JSON file is the policy of record.
    return createHash("sha256").update(canonicalizeJson(this.policy), "utf8").digest("hex");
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
        ...(r.match !== undefined ? { match: r.match as Record<string, string> } : {}),
        ...(r.constraints !== undefined ? { constraints: r.constraints } : {}),
        ...(r.constraintMode !== undefined ? { constraintMode: r.constraintMode } : {}),
        ...(r.argumentRules !== undefined ? { argumentRules: r.argumentRules } : {}),
        ...(r.approval !== undefined ? { approval: r.approval } : {}),
        ...(r.reason !== undefined ? { reason: r.reason } : {}),
      })),
    };
  }

  private baseContext(toolId: string, ctx: RequestContext): Record<string, unknown> {
    return {
      tool: toolId,
      ...(ctx.clientId !== undefined ? { clientId: ctx.clientId } : {}),
      ...(ctx.userId !== undefined ? { userId: ctx.userId } : {}),
      ...(ctx.role !== undefined ? { role: ctx.role } : {}),
    };
  }

  private ask(policySetId: string, toolId: string, ctx: Record<string, unknown>) {
    return this.cedar.statefulIsAuthorized({
      principal: { type: "User", id: "caller" },
      action: { type: "Action", id: "call" },
      resource: { type: "Tool", id: toolId },
      context: ctx as never,
      preparsedPolicySetId: policySetId,
      entities: [],
    });
  }

  evaluate(toolId: string, args: Record<string, unknown>, ctx: RequestContext): AuthzDecision {
    const argsJson: Record<string, string> = {};
    const argsFloor: Record<string, unknown> = {};
    const argsCeil: Record<string, unknown> = {};
    try {
      for (const [name, value] of Object.entries(args)) {
        argsJson[name] = jsonKey(value);
        if (typeof value === "number") {
          const d = decimalContextValues(value);
          argsFloor[name] = d.floor;
          argsCeil[name] = d.ceil;
        }
      }
      const answer = this.ask(this.decisionId, toolId, {
        ...this.baseContext(toolId, ctx),
        argsJson,
        argsFloor,
        argsCeil,
      });
      if (answer.type !== "success" || answer.response.diagnostics.errors.length > 0) {
        return deny("cedar evaluation failed — denying (fail-closed)");
      }
      const id = answer.response.diagnostics.reason[0];
      if (answer.response.diagnostics.reason.length !== 1 || id === undefined) {
        return deny("cedar returned no single determining policy — denying (fail-closed)");
      }
      const allowed = answer.response.decision === "allow";
      if (id === "default") return { allowed, ruleId: "default" };
      const rule = this.policy.rules[Number(id.slice(1))];
      if (rule === undefined) return deny("cedar returned an unknown policy id — denying (fail-closed)");
      return { allowed, ruleId: rule.id, reason: rule.reason };
    } catch {
      return deny("cedar evaluation failed — denying (fail-closed)");
    }
  }

  /**
   * The `p<i>` set has no first-match partition (see `cedar-translate.ts`), so
   * every satisfied id is a contributing rule — the same collection the native
   * engine returns by scanning all rules. An unknown id denies by omission
   * (fail-closed): a rule the source policy does not have must not gate.
   */
  approvalRules(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
  ): ApproverRuleMatch[] {
    if (this.approverRulesId === undefined) return [];
    const argsJson: Record<string, string> = {};
    const argsFloor: Record<string, unknown> = {};
    const argsCeil: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(args)) {
      argsJson[name] = jsonKey(value);
      if (typeof value === "number") {
        const d = decimalContextValues(value);
        argsFloor[name] = d.floor;
        argsCeil[name] = d.ceil;
      }
    }
    const answer = this.ask(this.approverRulesId, toolId, {
      ...this.baseContext(toolId, ctx),
      argsJson,
      argsFloor,
      argsCeil,
    });
    if (answer.type !== "success" || answer.response.diagnostics.errors.length > 0) {
      throw new CedarUnavailableError("cedar failed to evaluate approver rules");
    }
    const indexes: number[] = [];
    answer.response.diagnostics.reason.forEach((id) => {
      const index = Number(id.slice(1));
      const rule = this.policy.rules[index];
      if (rule?.approval === undefined) return;
      indexes.push(index);
    });
    // Cedar does not guarantee the order of the determining reasons; the
    // native engine returns rule order, so sort to keep the engines identical.
    return indexes
      .sort((a, b) => a - b)
      .map((i) => {
        const rule = this.policy.rules[i];
        if (rule?.approval === undefined) {
          throw new CedarUnavailableError("cedar returned an unknown approver policy id");
        }
        return { ruleId: rule.id, rule: rule.approval };
      });
  }

  evaluateArguments(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentViolation[] {
    const out: ArgumentViolation[] = [];
    for (const e of this.argumentEvaluations(toolId, args, ctx, registry)) {
      if (!e.violated) continue;
      out.push({
        ruleId: e.ruleId,
        arg: e.arg,
        origin: e.origin === "untrusted" ? "untrusted" : "unknown",
        sources: e.sources,
        onViolation: e.onViolation,
      });
      if (out.length >= MAX_REPORTED_VIOLATIONS) break;
    }
    return out;
  }

  evaluateArgumentsDetailed(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentEvaluation[] {
    return this.argumentEvaluations(toolId, args, ctx, registry);
  }

  private argumentEvaluations(
    toolId: string,
    args: Record<string, unknown>,
    ctx: RequestContext,
    registry: ProvenanceRegistry,
  ): ArgumentEvaluation[] {
    if (this.appliesId === undefined || this.violationsId === undefined) return [];
    const argOrigin: Record<string, string> = {};
    const sourcesByAddress = new Map<string, readonly string[]>();
    const originByAddress = new Map<string, "trusted" | "untrusted" | "unknown">();
    for (const address of this.addresses) {
      const value = resolveArgAddress(args, address);
      if (value === undefined) continue;
      const info = originOfArgument(registry, value, address);
      argOrigin[address] = info.origin;
      originByAddress.set(address, info.origin);
      sourcesByAddress.set(address, info.sources);
    }
    const context = { ...this.baseContext(toolId, ctx), argOrigin };
    const applies = this.ask(this.appliesId, toolId, context);
    const violated = this.ask(this.violationsId, toolId, context);
    if (applies.type !== "success" || violated.type !== "success") {
      throw new CedarUnavailableError("cedar failed to evaluate argument rules");
    }
    if (applies.response.diagnostics.errors.length > 0 || violated.response.diagnostics.errors.length > 0) {
      throw new CedarUnavailableError("cedar reported an error evaluating argument rules");
    }
    const violatedIds = new Set(violated.response.diagnostics.reason);
    const order = (id: string): [number, number] => {
      const [i, j] = id.slice(1).split(".").map(Number);
      return [i ?? 0, j ?? 0];
    };
    const ids = [...applies.response.diagnostics.reason].sort((a, b) => {
      const [ai, aj] = order(a);
      const [bi, bj] = order(b);
      return ai - bi || aj - bj;
    });
    const result: ArgumentEvaluation[] = [];
    for (const id of ids) {
      const [i, j] = order(id);
      const rule = this.policy.rules[i];
      const argRule = rule?.argumentRules?.[j];
      if (rule === undefined || argRule === undefined) continue;
      result.push({
        ruleId: rule.id,
        arg: argRule.arg,
        origin: originByAddress.get(argRule.arg) ?? "unknown",
        sources: sourcesByAddress.get(argRule.arg) ?? [],
        violated: violatedIds.has(id),
        onViolation: argRule.onViolation,
      });
    }
    return result;
  }
}

function deny(reason: string): AuthzDecision {
  return { allowed: false, ruleId: CEDAR_DENY_RULE_ID, reason };
}

/**
 * Build the Cedar engine for an already validated policy. Throws
 * `CedarUnavailableError` when Cedar cannot be loaded and
 * `CedarTranslationError` when the policy cannot be expressed exactly.
 */
export function createCedarToolAuthzEngine(policy: ToolAuthzPolicy): ToolAuthzEngine {
  return new CedarToolAuthzEngine(policy, loadCedar());
}
