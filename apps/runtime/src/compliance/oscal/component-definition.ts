// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * ATF state → OSCAL 1.2.3 component-definition JSON (WS24-T08, ADR 0078
 * decision 3).
 *
 * Pure builder like `catalog.ts`: it takes already-loaded data plus the
 * export timestamp and returns the document — no I/O, no clock, no config
 * reading. The export route/CLI (WS24-T12) loads the compliance policy,
 * resolves `oscal.mappings[].file` (paths relative to the policy directory)
 * and hands the result to `frameworkSourceFromMappingFile`.
 *
 * Structure (ADR 0078 decision 3): one component (`type: "software"`,
 * "ATF runtime") carries one `control-implementation` per framework source,
 * each with one `implemented-requirement` per control. Only yes/no facts of
 * the active configuration ride along as component props — the input type
 * is `Record<string, boolean>` precisely so a secret cannot be represented
 * at all (fail-closed by shape, tested).
 *
 * Status note: OSCAL 1.2 moved the implementation status out of
 * `implemented-requirement` into assessment-results (the vendored 1.2.3
 * schema has no `status` field there; its `implementation-status`
 * definition is unreferenced). ATF therefore carries the ADR's status value
 * as a prop `atf-implementation-status` so tooling can still filter, and
 * the authoritative per-run status comes from assessment-results (WS24-T09).
 * Per ADR 0078 nothing is ever claimed `implemented` here — a static
 * document cannot show the artifacts verify at runtime, so the ceiling is
 * `partial`.
 */

import { z } from "zod";

import type { ControlCatalogFile } from "./catalog.js";
import type { FrameworkMappingFile } from "./mapping-schema.js";
import { OSCAL_VERSION } from "./catalog.js";
import { atfOscalUuid } from "./uuid.js";

/** How strongly ATF relates to one framework control (mapping vocabulary). */
export const RequirementStatusSchema = z.enum([
  "supported",
  "partial",
  "not-applicable",
]);
export type RequirementStatus = z.infer<typeof RequirementStatusSchema>;

/** One control of one framework, normalised across catalog and mapping files. */
export interface OscalRequirementInput {
  /** The framework's control id (TokenDatatype-safe). */
  control_id: string;
  status: RequirementStatus;
  /** What ATF does for the control, or why it is outside the software. */
  description: string;
  posture_checks: string[];
  capabilities: string[];
  evidence: string[];
}

/** One framework (built-in catalog or customer mapping), normalised. */
export interface OscalFrameworkSource {
  framework: string;
  title: string;
  version: string;
  description: string;
  requirements: OscalRequirementInput[];
}

/** Everything the builder needs; `config_facts` is boolean-only by design. */
export interface ComponentDefinitionInput {
  /** ATF release version, e.g. the root package.json version. */
  atf_version: string;
  /** ISO 8601 with timezone (OSCAL DateTimeWithTimezoneDatatype). */
  last_modified: string;
  sources: OscalFrameworkSource[];
  /**
   * Yes/no facts of the active configuration (e.g. `egress-guard: true`).
   * Boolean values only — a secret cannot be expressed in this type, which
   * is the guarantee the WS24-T10 secret test relies on. Keys must be
   * lowercase token names (`atf-config-<key>` becomes the OSCAL prop name).
   */
  config_facts: Record<string, boolean>;
}

const ConfigKeySchema = z.string().regex(/^[a-z][a-z0-9-]*$/);

/** Map the ATF mapping vocabulary onto OSCAL's implementation states. */
function oscalStatus(status: RequirementStatus): string {
  // ADR 0078 decision 3: nothing verifiable only at runtime may claim more
  // than "partial"; controls outside the software are "not-applicable".
  return status === "not-applicable" ? "not-applicable" : "partial";
}

interface OscalProp {
  name: string;
  value: string;
}

function requirementProps(req: OscalRequirementInput): OscalProp[] {
  return [
    { name: "atf-implementation-status", value: oscalStatus(req.status) },
    ...req.posture_checks.map((id) => ({
      name: "atf-posture-check",
      value: id,
    })),
    ...req.capabilities.map((slug) => ({ name: "atf-capability", value: slug })),
    ...req.evidence.map((item) => ({ name: "atf-evidence", value: item })),
  ];
}

/**
 * Build the OSCAL 1.2.3 component-definition document. Deterministic for
 * equal inputs (all uuids are UUIDv5, ADR 0078 decision 5).
 */
export function buildOscalComponentDefinition(
  input: ComponentDefinitionInput,
): Record<string, unknown> {
  const configEntries = Object.entries(input.config_facts).sort(([a], [b]) =>
    a < b ? -1 : 1,
  );
  const configProps: OscalProp[] = configEntries.map(([key, value]) => {
    const parsed = ConfigKeySchema.safeParse(key);
    if (!parsed.success) {
      throw new Error(
        `config_facts key "${key}" is not a lowercase token name (atf-config-<key>)`,
      );
    }
    // Runtime guard, not just the type: a caller bypassing TypeScript (an
    // unchecked cast from config loading) must not smuggle a string — which
    // could be a secret — into the export (tested in WS24-T08/T10).
    if (typeof value !== "boolean") {
      throw new Error(
        `config_facts["${key}"] must be a boolean, got ${typeof value} — ` +
          `only yes/no facts may enter the OSCAL export`,
      );
    }
    return { name: `atf-config-${key}`, value: value ? "enabled" : "disabled" };
  });

  const controlImplementations = input.sources.map((source) => ({
    uuid: atfOscalUuid(`atf:control-implementation:${source.framework}`),
    source: source.framework,
    description: `ATF runtime support for ${source.title}. ${source.description}`,
    "implemented-requirements": source.requirements.map((req) => ({
      uuid: atfOscalUuid(`atf:implemented:${source.framework}:${req.control_id}`),
      "control-id": req.control_id,
      description: req.description,
      props: requirementProps(req),
    })),
  }));

  return {
    "component-definition": {
      uuid: atfOscalUuid("atf:component-definition"),
      metadata: {
        title: "ATF runtime component definition",
        "last-modified": input.last_modified,
        version: input.atf_version,
        "oscal-version": OSCAL_VERSION,
        remarks:
          "Point-in-time rendering of what the ATF software carries towards " +
          "each mapped control. Runtime verification of the current state is " +
          "reported separately as OSCAL assessment-results (ADR 0078).",
      },
      components: [
        {
          uuid: atfOscalUuid("atf:component:atf-runtime"),
          type: "software",
          title: "ATF runtime",
          description:
            "The ATF runtime: governed agentic workflow engine with evidence, " +
            "guardrails and compliance tooling.",
          props: configProps,
          "control-implementations": controlImplementations,
        },
      ],
    },
  };
}

/** Normalise a built-in ATF catalog file (WS24-T04 shape) into a source. */
export function frameworkSourceFromCatalog(
  file: ControlCatalogFile,
): OscalFrameworkSource {
  return {
    framework: file.framework,
    title: file.title,
    version: file.version,
    description: file.description,
    requirements: file.controls.map((control) => ({
      control_id: control.id,
      // A catalog control with no ATF support text is outside the software.
      status: control.atf_support.length > 0 ? "supported" : "not-applicable",
      description:
        control.atf_support.length > 0
          ? control.atf_support
          : `Outside the ATF software. Stays with the operator: ${control.operator_duties}`,
      posture_checks: control.posture_checks,
      capabilities: control.capabilities,
      evidence: control.evidence,
    })),
  };
}

/** Normalise a customer mapping file (WS24-T06 shape) into a source. */
export function frameworkSourceFromMappingFile(
  file: FrameworkMappingFile,
): OscalFrameworkSource {
  return {
    framework: file.framework,
    title: file.title,
    version: file.version,
    description: file.description,
    requirements: file.mappings.map((mapping) => ({
      control_id: mapping.control_id,
      status: mapping.status,
      description:
        mapping.status === "not-applicable"
          ? mapping.rationale
          : `${mapping.topic}. ${mapping.rationale}`,
      posture_checks: mapping.posture_checks ?? [],
      capabilities: mapping.capabilities ?? [],
      evidence: mapping.evidence ?? [],
    })),
  };
}
