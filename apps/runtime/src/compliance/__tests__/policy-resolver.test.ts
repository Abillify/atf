// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for compliance policy inheritance (`policy-resolver.ts`) and the
 * scope gate (`policyMatchesScope` in `policy-evaluator.ts`) — ADR-0009
 * amendment 2026-12-07.
 *
 * The load-bearing compatibility claim: a policy file WITHOUT `extends` /
 * `scopes` resolves to the exact object the plain schema parse produces, so
 * its decision-receipt hash is unchanged. That is asserted against fixed
 * golden hashes computed with the pre-amendment code.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolvePolicyChain } from "../policy-resolver.js";
import {
  evaluatePolicy,
  policyMatchesScope,
  policyRequiresToolApproval,
} from "../policy-evaluator.js";
import {
  CompliancePolicySchema,
  type CompliancePolicy,
} from "../policy-schema.js";
import { sha256Canonical } from "../../receipts/receipt-builder.js";

let dir: string;
const write = (name: string, content: string) => {
  const target = path.join(dir, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "atf-policy-resolver-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("resolvePolicyChain — compatibility", () => {
  it("resolves a file without extends to the plain parsed object (hash-stable)", () => {
    write(
      "compliance-policy.yaml",
      `version: "1"
modelRules:
  - tenant: "*"
    blockedModels:
      - provider: openai
        model: "gpt-3*"
`,
    );
    const resolved = resolvePolicyChain(
      dir,
      path.join(dir, "compliance-policy.yaml"),
    );
    // Golden hash computed with the pre-amendment loader (schema parse only).
    expect(sha256Canonical(resolved.policy)).toBe(
      "26ee7691fc85ef53d14da117e986bd084f598c0dc057c55bb9ac481b3deb20f8",
    );
    // Identity: no merge happened, the parsed object is returned as-is.
    expect(resolved.policy).toEqual(
      CompliancePolicySchema.parse({
        version: "1",
        modelRules: [
          { tenant: "*", blockedModels: [{ provider: "openai", model: "gpt-3*" }] },
        ],
      }),
    );
    expect(resolved.files).toHaveLength(1);
  });

  it("the shipped example policy keeps its receipt hash", () => {
    const example = path.resolve(
      import.meta.dir,
      "../../../../../deploy/examples/flows/compliance-policy.example.yaml",
    );
    const resolved = resolvePolicyChain(path.dirname(example), example);
    // Golden hash computed with the pre-amendment loader.
    expect(sha256Canonical(resolved.policy)).toBe(
      "9ba95bbb4d1716a245d1e37547ce91ff8f8af68c67db44d173c9f9860c7c9748",
    );
  });
});

describe("resolvePolicyChain — extends", () => {
  const BASE = `version: "1"
description: Base policy
dataRules:
  - dataClass: personal
    allowedProviders:
      - provider: eu-inference
retentionRules:
  - dataClass: personal
    maxAgeDays: 90
auditRules:
  - actionPrefix: "flows."
    verbosity: minimal
modelRules:
  - tenant: "*"
    blockedModels:
      - provider: legacy
        model: "legacy-*"
approvalRules:
  - toolPatterns: ["*-write"]
`;

  it("merges child rules over base rules", () => {
    write("base.yaml", BASE);
    write(
      "compliance-policy.yaml",
      `extends: base
description: Child policy
dataRules:
  - dataClass: financial
    allowedProviders: []
`,
    );
    const { policy, files } = resolvePolicyChain(
      dir,
      path.join(dir, "compliance-policy.yaml"),
    );
    expect(files.map((f) => path.basename(f))).toEqual([
      "compliance-policy.yaml",
      "base.yaml",
    ]);
    // Child data rule first, base rule for the other class kept.
    expect(policy.dataRules?.map((r) => r.dataClass)).toEqual([
      "financial",
      "personal",
    ]);
    // Base rules survive for the kinds the child does not define.
    expect(policy.retentionRules).toHaveLength(1);
    expect(policy.auditRules).toHaveLength(1);
    expect(policy.approvalRules).toHaveLength(1);
    expect(policy.modelRules).toHaveLength(1);
    // extends is stripped from the resolved policy.
    expect(policy.extends).toBeUndefined();
    // Child description wins.
    expect(policy.description).toBe("Child policy");
  });

  it("child entry for the same dataClass replaces the base entry", () => {
    write("base.yaml", BASE);
    write(
      "compliance-policy.yaml",
      `extends: base
dataRules:
  - dataClass: personal
    allowedProviders:
      - provider: onprem
`,
    );
    const { policy } = resolvePolicyChain(
      dir,
      path.join(dir, "compliance-policy.yaml"),
    );
    expect(policy.dataRules).toHaveLength(1);
    expect(policy.dataRules?.[0]?.allowedProviders[0]?.provider).toBe("onprem");
  });

  it("inherits failClosed from the base unless set explicitly", () => {
    write("base.yaml", `version: "1"\nfailClosed: false\n`);
    write("compliance-policy.yaml", `extends: base\n`);
    expect(
      resolvePolicyChain(dir, path.join(dir, "compliance-policy.yaml")).policy
        .failClosed,
    ).toBe(false);

    write("compliance-policy.yaml", `extends: base\nfailClosed: true\n`);
    expect(
      resolvePolicyChain(dir, path.join(dir, "compliance-policy.yaml")).policy
        .failClosed,
    ).toBe(true);
  });

  it("inherits scopes from the base when the child omits them", () => {
    write(
      "base.yaml",
      `version: "1"
scopes:
  - tenant: "crm-*"
`,
    );
    write("compliance-policy.yaml", `extends: base\n`);
    const { policy } = resolvePolicyChain(
      dir,
      path.join(dir, "compliance-policy.yaml"),
    );
    expect(policy.scopes).toEqual([{ tenant: "crm-*" }]);
  });

  it("follows transitive chains and deduplicates model rules", () => {
    write(
      "grandparent.yaml",
      `version: "1"
modelRules:
  - tenant: "*"
    blockedModels:
      - provider: legacy
        model: "legacy-*"
`,
    );
    write(
      "base.yaml",
      `extends: grandparent
modelRules:
  - tenant: "*"
    blockedModels:
      - provider: legacy
        model: "legacy-*"
      - provider: risky
        model: "*"
`,
    );
    write(
      "compliance-policy.yaml",
      `extends: base
modelRules:
  - tenant: "t1"
    allowedModels:
      - provider: eu-inference
        model: "*"
`,
    );
    const { policy, files } = resolvePolicyChain(
      dir,
      path.join(dir, "compliance-policy.yaml"),
    );
    expect(files).toHaveLength(3);
    // Child first; the grandparent's duplicate of base's first rule is gone.
    expect(policy.modelRules).toHaveLength(3);
    expect(policy.modelRules?.[0]?.tenant).toBe("t1");
  });

  it("resolves explicit extensions and subdirectory references", () => {
    write("compliance-policies/base.json", JSON.stringify({ version: "1" }));
    write(
      "compliance-policy.yaml",
      `extends: compliance-policies/base.json
`,
    );
    const { files } = resolvePolicyChain(
      dir,
      path.join(dir, "compliance-policy.yaml"),
    );
    expect(files[1]?.endsWith(path.join("compliance-policies", "base.json"))).toBe(
      true,
    );
  });

  it("fails on a missing parent", () => {
    write("compliance-policy.yaml", `extends: nope\n`);
    expect(() =>
      resolvePolicyChain(dir, path.join(dir, "compliance-policy.yaml")),
    ).toThrow(/not found/);
  });

  it("fails on a cycle", () => {
    write("a.yaml", `extends: b\n`);
    write("b.yaml", `extends: a\n`);
    expect(() => resolvePolicyChain(dir, path.join(dir, "a.yaml"))).toThrow(
      /cycle/,
    );
  });

  it("fails when the parent escapes the flows directory", () => {
    write("compliance-policy.yaml", `extends: ../outside\n`);
    expect(() =>
      resolvePolicyChain(dir, path.join(dir, "compliance-policy.yaml")),
    ).toThrow(/outside the flows directory/);
  });

  it("fails when the parent violates the schema", () => {
    write("base.yaml", `version: "2"\n`);
    write("compliance-policy.yaml", `extends: base\n`);
    expect(() =>
      resolvePolicyChain(dir, path.join(dir, "compliance-policy.yaml")),
    ).toThrow(/schema validation failed/);
  });
});

describe("policyMatchesScope", () => {
  const scoped = (scopes: CompliancePolicy["scopes"]): CompliancePolicy => ({
    version: "1",
    failClosed: true,
    ...(scopes !== undefined ? { scopes } : {}),
  });

  it("global policy (no scopes) always matches", () => {
    expect(policyMatchesScope(scoped(undefined), {})).toBe(true);
    expect(policyMatchesScope(scoped([]), { tenantId: "t1" })).toBe(true);
  });

  it("matches tenant wildcards, ORs across entries", () => {
    const policy = scoped([{ tenant: "crm-*" }, { flow: "support-*" }]);
    expect(policyMatchesScope(policy, { tenantId: "crm-acme" })).toBe(true);
    expect(policyMatchesScope(policy, { flowId: "support-desk" })).toBe(true);
    expect(
      policyMatchesScope(policy, { tenantId: "other", flowId: "billing" }),
    ).toBe(false);
  });

  it("ANDs the fields one entry sets", () => {
    const policy = scoped([{ tenant: "crm-*", flow: "support-*" }]);
    expect(
      policyMatchesScope(policy, { tenantId: "crm-a", flowId: "support-x" }),
    ).toBe(true);
    expect(
      policyMatchesScope(policy, { tenantId: "crm-a", flowId: "billing" }),
    ).toBe(false);
  });

  it("unknown request attributes count as matching (no bypass)", () => {
    const policy = scoped([{ tenant: "crm-*" }]);
    // Request without a resolved tenant is still governed.
    expect(policyMatchesScope(policy, {})).toBe(true);
    expect(policyMatchesScope(policy, { flowId: "anything" })).toBe(true);
  });

  it("matches provider and model", () => {
    const policy = scoped([{ provider: "eu-*", model: "llama*" }]);
    expect(
      policyMatchesScope(policy, { provider: "eu-inference", model: "llama-3" }),
    ).toBe(true);
    expect(
      policyMatchesScope(policy, { provider: "openai", model: "llama-3" }),
    ).toBe(false);
  });
});

describe("scope enforcement in evaluatePolicy / tool approval", () => {
  const policy: CompliancePolicy = {
    version: "1",
    failClosed: true,
    scopes: [{ tenant: "crm-*" }],
    modelRules: [
      { tenant: "*", blockedModels: [{ provider: "openai", model: "*" }] },
    ],
    approvalRules: [{ toolPatterns: ["*-write"] }],
  };

  it("denies inside the scope", () => {
    const result = evaluatePolicy(policy, {
      tenantId: "crm-acme",
      llmConfig: { provider: "openai", model: "gpt-4o" },
    });
    expect(result.decision).toBe("deny");
    expect(result.policyAbsent).toBe(false);
  });

  it("allows outside the scope without pretending the policy is absent", () => {
    const result = evaluatePolicy(policy, {
      tenantId: "other",
      llmConfig: { provider: "openai", model: "gpt-4o" },
    });
    expect(result.decision).toBe("allow");
    expect(result.violations).toHaveLength(0);
    expect(result.policyAbsent).toBe(false);
  });

  it("still governs requests with no resolved tenant", () => {
    const result = evaluatePolicy(policy, {
      llmConfig: { provider: "openai", model: "gpt-4o" },
    });
    expect(result.decision).toBe("deny");
  });

  it("tool approval only fires inside the scope", () => {
    expect(
      policyRequiresToolApproval(policy, "db-write", {
        tenantId: "crm-acme",
        flowId: "f",
      }).required,
    ).toBe(true);
    expect(
      policyRequiresToolApproval(policy, "db-write", {
        tenantId: "other",
        flowId: "f",
      }).required,
    ).toBe(false);
  });
});

describe("shipped policy template library (deploy/examples/compliance-policies)", () => {
  const templatesDir = path.resolve(
    import.meta.dir,
    "../../../../../deploy/examples/compliance-policies",
  );

  it("every template resolves and validates through the schema", () => {
    // `*.mapping.*` files are framework mappings (WS24-T06, ADR 0078), not
    // policy documents — they validate against FrameworkMappingFileSchema in
    // oscal-customer-mapping.test.ts instead.
    const files = readdirSync(templatesDir).filter(
      (f) => /\.(yaml|yml|json)$/.test(f) && !f.includes(".mapping."),
    );
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const resolved = resolvePolicyChain(
        templatesDir,
        path.join(templatesDir, file),
      );
      // The resolved policy must be a valid policy document.
      expect(() => CompliancePolicySchema.parse(resolved.policy)).not.toThrow();
      // Templates must carry at least one rule set to be instructive.
      const p = resolved.policy;
      const hasRules =
        (p.dataRules?.length ?? 0) +
          (p.modelRules?.length ?? 0) +
          (p.approvalRules?.length ?? 0) +
          (p.retentionRules?.length ?? 0) +
          (p.auditRules?.length ?? 0) >
        0;
      expect(hasRules).toBe(true);
    }
  });

  it("the local-only template inherits the GDPR baseline", () => {
    const resolved = resolvePolicyChain(
      templatesDir,
      path.join(templatesDir, "local-only-personal.yaml"),
    );
    expect(resolved.files).toHaveLength(2);
    // Child rule replaces the baseline rule for the same data class.
    const personal = resolved.policy.dataRules?.find(
      (r) => r.dataClass === "personal",
    );
    expect(personal?.allowedProviders).toEqual([
      { provider: "self-hosted" },
    ]);
    // Baseline retention survives the merge.
    expect(
      resolved.policy.retentionRules?.some(
        (r) => r.dataClass === "personal" && r.maxAgeDays === 30,
      ),
    ).toBe(true);
    // The baseline's legacy block and the child's cloud block both apply.
    const blocked = resolved.policy.modelRules?.flatMap((r) =>
      (r.blockedModels ?? []).map((b) => `${b.provider}/${b.model}`),
    );
    expect(blocked).toContain("legacy/legacy-*");
    expect(blocked).toContain("openai/*");
  });

  it("the writing-tools template is scoped and demands approval only in scope", () => {
    const resolved = resolvePolicyChain(
      templatesDir,
      path.join(templatesDir, "approve-writing-tools.yaml"),
    );
    expect(resolved.policy.scopes).toHaveLength(1);
    expect(
      policyRequiresToolApproval(resolved.policy, "tickets-write", {
        tenantId: "t1",
        flowId: "support-desk",
      }).required,
    ).toBe(true);
    expect(
      policyRequiresToolApproval(resolved.policy, "tickets-write", {
        tenantId: "t1",
        flowId: "finance-close",
      }).required,
    ).toBe(false);
  });
});

describe("resolvePolicyChain — informationFlow", () => {
  const resolve = () =>
    resolvePolicyChain(dir, path.join(dir, "compliance-policy.yaml")).policy.informationFlow;

  it("inherits the section, so enforcement is not lost through extends", () => {
    write("base.yaml", 'version: "1"\ninformationFlow:\n  enforcement: enforce\n  userMemory: [personal]\n');
    write("compliance-policy.yaml", 'version: "1"\nextends: base\n');
    expect(resolve()).toEqual({ enforcement: "enforce", userMemory: ["personal"] });
  });

  it("lets a child replace the section as a whole", () => {
    write("base.yaml", 'version: "1"\ninformationFlow:\n  enforcement: enforce\n  userMemory: [personal]\n');
    write("compliance-policy.yaml", 'version: "1"\nextends: base\ninformationFlow:\n  enforcement: warn\n');
    expect(resolve()).toEqual({ enforcement: "warn" });
  });
});
