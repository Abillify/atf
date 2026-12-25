"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { useMutation, type UseMutationResult } from "@tanstack/react-query";
import { useAuth } from "../lib/auth/useAuth";
import { downloadAuthenticated } from "../lib/authenticated-download";
import { backendUrl } from "../lib/backend-url";
import { translate } from "../lib/i18n";
import { useToast } from "../lib/ui";

/** Saves the answer of a Runtime endpoint as a file; a failure becomes a toast. */
export function useDownload(): UseMutationResult<void, Error, { path: string; filename: string }> {
  const { token } = useAuth();
  const { addToast } = useToast();
  return useMutation({
    mutationFn: ({ path, filename }: { path: string; filename: string }) =>
      downloadAuthenticated({ url: backendUrl(path), token, fallbackFilename: filename }),
    onError: (e: Error) =>
      addToast({ title: translate("download.failed", { message: e.message }), variant: "destructive" }),
  });
}
