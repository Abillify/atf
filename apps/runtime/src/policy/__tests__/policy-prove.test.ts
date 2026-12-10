// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Policy proofs (T9.2, ADR 0051): the bounded checker finds a counterexample for
 * a deliberately violated invariant and holds for a satisfied one.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CompliancePolicy } from "../../compliance/policy-schema.js";
import { ToolAuthzPolicySchema } from "../../graph/tool-authz.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import type { FlowDefinition } from "../../types/flow.js";
import {
  parseInvariantFile,
  parseToolInventory,
  possibleToolAuthzOutcomes,
  PolicyProofSchema,
  policyProofSigningBytes,
  proveInvariants,
  signPolicyProof,
  type Invariant,
  type ProofInputs,
} from "../policy-prove.js";

const META = { createdAt: "2026-12-09T00:00:00.000Z", digests: { invariants: [], flows: [], tools: [] } };

function flow(id: string, nodes: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): FlowDefinition {
  return { id, name: id, nodes, edges: [], ...extra } as unknown as FlowDefinition;
}

const tools = parseToolInventory({
  servers: {
    crm: [
      { name: "read_case", annotations: { readOnlyHint: true } },
      { name: "delete_case", annotations: { destructiveHint: true } },
      { name: "update_case", annotations: { destructiveHint: false, readOnlyHint: false } },
    ],
    mail: [{ name: "send", annotations: { destructiveHint: true, openWorldHint: true } }],
  },
});

const flows = [
  flow("support", [
    { id: "agent", type: "llm", llm: { provider: "ollama", model: "llama" }, tools: ["crm/read_case", "crm/delete_case"], config: { requiresApproval: ["crm/delete_case"] } },
  ], { dataClasses: ["personal"] }),
  flow("outreach", [
    { id: "writer", type: "llm", llm: { provider: "openai", model: "gpt" }, tools: ["mail/send", "crm/delete_case"] },
  ], { dataClasses: ["personal"] }),
  flow("public-faq", [{ id: "a", type: "llm", llm: { provider: "openai", model: "gpt" }, tools: ["crm/read_case"] }], { dataClasses: ["public"] }),
];

const destructiveNeedsApproval: Invariant = { id: "destructive-needs-approval", forall: "tool", where: { destructiveHint: true }, require: "approval" };
const personalIsLocal: Invariant = { id: "personal-local", forall: "flow", where: { dataClasses: ["personal"] }, require: "model.local" };

function inputs(extra: Partial<ProofInputs> = {}): ProofInputs {
  return { flows, tools, ...extra };
}

describe("tool invariants: approval", () => {
  test("a violated invariant yields counterexamples naming tool, flow, node and role", () => {
    const report = proveInvariants(inputs(), [destructiveNeedsApproval], META);
    const r = report.results[0];
    expect(r?.status).toBe("violated");
    expect(report.verdict).toBe("violated");
    const flowsHit = new Set(r?.counterexamples.map((c) => `${c["tool"]}@${c["flow"]}`));
    // support lists crm/delete_case in its node approval list, so only outreach and mail/send are exposed
    expect(flowsHit.has("crm/delete_case@outreach")).toBe(true);
    expect(flowsHit.has("mail/send@outreach")).toBe(true);
    expect(flowsHit.has("crm/delete_case@support")).toBe(false);
    expect(r?.counterexamples[0]).toMatchObject({ role: null, node: expect.any(String) });
  });

  test("an approvalRules entry that covers the tools makes the invariant hold", () => {
    const compliance = { version: "1", failClosed: true, approvalRules: [{ toolPatterns: ["crm/delete_*", "mail/*"] }] } as unknown as CompliancePolicy;
    const report = proveInvariants(inputs({ compliance }), [destructiveNeedsApproval], META);
    expect(report.results[0]?.status).toBe("holds");
    expect(report.verdict).toBe("holds");
    expect(report.results[0]?.checked).toBeGreaterThan(0);
  });

  test("an exempt role is a counterexample", () => {
    const compliance = { version: "1", failClosed: true, approvalRules: [{ toolPatterns: ["crm/delete_*", "mail/*"], exemptRoles: ["admin"] }] } as unknown as CompliancePolicy;
    const report = proveInvariants(inputs({ compliance }), [destructiveNeedsApproval], META);
    const ce = report.results[0]?.counterexamples ?? [];
    expect(report.results[0]?.status).toBe("violated");
    expect(ce.every((c) => c["role"] === "admin")).toBe(true);
    expect(ce[0]?.["reason"]).toContain('role "admin" is exempt');
    expect(report.universe.roles).toEqual([null, "admin"]);
  });

  test("the global approval list and the node list count", () => {
    const report = proveInvariants(inputs({ approvalRequireTools: ["crm/*", "mail/send"] }), [destructiveNeedsApproval], META);
    expect(report.results[0]?.status).toBe("holds");
  });

  test("a policy in observe mode proves nothing", () => {
    const rules = [{ id: "no-mail", tool: "mail/*", action: "deny" }, { id: "no-delete", tool: "crm/delete_case", action: "deny" }];
    const observed = ToolAuthzPolicySchema.parse({ mode: "observe", defaultAction: "allow", rules });
    expect(proveInvariants(inputs({ toolAuthz: observed }), [destructiveNeedsApproval], META).results[0]?.status).toBe("violated");
  });

  test("an unconditional deny rule satisfies the requirement; a conditional one does not", () => {
    const deny = ToolAuthzPolicySchema.parse({ defaultAction: "allow", rules: [{ id: "no-mail", tool: "mail/*", action: "deny" }, { id: "no-delete", tool: "crm/delete_case", action: "deny" }] });
    expect(proveInvariants(inputs({ toolAuthz: deny }), [destructiveNeedsApproval], META).results[0]?.status).toBe("holds");
    const conditional = ToolAuthzPolicySchema.parse({ defaultAction: "allow", rules: [{ id: "no-mail", tool: "mail/*", action: "deny", match: { tenantId: "acme" } }, { id: "no-delete", tool: "crm/delete_case", action: "deny", constraints: { id: { max: 1 } } }] });
    expect(proveInvariants(inputs({ toolAuthz: conditional }), [destructiveNeedsApproval], META).results[0]?.status).toBe("violated");
  });

  test("a tool no flow references is checked once, outside any flow", () => {
    const report = proveInvariants({ flows: [], tools }, [{ forall: "tool", where: { destructiveHint: true }, require: "approval" }], META);
    expect(report.results[0]?.counterexamples.map((c) => [c["tool"], c["flow"]])).toEqual([["crm/delete_case", null], ["mail/send", null]]);
  });

  test("tools a node lists only in an override are part of the universe", () => {
    const f = flow("with-override", [{ id: "n", type: "llm", llm: { provider: "ollama", model: "m" }, tools: [], overrides: [{ when: "x", tools: ["mail/send"] }] }]);
    const report = proveInvariants({ flows: [f], tools: [] }, [{ forall: "tool", where: { tool: "mail/send" }, require: "approval" }], META);
    expect(report.universe.nodeToolPairs).toBe(1);
    expect(report.results[0]?.counterexamples[0]).toMatchObject({ tool: "mail/send", flow: "with-override", node: "n" });
  });

  test("where filters: annotations, mayWrite, tool glob, server", () => {
    const only = (where: Record<string, unknown>) => proveInvariants(inputs(), [{ forall: "tool", where, require: "deny" } as Invariant], META).results[0]?.checked;
    expect(only({ readOnlyHint: true })).toBe(1);
    expect(only({ destructiveHint: true })).toBe(2);
    expect(only({ mayWrite: true })).toBe(3);
    expect(only({ tool: "crm/*" })).toBe(3);
    expect(only({ server: "mail" })).toBe(1);
    expect(only({ tool: "nothing/*" })).toBe(0);
  });
});

describe("tool invariants: deny", () => {
  test("holds only when no context can allow the call", () => {
    const policy = ToolAuthzPolicySchema.parse({ defaultAction: "allow", rules: [{ id: "block", tool: "mail/send", action: "deny" }] });
    const inv: Invariant = { forall: "tool", where: { tool: "mail/send" }, require: "deny" };
    expect(proveInvariants(inputs({ toolAuthz: policy }), [inv], META).results[0]?.status).toBe("holds");
    const roleOnly = ToolAuthzPolicySchema.parse({ defaultAction: "allow", rules: [{ id: "block", tool: "mail/send", match: { role: "viewer" }, action: "deny" }] });
    const r = proveInvariants(inputs({ toolAuthz: roleOnly }), [inv], META).results[0];
    expect(r?.status).toBe("violated");
    expect(r?.counterexamples[0]).toMatchObject({ tool: "mail/send", role: null, allowedBy: ["default"] });
  });

  test("outcomes follow first-match-wins and treat conditional rules as possible", () => {
    const p = ToolAuthzPolicySchema.parse({
      defaultAction: "deny",
      rules: [
        { id: "maybe-allow", tool: "t", action: "allow", constraints: { n: { max: 1 } } },
        { id: "sure-deny", tool: "t", action: "deny" },
        { id: "never-reached", tool: "t", action: "allow" },
      ],
    });
    const o = possibleToolAuthzOutcomes(p, "t", null);
    expect([...o.outcomes].sort()).toEqual(["allow", "deny"]);
    expect(o.allowedBy).toEqual(["maybe-allow"]);
    expect(possibleToolAuthzOutcomes(undefined, "t", null).outcomes.has("allow")).toBe(true);
  });
});

describe("flow invariants", () => {
  test("model.local: a flow that sends personal data to a non-local model is a counterexample", () => {
    const report = proveInvariants(inputs(), [personalIsLocal], META);
    const r = report.results[0];
    expect(r?.status).toBe("violated");
    expect(r?.checked).toBe(2);
    expect(r?.counterexamples).toHaveLength(1);
    expect(r?.counterexamples[0]).toMatchObject({ flow: "outreach", processors: [{ provider: "openai", nodes: ["writer"] }] });
  });

  test("model.local holds when the provider is declared local", () => {
    const report = proveInvariants(inputs({ localProviders: new Set(["ollama", "openai"]) }), [personalIsLocal], META);
    expect(report.results[0]?.status).toBe("holds");
  });

  test("a pool member that is not local counts", () => {
    const pooled = flow("pooled", [{ id: "n", type: "llm", llm: { provider: "ollama", model: "a", pool: { candidates: [{ provider: "ollama", model: "b" }, { provider: "openai", model: "c" }] } } }], { dataClasses: ["personal"] });
    const report = proveInvariants({ flows: [pooled], tools: [] }, [personalIsLocal], META);
    expect(report.results[0]?.status).toBe("violated");
  });

  test("residency.compliant follows the data rules", () => {
    const compliance = { version: "1", failClosed: true, dataRules: [{ dataClass: "personal", allowedProviders: [{ provider: "ollama" }] }] } as unknown as CompliancePolicy;
    const inv: Invariant = { forall: "flow", where: { dataClasses: ["personal"] }, require: "residency.compliant" };
    const r = proveInvariants(inputs({ compliance }), [inv], META).results[0];
    expect(r?.counterexamples.map((c) => c["flow"])).toEqual(["outreach"]);
    // no data rules at all: the flows are not assessed, which is not compliance
    expect(proveInvariants(inputs(), [inv], META).results[0]?.status).toBe("violated");
  });

  test("the flow glob narrows the set", () => {
    const inv: Invariant = { forall: "flow", where: { flow: "sup*" }, require: "model.local" };
    expect(proveInvariants(inputs(), [inv], META).results[0]?.checked).toBe(1);
  });
});

describe("report", () => {
  test("skipped flows make the verdict incomplete", () => {
    const report = proveInvariants(inputs({ approvalRequireTools: ["*"] }), [destructiveNeedsApproval], { ...META, skipped: [{ file: "x.yaml", reason: "bad" }] });
    expect(report.results[0]?.status).toBe("holds");
    expect(report.verdict).toBe("incomplete");
  });

  test("counterexamples are capped and flagged", () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `s/t${i}`, annotations: { destructiveHint: true } }));
    const report = proveInvariants({ flows: [], tools: parseToolInventory(many) }, [destructiveNeedsApproval], META);
    expect(report.results[0]?.counterexamples).toHaveLength(50);
    expect(report.results[0]?.truncated).toBe(true);
    expect(report.results[0]?.checked).toBe(60);
  });

  test("states its universe and assumptions", () => {
    const report = proveInvariants(inputs(), [destructiveNeedsApproval, personalIsLocal], META);
    expect(report.universe).toMatchObject({ tools: 4, flows: 3, nodeToolPairs: 5 });
    expect(report.assumptions.length).toBeGreaterThan(3);
    expect(report.results.map((r) => r.id)).toEqual(["destructive-needs-approval", "personal-local"]);
    expect(report.inputs.toolAuthzDigest).toBeNull();
  });

  test("inventory formats and invariant file formats", () => {
    expect(parseToolInventory([{ id: "a/b", annotations: { readOnlyHint: true, junk: 1 } }])).toEqual([{ id: "a/b", annotations: { readOnlyHint: true } }]);
    expect(parseToolInventory({ tools: [{ id: "a/b" }] })).toEqual([{ id: "a/b" }]);
    expect(parseInvariantFile({ localProviders: ["vllm"], invariants: [destructiveNeedsApproval] }).localProviders).toEqual(["vllm"]);
    expect(() => parseInvariantFile([{ forall: "tool", where: { nonsense: true }, require: "approval" }])).toThrow();
    expect(() => parseInvariantFile([{ forall: "tool", where: {}, require: "approve" }])).toThrow();
    expect(() => parseInvariantFile([])).toThrow();
  });

  test("a signed proof carries a signature over everything else and validates against its schema", () => {
    const key = parseEvidenceSigningKey(Buffer.alloc(32, 7).toString("base64"));
    if (key === undefined) throw new Error("key");
    const report = proveInvariants(inputs(), [destructiveNeedsApproval], META);
    const signed = signPolicyProof(report, key);
    expect(PolicyProofSchema.safeParse(signed).success).toBe(true);
    expect(policyProofSigningBytes(signed)).toBe(policyProofSigningBytes(report));
    const tampered = { ...signed, verdict: "holds" as const };
    expect(PolicyProofSchema.safeParse(tampered).success).toBe(true); // schema alone cannot tell; the signature does
    expect(signed.signature.value).not.toBe(signPolicyProof({ ...report, verdict: "holds" }, key).signature.value);
  });
});

describe("policy prove (CLI)", () => {
  function setup(): { dir: string; run: (args: string[]) => { code: number; out: string; err: string } } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-policy-prove-"));
    fs.mkdirSync(path.join(dir, "flows"));
    fs.writeFileSync(
      path.join(dir, "flows", "support.yaml"),
      [
        "id: support",
        "name: Support",
        "dataClasses: [personal]",
        "nodes:",
        "  - id: agent",
        "    type: llm",
        "    llm: { provider: ollama, model: llama3 }",
        "    tools: [crm/delete_case]",
        "edges: []",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(dir, "tools.json"), JSON.stringify({ servers: { crm: [{ name: "delete_case", annotations: { destructiveHint: true } }] } }));
    fs.writeFileSync(path.join(dir, "inv.json"), JSON.stringify([destructiveNeedsApproval, personalIsLocal]));
    const cli = path.resolve(import.meta.dir, "../../../scripts/cli.ts");
    const run = (args: string[]) => {
      const p = Bun.spawnSync(["bun", "run", cli, "policy", "prove", ...args], { cwd: dir, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" }, stdout: "pipe", stderr: "pipe" });
      return { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    return { dir, run };
  }

  test("exit 1 with a counterexample, exit 0 once the policy covers it, signed output on request", () => {
    const { dir, run } = setup();
    const base = ["--invariants", "inv.json", "--flows-dir", "flows", "--tools", "tools.json", "--json"];
    const violated = run(base);
    expect(violated.code).toBe(1);
    const report = JSON.parse(violated.out) as { verdict: string; results: Array<{ status: string }> };
    expect(report.verdict).toBe("violated");
    expect(report.results[0]?.status).toBe("violated");
    expect(report.results[1]?.status).toBe("holds");

    fs.writeFileSync(path.join(dir, "flows", "compliance-policy.yaml"), 'version: "1"\napprovalRules:\n  - toolPatterns: ["crm/delete_*"]\n');
    const keyFile = path.join(dir, "evidence.key");
    fs.writeFileSync(keyFile, Buffer.alloc(32, 9).toString("base64"));
    const held = run([...base, "--signing-key-file", keyFile, "--out", "proof.json"]);
    expect(held.code).toBe(0);
    const signed = JSON.parse(fs.readFileSync(path.join(dir, "proof.json"), "utf8")) as { verdict: string; signature: { alg: string; kid: string } };
    expect(signed.verdict).toBe("holds");
    expect(signed.signature.alg).toBe("EdDSA");
    expect(PolicyProofSchema.safeParse(signed).success).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("usage errors exit 2", () => {
    const { dir, run } = setup();
    expect(run([]).code).toBe(2);
    expect(run(["--invariants", "missing.json", "--flows-dir", "flows"]).code).toBe(2);
    fs.writeFileSync(path.join(dir, "bad.json"), "[{\"forall\":\"tool\",\"require\":\"approve\"}]");
    expect(run(["--invariants", "bad.json", "--flows-dir", "flows"]).code).toBe(2);
    expect(run(["--invariants", "inv.json", "--flows-dir", "nope"]).code).toBe(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a flow that cannot be analysed makes the proof incomplete and unsigned", () => {
    const { dir, run } = setup();
    fs.writeFileSync(path.join(dir, "flows", "broken.yaml"), "id: broken\nname: B\nnodes: not-a-list\n");
    const keyFile = path.join(dir, "evidence.key");
    fs.writeFileSync(keyFile, Buffer.alloc(32, 9).toString("base64"));
    const r = run(["--invariants", "inv.json", "--flows-dir", "flows", "--tools", "tools.json", "--json", "--signing-key-file", keyFile, "--out", "proof.json"]);
    expect(r.code).toBe(1);
    expect((JSON.parse(r.out) as { verdict: string }).verdict).toBe("incomplete");
    // an explicit --out still gets the report, but never a signature on an incomplete proof
    expect((JSON.parse(fs.readFileSync(path.join(dir, "proof.json"), "utf8")) as { signature?: unknown }).signature).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
