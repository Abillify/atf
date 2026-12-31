"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type React from "react";
import Link from "next/link";
import type { AuthRole } from "../../lib/auth/types";
import { useI18n } from "../../lib/i18n";
import { matchNavItem, NAV_GROUPS, visibleTo } from "../../lib/nav";

const LINK =
  "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const ACTIVE = "bg-accent/10 text-foreground";
const IDLE = "text-muted-foreground hover:bg-muted hover:text-foreground";

/**
 * Grouped navigation, shared by the desktop sidebar and the mobile drawer. The
 * sidebar lists areas; the drawer lists their pages too (`expanded`), because
 * the area tabs are easy to miss on a phone. Pages above `userRole` are left out.
 */
export function SidebarNav({
  pathname,
  collapsed = false,
  expanded = false,
  pendingApprovals = 0,
  onNavigate,
  firstLinkRef,
  userRole,
}: {
  pathname: string;
  collapsed?: boolean;
  expanded?: boolean;
  pendingApprovals?: number;
  onNavigate?: () => void;
  firstLinkRef?: React.Ref<HTMLAnchorElement>;
  userRole?: AuthRole;
}): React.JSX.Element {
  const { t } = useI18n();
  const current = matchNavItem(pathname);
  return (
    <nav aria-label={t("chrome.sections")} className="flex flex-col gap-4 p-3">
      {NAV_GROUPS.map(({ groupKey, areas }, groupIndex) => (
        /* biome-ignore lint/a11y/useSemanticElements: navigation link group — <fieldset> is for form controls and would be wrong here */
        <div key={groupKey} role="group" aria-label={t(groupKey)}>
          {collapsed ? (
            groupIndex > 0 && <div className="mx-auto mb-3 h-px w-6 bg-border" aria-hidden="true" />
          ) : (
            <p className="px-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t(groupKey)}
            </p>
          )}
          <div className="flex flex-col gap-0.5">
            {areas.map((area, areaIndex) => {
              const Icon = area.icon;
              const label = t(area.areaKey);
              const active = current?.area === area;
              const items = visibleTo(area.items, userRole);
              const single = items.length === 1;
              const pending = area.items[0].href === "/approvals" ? pendingApprovals : 0;
              const nested = expanded && !single;
              return (
                <div key={area.areaKey}>
                  <Link
                    href={area.items[0].href}
                    ref={groupIndex === 0 && areaIndex === 0 ? firstLinkRef : undefined}
                    onClick={onNavigate}
                    // The page itself is marked in the area tabs or below.
                    aria-current={active ? (single ? "page" : "true") : undefined}
                    title={collapsed ? label : undefined}
                    className={[LINK, collapsed ? "relative justify-center" : "", active ? ACTIVE : IDLE].join(" ")}
                  >
                    <Icon
                      className={["h-4 w-4 shrink-0", active ? "text-accent" : ""].join(" ")}
                      aria-hidden="true"
                    />
                    <span className={collapsed ? "sr-only" : "flex-1 truncate"}>{label}</span>
                    {pending > 0 && (
                      <span
                        className={[
                          "rounded-full bg-accent px-1.5 text-[11px] font-semibold leading-5 tabular-nums text-accent-foreground",
                          collapsed ? "absolute right-0.5 top-0 px-1 text-[10px] leading-4" : "",
                        ].join(" ")}
                      >
                        <span aria-hidden="true">{pending > 99 ? "99+" : pending}</span>
                        <span className="sr-only">{t("chrome.pending", { count: pending })}</span>
                      </span>
                    )}
                  </Link>
                  {nested && (
                    <div className="mb-1 ml-5 flex flex-col border-l border-border pl-2">
                      {items.map((item) => {
                        const here = current?.href === item.href;
                        return (
                          <Link
                            key={item.href}
                            href={item.href}
                            onClick={onNavigate}
                            aria-current={here ? "page" : undefined}
                            className={[LINK, here ? "text-foreground" : IDLE].join(" ")}
                          >
                            {t(item.labelKey)}
                          </Link>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}
