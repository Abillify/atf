// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { render as renderBare, screen, within } from "@testing-library/react";
import type React from "react";
import { describe, expect, test } from "vitest";
import { AreaTabs } from "../components/shell/AreaTabs";
import { SidebarNav } from "../components/shell/SidebarNav";
import { LocaleProvider } from "../lib/i18n";
import { NAV_GROUPS, NAV_ITEMS, visibleTo } from "../lib/nav";

const render = (ui: React.ReactNode) =>
  renderBare(<LocaleProvider initialLocale="en">{ui}</LocaleProvider>);

const DASHBOARD = join(__dirname, "..", "app", "(dashboard)");
/** Old addresses that only redirect to a tab of another page. */
const REDIRECTS: Record<string, string> = {
  "/flow-diff": "/flows?tab=diff",
  "/provider-testing": "/providers?tab=testing",
  "/flows/health": "/flows?tab=health",
  "/models": "/flows?tab=models",
  "/agents/behaviour": "/agents?tab=behaviour",
  "/shadow": "/canary?tab=shadow",
  "/autopilot": "/optimizer?tab=autopilot",
  "/services": "/mcp?tab=services",
};

const routes = readdirSync(DASHBOARD, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith("/page.tsx"))
  .map((f) => `/${f.slice(0, -"/page.tsx".length)}`)
  .filter((r) => !(r in REDIRECTS));

describe("navigation", () => {
  test("lists every dashboard page exactly once", () => {
    expect(NAV_ITEMS.map((i) => i.href).sort()).toEqual(routes.sort());
  });

  test.each(Object.entries(REDIRECTS))("%s leads to the existing tab %s", (from, to) => {
    const source = readFileSync(join(DASHBOARD, from, "page.tsx"), "utf8");
    expect(source).toContain(`redirect("${to}")`);
    const [href, tab] = to.split("?tab=");
    const tabs = NAV_ITEMS.find((i) => i.href === href)?.tabs ?? [];
    expect(tabs.map((t) => t.id)).toContain(tab);
  });

  test("the sidebar shows areas, marks the current one and counts approvals", () => {
    render(<SidebarNav pathname="/traces" pendingApprovals={3} />);
    const areas = NAV_GROUPS.flatMap((g) => g.areas);
    expect(screen.getAllByRole("link")).toHaveLength(areas.length);
    expect(screen.getByRole("link", { name: "Runs" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("link", { name: /Approvals.*3 waiting/ })).toBeInTheDocument();
  });

  test("the drawer also lists the pages of each area", () => {
    render(<SidebarNav pathname="/traces" expanded />);
    expect(screen.getByRole("link", { name: "Live Graph" })).toHaveAttribute("href", "/graph");
    expect(screen.getByRole("link", { name: "Traces" })).toHaveAttribute("aria-current", "page");
  });

  test("area tabs link the pages of the current area", () => {
    render(<AreaTabs pathname="/triggers" />);
    const tabs = within(screen.getByRole("navigation", { name: "Pages in Flows" }));
    expect(tabs.getAllByRole("link").map((l) => l.getAttribute("href"))).toEqual([
      "/flows",
      "/triggers",
    ]);
    expect(tabs.getByRole("link", { current: "page" })).toHaveAttribute("href", "/triggers");
  });

  test("an area with one page has no tabs", () => {
    const { container } = render(<AreaTabs pathname="/studio" />);
    expect(container).toBeEmptyDOMElement();
  });
  test("the knowledge base is listed for operators and admins only", () => {
    const knowledge = (role: Parameters<typeof visibleTo>[1]) =>
      visibleTo(NAV_ITEMS, role).some((i) => i.href === "/knowledge");
    expect(knowledge(undefined)).toBe(false);
    expect(knowledge("viewer")).toBe(false);
    expect(knowledge("operator")).toBe(true);
    expect(knowledge("admin")).toBe(true);
    expect(visibleTo(NAV_ITEMS, "viewer")).toHaveLength(NAV_ITEMS.length - 1);
  });
  test("the drawer and the area tabs leave out pages above the role", () => {
    const { unmount } = render(<SidebarNav pathname="/providers" expanded userRole="viewer" />);
    expect(screen.queryByRole("link", { name: "Knowledge base" })).not.toBeInTheDocument();
    unmount();
    render(<SidebarNav pathname="/providers" expanded userRole="operator" />);
    expect(screen.getByRole("link", { name: "Knowledge base" })).toHaveAttribute("href", "/knowledge");
    const { container } = render(<AreaTabs pathname="/providers" userRole="viewer" />);
    expect(within(container).queryByRole("link", { name: "Knowledge base" })).not.toBeInTheDocument();
  });
});
