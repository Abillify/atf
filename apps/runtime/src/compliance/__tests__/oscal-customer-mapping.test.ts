// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Guards the customer framework-mapping format (WS24-T06, ADR 0078): the
 * compliance policy gains an `oscal.mappings` section referencing mapping
 * files that assign third-party control ids to ATF controls. The shipped
 * ISO/IEC 42001 template must validate through the mapping schema, its
 * posture/capability references must resolve, and the policy schema must
 * accept the section while rejecting malformed entries (fail closed — a typo
 * in a mapping reference must surface at load time, not silently drop a
 * framework from the OSCAL export).
 */

import { describe, it, expect } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { CompliancePolicySchema } from "../policy-schema.js";
import {
  FrameworkMappingFileSchema,
  type FrameworkMappingFile,
} from "../oscal/mapping-schema.js";
import { POSTURE_CHECK_WEIGHTS } from "../posture.js";

const TEMPLATES_DIR = path.resolve(
  import.meta.dir,
  "../../../../../deploy/examples/compliance-policies",
);
const TEMPLATE_PATH = path.join(
  TEMPLATES_DIR,
  "iso-iec-42001.mapping.example.yaml",
);
const CAPABILITIES_PATH = new URL(
  "../../../../../docs/CAPABILITIES.md",
  import.meta.url,
);

function headingSlug(heading: string): string {
  return heading
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-");
}

function capabilityAnchors(): Set<string> {
  const md = readFileSync(CAPABILITIES_PATH, "utf8");
  const anchors = new Set<string>();
  for (const match of md.matchAll(/^#{2,3} (.+)$/gm)) {
    anchors.add(headingSlug(match[1]));
  }
  return anchors;
}

function loadTemplate(): FrameworkMappingFile {
  return parse(readFileSync(TEMPLATE_PATH, "utf8")) as FrameworkMappingFile;
}

describe("customer framework mapping format (policy oscal.mappings)", () => {
  it("policy schema accepts an oscal.mappings section", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      oscal: {
        mappings: [
          { framework: "iso-iec-42001", file: "./iso-iec-42001.mapping.yaml" },
        ],
      },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.oscal?.mappings[0]?.framework).toBe("iso-iec-42001");
  });

  it("policy schema stays additive: no oscal section parses as before", () => {
    const parsed = CompliancePolicySchema.safeParse({
      version: "1",
      dataRules: [
        { dataClass: "personal", allowedProviders: [{ provider: "anthropic" }] },
      ],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.oscal).toBeUndefined();
  });

  it("negative case: malformed mapping refs are rejected", () => {
    // Unknown key (strict), empty list, missing file.
    expect(
      CompliancePolicySchema.safeParse({
        version: "1",
        oscal: {
          mappings: [
            { framework: "x", file: "y.yaml", extra: true },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      CompliancePolicySchema.safeParse({
        version: "1",
        oscal: { mappings: [] },
      }).success,
    ).toBe(false);
    expect(
      CompliancePolicySchema.safeParse({
        version: "1",
        oscal: { mappings: [{ framework: "x" }] },
      }).success,
    ).toBe(false);
  });

  it("the shipped ISO template validates through the mapping schema", () => {
    const doc = loadTemplate();
    expect(() => FrameworkMappingFileSchema.parse(doc)).not.toThrow();
    expect(doc.framework).toBe("iso-iec-42001");
    const ids = doc.mappings.map((m) => m.topic);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of doc.mappings) {
      expect(["supported", "partial", "not-applicable"]).toContain(m.status);
      expect(m.rationale.length).toBeGreaterThan(0);
    }
  });

  it("the ISO template keeps clause numbers as TODO(human) placeholders", () => {
    // The standard text is under copyright: the template must not pretend to
    // know clause numbering, and it must not carry quoted framework prose.
    const doc = loadTemplate();
    const filled = doc.mappings.filter(
      (m) => m.control_id !== "TODO(human)",
    );
    expect(filled).toEqual([]);
    expect(doc.mappings.length).toBeGreaterThanOrEqual(10);
  });

  it("template references resolve against posture checks and capabilities", () => {
    const doc = loadTemplate();
    const anchors = capabilityAnchors();
    const danglingPosture = doc.mappings.flatMap((m) =>
      (m.posture_checks ?? [])
        .filter((id) => !(id in POSTURE_CHECK_WEIGHTS))
        .map((id) => `${m.topic} -> ${id}`),
    );
    const danglingCaps = doc.mappings.flatMap((m) =>
      (m.capabilities ?? [])
        .filter((slug) => !anchors.has(slug))
        .map((slug) => `${m.topic} -> ${slug}`),
    );
    expect(danglingPosture).toEqual([]);
    expect(danglingCaps).toEqual([]);
  });

  it("not-applicable rows cite no mechanism", () => {
    const doc = loadTemplate();
    for (const m of doc.mappings) {
      if (m.status === "not-applicable") {
        const cited =
          (m.posture_checks?.length ?? 0) +
          (m.capabilities?.length ?? 0) +
          (m.evidence?.length ?? 0);
        expect(cited, m.topic).toBe(0);
      }
    }
  });

  it("mapping files are excluded from the policy-document template test", () => {
    // Guard for the exclusion rule in policy-resolver.test.ts: every
    // *.mapping.* file in the examples directory is a framework mapping, and
    // every framework mapping validates through the mapping schema.
    const mappingFiles = readdirSync(TEMPLATES_DIR).filter(
      (f) => /\.(yaml|yml|json)$/.test(f) && f.includes(".mapping."),
    );
    expect(mappingFiles.length).toBeGreaterThanOrEqual(1);
    for (const file of mappingFiles) {
      const doc = parse(
        readFileSync(path.join(TEMPLATES_DIR, file), "utf8"),
      ) as FrameworkMappingFile;
      expect(() => FrameworkMappingFileSchema.parse(doc)).not.toThrow();
    }
  });
});
