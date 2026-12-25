"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /flows — Flows consolidated (Req. 9.1, 9.2, 9.3, 9.9, 12.3).
 *
 * Three tabs: "Registry" (the flow registry; Edit/Inspect open the flow in
 * /studio) and "Diff" (the Flow Diff Viewer formerly at /flow-diff, which now
 * redirects here). "Release check" (passport, draft
 * compatibility, simulation). Deep-link: /flows?tab=diff, /flows?tab=release.
 */

import dynamic from "next/dynamic";
import { useAuth } from "../../../lib/auth/useAuth";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../../lib/ui";
import { translate } from "../../../lib/i18n";
import { useTabParam } from "../../../hooks/useTabParam";
import { PageShell } from "../../../components/PageShell";

// Flow registry — editing happens in Studio; loaded client-side only (Req. 12.3).
const FlowsTab = dynamic(
  () => import("../../../components/FlowsTab").then((m) => m.FlowsTab),
  { ssr: false },
);

// Diff viewer — loaded client-side only, and only when its tab is active
// (Req. 12.3).
const FlowDiffTab = dynamic(
  () => import("../../../components/FlowDiffTab").then((m) => m.FlowDiffTab),
  { ssr: false },
);

const FlowReleasePanel = dynamic(
  () => import("../../../components/FlowReleasePanel").then((m) => m.FlowReleasePanel),
  { ssr: false },
);

const TABS = ["registry", "diff", "release"] as const;

export default function FlowsPage() {
  const { token, ready } = useAuth();
  const tokenOpt = token ?? undefined;
  const [tab, setTab] = useTabParam(TABS);

  return (
    <PageShell page="/flows">
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="mb-4">
          <TabsTrigger value="registry">{translate("flows.registry")}</TabsTrigger>
          <TabsTrigger value="diff">{translate("flows.diff")}</TabsTrigger>
          <TabsTrigger value="release">{translate("flows.release")}</TabsTrigger>
        </TabsList>
        {/* Panels are wrapped in TabsContent so the tabs expose real
            role="tabpanel" targets (valid aria-controls); the heavy, code-split
            panels still only mount for the active tab. */}
        <TabsContent value="registry">
          {tab === "registry" && (
            <FlowsTab
              enabled={ready}
              {...(tokenOpt !== undefined ? { token: tokenOpt } : {})}
            />
          )}
        </TabsContent>
        <TabsContent value="diff">
          {tab === "diff" && <FlowDiffTab />}
        </TabsContent>
        <TabsContent value="release">
          {tab === "release" && <FlowReleasePanel />}
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
