"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Evaluation cases and matrix runs of the Runtime, shared by the eval page, the
 * agent evaluation and the user feedback, so that all three show the same data.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../lib/auth/useAuth";
import { ControlApiError, json } from "../lib/control-api";
import type { EvalAssertion, EvalCase, EvalRunRecord, MatrixRun } from "../types/eval";

/** What the Runtime accepts in one matrix run. */
export const MAX_CASES = 100;

const CASES_KEY = ["eval", "cases"] as const;

export function useEvalCases() {
  const { token, ready, isAuthenticated } = useAuth();
  return useQuery<EvalCase[], Error>({
    queryKey: CASES_KEY,
    queryFn: async ({ signal }) =>
      (await json<{ cases?: EvalCase[] }>("/eval/cases", { target: "backend", token, signal })).cases ?? [],
    enabled: ready && isAuthenticated,
  });
}

export interface NewEvalCase {
  flowId: string;
  tenantId: string;
  prompt: string;
  expected?: string;
  assert?: EvalAssertion[];
}

export function useAddEvalCase() {
  const { token } = useAuth();
  const queryClient = useQueryClient();
  return useMutation({
    // Without `createdBy` the Runtime enters the signed-in operator.
    mutationFn: (evalCase: NewEvalCase) =>
      json("/eval/cases", { target: "backend", token, method: "POST", jsonBody: evalCase }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: CASES_KEY }),
  });
}

export function useDeleteEvalCase() {
  const { token } = useAuth();
  const queryClient = useQueryClient();
  return useMutation<unknown, Error, string>({
    mutationFn: (id) =>
      json(`/eval/cases/${encodeURIComponent(id)}`, { target: "backend", token, method: "DELETE" }).catch(
        (error: unknown) => {
          // Someone else already removed it; the refreshed list shows the truth.
          if (!(error instanceof ControlApiError && error.status === 404)) throw error;
        },
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: CASES_KEY }),
  });
}

export interface MatrixInput {
  name: string;
  flows: string[];
  tasks: unknown[];
  concurrency?: number;
  record?: boolean;
}

export function useStartMatrix() {
  const { token } = useAuth();
  const queryClient = useQueryClient();
  return useMutation<MatrixRun, Error, MatrixInput>({
    mutationFn: async (input) =>
      (
        await json<{ run: MatrixRun }>("/admin/eval/matrix-runs", {
          target: "backend",
          token,
          method: "POST",
          jsonBody: input,
        })
      ).run,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["eval", "matrix-runs"] }),
  });
}

/** The recorded evaluations of one flow, newest first. */
export function useFlowEvalRuns(flowId: string, limit = 10) {
  const { token, ready, isAuthenticated } = useAuth();
  return useQuery<EvalRunRecord[], Error>({
    queryKey: ["eval", "runs", "flow", flowId, limit],
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ limit: String(limit), name: flowId });
      const { runs } = await json<{ runs?: EvalRunRecord[] }>(`/admin/eval/runs?${params}`, {
        target: "backend",
        token,
        signal,
      });
      return (runs ?? []).filter((r) => r.name === flowId);
    },
    enabled: ready && isAuthenticated,
  });
}
