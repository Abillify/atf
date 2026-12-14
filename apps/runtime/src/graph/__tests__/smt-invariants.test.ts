// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The SMT invariant encoding (ADR 0067, WS12-T04): every built job must
 * validate through the Cedar WASM module (parse + validate per set), the
 * derived sets must carry the encoding condition, the four start invariants
 * must produce the checks their semantics require, vacuous invariants must
 * hold without a solver call, and a report that does not match the job must
 * never be read as a pass.
 */
import { canonicalizeJson } from "@atf/erasure-contract";
import { describe, expect, test } from "bun:test";
import {
  parseEvidenceSigningKey,
  verifyEvidenceBytes,
} from "../../observability/evidence-key.js";
import type { ToolInfo } from "../../policy/policy-prove.js";
import { loadCedar } from "../cedar/cedar-engine.js";
import {
  buildSmtVerifyJob,
  conjoinCondition,
  interpretSmtReport,
  parseSmtInvariantsFile,
  signSmtVerifyDocument,
  smtVerifySigningBytes,
  SignedSmtVerifyDocumentSchema,
  SMT_INVARIANTS_FORMAT,
  SMT_VERIFY_JOB_FORMAT,
  SmtInvariantError,
  type SmtCheckResult,
  type SmtInvariant,
  type SmtVerifyDocument,
  type SmtVerifyJob,
  type SignedSmtVerifyDocument,
} from "../cedar/smt-invariants.js";
import { type ToolAuthzPolicy, ToolAuthzPolicySchema } from "../tool-authz.js";

const policy = (overrides: Partial<ToolAuthzPolicy> = {}): ToolAuthzPolicy =>
  ToolAuthzPolicySchema.parse({
    defaultAction: "deny",
    rules: [
      { id: "read", tool: "search/*", action: "allow", match: { tenantId: "t1" } },
      { id: "read-t2", tool: "search/*", action: "allow", match: { tenantId: "t2" } },
      { id: "write", tool: "db/write", action: "deny" },
      { id: "write-ops", tool: "db/write", action: "allow", match: { role: "ops" } },
    ],
    ...overrides,
  });

const tools: ToolInfo[] = [
  { id: "search/web", annotations: { readOnlyHint: true } },
  { id: "db/write", annotations: { readOnlyHint: false } },
  { id: "db/read" },
];

const inv = (raw: unknown): SmtInvariant[] => parseSmtInvariantsFile(raw);

/** A deterministic Ed25519 evidence key (base64 seed) for signing tests. */
function makeEvidenceKey() {
  const seed = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString("base64");
  const key = parseEvidenceSigningKey(seed);
  if (key === undefined) throw new Error("test key seed must parse");
  return { key };
}

function setsValidate(job: { schema: { json: unknown }; sets: Record<string, Record<string, string>> }): void {
  const cedar = loadCedar();
  for (const [name, set] of Object.entries(job.sets)) {
    expect(cedar.checkParsePolicySet({ staticPolicies: set }).type, `set ${name} parses`).toBe("success");
    const v = cedar.validate({ schema: job.schema.json as never, policies: { staticPolicies: set } });
    expect(v.type, `set ${name} validates`).toBe("success");
  }
}

describe("parseSmtInvariantsFile", () => {
  test("accepts a bare list and a format-tagged object", () => {
    expect(inv([{ id: "a", type: "deny-not-overridden" }])).toHaveLength(1);
    expect(inv({ format: SMT_INVARIANTS_FORMAT, invariants: [{ id: "a", type: "deny-not-overridden" }] })).toHaveLength(1);
  });
  test("rejects an unknown invariant type and unknown keys", () => {
    expect(() => inv([{ id: "a", type: "nope" }])).toThrow();
    expect(() => inv([{ id: "a", type: "deny-not-overridden", extra: 1 }])).toThrow();
  });
  test("accepts a raw Cedar-primitive invariant", () => {
    const list = inv([{ id: "r", check: "always-denies", set: "argument-violations" }]);
    expect(list[0]).toMatchObject({ check: "always-denies", set: "argument-violations" });
  });
});

describe("conjoinCondition", () => {
  test("keeps id and effect, wraps the original condition", () => {
    const text = '@id("r0")\npermit (principal, action, resource)\nwhen { context.tool == "a" };';
    const out = conjoinCondition(text, 'context.clientId == "t"');
    expect(out).toContain('@id("r0")');
    expect(out).toContain("permit");
    expect(out).toContain('(context.tool == "a") && (context.clientId == "t")');
  });
  test("refuses a policy that is not of the generated shape", () => {
    expect(() => conjoinCondition("permit(principal, action, resource);", "true")).toThrow(SmtInvariantError);
  });
});

describe("buildSmtVerifyJob", () => {
  const cedar = loadCedar();

  test("no-write-without-approval implies the decision into the non-write guard", () => {
    const { job, vacuous } = buildSmtVerifyJob({ policy: policy(), tools }, inv([{ id: "nw", type: "no-write-without-approval" }]), cedar);
    expect(job.format).toBe(SMT_VERIFY_JOB_FORMAT);
    expect(vacuous).toHaveLength(0);
    expect(job.checks).toEqual([{ id: "nw#1", invariant: "nw", kind: "implies", from: "decision", to: "nw~non-write" }]);
    // The guard permits exactly the tools that are not unapproved writes.
    const guard = job.sets["nw~non-write"]?.["nw#guard"] ?? "";
    expect(guard).toContain('context.tool == "db/write"');
    expect(guard).toContain('context.tool == "db/read"');
    expect(guard).not.toContain("search/web");
    setsValidate(job);
  });

  test("no-write-without-approval is vacuous when the approval gate covers every write tool", () => {
    const { job, vacuous } = buildSmtVerifyJob(
      { policy: policy(), tools, approvalRequireTools: ["db/*"] },
      inv([{ id: "nw", type: "no-write-without-approval" }]),
      cedar,
    );
    expect(vacuous).toHaveLength(1);
    expect(vacuous[0]?.status).toBe("holds");
    expect(job.checks).toHaveLength(0);
  });

  test("cross-tenant-isolation with ownership implies into the tenant guard", () => {
    const { job } = buildSmtVerifyJob(
      { policy: policy() },
      inv([{ id: "ct", type: "cross-tenant-isolation", tenantTools: { t1: ["search/*"] } }]),
      cedar,
    );
    expect(job.checks).toEqual([{ id: "ct#1:t1", invariant: "ct", kind: "implies", from: "ct~tools-of-t1", to: "ct~client-t1" }]);
    expect(job.sets["ct~tools-of-t1"]?.r0).toContain('context.tool like "search/*"');
    expect(job.sets["ct~client-t1"]?.["ct#t1"]).toContain('context.clientId == "t1"');
    setsValidate(job);
  });

  test("cross-tenant-isolation without ownership checks every tenant pair for disjointness", () => {
    const { job } = buildSmtVerifyJob({ policy: policy() }, inv([{ id: "ct", type: "cross-tenant-isolation" }]), cedar);
    expect(job.checks).toEqual([{ id: "ct#1:t1|t2", invariant: "ct", kind: "disjoint", left: "ct~client-t1", right: "ct~client-t2" }]);
    setsValidate(job);
  });

  test("cross-tenant-isolation is vacuous below two tenants", () => {
    const single = policy({ rules: [{ id: "read", tool: "*", action: "allow", match: { tenantId: "only" } }] });
    const { vacuous } = buildSmtVerifyJob({ policy: single }, inv([{ id: "ct", type: "cross-tenant-isolation" }]), cedar);
    expect(vacuous[0]?.status).toBe("holds");
  });

  test("deny-not-overridden checks each deny rule's first-match set against the allowed set", () => {
    const { job } = buildSmtVerifyJob({ policy: policy() }, inv([{ id: "dn", type: "deny-not-overridden" }]), cedar);
    expect(job.checks).toEqual([{ id: "dn#1:write", invariant: "dn", kind: "disjoint", left: "dn~first-write", right: "dn~allowed" }]);
    // The first-match set excludes the earlier rules; the allowed set holds the permits.
    const first = job.sets["dn~first-write"]?.["first:write"] ?? "";
    expect(first).toContain("!(");
    expect(first).toContain('context.tool like "search/*"');
    expect(first).toContain('context.tool == "db/write"');
    expect(Object.keys(job.sets["dn~allowed"] ?? {})).toEqual(["r0", "r1", "r3"]);
    setsValidate(job);
  });

  test("deny-not-overridden is vacuous without a deny rule", () => {
    const noDeny = policy({ rules: [{ id: "read", tool: "*", action: "allow" }] });
    const { vacuous } = buildSmtVerifyJob({ policy: noDeny }, inv([{ id: "dn", type: "deny-not-overridden" }]), cedar);
    expect(vacuous[0]?.status).toBe("holds");
  });

  test("equivalent-except restricts both versions outside the exception conditions", () => {
    const baseline = policy({ rules: [{ id: "read", tool: "search/*", action: "allow", match: { tenantId: "t1" } }] });
    const { job } = buildSmtVerifyJob(
      { policy: policy(), baseline },
      inv([{ id: "eq", type: "equivalent-except", baseline: "old.json", exceptions: ["read-t2"] }]),
      cedar,
    );
    expect(job.baselineHash).not.toBeNull();
    expect(job.checks).toEqual([{ id: "eq#1", invariant: "eq", kind: "equivalent", left: "eq~current", right: "eq~baseline" }]);
    // Both versions are restricted outside the exception rule's condition.
    expect(job.sets["eq~current"]?.r0).toContain('&& (!(');
    expect(job.sets["eq~current"]?.r0).toContain('context.clientId == "t2"');
    expect(job.sets["eq~baseline"]?.r0).toContain('&& (!(');
    expect(job.sets["eq~baseline"]?.r0).toContain('context.clientId == "t2"');
    setsValidate(job);
  });

  test("equivalent-except requires a baseline and a known exception rule", () => {
    expect(() => buildSmtVerifyJob({ policy: policy() }, inv([{ id: "eq", type: "equivalent-except", baseline: "old.json" }]), cedar)).toThrow(
      /needs a baseline/,
    );
    const baseline = policy();
    expect(() =>
      buildSmtVerifyJob({ policy: policy(), baseline }, inv([{ id: "eq", type: "equivalent-except", baseline: "old.json", exceptions: ["gone"] }]), cedar),
    ).toThrow(/neither policy version/);
  });

  test("a raw invariant with a filter runs the primitive on a derived set", () => {
    const { job } = buildSmtVerifyJob({ policy: policy() }, inv([{ id: "raw", check: "always-denies", set: "decision", filter: 'context.tool == "db/write"' }]), cedar);
    expect(job.checks).toEqual([{ id: "raw#1", invariant: "raw", kind: "always-denies", set: "raw~filtered" }]);
    expect(job.sets["raw~filtered"]?.r0).toContain('context.tool == "db/write"');
    setsValidate(job);
  });

  test("no-write-without-approval demands a tool inventory", () => {
    expect(() => buildSmtVerifyJob({ policy: policy() }, inv([{ id: "nw", type: "no-write-without-approval" }]), cedar)).toThrow(/tool inventory/);
  });
});

describe("interpretSmtReport", () => {
  const jobCheck = { id: "a#1", invariant: "a", kind: "always-denies" as const, set: "decision" };
  const job = { checks: [jobCheck] } as unknown as SmtVerifyJob;
  const result = (over: Partial<SmtCheckResult>): SmtCheckResult => ({ id: "a#1", invariant: "a", status: "holds", ...over });

  test("a missing result is an error, never a pass", () => {
    const out = interpretSmtReport(job, { format: "atf-cedar-verify-report/1", solver: "z3", results: [] }, []);
    expect(out.verdict).toBe("error");
    expect(out.results[0]?.message).toContain("no result");
  });
  test("an unknown check id in the report is an error", () => {
    const out = interpretSmtReport(job, { format: "atf-cedar-verify-report/1", solver: "z3", results: [result({ id: "zz" })] }, []);
    expect(out.verdict).toBe("error");
  });
  test("the verdict is the worst status and vacuous results are merged", () => {
    const vacuous: SmtCheckResult[] = [result({ id: "v#0", invariant: "v" })];
    const out = interpretSmtReport(job, { format: "atf-cedar-verify-report/1", solver: "z3", results: [result({ status: "violated" })] }, vacuous);
    expect(out.verdict).toBe("violated");
    expect(out.results.map((r) => r.id)).toEqual(["v#0", "a#1"]);
  });
});

describe("signed verify documents (WS12-T06)", () => {
  const document: SmtVerifyDocument = {
    format: "atf-cedar-verify-report/1",
    solver: "z3",
    verdict: "holds",
    results: [{ id: "a#1", invariant: "a", status: "holds" }],
  };

  test("signing round-trips against the public key and records the kid", () => {
    const { key } = makeEvidenceKey();
    const signed = signSmtVerifyDocument(document, key);
    expect(signed.signature.alg).toBe("EdDSA");
    expect(signed.signature.kid).toBe(key.kid);
    expect(
      verifyEvidenceBytes(key.publicKeyRaw, smtVerifySigningBytes(signed), signed.signature.value),
    ).toBe(true);
    expect(SignedSmtVerifyDocumentSchema.parse(signed)).toEqual(signed);
  });
  test("the signature covers everything but itself: tampering breaks it", () => {
    const { key } = makeEvidenceKey();
    const signed = signSmtVerifyDocument(document, key);
    const tampered: SignedSmtVerifyDocument = { ...signed, verdict: "violated" };
    expect(
      verifyEvidenceBytes(key.publicKeyRaw, smtVerifySigningBytes(tampered), signed.signature.value),
    ).toBe(false);
  });
  test("a tampered signature value does not verify", () => {
    const { key } = makeEvidenceKey();
    const signed = signSmtVerifyDocument(document, key);
    const flipped = signed.signature.value.slice(0, -2) + (signed.signature.value.endsWith("A") ? "B" : "A");
    expect(
      verifyEvidenceBytes(key.publicKeyRaw, smtVerifySigningBytes(signed), flipped),
    ).toBe(false);
  });
  test("signing bytes are canonical and exclude the signature", () => {
    const bytes = smtVerifySigningBytes(signSmtVerifyDocument(document, makeEvidenceKey().key));
    expect(bytes).toBe(canonicalizeJson(document));
    expect(bytes).not.toContain("signature");
  });
  test("an unsigned document parses; a foreign signature alg does not", () => {
    expect(SignedSmtVerifyDocumentSchema.parse(document).verdict).toBe("holds");
    expect(() =>
      SignedSmtVerifyDocumentSchema.parse({ ...document, signature: { alg: "HS256", kid: "k", value: "v" } }),
    ).toThrow();
    expect(() =>
      SignedSmtVerifyDocumentSchema.parse({ ...document, unexpected: true }),
    ).toThrow();
  });
});
