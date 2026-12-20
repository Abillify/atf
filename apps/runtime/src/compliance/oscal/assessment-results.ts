// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * ATF posture report → OSCAL 1.2.3 assessment-results JSON (WS24-T09,
 * ADR 0078 decision 4).
 *
 * Pure builder like `catalog.ts` and `component-definition.ts`: it takes
 * the already-built posture report, the framework sources used for the
 * component-definition and the export timestamps, and returns the
 * document — no I/O, no clock. The export route/CLI (WS24-T12) supplies
 * the evidence artifacts (AI-BOM digest, IFC proof, SMT report, audit
 * chain check) as `evidence_sources` and wires them per check.
 *
 * Shape (ADR 0078 decision 4): one `result` per run carrying one
 * `observation` per posture check and one `finding` per assessed control.
 * The finding status is derived from the checks assigned to the control:
 * all assigned checks `ok` → satisfied; any `fail` (or an assigned check
 * that did not run) → not-satisfied. Fail-closed: a check that is missing from the report counts
 * against the control, never for it.
 *
 * A control without an assigned posture check was not assessed and gets no
 * finding. `finding.target.status.state` knows only `satisfied` /
 * `not-satisfied`, and a GRC tool reads the state, not an ATF prop, so any
 * finding would claim a result that nobody checked. Such controls are
 * listed under `exclude-controls` of the reviewed controls, with a remark.
 * `target.target-id` is a TokenDatatype and cannot carry the
 * implemented-requirement UUID; ATF points at the framework control id
 * and links the requirement via the prop
 * `atf-implemented-requirement-uuid`.
 */

import { z } from "zod";

import type { PostureCheck, PostureReport } from "../posture.js";
import { OSCAL_VERSION } from "./catalog.js";
import type { OscalFrameworkSource } from "./component-definition.js";
import { atfOscalUuid } from "./uuid.js";

/** An evidence artifact an observation can point an auditor at. */
export interface OscalEvidenceSource {
  /** Stable token id, e.g. `"ai-bom"` or `"audit-chain"`. */
  id: string;
  /** Resolvable reference: endpoint, urn with digest, relative file. */
  href: string;
  /** What the artifact shows, one sentence. */
  description: string;
}

/** Everything the builder needs. Timestamps need a timezone (OSCAL). */
export interface AssessmentResultsInput {
  /** ATF release version, e.g. the root package.json version. */
  atf_version: string;
  /** ISO 8601 with timezone — start of the evidence window. */
  assessment_start: string;
  /** ISO 8601 with timezone — end of the window, doubles as last-modified. */
  assessment_end: string;
  /** Reference to the static, vendored assessment plan (ADR 0078 dec. 4). */
  import_ap_href: string;
  /** Same sources the component-definition was built from. */
  sources: OscalFrameworkSource[];
  /** The current posture report (`buildPostureReport`). */
  report: PostureReport;
  /** Evidence artifacts available for this export, keyed by `id`. */
  evidence_sources: OscalEvidenceSource[];
  /**
   * Which evidence sources prove which posture check (check id → evidence
   * ids). A check without an entry gets no relevant-evidence links — the
   * observation still records the check result itself.
   */
  check_evidence?: Record<string, string[]>;
}

const EvidenceIdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);

/** Three-way status for ATF's own views; OSCAL exports no `not-applicable`. */
export type FindingStatus = "satisfied" | "not-satisfied" | "not-applicable";

interface DerivedFinding {
  status: FindingStatus;
  /** OSCAL `target.status.reason`: pass / fail / other. */
  reason: "pass" | "fail" | "other";
  remarks: string;
}

/**
 * Derive one control's finding from its assigned posture checks.
 * Exported for tests; the rules are the plan's (WS24-T09):
 * all `ok` → satisfied; any `fail` → not-satisfied; no assignment →
 * not-applicable with a reason. An assigned check that is absent from the
 * report counts as not-satisfied (fail-closed: unverified is not verified).
 */
export function deriveFindingStatus(
  controlId: string,
  assignedCheckIds: readonly string[],
  checksById: ReadonlyMap<string, PostureCheck>,
): DerivedFinding {
  if (assignedCheckIds.length === 0) {
    return {
      status: "not-applicable",
      reason: "other",
      remarks:
        `Control "${controlId}" has no ATF posture check assigned; nothing ` +
        `on this system verifies it, so it is not-applicable rather than verified.`,
    };
  }
  const missing = assignedCheckIds.filter((id) => !checksById.has(id));
  if (missing.length > 0) {
    return {
      status: "not-satisfied",
      reason: "other",
      remarks:
        `Assigned posture checks did not run in this report: ` +
        `${missing.join(", ")}. Unverified counts against the control.`,
    };
  }
  const checks = assignedCheckIds.map((id) => checksById.get(id) as PostureCheck);
  const failed = checks.filter((c) => c.status === "fail");
  if (failed.length > 0) {
    return {
      status: "not-satisfied",
      reason: "fail",
      remarks: `Failing posture checks: ${failed.map((c) => `${c.id} (${c.message})`).join("; ")}.`,
    };
  }
  const warned = checks.filter((c) => c.status === "warn");
  if (warned.length > 0) {
    return {
      status: "not-satisfied",
      reason: "other",
      remarks:
        `Posture checks are weakened, not proven: ` +
        `${warned.map((c) => `${c.id} (${c.message})`).join("; ")}.`,
    };
  }
  return {
    status: "satisfied",
    reason: "pass",
    remarks: `All assigned posture checks are ok: ${assignedCheckIds.join(", ")}.`,
  };
}

function observationForCheck(
  check: PostureCheck,
  evidenceById: ReadonlyMap<string, OscalEvidenceSource>,
  checkEvidence: readonly string[],
  collected: string,
): Record<string, unknown> {
  const relevantEvidence = checkEvidence.map((evidenceId) => {
    const source = evidenceById.get(evidenceId);
    if (source === undefined) {
      throw new Error(
        `check_evidence["${check.id}"] references unknown evidence source ` +
          `"${evidenceId}" — the export would link an artifact that does not exist`,
      );
    }
    return { href: source.href, description: source.description };
  });
  const observation: Record<string, unknown> = {
    uuid: atfOscalUuid(`atf:observation:${check.id}`),
    title: `Posture check ${check.id}`,
    description: check.message,
    props: [
      { name: "atf-posture-check", value: check.id },
      { name: "atf-area", value: check.area },
      { name: "atf-status", value: check.status },
    ],
    methods: ["TEST"],
    types: ["discovery"],
    collected,
  };
  if (relevantEvidence.length > 0) {
    observation["relevant-evidence"] = relevantEvidence;
  }
  return observation;
}

/** Only a control with an assigned posture check has an assessment result. */
function isAssessed(
  requirement: OscalFrameworkSource["requirements"][number],
): boolean {
  return requirement.posture_checks.length > 0;
}

const NOT_ASSESSED_REMARK =
  "The excluded controls were not assessed: no ATF posture check is assigned " +
  "to them. This export makes no statement about them.";

/**
 * Which controls this run assessed, and which it did not. A selection must
 * name an include list (OSCAL), so a framework without a single assessed
 * control has none and is named in the remarks. If that holds for every
 * framework, one selection includes all controls and excludes each of them.
 */
function reviewedControls(
  sources: readonly OscalFrameworkSource[],
): Record<string, unknown> {
  const ids = (
    requirements: OscalFrameworkSource["requirements"],
  ): { "control-id": string }[] =>
    [...new Set(requirements.map((requirement) => requirement.control_id))].map(
      (id) => ({ "control-id": id }),
    );
  const unassessed = (source: OscalFrameworkSource) =>
    ids(source.requirements.filter((requirement) => !isAssessed(requirement)));

  const reviewed = sources.filter((s) => s.requirements.some(isAssessed));
  if (reviewed.length === 0) {
    const all = ids(sources.flatMap((source) => source.requirements));
    return {
      "control-selections": [
        {
          description: "No control was assessed by this run.",
          "include-all": {},
          ...(all.length > 0 ? { "exclude-controls": all } : {}),
          remarks: NOT_ASSESSED_REMARK,
        },
      ],
    };
  }
  const skipped = sources.filter((source) => !reviewed.includes(source));
  return {
    "control-selections": reviewed.map((source) => {
      const excluded = unassessed(source);
      return {
        description: `Controls of ${source.title} reviewed by this run.`,
        "include-controls": ids(source.requirements.filter(isAssessed)),
        ...(excluded.length > 0
          ? { "exclude-controls": excluded, remarks: NOT_ASSESSED_REMARK }
          : {}),
      };
    }),
    ...(skipped.length > 0
      ? {
          remarks:
            `Not assessed, because no ATF posture check is assigned to any of ` +
            `their controls: ${skipped.map((s) => s.title).join(", ")}.`,
        }
      : {}),
  };
}

/**
 * Build the OSCAL 1.2.3 assessment-results document. Deterministic for
 * equal inputs (all uuids are UUIDv5, ADR 0078 decision 5).
 */
export function buildOscalAssessmentResults(
  input: AssessmentResultsInput,
): Record<string, unknown> {
  const evidenceById = new Map<string, OscalEvidenceSource>();
  for (const source of input.evidence_sources) {
    if (!EvidenceIdSchema.safeParse(source.id).success) {
      throw new Error(
        `evidence source id "${source.id}" is not a lowercase token name`,
      );
    }
    if (evidenceById.has(source.id)) {
      throw new Error(`duplicate evidence source id "${source.id}"`);
    }
    evidenceById.set(source.id, source);
  }

  const checksById = new Map<string, PostureCheck>();
  for (const check of input.report.checks) {
    checksById.set(check.id, check);
  }

  const observations = input.report.checks.map((check) =>
    observationForCheck(
      check,
      evidenceById,
      input.check_evidence?.[check.id] ?? [],
      input.assessment_end,
    ),
  );

  const findings: Record<string, unknown>[] = [];
  for (const source of input.sources) {
    for (const requirement of source.requirements.filter(isAssessed)) {
      const derived = deriveFindingStatus(
        requirement.control_id,
        requirement.posture_checks,
        checksById,
      );
      const target: Record<string, unknown> = {
        type: "statement-id",
        "target-id": requirement.control_id,
        status: { state: derived.status, reason: derived.reason },
        props: [
          { name: "atf-framework", value: source.framework },
          { name: "atf-finding-status", value: derived.status },
          {
            name: "atf-implemented-requirement-uuid",
            value: atfOscalUuid(
              `atf:implemented:${source.framework}:${requirement.control_id}`,
            ),
          },
        ],
      };
      const finding: Record<string, unknown> = {
        uuid: atfOscalUuid(
          `atf:finding:${source.framework}:${requirement.control_id}`,
        ),
        title: `${source.framework} ${requirement.control_id}: ${derived.status}`,
        description: requirement.description,
        target,
        remarks: derived.remarks,
      };
      // Only checks that actually ran have an observation; a reference to
      // a missing one would dangle (the missing check itself makes the
      // finding not-satisfied, see deriveFindingStatus). OSCAL requires
      // minItems 1, so an empty list is omitted entirely.
      const relatedObservations = requirement.posture_checks
        .filter((checkId) => checksById.has(checkId))
        .map((checkId) => ({
          "observation-uuid": atfOscalUuid(`atf:observation:${checkId}`),
        }));
      if (relatedObservations.length > 0) {
        finding["related-observations"] = relatedObservations;
      }
      findings.push(finding);
    }
  }

  return {
    "assessment-results": {
      uuid: atfOscalUuid("atf:assessment-results"),
      metadata: {
        title: "ATF runtime assessment results",
        "last-modified": input.assessment_end,
        version: input.atf_version,
        "oscal-version": OSCAL_VERSION,
        remarks:
          "Generated from the ATF governance posture report at assessment " +
          "end. Findings are derived from the posture checks assigned to " +
          "each control (ADR 0078 decision 4); a control without assigned " +
          "checks was not assessed: it has no finding and is listed under " +
          "exclude-controls.",
      },
      "import-ap": { href: input.import_ap_href },
      results: [
        {
          uuid: atfOscalUuid("atf:assessment-result"),
          title: "ATF posture assessment",
          description:
            `Posture score ${input.report.score}/100 ` +
            `(${input.report.summary.ok} ok, ${input.report.summary.warn} warn, ` +
            `${input.report.summary.fail} fail) across ` +
            `${input.report.checks.length} checks.`,
          start: input.assessment_start,
          end: input.assessment_end,
          "reviewed-controls": reviewedControls(input.sources),
          // OSCAL requires minItems 1 for both arrays.
          ...(observations.length > 0 ? { observations } : {}),
          ...(findings.length > 0 ? { findings } : {}),
        },
      ],
    },
  };
}
