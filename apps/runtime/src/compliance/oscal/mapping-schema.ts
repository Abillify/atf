// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Customer framework mapping files (WS24-T06, ADR 0078).
 *
 * A mapping file assigns a third-party framework's control ids (ISO/IEC 42001,
 * a customer-internal catalog, ...) to ATF controls. It is referenced from the
 * compliance policy (`oscal.mappings`) and consumed by the OSCAL
 * component-definition export (WS24-T08) — nothing on the request path reads
 * it. Frameworks whose text is not freely redistributable (ISO and friends)
 * stay mapping files: ATF ships the *assignment*, never retyped framework
 * prose, so the file carries only ids, a short paraphrased topic and the
 * ATF-side references.
 *
 * The shape mirrors compliance/oscal/catalogs/nist-ai-rmf.yaml (WS24-T05b) so
 * the export handles built-in and customer mappings uniformly.
 *
 * No `any` at module boundaries.
 */

import { z } from "zod";

/** One framework control and how ATF relates to it. */
export const FrameworkControlMappingSchema = z
  .object({
    /**
     * The framework's own control id, verbatim as the customer or standard
     * names it (e.g. "A.5.1" or "TODO(human)" while the clause numbering is
     * still being filled in from the licensed standard text).
     */
    control_id: z.string().min(1),
    /** Short paraphrased topic — never quoted framework prose. */
    topic: z.string().min(1),
    /**
     * "supported" — an ATF mechanism genuinely backs this control;
     * "partial" — ATF covers part of it, the rest stays with the operator;
     * "not-applicable" — outside the software, with a reason.
     */
    status: z.enum(["supported", "partial", "not-applicable"]),
    /** One-sentence justification for the status. */
    rationale: z.string().min(1),
    /** Ids from POSTURE_CHECK_WEIGHTS in compliance/posture.ts. */
    posture_checks: z.array(z.string().min(1)).optional(),
    /** Anchor slugs of headings in docs/CAPABILITIES.md. */
    capabilities: z.array(z.string().min(1)).optional(),
    /** Endpoints or artifacts an auditor can check. */
    evidence: z.array(z.string().min(1)).optional(),
  })
  .strict();

/** A whole customer mapping file, as referenced by `oscal.mappings[].file`. */
export const FrameworkMappingFileSchema = z
  .object({
    /** Framework identifier; must equal the policy's `oscal.mappings[].framework`. */
    framework: z.string().min(1),
    title: z.string().min(1),
    /** Mapping file schema version for forward-compatibility. Currently "1". */
    version: z.literal("1").default("1"),
    /** Scope note; every mapping is an orientation aid, not legal advice. */
    description: z.string().min(1),
    mappings: z.array(FrameworkControlMappingSchema).min(1),
  })
  .strict();

export type FrameworkControlMapping = z.infer<
  typeof FrameworkControlMappingSchema
>;
export type FrameworkMappingFile = z.infer<typeof FrameworkMappingFileSchema>;
