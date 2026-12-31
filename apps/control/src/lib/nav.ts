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
import { hasMinimumRole } from "./auth/RequireRole";
import type { AuthRole } from "./auth/types";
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
  History,
  Inbox,
  LayoutDashboard,
  Library,
  Link2,
  ListChecks,
  Lock,
  MessageSquare,
  Plug,
  Radar,
  Scale,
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
  /** Views within the page, opened with `?tab=<id>`; the first is the default. */
  tabs?: NavTab[];
  /** Lowest role that sees the page in the navigation; unset = every role. */
  minRole?: AuthRole;
}

export interface NavTab {
  id: string;
  labelKey: MessageKey;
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

const page = (
  href: string,
  key: string,
  icon: LucideIcon,
  tabs?: Record<string, MessageKey>,
): NavItem => ({
  href,
  labelKey: `nav.${key}` as MessageKey,
  hintKey: `nav.${key}.hint` as MessageKey,
  icon,
  ...(tabs !== undefined
    ? { tabs: Object.entries(tabs).map(([id, labelKey]) => ({ id, labelKey })) }
    : {}),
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
          page("/flows", "flows", GitBranch, {
            registry: "flows.registry",
            health: "nav.flows.health",
            models: "nav.models",
            diff: "flows.diff",
            release: "flows.release",
          }),
          page("/triggers", "triggers", Zap),
        ],
      },
      {
        areaKey: "nav.area.agents",
        icon: Bot,
        items: [
          page("/agents", "agents", Radar, {
            assessment: "agents.tab.assessment",
            compare: "agents.tab.compare",
            behaviour: "agents.tab.behaviour",
          }),
          page("/agents/sessions", "agents.sessions", Terminal),
          page("/assistants", "assistants", UserCog, {
            estate: "assistantsPanel.estate",
            revocation: "assistantsPanel.revocationConsole",
            "skill-registry": "assistantsPanel.skillRegistry",
          }),
          page("/memory", "memory", Brain),
        ],
      },
      {
        areaKey: "nav.area.quality",
        icon: ClipboardCheck,
        items: [
          page("/eval", "eval", ClipboardCheck, { cases: "eval.cases", runs: "eval.runs" }),
          page("/feedback", "feedback", MessageSquare),
          page("/optimizer", "optimizer", Sparkles, {
            variants: "optimizer.tab.variants",
            slo: "optimizer.tab.slo",
            autopilot: "nav.autopilot",
          }),
          page("/canary", "canary", Bird, {
            canary: "canary.tab.canary",
            experiments: "experiments.title",
            shadow: "nav.shadow",
          }),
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
          page("/providers", "providers", Plug, {
            monitoring: "providers.monitoring",
            testing: "providers.testBench",
          }),
          page("/mcp", "mcp", Cable, { servers: "mcp.tab.servers", services: "nav.services" }),
          {
            ...page("/knowledge", "knowledge", Library, {
              collections: "knowledgePanel.tab.collections",
              documents: "knowledgePanel.tab.documents",
              jobs: "knowledgePanel.tab.jobs",
              stats: "knowledgePanel.tab.stats",
            }),
            // The Runtime grants knowledge:read to operator and admin (ADR 0037).
            minRole: "operator",
          },
        ],
      },
      {
        areaKey: "nav.area.cost",
        icon: Wallet,
        items: [
          page("/cost", "cost", Wallet, { spend: "cost.spendTokens", finops: "cost.finOpsForecast" }),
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

/** The items `role` may see; an unknown role sees only the unrestricted ones. */
export function visibleTo<T extends NavItem>(items: readonly T[], role: AuthRole | undefined): T[] {
  return items.filter((item) => item.minRole === undefined || hasMinimumRole(role, item.minRole));
}
/** True when `pathname` is (or is nested under) `href`. */
function isUnder(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** The page a pathname belongs to; `/agents/sessions` wins over `/agents`. */
export function matchNavItem(pathname: string): NavEntry | undefined {
  return NAV_ITEMS.filter((i) => isUnder(pathname, i.href)).sort(
    (a, b) => b.href.length - a.href.length,
  )[0];
}
