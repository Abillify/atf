"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useState } from "react";
import { useDeleteEvalCase } from "../../hooks/useEval";
import { useCanWrite } from "../../lib/auth/useCanWrite";
import { asText, assertionText } from "../../lib/eval-checks";
import { formatDateTime, translate } from "../../lib/i18n";
import { Badge, Button } from "../../lib/ui";
import type { EvalCase } from "../../types/eval";
import { LoadError } from "../LoadError";

/** Saved cases with what each expects. Deleting takes a second click. */
export function EvalCaseList({
  cases,
  showFlow = false,
  className = "",
}: {
  cases: EvalCase[];
  showFlow?: boolean;
  className?: string;
}): React.JSX.Element {
  const gate = useCanWrite("operator");
  const remove = useDeleteEvalCase();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      {remove.error && <LoadError action message={remove.error.message} />}
      <ul className={`divide-y divide-border rounded-lg border border-border bg-card ${className}`}>
        {cases.map((c) => (
          <li key={c.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="whitespace-pre-wrap break-words font-medium text-foreground">{c.prompt}</p>
              {c.expected !== undefined && c.expected !== null && (
                <p className="line-clamp-3 break-words text-muted-foreground">
                  {translate("agentEval.expects", { answer: asText(c.expected) })}
                </p>
              )}
              {c.assert !== undefined && c.assert.length > 0 && (
                <ul className="flex flex-wrap gap-1.5">
                  {c.assert.map((a) => (
                    <li key={assertionText(a)}>
                      <Badge variant="secondary">{assertionText(a)}</Badge>
                    </li>
                  ))}
                </ul>
              )}
              {showFlow && (
                <p className="text-xs text-muted-foreground">
                  <span className="font-mono">{c.flowId}</span> · {c.createdBy} · {formatDateTime(c.createdAt)}
                </p>
              )}
            </div>
            {confirmId === c.id ? (
              <div className="flex gap-2">
                <Button
                  variant="destructive"
                  size="sm"
                  loading={remove.isPending}
                  onClick={() => remove.mutate(c.id, { onSuccess: () => setConfirmId(null) })}
                  aria-label={translate("eval.confirmDeleteOfEvalCase", { id: c.id })}
                >
                  {translate("eval.confirmDelete")}
                </Button>
                <Button variant="outline" size="sm" disabled={remove.isPending} onClick={() => setConfirmId(null)}>
                  {translate("eval.cancel")}
                </Button>
              </div>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                disabled={remove.isPending || !gate.allowed}
                title={gate.title}
                onClick={() => {
                  remove.reset();
                  setConfirmId(c.id);
                }}
                aria-label={translate("eval.deleteEvalCaseId", { id: c.id })}
              >
                {translate("eval.delete")}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
