"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { useTabParam } from "../hooks/useTabParam";
import { translate } from "../lib/i18n";
import { NAV_ITEMS } from "../lib/nav";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../lib/ui";

/**
 * The tabs of a page (UI-STYLE-GUIDE.md §9), kept in `?tab=`. Ids and labels
 * come from `lib/nav.ts`, so the command palette finds the same tabs. Only the
 * active panel is rendered: the others load nothing.
 */
export function PageTabs({
  page,
  panels,
}: {
  /** Route of the page as in `lib/nav.ts`. */
  page: string;
  panels: Record<string, () => React.ReactNode>;
}): React.JSX.Element {
  const tabs = NAV_ITEMS.find((i) => i.href === page)?.tabs ?? [];
  const [tab, setTab] = useTabParam(tabs.map((t) => t.id) as [string, ...string[]]);
  return (
    <Tabs value={tab} onValueChange={setTab}>
      <TabsList className="mb-4">
        {tabs.map((t) => (
          <TabsTrigger key={t.id} value={t.id}>
            {translate(t.labelKey)}
          </TabsTrigger>
        ))}
      </TabsList>
      {tabs.map((t) => (
        <TabsContent key={t.id} value={t.id}>
          {tab === t.id && <div className="space-y-6">{panels[t.id]?.()}</div>}
        </TabsContent>
      ))}
    </Tabs>
  );
}
