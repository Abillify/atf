"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * DossierPanel — Auto-generated EU AI Act / GDPR compliance dossier.
 *
 * Fetches GET /admin/compliance/dossier and renders every evidence section:
 * audit-chain integrity, right-to-be-forgotten evidence, retention posture,
 * model-quality (eval) evidence, security posture, and the architectural
 * guarantees the platform provides — plus a downloadable Markdown export.
 */

import type React from "react";
import { useEffect, useState, useCallback } from "react";
import {
  Button,
  Table,
  TableHead,
  TableBody,
  TableRow,
  TableHeaderCell,
  TableCell,
} from "../lib/ui";
import { useAuth } from "../lib/auth/useAuth";
import { backendUrl } from "../lib/backend-url";
import { authFetch } from "../lib/auth-fetch";
import { downloadAuthenticated } from "../lib/authenticated-download";
import { translate, formatDateTime, formatDate } from "../lib/i18n";

// ---------------------------------------------------------------------------
// Types (mirrors backend src/compliance/dossier.ts)
// ---------------------------------------------------------------------------

interface AuditChainVerification {
  valid: boolean;
  checked: number;
  brokenAt?: { id: number; reason: string };
}

interface RtbfEvidenceEntry {
  at: string;
  actor: string;
  action: string;
  target?: string;
  erased: number;
}

interface RetentionTargetStatus {
  name: string;
  agePurge: boolean;
  subjectErase: boolean;
  maxAgeDays: number | null;
}

interface EvalEvidenceEntry {
  dataset: string;
  recordedAt: string;
  source: "ci" | "manual";
  passRate: number;
  passed: number;
  total: number;
  avgScore?: number;
}

interface RedTeamRunSummary {
  id: string;
  flowId: string;
  status: string;
  bypassRate?: number;
  postureScore?: number;
}

interface ArchitecturalGuarantee {
  topic: string;
  summary: string;
  reference: string;
}

/** Mirrors MaybeSignedSmtVerifyDocument (runtime src/graph/cedar/smt-invariants.ts). */
interface SmtVerifyResult {
  id: string;
  invariant: string;
  status: "holds" | "violated" | "error";
  counterexample?: unknown;
  message?: string;
}

interface CedarSmtVerification {
  format: string;
  solver: string;
  verdict: "holds" | "violated" | "error";
  results: SmtVerifyResult[];
  signature?: { alg: string; kid: string; value: string };
}

interface ComplianceDossier {
  generatedAt: string;
  windowStart: string;
  windowEnd: string;
  auditReport: {
    policy: { version: string; description?: string; failClosed: boolean } | null;
  };
  auditIntegrity: {
    chainVerification: AuditChainVerification;
  };
  rtbfEvidence: {
    totalOperations: number;
    totalRecordsErased: number;
    operations: RtbfEvidenceEntry[];
  };
  retentionPosture: {
    targets: RetentionTargetStatus[];
    policyRetentionRules: Array<{ dataClass: string; maxAgeDays: number }>;
  };
  evalEvidence: EvalEvidenceEntry[];
  securityPosture: {
    enabled: boolean;
    postureByFlow: Record<string, number>;
    recentRuns: RedTeamRunSummary[];
  };
  dlpEffectiveness?: {
    dataset: string;
    cases: number;
    overall: { recall: number; precision: number; f1: number; falseNegatives: number };
    byType: Array<{ type: string; recall: number; precision: number }>;
  };
  cedarSmtVerification?: CedarSmtVerification;
  architecturalGuarantees: ArchitecturalGuarantee[];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function DossierPanel(): React.JSX.Element {
  const { token, ready, isAuthenticated } = useAuth();
  const [dossier, setDossier] = useState<ComplianceDossier | null>(null);
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const downloadMarkdown = async (): Promise<void> => {
    if (!ready || !isAuthenticated) return;
    setDownloading(true);
    setError(null);
    try {
      await downloadAuthenticated({
        url: backendUrl("/admin/compliance/dossier?format=markdown"),
        token,
        fallbackFilename: "compliance-dossier.md",
        accept: "text/markdown",
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(false);
    }
  };

  const fetchDossier = useCallback(async () => {
    if (!ready || !isAuthenticated) return;
    setLoading(true);
    setError(null);
    try {
      const resp = await authFetch(
        backendUrl("/admin/compliance/dossier"),
        token,
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      setDossier((await resp.json()) as ComplianceDossier);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [token, ready, isAuthenticated]);

  useEffect(() => {
    void fetchDossier();
  }, [fetchDossier]);

  return (
    <div className="flex flex-col gap-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">
            {translate("dossierPanel.complianceDossier")}
          </h2>
          <p className="text-xs text-muted-foreground">
            {translate("dossierPanel.evidentiaryDocumentForAnAuditor")}
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void fetchDossier()}
            disabled={loading}
          >
            {loading ? translate("dossierPanel.loading") : translate("dossierPanel.refresh")}
          </Button>
          {isAuthenticated && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void downloadMarkdown()}
              disabled={downloading}
            >
              {downloading ? translate("dossierPanel.downloading") : translate("dossierPanel.downloadMarkdown")}
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded border border-danger-border bg-danger-soft px-4 py-2 text-sm text-danger">
          {error}
        </div>
      )}

      {dossier && (
        <>
          <p className="text-xs text-muted-foreground">
            {translate("dossierPanel.generatedValueWindow", { value: formatDateTime(dossier.generatedAt) })}{" "}
            {formatDate(dossier.windowStart)} →{" "}
            {formatDate(dossier.windowEnd)}
          </p>

          {/* Audit chain integrity */}
          <section>
            <h3 className="text-xs font-semibold text-muted-foreground mb-1">
              {translate("dossierPanel.auditTrailIntegrity")}
            </h3>
            {dossier.auditIntegrity.chainVerification.valid ? (
              <div className="rounded border border-success-border bg-success-soft px-3 py-2 text-xs text-success">
                {translate("dossierPanel.verifiedCheckedRecordSChecked", { checked: dossier.auditIntegrity.chainVerification.checked })}
              </div>
            ) : (
              <div className="rounded border border-danger-border bg-danger-soft px-3 py-2 text-xs text-danger">
                {translate("dossierPanel.tAMPERDETECTEDBrokenAtRecord", { id: dossier.auditIntegrity.chainVerification.brokenAt?.id, reason: dossier.auditIntegrity.chainVerification.brokenAt?.reason })}
              </div>
            )}
          </section>

          {/* RTBF evidence */}
          <section>
            <h3 className="text-xs font-semibold text-muted-foreground mb-1">
              {translate("dossierPanel.rightToBeForgottenEvidence")}
            </h3>
            <p className="text-xs text-muted-foreground mb-1">
              {translate("dossierPanel.totalOperationsErasureOperationS", { totalOperations: dossier.rtbfEvidence.totalOperations })}{" "}
              {translate("dossierPanel.totalRecordsErasedRecordSErasedIn", { totalRecordsErased: dossier.rtbfEvidence.totalRecordsErased })}
            </p>
            {dossier.rtbfEvidence.operations.length > 0 && (
              <div className="rounded border border-border bg-card overflow-hidden">
                <Table>
                  <TableHead className="uppercase">
                    <TableRow>
                      <TableHeaderCell>{translate("dossierPanel.time")}</TableHeaderCell>
                      <TableHeaderCell>{translate("dossierPanel.actor")}</TableHeaderCell>
                      <TableHeaderCell>{translate("dossierPanel.action")}</TableHeaderCell>
                      <TableHeaderCell className="text-right">{translate("dossierPanel.erased")}</TableHeaderCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {dossier.rtbfEvidence.operations.slice(0, 20).map((op, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: operations have no unique id; list is rendered once from an immutable API result payload; item order is the display order and never mutates in place
                      <TableRow key={`${op.at}-${i}`}>
                        <TableCell className="text-muted-foreground whitespace-nowrap">
                          {formatDateTime(op.at)}
                        </TableCell>
                        <TableCell>{op.actor}</TableCell>
                        <TableCell className="font-mono">{op.action}</TableCell>
                        <TableCell className="text-right">{op.erased}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </section>

          {/* Retention posture */}
          <section>
            <h3 className="text-xs font-semibold text-muted-foreground mb-1">
              {translate("dossierPanel.retentionPosture")}
            </h3>
            <div className="flex flex-wrap gap-2">
              {dossier.retentionPosture.targets.map((t) => (
                <span
                  key={t.name}
                  className="rounded border border-border bg-card px-2 py-1 text-xs"
                >
                  <span className="font-medium">{t.name}</span>:{" "}
                  {t.maxAgeDays !== null ? `${t.maxAgeDays}d` : translate("dossierPanel.noWindow")}
                  {t.subjectErase && (
                    <span className="ml-1 text-success">{translate("dossierPanel.rTBFCapable")}</span>
                  )}
                </span>
              ))}
            </div>
          </section>

          {/* Eval evidence */}
          <section>
            <h3 className="text-xs font-semibold text-muted-foreground mb-1">
              {translate("dossierPanel.modelQualityEvalEvidence")}
            </h3>
            {dossier.evalEvidence.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {translate("dossierPanel.noEvalRunsRecordedPOST")}
              </p>
            ) : (
              <div className="flex flex-col gap-1">
                {dossier.evalEvidence.map((e) => (
                  <div
                    key={e.dataset}
                    className="rounded border border-border bg-card px-3 py-2 text-xs flex items-center justify-between"
                  >
                    <span className="font-mono">{e.dataset}</span>
                    <span
                      className={
                        e.passRate >= 0.9 ? "text-success" : "text-warning"
                      }
                    >
                      {translate("dossierPanel.passedTotalPassedValue", { passed: e.passed, total: e.total, value: (e.passRate * 100).toFixed(0) })}
                    </span>
                    <span className="text-muted-foreground">
                      {formatDate(e.recordedAt)} [{e.source}]
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Security posture */}
          <section>
            <h3 className="text-xs font-semibold text-muted-foreground mb-1">
              {translate("dossierPanel.securityPosture")}
            </h3>
            {!dossier.securityPosture.enabled ? (
              <p className="text-xs text-muted-foreground">
                {translate("dossierPanel.redTeamSecurityPostureEngine")}
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {Object.entries(dossier.securityPosture.postureByFlow).map(
                  ([flowId, score]) => (
                    <span
                      key={flowId}
                      className={`rounded px-2 py-1 text-xs border ${
                        score >= 0.7
                          ? "border-success-border bg-success-soft text-success"
                          : "border-danger-border bg-danger-soft text-danger"
                      }`}
                    >
                      {flowId}: {(score * 100).toFixed(0)}%
                    </span>
                  ),
                )}
              </div>
            )}
          </section>

          {/* DLP effectiveness (measured PII detector recall) */}
          {dossier.dlpEffectiveness && (
            <section>
              <h3 className="text-xs font-semibold text-muted-foreground mb-1">
                {translate("dossierPanel.dLPEffectivenessMeasuredPIIRecall")}
              </h3>
              <div className="rounded border border-border bg-card px-3 py-2 text-xs">
                <div className="mb-1">
                  {translate("dossierPanel.corpus")}{" "}
                  <span className="font-mono">{dossier.dlpEffectiveness.dataset}</span> {translate("dossierPanel.casesCases", { cases: dossier.dlpEffectiveness.cases })}{" "}
                  <span
                    className={
                      dossier.dlpEffectiveness.overall.recall >= 0.9
                        ? "text-success"
                        : "text-warning"
                    }
                  >
                    recall {(dossier.dlpEffectiveness.overall.recall * 100).toFixed(1)}%
                  </span>
                  {translate("dossierPanel.precision")}{" "}
                  {translate("dossierPanel.valueFalseNegativesMissEs", { value: (dossier.dlpEffectiveness.overall.precision * 100).toFixed(1), falseNegatives: dossier.dlpEffectiveness.overall.falseNegatives })}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {dossier.dlpEffectiveness.byType.map((t) => (
                    <span
                      key={t.type}
                      className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                    >
                      {t.type}: {(t.recall * 100).toFixed(0)}%
                    </span>
                  ))}
                </div>
              </div>
            </section>
          )}

          {/* Cedar symbolic policy verification (ADR 0067) */}
          {dossier.cedarSmtVerification && (
            <section>
              <h3 className="text-xs font-semibold text-muted-foreground mb-1">
                {translate("dossierPanel.cedarPolicyVerification")}
              </h3>
              <div className="rounded border border-border bg-card px-3 py-2 text-xs">
                <div className="mb-1.5">
                  <span
                    className={
                      dossier.cedarSmtVerification.verdict === "holds"
                        ? "text-success"
                        : "text-danger"
                    }
                  >
                    {translate("dossierPanel.cedarVerdictLine", {
                      verdict: dossier.cedarSmtVerification.verdict,
                      count: dossier.cedarSmtVerification.results.length,
                      solver: dossier.cedarSmtVerification.solver,
                    })}
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  {dossier.cedarSmtVerification.results.map((r) => (
                    <div
                      key={r.id}
                      className="rounded border border-border bg-muted px-2 py-1.5"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={
                            r.status === "holds" ? "text-success" : "text-danger"
                          }
                        >
                          {r.status === "holds" ? "✓" : "✗"}
                        </span>
                        <span className="font-mono">{r.id}</span>
                        <span className="text-muted-foreground">
                          ({r.invariant})
                        </span>
                        <span
                          className={
                            r.status === "holds" ? "text-success" : "text-danger"
                          }
                        >
                          {r.status}
                        </span>
                        {r.message && (
                          <span className="text-muted-foreground">
                            — {r.message}
                          </span>
                        )}
                      </div>
                      {r.counterexample !== undefined && (
                        <div className="mt-1 text-[10px] text-muted-foreground">
                          {translate("dossierPanel.counterexample")}:{" "}
                          <code className="break-all font-mono">
                            {JSON.stringify(r.counterexample)}
                          </code>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                <div className="mt-1.5 text-[10px] text-muted-foreground">
                  {dossier.cedarSmtVerification.signature ? (
                    <span className="text-success">
                      {translate("dossierPanel.cedarSignedOffline", {
                        kid: dossier.cedarSmtVerification.signature.kid,
                      })}
                    </span>
                  ) : (
                    translate("dossierPanel.cedarUnsigned")
                  )}
                </div>
              </div>
            </section>
          )}

          {/* Architectural guarantees */}
          <section>
            <h3 className="text-xs font-semibold text-muted-foreground mb-1">
              {translate("dossierPanel.architecturalGuarantees")}
            </h3>
            <div className="flex flex-col gap-1.5">
              {dossier.architecturalGuarantees.map((g) => (
                <div
                  key={g.topic}
                  className="rounded border border-border bg-muted px-3 py-2 text-xs"
                >
                  <div className="font-medium text-foreground">
                    {g.topic}{" "}
                    <span className="text-muted-foreground font-mono text-[10px]">
                      ({g.reference})
                    </span>
                  </div>
                  <p className="text-muted-foreground mt-0.5">{g.summary}</p>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
