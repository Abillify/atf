// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { useState, useEffect } from "react";
import type { ApprovalRuleReport } from "../types/control";
import { backendUrl } from "../lib/backend-url";
import { authFetch } from "../lib/auth-fetch";
import { useDocumentVisibility } from "./useDocumentVisibility";

export interface UseApprovalRulesOptions {
  /** Default: derived from NEXT_PUBLIC_BACKEND_URL + /monitoring/approval-rules */
  url?: string;
  /** Poll interval in ms. Default 10000 (rule state changes rarely). */
  intervalMs?: number;
  /** Default true */
  enabled?: boolean;
  /** Optional operator token, sent as an Authorization header when set. */
  token?: string;
}

export interface UseApprovalRulesResult {
  report: ApprovalRuleReport | null;
  isLoading: boolean;
  error: string | null;
  /**
   * False when the backend answers 501 — no rule state is wired there, so
   * the panel shows an explanatory note rather than an empty table that
   * would read as "no rules apply".
   */
  available: boolean;
}

function defaultUrl(): string {
  return backendUrl("/monitoring/approval-rules");
}

/**
 * Fetches the effective approver rule per tool (ADR 0060 point 7, WS05-T24).
 * The report is derived state that changes only on a flow reload or a
 * tool-authz hot-reload, so a slow poll (10s) is enough; the visibility hook
 * pauses it while the tab is backgrounded.
 */
export function useApprovalRules(
  options?: UseApprovalRulesOptions,
): UseApprovalRulesResult {
  const url = options?.url ?? defaultUrl();
  const intervalMs = options?.intervalMs ?? 10_000;
  const enabled = options?.enabled ?? true;
  const token = options?.token;

  const [report, setReport] = useState<ApprovalRuleReport | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState(true);
  const isVisible = useDocumentVisibility();

  useEffect(() => {
    if (!enabled || !isVisible) return;
    let cancelled = false;

    const tick = async (): Promise<void> => {
      try {
        const res = await authFetch(url, token, {
          headers: { Accept: "application/json" },
        });
        // 501 = the runtime has no rule state wired. Not an error to retry —
        // show the "not available" note and stop.
        if (res.status === 501) {
          if (!cancelled) {
            setAvailable(false);
            setReport(null);
            setError(null);
            setIsLoading(false);
          }
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as ApprovalRuleReport;
        if (!cancelled) {
          setReport(data);
          setAvailable(true);
          setError(null);
          setIsLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "approval rules fetch failed",
          );
          setIsLoading(false);
        }
      }
    };

    void tick();
    const id = setInterval(() => void tick(), intervalMs);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [url, intervalMs, enabled, isVisible, token]);

  return { report, isLoading, error, available };
}
