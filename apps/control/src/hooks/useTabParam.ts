"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

/**
 * The active tab of a page, kept in `?tab=`: a tab can be linked to and survives
 * a reload. The first tab is the default and leaves the URL clean. The URL is
 * read after mounting, so server and first client render agree, and again when a
 * link or the command palette leads to another tab of the page already open.
 */
export function useTabParam<T extends string>(
  tabs: readonly [T, ...T[]],
): [T, (tab: string) => void] {
  const [first] = tabs;
  const [tab, setTab] = useState<T>(first);

  const params = useSearchParams();
  // biome-ignore lint/correctness/useExhaustiveDependencies: params only says that the URL changed
  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get("tab");
    setTab(tabs.find((t) => t === param) ?? first);
  }, [params]);

  const select = useCallback(
    (next: string) => {
      const known = tabs.find((t) => t === next);
      if (known === undefined) return;
      setTab(known);
      const url = new URL(window.location.href);
      if (known === first) url.searchParams.delete("tab");
      else url.searchParams.set("tab", known);
      window.history.replaceState(window.history.state, "", url);
    },
    [tabs, first],
  );

  return [tab, select];
}
