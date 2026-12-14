// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Encoding of deployment invariants (`policy-invariants.yaml`) into symbolic
 * Cedar checks (ADR 0067, WS12-T04). The bounded checker `policy prove`
 * enumerates a finite universe; this module states the same kind of property
 * over ALL requests and hands it to the symbolic verifier `tools/cedar-verify`
 * (WS12-T05), which answers `holds` or a concrete counterexample per check.
 *
 * The verifier speaks Cedar primitives only (`always-allows`, `always-denies`,
 * `never-errors`, `implies`, `equivalent`, `disjoint` over named policy sets).
 * Every ATF invariant is therefore encoded here as derived policy sets plus
 * one primitive check, so the Rust side stays a general Cedar tool and the
 * ATF semantics live with the ATF code:
 *
 * 1. `no-write-without-approval` (analysis-model — needs the tool inventory):
 *    let W be the disjunction "context.tool is a write tool not covered by the
 *    approval gate". `implies(decision, permit unless W)` holds exactly when
 *    the decision set allows no write tool without approval.
 * 2. `cross-tenant-isolation` (policy-set): with declared tool ownership,
 *    `implies(decision restricted to tenant T's tools, permit when clientId
 *    is T)` holds exactly when no request without T's client id is allowed on
 *    T's tools. Without ownership, the weaker pairwise form is checked: the
 *    decision restricted to clientId A and the decision restricted to
 *    clientId B must be disjoint for every pair of tenants in the policy.
 * 3. `deny-not-overridden` (policy-set): for every deny rule, the requests
 *    where it is the first matching rule (its own condition and no earlier
 *    rule's) must be disjoint from the set of requests the decision set
 *    allows — a deny is never reached by an allow.
 * 4. `equivalent-except` (policy-set, diff proof for reviews): with E the
 *    disjunction of the conditions of the declared exception rules of both
 *    versions, `equivalent(current restricted to !E, baseline restricted to
 *    !E)` holds exactly when the two policy versions allow the same requests
 *    outside the declared places.
 *
 * Derived sets are built by conjoining a condition onto the exported policy
 * text (the generator's shape is fixed and checked) and every set of a job —
 * exported, baseline and derived — is parsed and validated through the Cedar
 * WASM module against the job schema before the job is emitted. A job that
 * does not validate is an error, never a skipped check.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { canonicalizeJson } from "@atf/erasure-contract";
import type * as CedarWasm from "@cedar-policy/cedar-wasm/nodejs";
import { z } from "zod";
import {
  type Ed25519EvidenceKey,
  signEvidenceBytes,
} from "../../observability/evidence-key.js";
import type { ToolInfo } from "../../policy/policy-prove.js";
import { toolRequiresApproval } from "../approval-gate.js";
import type { ToolAuthzPolicy, ToolAuthzRule } from "../tool-authz.js";
import { buildAnalysisSchemaJson, collectArgumentNames } from "./cedar-export.js";
import { cedarString, ruleCondition, translateToolAuthzPolicy } from "./cedar-translate.js";

type Cedar = typeof CedarWasm;

/** Format tag of the invariants file. */
export const SMT_INVARIANTS_FORMAT = "atf-policy-invariants/1";
/** Format tag of the JSON job written to the verifier's stdin. */
export const SMT_VERIFY_JOB_FORMAT = "atf-cedar-verify-job/1";
/** Format tag of the JSON report the verifier writes to stdout. */
export const SMT_VERIFY_REPORT_FORMAT = "atf-cedar-verify-report/1";

/** An invariant that cannot be encoded, or a job that does not validate. */
export class SmtInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SmtInvariantError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// The invariants file
// ---------------------------------------------------------------------------

const BuiltinInvariantSchema = z.discriminatedUnion("type", [
  z
    .object({
      id: z.string().min(1),
      description: z.string().optional(),
      type: z.literal("no-write-without-approval"),
      /** The runtime's APPROVAL_REQUIRE_TOOLS; also settable per run. */
      approvalRequireTools: z.array(z.string()).optional(),
    })
    .strict(),
  z
    .object({
      id: z.string().min(1),
      description: z.string().optional(),
      type: z.literal("cross-tenant-isolation"),
      /** Tenants to check; default: every tenant the policy matches on. */
      tenants: z.array(z.string().min(1)).optional(),
      /** Declared tool ownership: tenant → tool patterns (exact or `*` glob). */
      tenantTools: z.record(z.string().min(1), z.array(z.string().min(1))).optional(),
    })
    .strict(),
  z.object({ id: z.string().min(1), description: z.string().optional(), type: z.literal("deny-not-overridden") }).strict(),
  z
    .object({
      id: z.string().min(1),
      description: z.string().optional(),
      type: z.literal("equivalent-except"),
      /** Baseline policy file (version N), relative to the invariants file. */
      baseline: z.string().min(1),
      /** Source rule ids allowed to differ between the versions. */
      exceptions: z.array(z.string().min(1)).optional(),
    })
    .strict(),
]);

const RawSetSchema = z.enum(["decision", "argument-applies", "argument-violations"]);

const RawInvariantSchema = z.discriminatedUnion("check", [
  z
    .object({
      id: z.string().min(1),
      description: z.string().optional(),
      check: z.enum(["always-allows", "always-denies", "never-errors"]),
      set: RawSetSchema,
      /** Cedar condition; the check runs on the set restricted to it. */
      filter: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      id: z.string().min(1),
      description: z.string().optional(),
      check: z.enum(["implies", "disjoint"]),
      left: RawSetSchema,
      right: RawSetSchema,
    })
    .strict(),
  z
    .object({
      id: z.string().min(1),
      description: z.string().optional(),
      check: z.literal("equivalent"),
      left: RawSetSchema,
      right: RawSetSchema,
    })
    .strict(),
]);

const InvariantEntrySchema = z.union([BuiltinInvariantSchema, RawInvariantSchema]);

/** The invariants file: a list, or an object with a format tag and the list. */
export const SmtInvariantsFileSchema = z.union([
  z.array(InvariantEntrySchema).min(1),
  z
    .object({
      format: z.literal(SMT_INVARIANTS_FORMAT).optional(),
      invariants: z.array(InvariantEntrySchema).min(1),
    })
    .strict(),
]);

export type BuiltinInvariant = z.infer<typeof BuiltinInvariantSchema>;
export type RawInvariant = z.infer<typeof RawInvariantSchema>;
export type SmtInvariant = z.infer<typeof InvariantEntrySchema>;

export function parseSmtInvariantsFile(raw: unknown): SmtInvariant[] {
  const parsed = SmtInvariantsFileSchema.parse(raw);
  return Array.isArray(parsed) ? parsed : parsed.invariants;
}

// ---------------------------------------------------------------------------
// The verifier job
// ---------------------------------------------------------------------------

export interface SmtCheck {
  id: string;
  invariant: string;
  kind: "always-allows" | "always-denies" | "never-errors" | "implies" | "equivalent" | "disjoint";
  set?: string;
  from?: string;
  to?: string;
  left?: string;
  right?: string;
}

export interface SmtVerifyJob {
  format: typeof SMT_VERIFY_JOB_FORMAT;
  cedar: { sdk: string; lang: string };
  /** SHA-256 of the canonical current policy; `baselineHash` when one was given. */
  policyHash: string;
  baselineHash: string | null;
  schema: { json: unknown; text: string };
  /** Set name → policy id → Cedar policy text. */
  sets: Record<string, Record<string, string>>;
  checks: SmtCheck[];
}

export interface SmtCheckResult {
  id: string;
  invariant: string;
  status: "holds" | "violated" | "error";
  counterexample?: unknown;
  message?: string;
}

export interface SmtVerifyReport {
  format: typeof SMT_VERIFY_REPORT_FORMAT;
  solver: string;
  results: SmtCheckResult[];
}

export const SmtVerifyReportSchema = z
  .object({
    format: z.literal(SMT_VERIFY_REPORT_FORMAT),
    solver: z.string().min(1),
    results: z.array(
      z
        .object({
          id: z.string().min(1),
          invariant: z.string().min(1),
          status: z.enum(["holds", "violated", "error"]),
          counterexample: z.unknown().optional(),
          message: z.string().optional(),
        })
        .strict(),
    ),
  })
  .strict();

// ---------------------------------------------------------------------------
// Conditions and derived sets
// ---------------------------------------------------------------------------

/** `context.tool` matches a pattern: literal equality, or `like` with `*`. */
function toolMatchCondition(pattern: string): string {
  if (!pattern.includes("*")) return `context.tool == ${cedarString(pattern)}`;
  return `context.tool like ${cedarString(pattern)}`;
}

/** The request carries this client id (the tenant, as the engine sets it). */
function tenantCondition(tenant: string): string {
  return `(context has clientId && context.clientId == ${cedarString(tenant)})`;
}

function disjunction(parts: readonly string[]): string {
  if (parts.length === 0) return "false";
  return parts.length === 1 ? (parts[0] ?? "false") : `(${parts.join(" || ")})`;
}

function conjunction(parts: readonly string[]): string {
  if (parts.length === 0) return "true";
  return parts.length === 1 ? (parts[0] ?? "true") : `(${parts.join(" && ")})`;
}

/** The generator's policy shape: `@id("...")\n<effect> (principal, action, resource)\nwhen { ... };` */
const POLICY_SHAPE = /^@id\(".*"\)\n(?:permit|forbid) \(principal, action, resource\)\nwhen \{[\s\S]*\};$/s;

/** Conjoin a condition onto a generated policy's `when` clause. */
export function conjoinCondition(policyText: string, condition: string): string {
  if (!POLICY_SHAPE.test(policyText)) {
    throw new SmtInvariantError(`cannot extend a policy that is not of the generated shape: ${policyText.slice(0, 60)}…`);
  }
  const marker = "\nwhen {";
  const start = policyText.lastIndexOf(marker);
  // The text ends with `};` — the inner condition runs to the closing brace.
  const inner = policyText.slice(start + marker.length, policyText.length - 2).trim();
  const head = policyText.slice(0, start + marker.length);
  return `${head} (${inner}) && (${condition}) };`;
}

function conjoinSet(policies: Record<string, string>, condition: string): Record<string, string> {
  return Object.fromEntries(Object.entries(policies).map(([id, text]) => [id, conjoinCondition(text, condition)]));
}

function permitPolicy(id: string, condition: string): string {
  return `@id(${cedarString(id)})\npermit (principal, action, resource)\nwhen { ${condition} };`;
}

/** Every tenant value the policy matches on (tenantId and clientId are the
 * same request field, as in the translation). */
function tenantsInPolicy(policy: ToolAuthzPolicy): string[] {
  const tenants = new Set<string>();
  for (const rule of policy.rules) {
    if (rule.match?.tenantId !== undefined) tenants.add(rule.match.tenantId);
    if (rule.match?.clientId !== undefined) tenants.add(rule.match.clientId);
  }
  return [...tenants].sort();
}

function ruleIndexesById(rules: readonly ToolAuthzRule[]): Map<string, number> {
  const map = new Map<string, number>();
  rules.forEach((rule, i) => {
    map.set(rule.id, i);
  });
  return map;
}

// ---------------------------------------------------------------------------
// Job building
// ---------------------------------------------------------------------------

export interface SmtJobInputs {
  /** The current tool-authorization policy (version N+1). */
  policy: ToolAuthzPolicy;
  /** Baseline policy (version N) for `equivalent-except`; parsed by the caller. */
  baseline?: ToolAuthzPolicy;
  /** Tool inventory for `no-write-without-approval` (analysis-model). */
  tools?: readonly ToolInfo[];
  /** The runtime's APPROVAL_REQUIRE_TOOLS. */
  approvalRequireTools?: readonly string[];
}

export interface SmtJobBuildResult {
  job: SmtVerifyJob;
  /** Invariants that hold without a solver call (nothing to check). */
  vacuous: SmtCheckResult[];
}

function errorText(errors: readonly { message: string }[]): string {
  return errors.map((e) => e.message).join("; ");
}

/**
 * Build the verifier job for a set of invariants: translate the policy (and
 * the baseline when one is needed), derive the sets each encoding requires,
 * and validate every set through Cedar before returning. `vacuous` lists the
 * invariants that hold without a solver call (e.g. no write tools at all).
 */
export function buildSmtVerifyJob(
  inputs: SmtJobInputs,
  invariants: readonly SmtInvariant[],
  cedar: Cedar,
): SmtJobBuildResult {
  const { policy } = inputs;
  const decision = translateToolAuthzPolicy(policy).decision;
  const baselineDecision =
    inputs.baseline !== undefined ? translateToolAuthzPolicy(inputs.baseline).decision : undefined;

  // The schema must cover the arguments of both versions when a baseline is used.
  const argNames =
    inputs.baseline !== undefined
      ? [...new Set([...collectArgumentNames(policy), ...collectArgumentNames(inputs.baseline)])].sort()
      : collectArgumentNames(policy);
  const schemaJson = buildAnalysisSchemaJson(argNames);
  const schemaCheck = cedar.checkParseSchema(schemaJson as never);
  if (schemaCheck.type !== "success") {
    throw new SmtInvariantError(`analysis schema does not parse: ${errorText(schemaCheck.errors)}`);
  }
  const schemaText = cedar.schemaToText(schemaJson as never);
  if (schemaText.type !== "success") {
    throw new SmtInvariantError(`analysis schema cannot be rendered: ${errorText(schemaText.errors)}`);
  }

  const sets: Record<string, Record<string, string>> = {
    decision,
    "argument-applies": translateToolAuthzPolicy(policy).argumentApplies,
    "argument-violations": translateToolAuthzPolicy(policy).argumentViolations,
  };
  const checks: SmtCheck[] = [];
  const vacuous: SmtCheckResult[] = [];
  const addCheck = (check: SmtCheck): void => {
    checks.push(check);
  };

  for (const invariant of invariants) {
    if ("type" in invariant) {
      switch (invariant.type) {
        case "no-write-without-approval": {
          if (inputs.tools === undefined) {
            throw new SmtInvariantError(
              `invariant "${invariant.id}" needs a tool inventory (analysis-model); pass --tools`,
            );
          }
          const patterns = [...(inputs.approvalRequireTools ?? []), ...(invariant.approvalRequireTools ?? [])];
          const writeTools = inputs.tools
            .filter((t) => t.annotations?.readOnlyHint !== true)
            .filter((t) => !toolRequiresApproval(t.id, undefined, patterns))
            .map((t) => t.id)
            .sort();
          if (writeTools.length === 0) {
            vacuous.push({
              id: `${invariant.id}#0`,
              invariant: invariant.id,
              status: "holds",
              message: "the inventory has no write tool outside the approval gate",
            });
            break;
          }
          const writeFilter = disjunction(writeTools.map((t) => `context.tool == ${cedarString(t)}`));
          const guardName = `${invariant.id}~non-write`;
          sets[guardName] = { [`${invariant.id}#guard`]: permitPolicy(`${invariant.id}#guard`, `!(${writeFilter})`) };
          addCheck({ id: `${invariant.id}#1`, invariant: invariant.id, kind: "implies", from: "decision", to: guardName });
          break;
        }
        case "cross-tenant-isolation": {
          if (invariant.tenantTools !== undefined) {
            for (const [tenant, patterns] of Object.entries(invariant.tenantTools).sort()) {
              const ownedName = `${invariant.id}~tools-of-${tenant}`;
              const guardName = `${invariant.id}~client-${tenant}`;
              sets[ownedName] = conjoinSet(decision, disjunction(patterns.map(toolMatchCondition)));
              sets[guardName] = {
                [`${invariant.id}#${tenant}`]: permitPolicy(`${invariant.id}#${tenant}`, tenantCondition(tenant)),
              };
              addCheck({ id: `${invariant.id}#1:${tenant}`, invariant: invariant.id, kind: "implies", from: ownedName, to: guardName });
            }
            break;
          }
          const tenants = [...new Set([...(invariant.tenants ?? []), ...tenantsInPolicy(policy)])].sort();
          if (tenants.length < 2) {
            vacuous.push({
              id: `${invariant.id}#0`,
              invariant: invariant.id,
              status: "holds",
              message: "the policy matches on fewer than two tenants",
            });
            break;
          }
          for (const tenant of tenants) {
            sets[`${invariant.id}~client-${tenant}`] = conjoinSet(decision, tenantCondition(tenant));
          }
          for (let a = 0; a < tenants.length; a++) {
            for (let b = a + 1; b < tenants.length; b++) {
              const left = tenants[a] ?? "";
              const right = tenants[b] ?? "";
              addCheck({
                id: `${invariant.id}#1:${left}|${right}`,
                invariant: invariant.id,
                kind: "disjoint",
                left: `${invariant.id}~client-${left}`,
                right: `${invariant.id}~client-${right}`,
              });
            }
          }
          break;
        }
        case "deny-not-overridden": {
          const denyRules = policy.rules
            .map((rule, i) => ({ rule, i }))
            .filter(({ rule }) => rule.action === "deny");
          if (denyRules.length === 0) {
            vacuous.push({
              id: `${invariant.id}#0`,
              invariant: invariant.id,
              status: "holds",
              message: "the policy has no deny rule",
            });
            break;
          }
          const allowed: Record<string, string> = {};
          policy.rules.forEach((rule, i) => {
            if (rule.action === "allow") allowed[`r${i}`] = decision[`r${i}`] ?? "";
          });
          if (policy.defaultAction === "allow") allowed["default"] = decision["default"] ?? "";
          const allowedName = `${invariant.id}~allowed`;
          sets[allowedName] = allowed;
          denyRules.forEach(({ rule, i }) => {
            const own = ruleCondition(rule);
            const earlier = policy.rules.slice(0, i).map((r) => `!(${ruleCondition(r)})`);
            const firstMatch = conjunction([own, ...earlier]);
            const name = `${invariant.id}~first-${rule.id}`;
            sets[name] = { [`first:${rule.id}`]: permitPolicy(`first:${rule.id}`, firstMatch) };
            addCheck({ id: `${invariant.id}#1:${rule.id}`, invariant: invariant.id, kind: "disjoint", left: name, right: allowedName });
          });
          break;
        }
        case "equivalent-except": {
          if (inputs.baseline === undefined || baselineDecision === undefined) {
            throw new SmtInvariantError(`invariant "${invariant.id}" needs a baseline policy (--tool-authz-base)`);
          }
          const exceptions = invariant.exceptions ?? [];
          const exceptionConditions: string[] = [];
          for (const source of [policy, inputs.baseline]) {
            const indexes = ruleIndexesById(source.rules);
            for (const ruleId of exceptions) {
              const index = indexes.get(ruleId);
              if (index === undefined) continue;
              exceptionConditions.push(ruleCondition(source.rules[index] as ToolAuthzRule));
            }
          }
          const known = new Set([
            ...policy.rules.map((r) => r.id),
            ...inputs.baseline.rules.map((r) => r.id),
          ]);
          for (const ruleId of exceptions) {
            if (!known.has(ruleId)) {
              throw new SmtInvariantError(
                `invariant "${invariant.id}": exception rule "${ruleId}" is in neither policy version`,
              );
            }
          }
          const outside = `!(${disjunction(exceptionConditions)})`;
          const currentName = `${invariant.id}~current`;
          const baseName = `${invariant.id}~baseline`;
          sets[currentName] = conjoinSet(decision, outside);
          sets[baseName] = conjoinSet(baselineDecision, outside);
          addCheck({ id: `${invariant.id}#1`, invariant: invariant.id, kind: "equivalent", left: currentName, right: baseName });
          break;
        }
      }
      continue;
    }

    // Raw invariant: run the primitive on the exported sets, optionally restricted.
    if ("left" in invariant) {
      addCheck({
        id: `${invariant.id}#1`,
        invariant: invariant.id,
        kind: invariant.check,
        left: invariant.left,
        right: invariant.right,
      });
      continue;
    }
    let setName: string = invariant.set;
    if (invariant.filter !== undefined) {
      setName = `${invariant.id}~filtered`;
      sets[setName] = conjoinSet(sets[invariant.set] ?? {}, `(${invariant.filter})`);
    }
    addCheck({ id: `${invariant.id}#1`, invariant: invariant.id, kind: invariant.check, set: setName });
  }

  // Every set of the job must parse and validate against the job schema.
  for (const [name, policies] of Object.entries(sets)) {
    const parsed = cedar.checkParsePolicySet({ staticPolicies: policies });
    if (parsed.type !== "success") {
      throw new SmtInvariantError(`set "${name}" is not valid Cedar: ${errorText(parsed.errors)}`);
    }
    const validated = cedar.validate({ schema: schemaJson as never, policies: { staticPolicies: policies } });
    if (validated.type !== "success") {
      throw new SmtInvariantError(`set "${name}" does not validate against the analysis schema: ${errorText(validated.errors)}`);
    }
  }

  const job: SmtVerifyJob = {
    format: SMT_VERIFY_JOB_FORMAT,
    cedar: { sdk: cedar.getCedarSDKVersion(), lang: cedar.getCedarLangVersion() },
    policyHash: sha256(canonicalizeJson(policy)),
    baselineHash: inputs.baseline !== undefined ? sha256(canonicalizeJson(inputs.baseline)) : null,
    schema: { json: schemaJson, text: schemaText.text },
    sets,
    checks,
  };
  return { job, vacuous };
}

// ---------------------------------------------------------------------------
// Report interpretation
// ---------------------------------------------------------------------------

export interface SmtVerdict {
  verdict: "holds" | "violated" | "error";
  results: SmtCheckResult[];
}

/**
 * Merge the verifier's report with the vacuous results and the job's check
 * list: every check of the job must appear in the report (a missing result is
 * an error, never a silent pass), and the verdict is the worst status seen.
 */
export function interpretSmtReport(job: SmtVerifyJob, report: SmtVerifyReport, vacuous: readonly SmtCheckResult[]): SmtVerdict {
  const byId = new Map(report.results.map((r) => [r.id, r]));
  const results: SmtCheckResult[] = [...vacuous];
  for (const check of job.checks) {
    const found = byId.get(check.id);
    results.push(
      found ?? {
        id: check.id,
        invariant: check.invariant,
        status: "error",
        message: `the verifier returned no result for check "${check.id}"`,
      },
    );
  }
  const extra = report.results.filter((r) => !job.checks.some((c) => c.id === r.id));
  for (const r of extra) {
    results.push({ ...r, status: "error", message: `the verifier returned an unknown check id "${r.id}"` });
  }
  const verdict: SmtVerdict["verdict"] = results.some((r) => r.status === "error")
    ? "error"
    : results.some((r) => r.status === "violated")
      ? "violated"
      : "holds";
  return { verdict, results };
}

// ---------------------------------------------------------------------------
// Signed verify documents (ADR 0067, ADR 0030)
// ---------------------------------------------------------------------------

/** Signature algorithm of signed verify documents — the evidence-chain key. */
export const SMT_VERIFY_SIGNATURE_ALG = "EdDSA";

/**
 * The document `policy verify-smt` produces: the verifier report merged with
 * the interpreted verdict — the artefact that gets signed and embedded in the
 * compliance dossier.
 */
export interface SmtVerifyDocument {
  format: typeof SMT_VERIFY_REPORT_FORMAT;
  solver: string;
  verdict: SmtVerdict["verdict"];
  results: SmtCheckResult[];
}

/** An {@link SmtVerifyDocument} carrying an Ed25519 evidence signature. */
export interface SignedSmtVerifyDocument extends SmtVerifyDocument {
  signature: { alg: typeof SMT_VERIFY_SIGNATURE_ALG; kid: string; value: string };
}

/** A verify document as loaded from disk: the signature may be absent. */
export type MaybeSignedSmtVerifyDocument = SmtVerifyDocument & {
  signature?: { alg: string; kid: string; value: string };
};

export const SignedSmtVerifyDocumentSchema = z
  .object({
    format: z.literal(SMT_VERIFY_REPORT_FORMAT),
    solver: z.string().min(1),
    verdict: z.enum(["holds", "violated", "error"]),
    results: z.array(
      z
        .object({
          id: z.string().min(1),
          invariant: z.string().min(1),
          status: z.enum(["holds", "violated", "error"]),
          counterexample: z.unknown().optional(),
          message: z.string().optional(),
        })
        .strict(),
    ),
    signature: z
      .object({
        alg: z.literal(SMT_VERIFY_SIGNATURE_ALG),
        kid: z.string().min(1),
        value: z.string().min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Canonical bytes covered by the signature: the document without its
 * `signature` key (same scheme as `policyProofSigningBytes`).
 */
export function smtVerifySigningBytes(
  document: SmtVerifyDocument | SignedSmtVerifyDocument,
): string {
  const { signature: _signature, ...unsigned } = document as SignedSmtVerifyDocument;
  return canonicalizeJson(unsigned);
}

/**
 * Sign a verify document with the Ed25519 evidence key (`EVIDENCE_SIGNING_KEY`,
 * ADR 0030) — the public half is published at
 * `/.well-known/atf-evidence-jwks.json`, so an auditor can verify the report
 * offline exactly like an audit anchor or a policy proof.
 */
export function signSmtVerifyDocument(
  document: SmtVerifyDocument,
  key: Ed25519EvidenceKey,
): SignedSmtVerifyDocument {
  return {
    ...document,
    signature: {
      alg: SMT_VERIFY_SIGNATURE_ALG,
      kid: key.kid,
      value: signEvidenceBytes(key, smtVerifySigningBytes(document)),
    },
  };
}

/**
 * Locate the `tools/cedar-verify` binary: `ATF_CEDAR_VERIFY_BIN` when set,
 * otherwise the release (then debug) build under `tools/cedar-verify/target`.
 * Returns `undefined` when no binary exists.
 */
export function findCedarVerifyBinary(startDir: string = process.cwd()): string | undefined {
  const fromEnv = process.env["ATF_CEDAR_VERIFY_BIN"];
  if (fromEnv !== undefined && fromEnv !== "") {
    return existsSync(fromEnv) ? fromEnv : undefined;
  }
  let dir = path.resolve(startDir);
  for (;;) {
    for (const profile of ["release", "debug"]) {
      const candidate = path.join(dir, "tools", "cedar-verify", "target", profile, "cedar-verify");
      if (existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
