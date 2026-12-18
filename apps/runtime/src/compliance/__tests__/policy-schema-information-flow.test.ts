// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the `informationFlow` section of the compliance policy schema
 * (WS-23, ADR 0077). The section is optional and additive: a policy without
 * it must parse exactly as before, and an unknown data class must be a
 * schema error (fail closed — a typo in a forbidden class must never
 * silently widen what the IFC analyzer allows to flow out).
 */

import { describe, expect, it } from "bun:test";
import { CompliancePolicySchema } from "../policy-schema.js";

describe("CompliancePolicySchema.informationFlow", () => {
  it("accepts a policy without the section (additive change)", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      dataRules: [
        { dataClass: "personal", allowedProviders: [{ provider: "anthropic" }] },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.informationFlow).toBeUndefined();
  });

  it("parses a valid informationFlow section", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      informationFlow: {
        forbiddenClasses: ["confidential", "personal", "sensitive"],
        collections: { acme_docs: ["confidential"], globex_wiki: [] },
        enforcement: "warn",
      },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.informationFlow?.forbiddenClasses).toEqual([
      "confidential",
      "personal",
      "sensitive",
    ]);
    expect(parsed.data?.informationFlow?.collections?.acme_docs).toEqual([
      "confidential",
    ]);
    expect(parsed.data?.informationFlow?.enforcement).toBe("warn");
  });

  it("defaults enforcement to off", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      informationFlow: { forbiddenClasses: ["health"] },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.informationFlow?.enforcement).toBe("off");
  });

  it("rejects an unknown class in forbiddenClasses", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      informationFlow: { forbiddenClasses: ["confidentiall"] },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an unknown class in a collections entry", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      informationFlow: { collections: { acme_docs: ["secret"] } },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an unknown enforcement mode", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      informationFlow: { enforcement: "block" },
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects unknown keys inside the section (strict)", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      informationFlow: { forbid: ["personal"] },
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts every canonical data class", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      informationFlow: {
        forbiddenClasses: [
          "public",
          "internal",
          "confidential",
          "personal",
          "sensitive",
          "financial",
          "legal",
          "health",
        ],
      },
    });
    expect(parsed.success).toBe(true);
  });
});
