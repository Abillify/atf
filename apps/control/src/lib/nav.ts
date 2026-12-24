// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Navigation metadata — the single source of truth for the dashboard's
 * information architecture (UI-STYLE-GUIDE.md §7). Consumed by the desktop
 * sidebar, the mobile drawer, the area tabs, the ⌘K command palette, and the
 * breadcrumb bar, so grouping, labels, and icons never drift between them.
 *
 * Three levels: a group is a heading, an area is one sidebar entry, a page is a
 * route. Pages of an area answer one question together and are switched with the
 * area's tabs. Every page keeps its own URL, so bookmarks and deep links stay
 * valid when a page moves to another area.
 *
 * Req 9.7: labels, hints and group headers are i18n message keys
 * (`MessageKey`), not literal strings — consumers resolve them through
 * `useI18n().t()` so the same metadata renders in `de` or `en`.
 */

import type { LucideIcon } from "lucide-react";
import type { MessageKey } from "./i18n";
import {
  Activity,
  AlertTriangle,
  Bird,
  Bot,
  Brain,
  Building2,
  Cable,
  ClipboardCheck,
  FileClock,
  FlaskConical,
  Gauge,
  GitBranch,
  HeartPulse,
  History,
  Inbox,
  Layers,
  LayoutDashboard,
  Link2,
  ListChecks,
  Lock,
  MessageSquare,
  Package,
  Plug,
  Radar,
  RefreshCw,
  Scale,
  Server,
  Shield,
  ShieldCheck,
  ShieldHalf,
  Sparkles,
  Terminal,
  UserCog,
  Wallet,
  Workflow,
  Zap,
} from "lucide-react";

export interface NavItem {
  href: string;
  /** i18n key for the destination's display label (Req 9.7). */
  labelKey: MessageKey;
  /** i18n key for the short description surfaced in the command palette. */
  hintKey: MessageKey;
  icon: LucideIcon;
}

export interface NavArea {
  /** i18n key of the sidebar entry. */
  areaKey: MessageKey;
  icon: LucideIcon;
  /** The first page is where the sidebar entry leads. */
  items: [NavItem, ...NavItem[]];
}

export interface NavGroup {
  /** i18n key for the section header (sidebar/drawer). */
  groupKey: MessageKey;
  areas: NavArea[];
}

/** A page together with where it belongs. */
export type NavEntry = NavItem & { groupKey: MessageKey; area: NavArea };

const page = (href: string, key: string, icon: LucideIcon): NavItem => ({
  href,
  labelKey: `nav.${key}` as MessageKey,
  hintKey: `nav.${key}.hint` as MessageKey,
  icon,
});

export const NAV_GROUPS: NavGroup[] = [
  {
    groupKey: "nav.group.overview",
    areas: [
      {
        areaKey: "nav.overview",
        icon: LayoutDashboard,
        items: [page("/overview", "overview", LayoutDashboard)],
      },
      {
        areaKey: "nav.area.approvals",
        icon: Inbox,
        items: [
          page("/approvals", "approvals", Inbox),
          page("/approval-rules", "approvalRules", Scale),
        ],
      },
    ],
  },
  {
    groupKey: "nav.group.build",
    areas: [
      {
        areaKey: "nav.studio",
        icon: FlaskConical,
        items: [page("/studio", "studio", FlaskConical)],
      },
      {
        areaKey: "nav.area.flows",
        icon: GitBranch,
        items: [
          page("/flows", "flows", GitBranch),
          page("/flows/health", "flows.health", HeartPulse),
          page("/triggers", "triggers", Zap),
          page("/models", "models", Package),
        ],
      },
      {
        areaKey: "nav.area.agents",
        icon: Bot,
        items: [
          page("/agents", "agents", Radar),
          page("/agents/sessions", "agents.sessions", Terminal),
          page("/agents/behaviour", "agents.behaviour", Activity),
          page("/assistants", "assistants", UserCog),
          page("/memory", "memory", Brain),
        ],
      },
      {
        areaKey: "nav.area.quality",
        icon: ClipboardCheck,
        items: [
          page("/eval", "eval", ClipboardCheck),
          page("/feedback", "feedback", MessageSquare),
          page("/optimizer", "optimizer", Sparkles),
          page("/canary", "canary", Bird),
          page("/shadow", "shadow", Layers),
          page("/autopilot", "autopilot", RefreshCw),
        ],
      },
    ],
  },
  {
    groupKey: "nav.group.operate",
    areas: [
      {
        areaKey: "nav.area.runs",
        icon: Workflow,
        items: [
          page("/graph", "graph", Workflow),
          page("/history", "history", History),
          page("/traces", "traces", Activity),
          page("/failures", "failures", AlertTriangle),
          page("/jobs", "jobs", ListChecks),
        ],
      },
      {
        areaKey: "nav.area.connections",
        icon: Plug,
        items: [
          page("/providers", "providers", Plug),
          page("/mcp", "mcp", Cable),
          page("/services", "services", Server),
        ],
      },
      {
        areaKey: "nav.area.cost",
        icon: Wallet,
        items: [
          page("/cost", "cost", Wallet),
          page("/limits", "limits", Gauge),
          page("/tenants", "tenants", Building2),
        ],
      },
    ],
  },
  {
    groupKey: "nav.group.govern",
    areas: [
      {
        areaKey: "nav.area.security",
        icon: Shield,
        items: [
          page("/security", "security", Shield),
          page("/guardrails", "guardrails", ShieldCheck),
          page("/pii-vault", "pii-vault", Lock),
        ],
      },
      {
        areaKey: "nav.area.compliance",
        icon: ShieldHalf,
        items: [
          page("/posture", "posture", ShieldHalf),
          page("/compliance", "compliance", Scale),
          page("/audit", "audit", FileClock),
          page("/citation-impact", "citationImpact", Link2),
        ],
      },
    ],
  },
];

/** Flat list of every destination (palette search, breadcrumb lookup). */
export const NAV_ITEMS: NavEntry[] = NAV_GROUPS.flatMap((g) =>
  g.areas.flatMap((area) =>
    area.items.map((item) => ({ ...item, groupKey: g.groupKey, area })),
  ),
);

/** True when `pathname` is (or is nested under) `href`. */
function isUnder(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The page a pathname belongs to; `/flows/health` wins over `/flows`. */
export function matchNavItem(pathname: string): NavEntry | undefined {
  return NAV_ITEMS.filter((i) => isUnder(pathname, i.href)).sort(
    (a, b) => b.href.length - a.href.length,
  )[0];
}
