"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import Link from "next/link";
import { useEffect, useRef } from "react";
import type { AuthRole } from "../../lib/auth/types";
import { useI18n } from "../../lib/i18n";
import { matchNavItem, visibleTo } from "../../lib/nav";

/**
 * The pages of the current area. These are links, not ARIA tabs: each one is a
 * route of its own. Nothing is shown for an area with a single page. Pages
 * above `userRole` are left out.
 */
export function AreaTabs({
  pathname,
  userRole,
}: {
  pathname: string;
  userRole?: AuthRole;
}): React.JSX.Element | null {
  const { t } = useI18n();
  const current = matchNavItem(pathname);
  const activeRef = useRef<HTMLAnchorElement>(null);

  // On a narrow screen the strip scrolls; the current page must be in view.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname is the trigger
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [pathname]);

  const items = current === undefined ? [] : visibleTo(current.area.items, userRole);
  if (current === undefined || items.length < 2) return null;
  return (
    <nav
      aria-label={t("chrome.areaTabs", { area: t(current.area.areaKey) })}
      className="flex shrink-0 gap-1 overflow-x-auto border-b border-border bg-card px-3 sm:px-5"
    >
      {items.map(({ href, labelKey, icon: Icon }) => {
        const active = current.href === href;
        return (
          <Link
            key={href}
            href={href}
            ref={active ? activeRef : undefined}
            aria-current={active ? "page" : undefined}
            className={[
              "flex shrink-0 items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              active
                ? "border-accent text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            ].join(" ")}
          >
            <Icon className={["h-4 w-4", active ? "text-accent" : ""].join(" ")} aria-hidden="true" />
            {t(labelKey)}
          </Link>
        );
      })}
    </nav>
  );
}
