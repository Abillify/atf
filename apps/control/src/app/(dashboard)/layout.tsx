"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Dashboard layout (UI-STYLE-GUIDE.md §7):
 *   - Header: burger (mobile) + brand + breadcrumb (md+) + ⌘K trigger +
 *     settings menu (role, theme, density, language, sign-out).
 *   - Navigation: a collapsible sidebar of areas on ≥lg screens (state
 *     persisted), a focus-trapped, animated overlay drawer below lg (burger),
 *     and a tab strip with the pages of the current area.
 *   - ⌘K command palette over all pages, flows and shell actions.
 *   - AuthGuard: redirects to /auth when auth is ready and unauthenticated.
 */

import type React from "react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { FlaskConical, Menu, X, Search, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useAuth } from "../../lib/auth/useAuth";
import { logout as oidcLogout } from "../../lib/oidc";
import { json } from "../../lib/control-api";
import { useI18n } from "../../lib/i18n";
import {
  Button,
  CommandPalette,
  usePresence,
  useModalBehavior,
  type CommandItem,
} from "../../lib/ui";
import { Breadcrumbs } from "../../components/Breadcrumbs";
import { AreaTabs } from "../../components/shell/AreaTabs";
import { SettingsMenu } from "../../components/shell/SettingsMenu";
import { SidebarNav } from "../../components/shell/SidebarNav";
import { useShellActions } from "../../components/shell/useShellActions";
import { NAV_ITEMS, visibleTo } from "../../lib/nav";

const SIDEBAR_KEY = "aiperator_sidebar_collapsed";
const APPROVALS_POLL_MS = 30_000;

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { token, isAuthenticated, ready, role, clearToken } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const { t } = useI18n();
  const actions = useShellActions();
  const signedIn = ready && isAuthenticated;

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  // How many decisions wait is worth knowing on every page. Without the
  // permission or the approval gate there is simply no number.
  const { data: pendingApprovals = 0 } = useQuery({
    queryKey: ["shell", "approvals"],
    queryFn: async () =>
      (await json<{ pending?: unknown[] }>("/monitoring/approvals", { target: "backend", token }))
        .pending?.length ?? 0,
    enabled: signedIn,
    refetchInterval: APPROVALS_POLL_MS,
    retry: false,
  });
  const { data: flows } = useQuery({
    queryKey: ["shell", "flows"],
    queryFn: async () =>
      (await json<{ flows?: Array<{ id: string; name?: string }> }>("/flows", { target: "backend", token }))
        .flows ?? [],
    enabled: signedIn && paletteOpen,
    staleTime: 60_000,
    retry: false,
  });

  const navItems = visibleTo(NAV_ITEMS, role);
  const paletteItems: CommandItem[] = [
    ...navItems.map((i) => ({
      id: i.href,
      label: t(i.labelKey),
      hint: t(i.hintKey),
      group: t(i.area.areaKey),
      icon: i.icon,
    })),
    // The first tab is the page itself.
    ...navItems.flatMap((i) =>
      (i.tabs ?? []).slice(1).map((tab) => ({
        id: `${i.href}?tab=${tab.id}`,
        label: t(tab.labelKey),
        hint: t(i.labelKey),
        group: t(i.area.areaKey),
        icon: i.icon,
      })),
    ),
    ...(flows ?? []).map((f) => ({
      id: `/studio?flow=${encodeURIComponent(f.id)}`,
      label: f.name ?? f.id,
      hint: f.id,
      group: t("chrome.palette.flows"),
      icon: FlaskConical,
    })),
    ...actions.map(({ id, label, icon }) => ({
      id,
      label,
      icon,
      group: t("chrome.palette.actions"),
    })),
  ];

  const burgerRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerFirstLinkRef = useRef<HTMLAnchorElement>(null);

  // Restore persisted sidebar collapse (client only; avoids hydration mismatch).
  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(SIDEBAR_KEY) === "1");
    } catch {
      /* ignore */
    }
  }, []);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((c) => {
      const next = !c;
      try {
        window.localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  // AuthGuard.
  useEffect(() => {
    if (ready && !isAuthenticated) {
      router.push(`/auth?returnTo=${encodeURIComponent(pathname)}`);
    }
  }, [ready, isAuthenticated, pathname, router]);

  // Close the mobile drawer on navigation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname is the navigation trigger; the effect body intentionally does not read it
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  // Global ⌘K / Ctrl-K toggles the command palette.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    burgerRef.current?.focus();
  }, []);

  const { mounted: drawerMounted, visible: drawerVisible } =
    usePresence(drawerOpen);
  useModalBehavior({
    open: drawerOpen,
    onClose: closeDrawer,
    containerRef: drawerRef,
    initialFocusRef: drawerFirstLinkRef,
  });

  const handleSignOut = (): void => {
    clearToken();
    void oidcLogout();
  };

  if (!ready) {
    return (
      <div
        className="flex h-screen items-center justify-center bg-background"
        role="status"
        aria-busy="true"
        aria-label={t("chrome.loading")}
      >
        <span className="sr-only">{t("chrome.loading")}…</span>
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-accent border-t-transparent motion-reduce:animate-none" />
      </div>
    );
  }

  if (!isAuthenticated) return null;

  return (
    <div className="flex h-screen flex-col bg-background">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-50 focus:rounded-md focus:bg-accent focus:px-3 focus:py-2 focus:text-sm focus:text-accent-foreground"
      >
        {t("chrome.skip")}
      </a>
      {/* ------------------------------------------------------------------ */}
      {/* Header                                                              */}
      {/* ------------------------------------------------------------------ */}
      <header className="flex items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5 sm:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Button
            ref={burgerRef}
            variant="ghost"
            size="sm"
            className="shrink-0 lg:hidden"
            aria-label={t("chrome.openMenu")}
            aria-expanded={drawerOpen}
            // Only reference the drawer while it is actually mounted — a dangling
            // aria-controls IDREF (drawer closed) is an invalid ARIA value.
            {...(drawerMounted ? { "aria-controls": "dashboard-drawer" } : {})}
            onClick={() => setDrawerOpen(true)}
          >
            <Menu className="h-5 w-5" aria-hidden="true" />
          </Button>
          <Link
            href="/overview"
            className="truncate text-lg font-semibold text-foreground transition-colors hover:text-accent"
          >
            {t("chrome.brand")}
          </Link>
          <Breadcrumbs
            pathname={pathname}
            className="ml-2 hidden min-w-0 border-l border-border pl-3 md:block"
          />
        </div>
        <div className="flex shrink-0 items-center gap-2 sm:gap-3">
          {/* ⌘K trigger — full control on md+, icon-only on mobile.
              Visibility lives on the wrapper span: the Button primitive hardcodes
              `inline-flex`, which overrides a plain `hidden` utility. The
              full control is named by its visible text (WCAG 2.5.3 label in
              name); the icon-only one carries the palette name. */}
          <span className="hidden md:inline-flex">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPaletteOpen(true)}
              title={t("chrome.palette")}
              aria-keyshortcuts="Meta+K"
              className="gap-2 text-muted-foreground"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
              <span>{t("chrome.search")}</span>
              <kbd className="rounded border border-border px-1 text-[10px] font-medium">
                ⌘K
              </kbd>
            </Button>
          </span>
          <span className="inline-flex md:hidden">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setPaletteOpen(true)}
              aria-label={t("chrome.palette")}
            >
              <Search className="h-5 w-5" aria-hidden="true" />
            </Button>
          </span>

          <SettingsMenu role={role} actions={actions} onSignOut={handleSignOut} />
        </div>
      </header>

      {/* ------------------------------------------------------------------ */}
      {/* Body: collapsible sidebar (lg+) / drawer (mobile) + main            */}
      {/* ------------------------------------------------------------------ */}
      <div className="flex flex-1 overflow-hidden">
        {/* Persistent, collapsible sidebar — desktop only */}
        <aside
          className={[
            "hidden shrink-0 flex-col border-r border-border bg-card lg:flex",
            "transition-[width] duration-200 motion-reduce:transition-none",
            collapsed ? "w-16" : "w-60",
          ].join(" ")}
        >
          <div className="flex-1 overflow-y-auto">
            <SidebarNav
              pathname={pathname}
              collapsed={collapsed}
              pendingApprovals={pendingApprovals}
              userRole={role}
            />
          </div>
          <div className="border-t border-border p-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={toggleCollapsed}
              aria-label={
                collapsed
                  ? t("chrome.sidebar.expand")
                  : t("chrome.sidebar.collapse")
              }
              title={
                collapsed
                  ? t("chrome.sidebar.expand")
                  : t("chrome.sidebar.collapse")
              }
              className={
                collapsed
                  ? "w-full justify-center"
                  : "w-full justify-start gap-2"
              }
            >
              {collapsed ? (
                <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
              ) : (
                <>
                  <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
                  <span>{t("chrome.collapse")}</span>
                </>
              )}
            </Button>
          </div>
        </aside>

        {/* Mobile drawer + backdrop (animated, focus-trapped) */}
        {drawerMounted && (
          <div className="lg:hidden">
            <div
              className={[
                "fixed inset-0 z-40 bg-black/50",
                "transition-opacity duration-200 motion-reduce:transition-none",
                drawerVisible ? "opacity-100" : "opacity-0",
              ].join(" ")}
              aria-hidden="true"
              onClick={closeDrawer}
            />
            <div
              id="dashboard-drawer"
              ref={drawerRef}
              role="dialog"
              aria-modal="true"
              aria-label={t("chrome.navigation")}
              className={[
                "fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col overflow-y-auto border-r border-border bg-card shadow-xl",
                "transition-transform duration-200 motion-reduce:transition-none",
                drawerVisible ? "translate-x-0" : "-translate-x-full",
              ].join(" ")}
            >
              <div className="flex items-center justify-between border-b border-border px-4 py-3">
                <span className="text-sm font-semibold text-foreground">
                  {t("chrome.menu")}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t("chrome.closeMenu")}
                  onClick={closeDrawer}
                >
                  <X className="h-5 w-5" aria-hidden="true" />
                </Button>
              </div>
              <SidebarNav
                pathname={pathname}
                expanded
                pendingApprovals={pendingApprovals}
                onNavigate={closeDrawer}
                firstLinkRef={drawerFirstLinkRef}
                userRole={role}
              />
            </div>
          </div>
        )}

        {/* Main content. tabIndex=0 keeps this scrollable region keyboard-
            accessible even on read-only pages with no focusable children
            (WCAG 2.1.1 — scrollable-region-focusable) and doubles as a
            skip-to-content target. */}
        <div className="flex min-w-0 flex-1 flex-col">
          <AreaTabs pathname={pathname} userRole={role} />
          <main
            id="main-content"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region must stay keyboard-reachable (WCAG 2.1.1 scrollable-region-focusable)
            tabIndex={0}
            className="flex-1 overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {children}
          </main>
        </div>
      </div>

      {/* Command palette (⌘K) */}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        items={paletteItems}
        placeholder={t("chrome.palette.placeholder")}
        onSelect={(item) => {
          const action = actions.find((a) => a.id === item.id);
          if (action !== undefined) action.run();
          else router.push(item.id);
        }}
      />
    </div>
  );
}
