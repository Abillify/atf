"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { useCallback, useEffect, useState } from "react";

/**
 * The active tab of a page, kept in `?tab=`: a tab can be linked to and survives
 * a reload. The first tab is the default and leaves the URL clean. The URL is
 * read after mounting, so server and first client render agree.
 */
export function useTabParam<T extends string>(
  tabs: readonly [T, ...T[]],
): [T, (tab: string) => void] {
  const [first] = tabs;
  const [tab, setTab] = useState<T>(first);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the URL is read once, on mount
  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get("tab");
    const known = tabs.find((t) => t === param);
    if (known !== undefined) setTab(known);
  }, []);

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
