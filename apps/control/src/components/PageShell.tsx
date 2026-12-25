// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import { translate } from "../lib/i18n";
import { matchNavItem } from "../lib/nav";

export interface PageShellProps {
  /** Route of the page; its navigation label and hint head the page by default. */
  page: string;
  /** The page's only `<h1>`, where the navigation label is too short. */
  title?: React.ReactNode;
  description?: React.ReactNode;
  /** Buttons and filters that act on the whole page. */
  actions?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * Frame of a dashboard page (UI-STYLE-GUIDE.md §9): width, padding, title,
 * description and page actions. Full-bleed pages (Live Graph, Studio) have
 * their own.
 */
export function PageShell({
  page,
  title,
  description,
  actions,
  children,
}: PageShellProps): React.JSX.Element {
  const nav = matchNavItem(page);
  const text = description ?? (nav && translate(nav.hintKey));
  return (
    <div className="mx-auto w-full max-w-screen-2xl space-y-6 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
            {title ?? (nav && translate(nav.labelKey))}
          </h1>
          {text !== undefined && (
            <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{text}</p>
          )}
        </div>
        {actions !== undefined && (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        )}
      </header>
      {children}
    </div>
  );
}
