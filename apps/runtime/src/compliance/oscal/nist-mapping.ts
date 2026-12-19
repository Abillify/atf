// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Loader for the shipped NIST AI RMF mapping file (WS24-T12, ADR 0078).
 *
 * `catalogs/nist-ai-rmf.yaml` (WS24-T05b) predates the customer mapping
 * format of WS24-T06 and uses its own vocabulary: entries are keyed by `id`
 * (a subcategory id of the vendored official catalog, e.g. `GOVERN_1.1`),
 * carry no `topic`, and only the two statuses `supported` /
 * `not-applicable`. `FrameworkMappingFileSchema` deliberately does NOT
 * accept it — the strict customer contract must not be loosened for one
 * internal file — so the export loads it through this dedicated schema and
 * normalises it into the same `OscalFrameworkSource` the component-definition
 * builder consumes.
 *
 * The loader re-checks the two invariants `oscal-nist-ai-rmf-mapping.test.ts`
 * asserts (supported cites at least one mechanism; not-applicable cites none):
 * the export must not emit a source the drift test would reject, so a
 * violation fails the export loudly instead of shipping a dishonest document.
 */

import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";

import type { OscalFrameworkSource } from "./component-definition.js";

const NistMappingEntrySchema = z
  .object({
    /** Subcategory id exactly as in the vendored catalog (`GOVERN_1.1`). */
    id: z.string().min(1),
    status: z.enum(["supported", "not-applicable"]),
    rationale: z.string().min(1),
    posture_checks: z.array(z.string().min(1)).optional(),
    capabilities: z.array(z.string().min(1)).optional(),
    evidence: z.array(z.string().min(1)).optional(),
  })
  .strict();

/** The shape of `catalogs/nist-ai-rmf.yaml` (WS24-T05b). */
export const NistMappingFileSchema = z
  .object({
    framework: z.string().min(1),
    title: z.string().min(1),
    version: z.string().min(1),
    source: z.string().min(1),
    /** Path of the vendored official catalog, relative to this file. */
    catalog: z.string().min(1),
    catalog_sha256: z.string().min(1),
    description: z.string().min(1),
    mappings: z.array(NistMappingEntrySchema).min(1),
  })
  .strict()
  .superRefine((file, ctx) => {
    const ids = new Set<string>();
    for (const [index, entry] of file.mappings.entries()) {
      if (ids.has(entry.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["mappings", index, "id"],
          message: `duplicate mapping id "${entry.id}"`,
        });
      }
      ids.add(entry.id);
      const cited =
        (entry.posture_checks?.length ?? 0) +
        (entry.capabilities?.length ?? 0) +
        (entry.evidence?.length ?? 0);
      if (entry.status === "supported" && cited === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["mappings", index],
          message: `supported mapping "${entry.id}" cites no mechanism`,
        });
      }
      if (entry.status === "not-applicable" && cited > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["mappings", index],
          message: `not-applicable mapping "${entry.id}" must not cite mechanisms`,
        });
      }
    }
  });

export type NistMappingFile = z.infer<typeof NistMappingFileSchema>;

/** Read and validate the NIST mapping YAML (same I/O split as `catalog.ts`). */
export function loadNistMappingFile(path: string | URL): NistMappingFile {
  const raw = parse(readFileSync(path, "utf8"));
  return NistMappingFileSchema.parse(raw);
}

/** Normalise the NIST mapping file into an export framework source. */
export function frameworkSourceFromNistMappingFile(
  file: NistMappingFile,
): OscalFrameworkSource {
  return {
    framework: file.framework,
    title: file.title,
    version: file.version,
    description: file.description,
    requirements: file.mappings.map((entry) => ({
      control_id: entry.id,
      status: entry.status,
      description: entry.rationale,
      posture_checks: entry.posture_checks ?? [],
      capabilities: entry.capabilities ?? [],
      evidence: entry.evidence ?? [],
    })),
  };
}
