"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useAuth } from "../lib/auth/useAuth";
import { ControlApiError, json } from "../lib/control-api";

/**
 * GET of a Runtime endpoint as a query. The path is the cache key, so two
 * components that ask for the same path share one request. TanStack Query pauses
 * the interval while the tab is in the background.
 */
export function useBackendQuery<T>(
  path: string,
  options: { refetchMs?: number; enabled?: boolean } = {},
): UseQueryResult<T, Error> {
  const { token, ready, isAuthenticated } = useAuth();
  return useQuery<T, Error>({
    queryKey: ["backend", path],
    queryFn: ({ signal }) => json<T>(path, { target: "backend", token, signal }),
    enabled: ready && isAuthenticated && (options.enabled ?? true),
    ...(options.refetchMs !== undefined ? { refetchInterval: options.refetchMs } : {}),
    // A missing or forbidden endpoint stays missing or forbidden.
    retry: (count, error) =>
      count < 2 && !(error instanceof ControlApiError && (error.status < 500 || error.status === 501)),
  });
}

/** True when the Runtime does not serve the endpoint, i.e. the feature is off. */
export function isNotServed(error: Error | null): boolean {
  return error instanceof ControlApiError && (error.status === 404 || error.status === 501);
}
