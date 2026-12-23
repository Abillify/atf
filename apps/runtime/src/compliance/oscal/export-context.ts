// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Shared assembly of the OSCAL export triple (WS24-T12, ADR 0078): the route
 * (`routes/compliance-oscal.ts`) and the CLI (`compliance oscal`) build the
 * exact same documents from the same facts, so the two can never disagree —
 * only the transport differs (HTTP response vs files on disk).
 *
 * Responsibilities kept here (the I/O edge around the pure builders):
 *   - framework sources: the shipped EU AI Act catalog and NIST AI RMF
 *     mapping, plus the customer mappings declared in the compliance policy
 *     (`oscal.mappings[].file`, resolved relative to the policy file — the
 *     same containment rule `extends` follows);
 *   - `config_facts`: the boolean-only view of the active configuration.
 *     Every fact is derived from a config field's presence/setting, never
 *     from its value, so a secret cannot enter the export even by accident
 *     (the builder additionally rejects non-boolean values at runtime);
 *   - evidence sources: the endpoints/artifacts an auditor can check per
 *     posture area, reported only when the deployment actually serves them;
 *   - the static assessment plan (ADR 0078 decision 4): a rendering of the
 *     posture-check suite (`POSTURE_CHECK_WEIGHTS`), which is what
 *     `import-ap` points at. It changes only when the check suite changes.
 *
 * No `any` at module boundaries.
 */

import path from "node:path";

import type { AppConfig } from "../../config/schema.js";
import type { ToolAuthzState } from "../../graph/tool-authz-loader.js";
import { parseFlowFile, resolveConfigFile } from "../../util/parse-flow-file.js";
import { buildPostureReport, POSTURE_CHECK_WEIGHTS } from "../posture.js";
import type { CompliancePolicyLoader } from "../policy-loader.js";
import type { Ed25519EvidenceKey } from "../../observability/evidence-key.js";
import { SERVICE_VERSION } from "../../service-info.js";

import {
  buildOscalAssessmentResults,
  type OscalEvidenceSource,
} from "./assessment-results.js";
import {
  buildOscalComponentDefinition,
  frameworkSourceFromCatalog,
  frameworkSourceFromMappingFile,
  type OscalFrameworkSource,
} from "./component-definition.js";
import { loadCatalogFile } from "./catalog.js";
import {
  frameworkSourceFromNistMappingFile,
  loadNistMappingFile,
} from "./nist-mapping.js";
import { FrameworkMappingFileSchema } from "./mapping-schema.js";

/** Shipped catalogs, resolved next to this module — never cwd-relative. */
const EU_AI_ACT_CATALOG = new URL(
  "./catalogs/eu-ai-act.yaml",
  import.meta.url,
);
const NIST_MAPPING = new URL("./catalogs/nist-ai-rmf.yaml", import.meta.url);

/**
 * `import-ap` target (ADR 0078 decision 4): the static plan travels next to
 * the documents in the CLI export directory; over HTTP the same relative
 * name is used so a saved response set stays self-consistent.
 */
export const OSCAL_ASSESSMENT_PLAN_HREF = "oscal/assessment-plan.json";

/**
 * Process start: the honest lower bound of the assessment window. The
 * posture report is recomputed per request, so the window is "since this
 * process started serving" — claiming a longer window would assert
 * observations this process cannot witness.
 */
const PROCESS_START = new Date();

/** Runtime facts the export needs beyond the config (bootstrap wires these). */
export interface OscalExportFacts {
  config: AppConfig;
  /** Hot-reloading compliance policy (for `oscal.mappings`). */
  policyLoader?: CompliancePolicyLoader;
  /** Evidence key — only its presence gates the JWKS evidence source. */
  evidenceKey?: Ed25519EvidenceKey;
  /** Flow-load failures for the posture report (same source as /monitoring/posture). */
  flowLoadFailures?: () => number;
  /** IFC enforcement facts (ADR 0077); absent = check not reported. */
  toolAuthz?: () => ToolAuthzState;
  informationFlow?: () => { mode: "off" | "warn" | "enforce"; refusalCount: number };
  /** Peer facts, forwarded to the posture report when wired. */
  peerVersions?: () => { status: "ok" | "warn" | "fail"; details: readonly string[] };
  peerPosture?: () => { status: "ok" | "warn" | "fail"; details: readonly string[] };
  approverRules?: () =>
    | { fatalCount: number; warningCount: number; details: readonly string[] }
    | undefined;
  /** Clock injection point (tests). */
  now?: () => Date;
}

/**
 * The framework sources of the export: EU AI Act catalog, NIST AI RMF
 * mapping, then every customer mapping the policy declares. A declared
 * mapping file that is missing or invalid throws — the export refuses
 * rather than silently dropping a framework the operator configured.
 */
export function buildOscalSources(
  config: AppConfig,
  policyLoader?: CompliancePolicyLoader,
): OscalFrameworkSource[] {
  const sources: OscalFrameworkSource[] = [
    frameworkSourceFromCatalog(loadCatalogFile(EU_AI_ACT_CATALOG)),
    frameworkSourceFromNistMappingFile(loadNistMappingFile(NIST_MAPPING)),
  ];
  const policy = policyLoader?.policy;
  const mappings = policy?.oscal?.mappings ?? [];
  if (mappings.length === 0) return sources;
  const policyFile = resolveConfigFile(config.flowsDir, "compliance-policy");
  if (policyFile === null) return sources;
  const policyDir = path.dirname(policyFile);
  for (const ref of mappings) {
    // Same containment rule as `extends`: relative to the policy file. An
    // absolute path is honoured as given; escaping the policy directory is
    // not blocked here because the policy file is already trusted operator
    // input (the loader validated it) — the OSCAL export adds no new trust.
    const filePath = path.resolve(policyDir, ref.file);
    const parsed = FrameworkMappingFileSchema.safeParse(
      parseFlowFile(filePath),
    );
    if (!parsed.success) {
      throw new Error(
        `oscal.mappings entry "${ref.file}" (resolved ${filePath}) is not a ` +
          `valid framework mapping file: ` +
          `${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    if (parsed.data.framework !== ref.framework) {
      throw new Error(
        `oscal.mappings entry declares framework "${ref.framework}" but ` +
          `${filePath} contains "${parsed.data.framework}"`,
      );
    }
    sources.push(frameworkSourceFromMappingFile(parsed.data));
  }
  return sources;
}

/**
 * The boolean-only configuration view (WS24-T08 contract: a secret cannot be
 * represented). Each fact mirrors a posture check's enabling condition so an
 * auditor can tell which mechanisms the deployment switched on.
 */
export function oscalConfigFacts(config: AppConfig): Record<string, boolean> {
  return {
    "evidence-key": config.evidenceSigningKey !== undefined,
    "audit-anchors": config.auditAnchorFile !== undefined,
    "tsa-timestamps": (config.tsaUrls?.length ?? 0) > 0,
    "egress-guard": config.egressAllowedHosts !== undefined,
    "taint-approval": config.taintWriteToolsRequireApproval === true,
    "ai-disclosure":
      config.aiDisclosure !== undefined && config.aiDisclosure !== "off",
    "decision-receipts": config.decisionReceiptsEnabled === true,
    "tenant-isolation": config.tenantIsolationEnabled === true,
    "tenant-rls": config.tenantRlsEnabled === true,
    "pii-vault": config.piiVaultEnabled === true,
    "approval-gate": config.approvalGateEnabled === true,
    "audit-pseudonym-pepper": config.auditPseudonymPepper !== undefined,
    sandbox: config.sandboxEnabled === true,
    "server-tls": config.tls !== undefined && config.tls !== null,
    "authn-enabled": config.authnMode !== "disabled",
  };
}

/**
 * Evidence artifacts an auditor can check (ADR 0078 decision 4). Only
 * sources the deployment actually serves are listed — an evidence link to a
 * disabled endpoint would overstate the posture. `aibom`/`ifc-proof` are
 * per-flow endpoint templates; the flow id is part of the href pattern.
 */
export function oscalEvidenceSources(
  facts: OscalExportFacts,
): OscalEvidenceSource[] {
  const { config } = facts;
  const sources: OscalEvidenceSource[] = [
    {
      id: "posture",
      href: "GET /monitoring/posture",
      description:
        "Live governance posture report; every observation in this results " +
        "document is a rendering of one of its checks.",
    },
    {
      id: "dossier",
      href: "GET /admin/compliance/dossier",
      description:
        "Compliance dossier: policy, tamper evidence, data-flow map and " +
        "measured DLP effectiveness for the same runtime state.",
    },
  ];
  if (facts.evidenceKey !== undefined) {
    sources.push({
      id: "evidence-jwks",
      href: "GET /.well-known/atf-evidence-jwks.json",
      description:
        "Public Ed25519 evidence key; verifies anchors, Evidence Bundles, " +
        "Erasure Receipts and the detached signatures of this export.",
    });
  }
  if (config.auditAnchorFile !== undefined) {
    sources.push({
      id: "audit-anchor",
      href: "GET /admin/compliance/audit-anchor",
      description:
        "Latest signed audit-chain anchor, re-verified against the current chain.",
    });
  }
  sources.push({
    id: "aibom",
    href: "GET /admin/flows/{flow_id}/aibom",
    description:
      "Signed CycloneDX 1.6 AI bill of materials per flow revision " +
      "(endpoint template; substitute the flow id).",
  });
  const ifcMode = facts.informationFlow?.().mode ?? "off";
  if (ifcMode !== "off") {
    sources.push({
      id: "ifc-proof",
      href: "GET /admin/flows/{flow_id}/ifc-proof",
      description:
        "Static information-flow proof per flow revision (ADR 0077; " +
        "enforcement mode is active in this deployment).",
    });
  }
  if (config.cedarVerifyReport !== undefined) {
    sources.push({
      id: "smt-report",
      href: config.cedarVerifyReport,
      description:
        "Symbolic Cedar invariant verification report (policy verify-smt, ADR 0067).",
    });
  }
  return sources;
}

/**
 * Which evidence artifact proves which posture check. Only checks with a
 * genuinely matching artifact get links; the observation itself always
 * records the check result regardless.
 */
export function oscalCheckEvidence(
  facts: OscalExportFacts,
): Record<string, string[]> {
  const map: Record<string, string[]> = {
    policy: ["dossier"],
  };
  if (facts.evidenceKey !== undefined) {
    map["evidence_key"] = ["evidence-jwks"];
    map["receipts"] = ["evidence-jwks"];
  }
  if (facts.config.auditAnchorFile !== undefined) {
    map["anchors"] = ["audit-anchor"];
  }
  if ((facts.config.tsaUrls?.length ?? 0) > 0) {
    map["timestamps"] = ["audit-anchor"];
  }
  if ((facts.informationFlow?.().mode ?? "off") !== "off") {
    map["information_flow"] = ["ifc-proof"];
  }
  return map;
}

/**
 * The static assessment plan (ADR 0078 decision 4): a rendering of the
 * posture-check suite with its score weights. Not an OSCAL model — the
 * results document references it via `import-ap`; it changes only when the
 * check suite changes, which is exactly the plan's definition.
 */
export function buildOscalAssessmentPlan(): Record<string, unknown> {
  return {
    "atf-posture-assessment-plan": {
      version: "1",
      atf_version: SERVICE_VERSION,
      title: "ATF posture-check assessment plan",
      description:
        "The ATF governance posture check suite (compliance/posture.ts, " +
        "POSTURE_CHECK_WEIGHTS) as a static assessment plan. Each control in " +
        "the component-definition is assessed by the checks assigned to it; " +
        "results are published as OSCAL assessment-results referencing this " +
        "plan (ADR 0078 decision 4).",
      checks: Object.entries(POSTURE_CHECK_WEIGHTS).map(([id, weight]) => ({
        id,
        weight,
      })),
    },
  };
}

/** The component-definition document for the current state. */
export function exportComponentDefinition(
  facts: OscalExportFacts,
): Record<string, unknown> {
  return buildOscalComponentDefinition({
    atf_version: SERVICE_VERSION,
    last_modified: (facts.now?.() ?? new Date()).toISOString(),
    sources: buildOscalSources(facts.config, facts.policyLoader),
    config_facts: oscalConfigFacts(facts.config),
  });
}

/** The assessment-results document for the current state. */
export function exportAssessmentResults(
  facts: OscalExportFacts,
): Record<string, unknown> {
  const end = facts.now?.() ?? new Date();
  return buildOscalAssessmentResults({
    atf_version: SERVICE_VERSION,
    assessment_start: PROCESS_START.toISOString(),
    assessment_end: end.toISOString(),
    import_ap_href: OSCAL_ASSESSMENT_PLAN_HREF,
    sources: buildOscalSources(facts.config, facts.policyLoader),
    report: buildPostureReport(facts.config, {
      compliancePolicyLoaded: facts.policyLoader?.hasPolicy ?? false,
      flowLoadFailures: facts.flowLoadFailures?.() ?? 0,
      ...(facts.toolAuthz !== undefined ? { toolAuthz: facts.toolAuthz() } : {}),
      ...(facts.informationFlow !== undefined
        ? { informationFlow: facts.informationFlow() }
        : {}),
      ...(facts.peerVersions !== undefined
        ? { peerVersions: facts.peerVersions() }
        : {}),
      ...(facts.peerPosture !== undefined
        ? { peerPosture: facts.peerPosture() }
        : {}),
      ...(facts.approverRules !== undefined &&
      facts.approverRules() !== undefined
        ? { approverRules: facts.approverRules() }
        : {}),
      ...(facts.now !== undefined ? { now: facts.now() } : {}),
    }),
    evidence_sources: oscalEvidenceSources(facts),
    check_evidence: oscalCheckEvidence(facts),
  });
}
