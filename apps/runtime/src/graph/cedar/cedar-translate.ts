// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Translation of the declarative tool-authorization policy (ADR 0011, with the
 * argument rules of ADR 0047) into Cedar policies (ADR 0051, T9.1).
 *
 * The native engine is first-match-wins over an ordered rule list. Cedar has
 * no order: a satisfied `forbid` beats every `permit`. To keep the decision
 * identical, rule i is emitted as a policy that is satisfied only when its own
 * condition holds AND no earlier rule's condition does, and the default action
 * is satisfied only when no rule's condition does. Exactly one policy of the
 * set is satisfied for any request, so its effect is the decision and the
 * policy set alone carries the full semantics (it can be exported and read or
 * analysed without this code).
 *
 * Request shape, built by `cedar-engine.ts`:
 *   principal User::"<userId>", action Action::"call", resource Tool::"<tool>"
 *   context { tool, clientId?, userId?, role?,
 *             argsJson  { <arg>: JSON text of the value },
 *             argsFloor { <arg>: decimal, numbers only, rounded down to 4 places },
 *             argsCeil  { <arg>: decimal, numbers only, rounded up to 4 places } }
 *
 * Numbers: Cedar has integers and a 4-place decimal, JavaScript has doubles.
 * `value > max` is decided as `ceil4(value) > max` and `value < min` as
 * `floor4(value) < min`. That is exact when the bound itself has at most four
 * decimal places, which the translation requires (it refuses a policy
 * otherwise rather than approximating). The rounding works on the shortest
 * decimal text of the double, whose order equals the order of the doubles.
 */

import type { ToolAuthzPolicy, ToolAuthzRule } from "../tool-authz.js";

/** A policy the translation cannot express exactly; the loader fails closed. */
export class CedarTranslationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CedarTranslationError";
  }
}

/** Upper bound on rules: the partition makes the policy text grow with n². */
export const MAX_CEDAR_RULES = 200;

const DECIMAL_SCALE = 4;
/** Largest scaled value of a Cedar decimal (i64 with four places). */
const DECIMAL_MAX_SCALED = 9223372036854775807n;
/** Bounds must stay clear of the clamp so clamped request values compare right. */
const BOUND_LIMIT_SCALED = 9_000_000_000_000_000_000n;

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** Exact floor and ceiling at four decimal places of a double's shortest text. */
export function scaleDecimal(value: number): { floor: bigint; ceil: bigint } {
  if (!Number.isFinite(value)) {
    throw new CedarTranslationError(`number ${String(value)} is not finite`);
  }
  const m = /^(-)?(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(value));
  if (m === null) throw new CedarTranslationError(`cannot read number ${String(value)}`);
  const negative = m[1] === "-";
  const frac = m[3] ?? "";
  const digits = BigInt((m[2] ?? "0") + frac);
  const shift = Number(m[4] ?? "0") - frac.length + DECIMAL_SCALE;
  let floor: bigint;
  let ceil: bigint;
  if (shift >= 0) {
    floor = ceil = digits * 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    floor = digits / divisor;
    ceil = digits % divisor === 0n ? floor : floor + 1n;
  }
  return negative ? { floor: -ceil, ceil: -floor } : { floor, ceil };
}

function clamp(scaled: bigint): bigint {
  if (scaled > DECIMAL_MAX_SCALED) return DECIMAL_MAX_SCALED;
  if (scaled < -DECIMAL_MAX_SCALED) return -DECIMAL_MAX_SCALED;
  return scaled;
}

/** Cedar decimal literal text, always with four places. */
export function decimalText(scaled: bigint): string {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  const base = 10n ** BigInt(DECIMAL_SCALE);
  const frac = String(abs % base).padStart(DECIMAL_SCALE, "0");
  return `${negative ? "-" : ""}${abs / base}.${frac}`;
}

/** Context value (Cedar JSON extension form) for a request number. */
export function decimalContextValues(value: number): {
  floor: { __extn: { fn: "decimal"; arg: string } };
  ceil: { __extn: { fn: "decimal"; arg: string } };
} {
  const { floor, ceil } = scaleDecimal(value);
  return {
    floor: { __extn: { fn: "decimal", arg: decimalText(clamp(floor)) } },
    ceil: { __extn: { fn: "decimal", arg: decimalText(clamp(ceil)) } },
  };
}

function boundLiteral(ruleId: string, arg: string, kind: string, bound: number): string {
  const { floor, ceil } = scaleDecimal(bound);
  if (floor !== ceil) {
    throw new CedarTranslationError(
      `rule "${ruleId}": ${kind} of "${arg}" has more than ${DECIMAL_SCALE} decimal places`,
    );
  }
  if (floor >= BOUND_LIMIT_SCALED || floor <= -BOUND_LIMIT_SCALED) {
    throw new CedarTranslationError(`rule "${ruleId}": ${kind} of "${arg}" is out of range`);
  }
  return `decimal("${decimalText(floor)}")`;
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/** A Cedar string literal. */
export function cedarString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

/** The same match as `globMatches`: literal text, or `like` with `*` as wildcard. */
function globCondition(pattern: string): string {
  if (!pattern.includes("*")) return `context.tool == ${cedarString(pattern)}`;
  return `context.tool like ${cedarString(pattern)}`;
}

/** Marker for a present argument whose JSON text is `undefined`. */
export const UNDEFINED_JSON = "\u0000undefined";

/** JSON text used for allowedValues equality, exactly as the native engine compares. */
export function jsonKey(value: unknown): string {
  const text = JSON.stringify(value) as string | undefined;
  return text === undefined ? UNDEFINED_JSON : text;
}

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

function toolCondition(pattern: string): string {
  if (pattern === "*") return "true";
  if (pattern.endsWith("/*")) {
    return `(${globCondition(pattern.slice(0, -2))} || ${globCondition(pattern)})`;
  }
  return globCondition(pattern);
}

function contextCondition(match: ToolAuthzRule["match"]): string {
  if (match === undefined) return "true";
  const parts: string[] = [];
  // `tenantId` is compared with the request's client id, as the native engine does.
  const pairs: Array<[string | undefined, string]> = [
    [match.tenantId, "clientId"],
    [match.userId, "userId"],
    [match.clientId, "clientId"],
    [match.role, "role"],
  ];
  for (const [want, field] of pairs) {
    if (want === undefined) continue;
    parts.push(`(context has ${field} && context.${field} == ${cedarString(want)})`);
  }
  return parts.length === 0 ? "true" : parts.join(" && ");
}

function constraintCondition(rule: ToolAuthzRule, arg: string, spec: NonNullable<ToolAuthzRule["constraints"]>[string]): string {
  const key = cedarString(arg);
  const breaches: string[] = [];
  if (spec.max !== undefined) {
    breaches.push(
      `(context.argsCeil has ${key} && context.argsCeil[${key}].greaterThan(${boundLiteral(rule.id, arg, "max", spec.max)}))`,
    );
  }
  if (spec.min !== undefined) {
    breaches.push(
      `(context.argsFloor has ${key} && context.argsFloor[${key}].lessThan(${boundLiteral(rule.id, arg, "min", spec.min)}))`,
    );
  }
  if (spec.allowedValues !== undefined) {
    const set = spec.allowedValues.map((v) => cedarString(jsonKey(v))).join(", ");
    breaches.push(`!([${set}].contains(context.argsJson[${key}]))`);
  }
  if (breaches.length === 0) return "false";
  return `(context.argsJson has ${key} && (${breaches.join(" || ")}))`;
}

function constraintsCondition(rule: ToolAuthzRule): string {
  const entries = Object.entries(rule.constraints ?? {});
  if (entries.length === 0) return "true";
  const parts = entries.map(([arg, spec]) => constraintCondition(rule, arg, spec));
  return `(${parts.join(rule.constraintMode === "any" ? " || " : " && ")})`;
}

/** The native engine's "this rule applies to this call". */
export function ruleCondition(rule: ToolAuthzRule): string {
  return `${toolCondition(rule.tool)} && ${contextCondition(rule.match)} && ${constraintsCondition(rule)}`;
}

// ---------------------------------------------------------------------------
// Policy sets
// ---------------------------------------------------------------------------

export interface CedarPolicySets {
  /** Decision set: ids `r<i>` for rule i and `default`. */
  decision: Record<string, string>;
  /** Argument gates that apply to a call (ids `a<i>.<j>`), permit-only. */
  argumentApplies: Record<string, string>;
  /** Argument gates a call violates (ids `a<i>.<j>`), forbid-only. */
  argumentViolations: Record<string, string>;
  /**
   * Approver-rule declarations that apply to a call (ids `p<i>`, ADR 0060),
   * permit-only. Unlike the decision set this carries NO first-match
   * partition: every rule whose tool, context and constraints match is
   * satisfied at once, because the effective approver rule is the strictest
   * of ALL matching declarations, not the first one.
   */
  approverRules: Record<string, string>;
}

/**
 * Cedar annotation carrying a rule's approver rule as JSON text (ADR 0060).
 * The annotation is informational — the decision never reads it; the engine
 * maps a satisfied `p<i>` back to the source rule. It exists so an exported
 * policy set (`toCedarText`) still says WHO each gated tool needs, which is
 * what an operator reviewing the Cedar text offline has to see.
 */
function approvalAnnotation(rule: ToolAuthzRule): string {
  if (rule.approval === undefined) return "";
  return `@atf_approval(${cedarString(JSON.stringify(rule.approval))})\n`;
}

function policy(effect: "permit" | "forbid", id: string, condition: string, annotation = ""): string {
  return `@id(${cedarString(id)})\n${annotation}${effect} (principal, action, resource)\nwhen { ${condition} };`;
}

export function translateToolAuthzPolicy(source: ToolAuthzPolicy): CedarPolicySets {
  if (source.rules.length > MAX_CEDAR_RULES) {
    throw new CedarTranslationError(
      `${source.rules.length} rules exceed the Cedar translation limit of ${MAX_CEDAR_RULES}`,
    );
  }
  const decision: Record<string, string> = {};
  const earlier: string[] = [];
  source.rules.forEach((rule, i) => {
    const own = ruleCondition(rule);
    const condition = earlier.length === 0 ? own : `${own} && ${earlier.map((c) => `!(${c})`).join(" && ")}`;
    decision[`r${i}`] = policy(
      rule.action === "allow" ? "permit" : "forbid",
      `r${i}`,
      condition,
      approvalAnnotation(rule),
    );
    earlier.push(own);
  });
  decision["default"] = policy(
    source.defaultAction === "allow" ? "permit" : "forbid",
    "default",
    earlier.length === 0 ? "true" : earlier.map((c) => `!(${c})`).join(" && "),
  );

  const argumentApplies: Record<string, string> = {};
  const argumentViolations: Record<string, string> = {};
  source.rules.forEach((rule, i) => {
    (rule.argumentRules ?? []).forEach((argRule, j) => {
      const id = `a${i}.${j}`;
      const key = cedarString(argRule.arg);
      const applies = `${toolCondition(rule.tool)} && ${contextCondition(rule.match)} && context.argOrigin has ${key}`;
      argumentApplies[id] = policy("permit", id, applies);
      argumentViolations[id] = policy("forbid", id, `${applies} && context.argOrigin[${key}] != "trusted"`);
    });
  });

  const approverRules: Record<string, string> = {};
  source.rules.forEach((rule, i) => {
    if (rule.approval === undefined) return;
    approverRules[`p${i}`] = policy("permit", `p${i}`, ruleCondition(rule));
  });
  return { decision, argumentApplies, argumentViolations, approverRules };
}

/** The decision policies as one Cedar document, for review and external tools. */
export function toCedarText(source: ToolAuthzPolicy): string {
  const sets = translateToolAuthzPolicy(source);
  const parts = Object.values(sets.decision);
  const args = Object.values(sets.argumentViolations);
  return `${[...parts, ...args].join("\n\n")}\n`;
}
