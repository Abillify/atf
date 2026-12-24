"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /compliance — Policy-as-Code compliance dashboard.
 *
 * Admin actions (tasks #4 + #5):
 *   GET  /admin/compliance/status           — retention targets / capabilities
 *   POST /admin/compliance/sweep            — run retention sweep
 *   POST /admin/compliance/forget           — RTBF erase
 *   GET  /admin/compliance/audit-anchor     — anchor status
 *   POST /admin/compliance/audit-anchor     — create new anchor
 *   GET  /admin/compliance-policy           — policy summary
 *   POST /admin/compliance-policy/evaluate  — dry-run evaluate
 *   GET  /admin/compliance-policy/report    — 24-h audit report (existing)
 *   GET  /v1/me/data                        — DSAR info note
 */

import { useEffect, useState, useCallback } from "react";
import { useAuth } from "../../../lib/auth/useAuth";
import { useCanWrite } from "../../../lib/auth/useCanWrite";
import { backendUrl } from "../../../lib/backend-url";
import { json } from "../../../lib/control-api";
import { authFetch } from "../../../lib/auth-fetch";
import { downloadAuthenticated } from "../../../lib/authenticated-download";
import { DossierPanel } from "../../../components/DossierPanel";
import { PolicyReplayPanel } from "../../../components/PolicyReplayPanel";
import { RoPAPanel } from "../../../components/RoPAPanel";
import {
  Button,
  Badge,
  Table, TableHead, TableBody, TableRow, TableHeaderCell, TableCell,
  useConfirm,
} from "../../../lib/ui";
import { translate, formatDateTime, formatTime } from "../../../lib/i18n";
import { PageShell } from "../../../components/PageShell";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PolicySummary {
  version: string; description?: string; failClosed: boolean;
  dataRules: number; modelRules: number; approvalRules: number;
  retentionRules: number; auditRules: number;
}
interface ViolationSummary {
  total: number; denied: number; requireApproval: number;
  recent: Array<{ at: string; action: string; actor: string; target?: string; details?: Record<string, unknown> }>;
}
interface AuditReport {
  generatedAt: string; windowStart: string; windowEnd: string;
  policy: PolicySummary | null; violations: ViolationSummary;
  approvals: { total: number; approved: number; denied: number; timedOut: number };
  modelUsage: Array<{ provider: string; model: string; requests: number; tenants: string[] }>;
  retentionRules: Array<{ dataClass: string; maxAgeDays: number }>;
}
interface RetentionTarget { name: string; description?: string; capabilities?: Record<string, unknown> }
interface ComplianceStatus { targets: RetentionTarget[] }
interface SweepEntry { target: string; purged: number; error?: string }
interface ErasureResult {
  subject: Record<string, string>;
  /** Absent when only this service was erased; then there is nothing to retry. */
  requestId?: string;
  status: "in_progress" | "complete" | "partial" | "failed";
  results: { store: string; status: "ok" | "failed" | "not_configured"; erased: number; error?: string }[];
  erased: number;
}
interface AuditAnchor {
  active: boolean; reason?: string;
  /** Absent until the first anchor of this process. */
  latest?: { uptoId: number; signature: string; anchoredAt: string };
  verified?: boolean;
}
interface PolicyConfig {
  enabled: boolean; version?: string; description?: string; failClosed?: boolean;
  rules?: { dataRules: number; modelRules: number; approvalRules: number; retentionRules: number; auditRules: number };
  policy?: unknown;
  message?: string;
}
interface PolicyViolation {
  rule: "data" | "model" | "approval" | "retention" | "audit";
  message: string;
  detail?: Record<string, unknown>;
  blocking?: boolean;
}
interface EvalResult {
  decision: "allow" | "deny" | "require-approval";
  violations: PolicyViolation[];
  policyAbsent: boolean;
}

/** Slug for labelling generated form fields (a11y: label htmlFor/id pairing). */
function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function StatCard({ label, value, color = "gray" }: { label: string; value: string | number; color?: "gray"|"green"|"red"|"blue"|"amber" }) {
  const cls = { gray:"text-foreground", green:"text-success", red:"text-danger", blue:"text-info", amber:"text-warning" }[color];
  return (
    <div className="rounded border border-border bg-card p-3 text-center">
      <div className={`text-xl font-bold ${cls}`}>{value}</div>
      <div className="text-xs text-muted-foreground mt-0.5">{label}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// RetentionActionsPanel — sweep + forget + status
// ---------------------------------------------------------------------------

function RetentionActionsPanel({ token }: { token: string | undefined }) {
  const writeGate = useCanWrite("admin");
  const { confirm: confirmDialog } = useConfirm();
  const [status, setStatus] = useState<ComplianceStatus | null>(null);
  const [sweepResult, setSweepResult] = useState<{ report: SweepEntry[]; purged: number } | null>(null);
  const [retryId, setRetryId] = useState("");
  const [sweeping, setSweeping] = useState(false);
  const [forgetTenantId, setForgetTenantId] = useState("");
  const [forgetUserId, setForgetUserId] = useState("");
  const [forgetResult, setForgetResult] = useState<ErasureResult | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void authFetch(backendUrl("/admin/compliance/status"), token)
      .then(r => r.ok ? r.json() as Promise<ComplianceStatus> : null)
      .then(d => d && setStatus(d))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [token]);

  const runSweep = async () => {
    setSweeping(true); setError(null); setSweepResult(null);
    try {
      const r = await authFetch(backendUrl("/admin/compliance/sweep"), token, { method: "POST" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setSweepResult(await r.json() as { report: SweepEntry[]; purged: number });
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setSweeping(false); }
  };

  const runForget = async () => {
    const subject: Record<string, string> = {};
    if (forgetTenantId.trim()) subject["tenantId"] = forgetTenantId.trim();
    if (forgetUserId.trim()) subject["userId"] = forgetUserId.trim();
    if (!Object.keys(subject).length) { setError(translate("compliance.provideAtLeastATenantId")); return; }
    setForgetting(true); setError(null); setForgetResult(null);
    try {
      const r = await authFetch(backendUrl("/admin/compliance/forget"), token, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(subject),
      });
      // An incomplete erasure answers with an error status and still says what
      // was erased and which request to retry.
      const d = await r.json() as Partial<ErasureResult> & { error?: { message?: string } };
      if (d.results === undefined) throw new Error(d.error?.message ?? `HTTP ${r.status}`);
      setForgetResult(d as ErasureResult);
      setForgetTenantId(""); setForgetUserId("");
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setForgetting(false); }
  };

  const retryErasure = async (requestId: string, subject: Record<string, string>) => {
    setForgetting(true); setError(null);
    try {
      const next = await json<Omit<ErasureResult, "subject">>(
        `/admin/compliance/erasures/${encodeURIComponent(requestId)}/retry`,
        { target: "backend", token, method: "POST" },
      );
      setForgetResult({ ...next, subject });
      setRetryId("");
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setForgetting(false); }
  };

  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-4">
      <h2 className="text-sm font-semibold text-foreground">
        {translate("compliance.dataRetentionRTBF")}
      </h2>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}

      {/* Retention targets */}
      {status && status.targets.length > 0 && (
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
            {translate("compliance.configuredTargetsLength", { length: status.targets.length })}
          </p>
          <div className="flex flex-wrap gap-2">
            {status.targets.map((t) => (
              <span
                key={t.name}
                className="rounded border border-border bg-muted px-2 py-0.5 text-xs font-mono"
              >
                {t.name}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Sweep */}
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          {translate("compliance.retentionSweep")}
        </p>
        <p className="text-xs text-muted-foreground">
          {translate("compliance.purgeDataOlderThanIts")}
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={async () => {
            const ok = await confirmDialog({
              title: translate("compliance.runRetentionSweepNow"),
              message: translate("compliance.everyRecordOlderThanIts"),
              confirmLabel: translate("compliance.runSweep"),
              destructive: true,
            });
            if (ok) await runSweep();
          }}
          disabled={sweeping || !writeGate.allowed}
          title={writeGate.title}
        >
          {sweeping ? translate("compliance.runningSweep") : translate("compliance.runSweepNow")}
        </Button>
        {sweepResult && (
          <div className="rounded border border-success-border bg-success-soft p-3 text-sm text-success space-y-1">
            <p className="font-medium">
              {translate("compliance.sweepCompletePurgedRecordS", { purged: sweepResult.purged })}
            </p>
            {sweepResult.report.map((e) => (
              <p key={e.target} className="text-xs">
                {e.target}:{" "}
                {e.error ? (
                  <span className="text-danger">{e.error}</span>
                ) : (
                  `${e.purged} purged`
                )}
              </p>
            ))}
          </div>
        )}
      </div>

      {/* Forget (RTBF) */}
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
          {translate("compliance.rightToBeForgottenArt")}
        </p>
        <p className="text-xs text-muted-foreground">
          {translate("compliance.eraseAllDataForA")}
        </p>
        <div className="flex flex-wrap gap-2">
          {[
            {
              label: translate("compliance.tenantID"),
              value: forgetTenantId,
              set: setForgetTenantId,
              placeholder: "tenant-uuid",
            },
            {
              label: translate("compliance.userIDEmail"),
              value: forgetUserId,
              set: setForgetUserId,
              placeholder: translate("compliance.userSampleCom"),
            },
          ].map(({ label, value, set, placeholder }) => (
            <div key={label}>
              <label
                htmlFor={`forget-${slugify(label)}`}
                className="block text-xs text-muted-foreground mb-1"
              >
                {label}
              </label>
              <input
                id={`forget-${slugify(label)}`}
                value={value}
                onChange={(e) => set(e.target.value)}
                placeholder={placeholder}
                className="rounded border border-border bg-background px-3 py-1.5 text-sm w-56 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>
          ))}
        </div>
        <Button
          variant="destructive"
          size="sm"
          onClick={async () => {
            const who = [
              forgetTenantId.trim() !== "" ? `tenant "${forgetTenantId.trim()}"` : "",
              forgetUserId.trim() !== "" ? `user "${forgetUserId.trim()}"` : "",
            ]
              .filter(Boolean)
              .join(" / ");
            const ok = await confirmDialog({
              title: translate("compliance.eraseThisSubject"),
              message: translate("compliance.allDataHeldForWho", { who }),
              confirmLabel: translate("compliance.erase"),
              destructive: true,
            });
            if (ok) await runForget();
          }}
          disabled={
            forgetting ||
            !writeGate.allowed ||
            (!forgetTenantId.trim() && !forgetUserId.trim())
          }
          title={writeGate.title}
        >
          {forgetting ? translate("compliance.erasing") : translate("compliance.eraseSubjectData")}
        </Button>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void retryErasure(retryId.trim(), { requestId: retryId.trim() });
          }}
        >
          <div>
            <label htmlFor="erasure-request" className="block text-xs text-muted-foreground mb-1">
              {translate("compliance.earlierErasure")}
            </label>
            <input
              id="erasure-request"
              value={retryId}
              onChange={(e) => setRetryId(e.target.value)}
              className="rounded border border-border bg-background px-3 py-1.5 text-sm w-80 max-w-full font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={forgetting || !writeGate.allowed || retryId.trim() === ""}
            title={writeGate.title}
          >
            {translate("compliance.retryErasure")}
          </Button>
        </form>
        {forgetResult && (
          <div
            role={forgetResult.status === "complete" ? "status" : "alert"}
            className={`rounded border p-3 text-sm space-y-1 ${
              forgetResult.status === "complete"
                ? "border-success-border bg-success-soft text-success"
                : "border-danger-border bg-danger-soft text-danger"
            }`}
          >
            <p className="font-medium">
              {translate("compliance.erasedRecordSErasedFor", { erased: forgetResult.erased })}{" "}
              {Object.entries(forgetResult.subject)
                .map(([k, v]) => `${k}=${v}`)
                .join(", ")}
            </p>
            {forgetResult.status !== "complete" && (
              <p>
                {translate(
                  forgetResult.status === "in_progress"
                    ? "compliance.erasureRunning"
                    : "compliance.erasureIncomplete",
                )}
              </p>
            )}
            {forgetResult.requestId !== undefined && (
              <p className="font-mono text-xs">{forgetResult.requestId}</p>
            )}
            {forgetResult.results.map((e) => (
              <p key={e.store} className="text-xs">
                {e.store}:{" "}
                {e.status === "failed"
                  ? (e.error ?? translate("compliance.storeFailed"))
                  : e.status === "not_configured"
                    ? translate("compliance.storeNotConfigured")
                    : translate("compliance.storeErased", { count: e.erased })}
              </p>
            ))}
            {forgetResult.status !== "complete" && forgetResult.requestId !== undefined && (
              <Button
                size="sm"
                variant="outline"
                disabled={!writeGate.allowed}
                title={writeGate.title}
                loading={forgetting}
                onClick={() => void retryErasure(forgetResult.requestId ?? "", forgetResult.subject)}
              >
                {translate("compliance.retryErasure")}
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// AuditAnchorPanel
// ---------------------------------------------------------------------------

function AuditAnchorPanel({ token }: { token: string | undefined }) {
  const writeGate = useCanWrite("admin");
  const [anchor, setAnchor] = useState<AuditAnchor | null>(null);
  const [anchoring, setAnchoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchAnchor = useCallback(async () => {
    try {
      const r = await authFetch(backendUrl("/admin/compliance/audit-anchor"), token);
      if (r.ok) setAnchor(await r.json() as AuditAnchor);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
  }, [token]);

  useEffect(() => { void fetchAnchor(); }, [fetchAnchor]);

  const createAnchor = async () => {
    setAnchoring(true); setError(null);
    try {
      const r = await authFetch(backendUrl("/admin/compliance/audit-anchor"), token, { method: "POST" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json() as { ok: boolean; anchor?: AuditAnchor; reason?: string };
      if (!d.ok) throw new Error(d.reason ?? "Anchor failed");
      await fetchAnchor();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setAnchoring(false); }
  };

  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h2 className="text-sm font-semibold text-foreground">{translate("compliance.auditChainAnchor")}</h2>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={() => void fetchAnchor()}>{translate("compliance.check")}</Button>
          <Button variant="outline" size="sm" onClick={() => void createAnchor()} disabled={anchoring || !writeGate.allowed} title={writeGate.title}>
            {anchoring ? translate("compliance.anchoring") : translate("compliance.createAnchorNow")}
          </Button>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {anchor && !anchor.active && (
        <div className="rounded border border-warning-border bg-warning-soft px-3 py-2 text-sm text-warning">
          {anchor.reason ?? translate("compliance.auditAnchoringIsNotConfigured")}
        </div>
      )}
      {anchor?.active && (
        <div className="space-y-2 text-sm">
          <div className="flex items-center gap-2">
            {anchor.latest === undefined ? (
              <Badge variant="secondary">{translate("compliance.noAnchorYet")}</Badge>
            ) : (
              <Badge variant={anchor.verified === true ? "success" : "destructive"}>
                {anchor.verified === true ? translate("compliance.chainValid") : translate("compliance.chainINVALID")}
              </Badge>
            )}
            {anchor.latest && (
              <span className="text-xs text-muted-foreground">
                {translate("compliance.lastAnchorValue", { value: formatDateTime(anchor.latest.anchoredAt) })}
              </span>
            )}
          </div>
          {anchor.latest && (
            <p className="text-xs text-muted-foreground">
              {translate("compliance.anchoredUpToAuditEntry")} <span className="font-mono">{anchor.latest.uptoId}</span>
            </p>
          )}
          {anchor.latest && (
            <p className="text-xs text-muted-foreground font-mono break-all">sig: {anchor.latest.signature.slice(0, 64)}…</p>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// PolicySummaryPanel + EvaluatePanel (task #5)
// ---------------------------------------------------------------------------

function PolicySummaryPanel({ token }: { token: string | undefined }) {
  const [cfg, setCfg] = useState<PolicyConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    void authFetch(backendUrl("/admin/compliance-policy"), token)
      .then(r => r.ok ? r.json() as Promise<PolicyConfig> : null)
      .then(d => d && setCfg(d))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [token]);

  if (loading) return <p className="text-sm text-muted-foreground">{translate("compliance.loadingPolicy")}</p>;
  if (error !== null) return <p role="alert" className="text-sm text-danger">{error}</p>;
  if (!cfg) return null;

  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-3">
      <h2 className="text-sm font-semibold text-foreground">{translate("compliance.policySummary")}</h2>
      {!cfg.enabled ? (
        <div className="rounded border border-warning-border bg-warning-soft px-3 py-2 text-sm text-warning">
          {cfg.message ?? translate("compliance.noCompliancePolicyYamlFound")}
        </div>
      ) : (
        <>
          <div className="rounded border border-success-border bg-success-soft px-3 py-2 text-sm text-success flex flex-wrap items-center gap-2">
            <span className="font-medium">{translate("compliance.policyActiveVVersion", { version: cfg.version })}</span>
            {cfg.failClosed && <Badge variant="destructive">fail-closed</Badge>}
            {cfg.description && <span className="text-success text-xs">{cfg.description}</span>}
          </div>
          {cfg.rules && (
            <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
              {Object.entries(cfg.rules).map(([k, v]) => (
                <span key={k} className="rounded border border-border bg-muted px-2 py-0.5">{v} {k.replace("Rules","").replace(/([A-Z])/g," $1").toLowerCase()} rules</span>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function EvaluatePanel({ token }: { token: string | undefined }) {
  const [action, setAction] = useState("chat.completion");
  const [tenantId, setTenantId] = useState("");
  const [model, setModel] = useState("");
  const [dataClass, setDataClass] = useState("");
  const [result, setResult] = useState<{ result: EvalResult; policyLoaded: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const evaluate = async () => {
    setLoading(true); setError(null); setResult(null);
    try {
      const body: Record<string, unknown> = {};
      if (action.trim()) body["toolIds"] = [action.trim()];
      if (tenantId.trim()) body["tenantId"] = tenantId.trim();
      if (model.trim()) {
        const separator = model.indexOf("/");
        if (separator <= 0 || separator === model.length - 1) throw new Error(translate("compliancePage.modelFormat"));
        body["llmConfig"] = { provider: model.slice(0, separator), model: model.slice(separator + 1) };
      }
      if (dataClass.trim()) body["dataClasses"] = [dataClass.trim()];
      const r = await authFetch(backendUrl("/admin/compliance-policy/evaluate"), token, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setResult(await r.json() as { result: EvalResult; policyLoaded: boolean });
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setLoading(false); }
  };

  const decisionColor = result?.result.decision === "allow" ? "text-success"
    : result?.result.decision === "deny" ? "text-danger"
    : "text-warning";

  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-3">
      <h2 className="text-sm font-semibold text-foreground">
        {translate("compliance.policyDryRunEvaluate")}
      </h2>
      <p className="text-xs text-muted-foreground">
        {translate("compliance.testARequestContextAgainst")}
      </p>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          {
            label: translate("compliance.action"),
            value: action,
            set: setAction,
            placeholder: "chat.completion",
          },
          {
            label: translate("compliance.tenantID"),
            value: tenantId,
            set: setTenantId,
            placeholder: "optional",
          },
          {
            label: translate("compliance.model"),
            value: model,
            set: setModel,
            placeholder: "openai/gpt-4o",
          },
          {
            label: translate("compliance.dataClass"),
            value: dataClass,
            set: setDataClass,
            placeholder: "personal",
          },
        ].map(({ label, value, set, placeholder }) => (
          <div key={label}>
            <label
              htmlFor={`policy-${slugify(label)}`}
              className="block text-xs font-medium text-muted-foreground mb-1"
            >
              {label}
            </label>
            <input
              id={`policy-${slugify(label)}`}
              value={value}
              onChange={(e) => set(e.target.value)}
              placeholder={placeholder}
              className="w-full rounded border border-border bg-background px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
      <Button
        variant="outline"
        size="sm"
        onClick={() => void evaluate()}
        disabled={loading}
      >
        {loading ? translate("compliance.evaluating") : translate("compliance.evaluate")}
      </Button>
      {result && (
        <div className="rounded border border-border bg-muted p-3 space-y-1 text-sm">
          <p>
            <span className="font-medium">{translate("compliance.decision")} </span>
            <span className={`font-bold uppercase ${decisionColor}`}>
              {result.result.decision}
            </span>
            {!result.policyLoaded && (
              <span className="ml-2 text-xs text-warning">
                {translate("compliance.noPolicyLoadedDefaultAllow")}
              </span>
            )}
          </p>
          {result.result.violations.length > 0 && (
            <ul className="list-disc pl-5 text-xs text-muted-foreground">
              {result.result.violations.map((violation, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: violations have no unique id; list is rendered once from an immutable API result payload; item order is the display order and never mutates in place
                <li key={`${violation.rule}-${index}`}>
                  <span className="font-medium">{violation.rule}</span>:{" "}
                  {violation.message}
                  {violation.blocking === false && (
                    <span className="ml-1 text-warning">{translate("compliance.advisory")}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {result.result.policyAbsent && (
            <p className="text-xs text-warning">
              {translate("compliance.noPolicyWasLoadedThe")}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// DSARInfoPanel — user-plane note for end-users
// ---------------------------------------------------------------------------

function DSARInfoPanel() {
  return (
    <section className="rounded-lg border border-accent/30 bg-accent/10 p-4 text-sm text-foreground space-y-2">
      <h2 className="font-semibold text-foreground">{translate("compliance.selfServiceDataAccessDSAR")}</h2>
      <p>
        {translate("compliance.authenticatedUsersCanAccessOr")}
      </p>
      <div className="font-mono text-xs space-y-1">
        <p><span className="font-bold">GET</span>  {translate("compliance.v1MeDataExportA")}</p>
        <p><span className="font-bold">DELETE</span> {translate("compliance.v1MeDataEraseAll")}</p>
      </div>
      <p className="text-xs">{translate("compliance.theOperatorRTBFFormAbove")}</p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Main audit-report section (preserved from original)
// ---------------------------------------------------------------------------

function AuditReportSection({ token }: { token: string | undefined }) {
  const [report, setReport] = useState<AuditReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const download = async (path: string, fallbackFilename: string, accept: string): Promise<void> => {
    setDownloading(true);
    setError(null);
    try {
      await downloadAuthenticated({ url: backendUrl(path), token, fallbackFilename, accept });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(false);
    }
  };

  const fetchReport = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const r = await authFetch(backendUrl("/admin/compliance-policy/report"), token);
      if (!r.ok) {
        const d = await r.json() as { error?: { message?: string } };
        throw new Error(d.error?.message ?? `HTTP ${r.status}`);
      }
      setReport(await r.json() as AuditReport);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setLoading(false); }
    // The flagged "error" below is `d.error` (the API response's `.error`
    // property from the `as { error?: ... }` cast above), not the `error`
    // state. @babel/eslint-parser has no TypeScript type info, so
    // exhaustive-deps' scope analysis can't tell the cast's property name
    // apart from the same-named outer binding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => { void fetchReport(); }, [fetchReport]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-foreground">
          {translate("compliance.auditReportLast24H")}
        </h2>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void fetchReport()}
            disabled={loading}
          >
            {loading ? translate("compliance.loading") : translate("compliance.refresh")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void download("/admin/compliance-policy/report.csv", "compliance-report.csv", "text/csv")
            }
            disabled={downloading}
          >
            {downloading ? translate("compliance.exporting") : translate("compliance.exportCSV")}
          </Button>
          {(["component-definition", "assessment-results"] as const).map((doc) => (
            <Button
              key={doc}
              variant="outline"
              size="sm"
              onClick={() =>
                void download(`/admin/compliance/oscal/${doc}`, `oscal-${doc}.json`, "application/json")
              }
              disabled={downloading}
            >
              {translate(
                doc === "component-definition"
                  ? "compliance.oscalComponents"
                  : "compliance.oscalAssessment",
              )}
            </Button>
          ))}
        </div>
      </div>
      {error && (
        <div className="rounded border border-danger-border bg-danger-soft px-4 py-2 text-sm text-danger">
          {error}
        </div>
      )}
      {report && (
        <>
          {!report.policy ? (
            <div className="rounded border border-warning-border bg-warning-soft px-4 py-3 text-sm text-warning">
              <strong>{translate("compliance.noPolicyLoaded")}</strong> {translate("compliance.create")}{" "}
              <code className="font-mono">flows/compliance-policy.yaml</code> {translate("compliance.toEnableEnforcement")}
            </div>
          ) : (
            <div className="rounded border border-success-border bg-success-soft px-4 py-3 text-sm">
              <div className="flex items-center gap-2 font-medium text-success">
                <span>{translate("compliance.policyActiveVVersion", { version: report.policy.version })}</span>
                {report.policy.failClosed && (
                  <span className="rounded bg-danger-soft px-1.5 py-0.5 text-[10px] font-medium text-danger">
                    fail-closed
                  </span>
                )}
              </div>
              {report.policy.description && (
                <p className="text-success text-xs mt-1">
                  {report.policy.description}
                </p>
              )}
              <div className="flex flex-wrap gap-3 mt-2 text-xs text-success">
                {(
                  [
                    "dataRules",
                    "modelRules",
                    "approvalRules",
                    "retentionRules",
                    "auditRules",
                  ] as const
                ).map((k) => (
                  <span key={k}>
                    {report.policy?.[k]}{" "}
                    {k
                      .replace("Rules", "")
                      .replace(/([A-Z])/g, " $1")
                      .toLowerCase()}{" "}
                    rules
                  </span>
                ))}
              </div>
            </div>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <StatCard
              label={translate("compliance.violations")}
              value={report.violations.total}
              color={report.violations.total > 0 ? "red" : "green"}
            />
            <StatCard
              label={translate("compliance.denied")}
              value={report.violations.denied}
              color={report.violations.denied > 0 ? "red" : "gray"}
            />
            <StatCard
              label={translate("compliance.requiredApproval")}
              value={report.violations.requireApproval}
              color="amber"
            />
            <StatCard
              label={translate("compliance.approvals")}
              value={report.approvals.total}
              color="blue"
            />
          </div>
          {report.modelUsage.length > 0 && (
            <div className="rounded border border-border bg-card overflow-hidden">
              <Table>
                <TableHead className="uppercase">
                  <TableRow>
                    <TableHeaderCell>{translate("compliance.providerModel")}</TableHeaderCell>
                    <TableHeaderCell className="text-right">
                      {translate("compliance.requests")}
                    </TableHeaderCell>
                    <TableHeaderCell>{translate("compliance.tenants")}</TableHeaderCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {report.modelUsage.map((m) => (
                    <TableRow key={`${m.provider}/${m.model}`}>
                      <TableCell className="font-mono text-xs">
                        {m.provider}/{m.model}
                      </TableCell>
                      <TableCell className="text-right">{m.requests}</TableCell>
                      <TableCell className="text-muted-foreground text-xs">
                        {m.tenants.join(", ") || "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {report.violations.recent.length > 0 && (
            <div className="rounded border border-border bg-card overflow-hidden">
              <Table>
                <TableHead className="uppercase">
                  <TableRow>
                    <TableHeaderCell>{translate("compliance.time")}</TableHeaderCell>
                    <TableHeaderCell>{translate("compliance.actor")}</TableHeaderCell>
                    <TableHeaderCell>{translate("compliance.action2")}</TableHeaderCell>
                    <TableHeaderCell>{translate("compliance.target")}</TableHeaderCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {report.violations.recent.map((v, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: recent-violation rows have no unique id; list is rendered once from an immutable API result payload; item order is the display order and never mutates in place
                    <TableRow key={i}>
                      <TableCell className="text-muted-foreground whitespace-nowrap text-xs">
                        {formatTime(v.at)}
                      </TableCell>
                      <TableCell>{v.actor}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {v.action}
                      </TableCell>
                      <TableCell className="text-muted-foreground text-xs">
                        {v.target ?? "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function CompliancePage() {
  const { token, ready, isAuthenticated } = useAuth();

  if (!ready || !isAuthenticated) {
    return (
      <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
        {translate("compliance.loading")}
      </div>
    );
  }

  return (
    <PageShell
      page="/compliance"
      title={translate("compliance.policyAsCodeCompliance")}
      description={translate("compliance.declarativeDataResidencyModelApproval")}
    >
      {/* Policy summary card */}
      <PolicySummaryPanel token={token} />

      {/* Evaluate dry-run */}
      <EvaluatePanel token={token} />

      {/* Policy replay simulator (Req 16, task 22.3) */}
      <PolicyReplayPanel token={token} />

      {/* Audit report */}
      <AuditReportSection token={token} />

      {/* Retention actions: sweep + forget */}
      <RetentionActionsPanel token={token} />

      {/* Audit anchor */}
      <AuditAnchorPanel token={token} />

      {/* DSAR info */}
      <DSARInfoPanel />

      <hr className="border-border" />
      <RoPAPanel />
      <hr className="border-border" />
      <DossierPanel />
    </PageShell>
  );
}
