"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Dialog, Table, TableBody, TableCell, TableHead, TableHeaderCell, TableRow } from "../lib/ui";
import { translate } from "../lib/i18n";
import { authFetch } from "../lib/auth-fetch";
import { backendUrl } from "../lib/backend-url";
import type { IfcProof, IfcSinkStatus } from "../types/ifc";

/**
 * IFC proof viewer (ADR 0077, WS23-T15). Shows the static
 * information-flow proof the runtime computed for the flow revision it
 * currently executes (`GET /admin/flows/:id/ifc-proof`, WS23-T14): verdict,
 * sinks with their witness paths, declassifications, assumptions and the
 * runtime preconditions the proof is contingent on. Read-only — the proof is
 * produced by the runtime's load gate, never edited here.
 */

const SINK_STATUS_VARIANT: Record<IfcSinkStatus, "success" | "warning" | "destructive"> = {
  allowed: "success",
  declassified: "warning",
  violated: "destructive",
};

/** Shorten a `sha256:<hex>` digest to something a table cell can show. */
function shortDigest(digest: string): string {
  return digest.length > 20 ? `${digest.slice(0, 18)}…` : digest;
}

export interface FlowIfcProofDialogProps {
  /** Flow id to prove; `null` keeps the dialog closed. */
  flowId: string | null;
  token?: string;
  onClose: () => void;
}

export function FlowIfcProofDialog({
  flowId,
  token,
  onClose,
}: FlowIfcProofDialogProps): React.JSX.Element | null {
  const [proof, setProof] = useState<IfcProof | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchProof = useCallback(async (): Promise<void> => {
    if (flowId === null) return;
    setLoading(true);
    setError(null);
    try {
      const resp = await authFetch(
        backendUrl(`/admin/flows/${encodeURIComponent(flowId)}/ifc-proof`),
        token,
      );
      if (!resp.ok) {
        // Surface the runtime's own message (e.g. 501 while the tool
        // inventory has not loaded yet) instead of a bare status code.
        const body = (await resp.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        throw new Error(body?.error?.message ?? `HTTP ${resp.status}`);
      }
      setProof((await resp.json()) as IfcProof);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setProof(null);
    } finally {
      setLoading(false);
    }
  }, [flowId, token]);

  useEffect(() => {
    if (flowId === null) {
      setProof(null);
      setError(null);
      return;
    }
    void fetchProof();
  }, [flowId, fetchProof]);

  if (flowId === null) return null;

  return (
    <Dialog
      open
      onClose={onClose}
      title={translate("ifcProof.informationFlowProof")}
      description={translate("ifcProof.computedForTheFlowRevision")}
      className="max-w-3xl"
    >
      <div className="space-y-4 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-xs text-muted-foreground">{flowId}</span>
          <Button variant="outline" size="sm" onClick={() => void fetchProof()} disabled={loading}>
            {loading ? translate("ifcProof.loading") : translate("ifcProof.refresh")}
          </Button>
        </div>
        {error !== null && (
          <p role="alert" className="rounded border border-danger-border bg-danger-soft p-2 text-xs text-danger">
            {error}
          </p>
        )}
        {proof !== null && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">{translate("ifcProof.verdict")}</span>
              <Badge variant={proof.verdict === "holds" ? "success" : "destructive"}>
                {proof.verdict}
              </Badge>
              <span className="text-xs text-muted-foreground">{translate("ifcProof.forbiddenClasses")}</span>
              {proof.forbiddenClasses.map((c) => (
                <Badge key={c} variant="outline">
                  {c}
                </Badge>
              ))}
              <span className="ml-auto text-xs text-muted-foreground">
                {proof.signature !== undefined
                  ? translate("ifcProof.signedWithKey", { kid: proof.signature.kid })
                  : translate("ifcProof.unsignedWithoutAnEvidence")}
              </span>
            </div>

            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-muted-foreground">{translate("ifcProof.flowDigest")}</dt>
              <dd className="font-mono" title={proof.flowDigest}>
                {shortDigest(proof.flowDigest)}
              </dd>
              <dt className="text-muted-foreground">{translate("ifcProof.policyDigest")}</dt>
              <dd className="font-mono" title={proof.policyDigest}>
                {shortDigest(proof.policyDigest)}
              </dd>
              <dt className="text-muted-foreground">{translate("ifcProof.toolInventoryDigest")}</dt>
              <dd className="font-mono" title={proof.toolInventoryDigest}>
                {shortDigest(proof.toolInventoryDigest)}
              </dd>
              <dt className="text-muted-foreground">{translate("ifcProof.created")}</dt>
              <dd className="font-mono">{proof.createdAt}</dd>
            </dl>

            {proof.sinks.length === 0 ? (
              <p className="text-xs text-muted-foreground">{translate("ifcProof.noForbiddenClassReaches")}</p>
            ) : (
              <Table>
                <TableHead>
                  <TableRow>
                    <TableHeaderCell>{translate("ifcProof.node")}</TableHeaderCell>
                    <TableHeaderCell>{translate("ifcProof.sink")}</TableHeaderCell>
                    <TableHeaderCell>{translate("ifcProof.reachingClasses")}</TableHeaderCell>
                    <TableHeaderCell>{translate("ifcProof.status")}</TableHeaderCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {proof.sinks.map((s) => (
                    <TableRow key={`${s.nodeId}:${s.sink.kind}:${s.sink.ref}`}>
                      <TableCell className="font-mono text-xs">{s.nodeId}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {s.sink.kind}:{s.sink.ref}
                      </TableCell>
                      <TableCell className="text-xs">
                        {s.reachingClasses.join(", ")}
                        {s.declassifiedBy !== undefined && (
                          <span className="text-muted-foreground">
                            {" "}
                            · {translate("ifcProof.declassifiedBy", {
                              kind: s.declassifiedBy.kind,
                              ref: s.declassifiedBy.ref,
                            })}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge variant={SINK_STATUS_VARIANT[s.status]}>{s.status}</Badge>
                        {s.witness !== undefined && s.witness.length > 0 && (
                          <p className="mt-1 font-mono text-[10px] text-muted-foreground">
                            {s.witness.join(" → ")}
                          </p>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}

            {proof.assumptions.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-foreground">{translate("ifcProof.assumptions")}</h3>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                  {proof.assumptions.map((a) => (
                    <li key={a}>{a}</li>
                  ))}
                </ul>
              </div>
            )}
            {proof.runtimePreconditions.length > 0 && (
              <div>
                <h3 className="text-xs font-semibold text-foreground">
                  {translate("ifcProof.runtimePreconditions")}
                </h3>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                  {proof.runtimePreconditions.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
