"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /overview — operator start page (review follow-up F1).
 *
 * The page a bookmark or the bare host lands on. It answers the two questions
 * an operator asks before choosing a page: is the system up, and does anything
 * need a decision right now?
 *
 * Every tile reads an endpoint that already exists — no aggregate endpoint is
 * introduced:
 *
 * - `GET /health/ready`           readiness of the dependencies and the flow set
 * - `GET /monitoring/approvals`   tool calls waiting for a human decision
 * - `GET /monitoring/agents`      agents of the loaded flows and their assessment
 * - `GET /monitoring/failure-attribution` why recent runs failed
 * - `GET /monitoring/posture`     hardening checks behind the operational profile
 * - `GET /monitoring/flow-health` which flow versions are live
 * - `GET /monitoring/providers`   model providers and their breaker state
 * - `GET /mcp/servers`            MCP servers and their tool authorisations
 * - `GET /monitoring/usage`       the most recent executions and their cost
 *
 * A tile whose endpoint answers 401/403 (permission missing), 404 (feature not
 * deployed) or 503 (dependency unavailable) renders an explained `EmptyState`
 * instead of an error banner: on a consolidated deployment not every operator
 * role may read every monitoring surface, and an overview that shouts about it
 * is less useful than one that says what it could not see.
 */

import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CircleCheck,
  Bot,
  Coins,
  Cpu,
  Plug,
  ShieldAlert,
  ShieldCheck,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import type React from "react";
import { useAuth } from "../../../lib/auth/useAuth";
import { authFetch } from "../../../lib/auth-fetch";
import { backendUrl } from "../../../lib/backend-url";
import { formatCurrency, getActiveLocale, translate, type MessageKey } from "../../../lib/i18n";
import type { FlowHealthEntry } from "../../../hooks/useFlowHealth";
import type { PendingApproval } from "../../../types/control";
import { CHECK_STATUS_KEY, CHECK_VARIANT } from "../../../lib/agent-text";
import type { AgentInventory } from "../../../types/agents";
import type { PostureReport } from "../../../types/posture";
import {
  Badge,
  Card,
  EmptyState,
  SkeletonBlock,
  type BadgeVariant,
} from "../../../lib/ui";
import { PageShell } from "../../../components/PageShell";

/** How often the tiles refresh — the overview is a watch surface, not a feed. */
const REFRESH_INTERVAL_MS = 15_000;

// ---------------------------------------------------------------------------
// Wire shapes (mirrored from the runtime responses the tiles consume)
// ---------------------------------------------------------------------------

type DependencyStatus = "ok" | "degraded" | "unavailable" | "unconfigured";

interface DependencyCheck {
  status: DependencyStatus;
  latency_ms?: number;
  detail?: string;
}

/** `GET /health/ready` — see `apps/runtime/src/routes/health.ts`. */
interface ReadinessResponse {
  status: "ready" | "not_ready";
  checks: Record<string, DependencyCheck>;
  auth?: "disabled";
}

interface ProviderMonitor {
  name: string;
  protocol?: string;
  configured: boolean;
  models: string[];
  status?: { state: "closed" | "open"; failure_count: number };
  calls: number;
  errors: number;
  tokens: number;
}

/** `GET /monitoring/providers`. */
interface ProvidersReport {
  providers: ProviderMonitor[];
  pools?: {
    name: string;
    strategy: string;
    providers: string[];
    calls: number;
    errors: number;
    unreachable: number;
  }[];
  global?: { queueDepth: number; activeExecutions: number };
}

interface McpTool {
  name: string;
  description: string;
  authorized: boolean;
}

interface McpServer {
  id: string;
  name: string;
  url: string;
  status: "connected" | "disconnected" | "error";
  error?: string;
  tools: McpTool[];
}

/** The part of `GET /monitoring/failure-attribution` the tile shows. */
interface FailureWindow {
  window: { traces_scanned: number; candidates: number };
  summary: { flowId: string; executions: number }[];
}

/** The part of `GET /monitoring/flow-health` the page shows. */
interface FlowHealthReport {
  flows: FlowHealthEntry[];
  loadFailures: unknown[];
}

/** A row of `GET /monitoring/usage` — snake_case, as the store returns it. */
interface UsageRow {
  execution_id: string;
  flow_id: string;
  model: string | null;
  total_tokens: number | null;
  cost: number | null;
  created_at: string;
}

/** `GET /monitoring/usage`. */
interface UsageResponse {
  usage: UsageRow[];
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

/**
 * An endpoint that answered with a non-2xx status. The code is kept so a tile
 * can tell "you may not see this" (401/403) apart from "this deployment does
 * not have it" (404) and "it did not answer" (503 or a transport error).
 */
class EndpointError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "EndpointError";
  }
}

async function getJson<T>(path: string, token: string | undefined): Promise<T> {
  const res = await authFetch(backendUrl(path), token);
  if (!res.ok) throw new EndpointError(res.status, `HTTP ${res.status}`);
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// Tile frame — one card, one endpoint, one link to the detail page
// ---------------------------------------------------------------------------

interface TileProps<T> {
  /** Stable identifier for the e2e hooks: `data-testid="tile-<testId>"`. */
  testId: string;
  titleKey: MessageKey;
  icon: LucideIcon;
  href: string;
  linkLabelKey: MessageKey;
  /** Shown when the endpoint answered successfully with nothing to show. */
  emptyKey: MessageKey;
  query: UseQueryResult<T, Error>;
  render: (data: T) => React.ReactNode;
}

function Tile<T>({
  testId,
  titleKey,
  icon: Icon,
  href,
  linkLabelKey,
  emptyKey,
  query,
  render,
}: TileProps<T>): React.JSX.Element {
  return (
    <Card noPadding className="flex h-full flex-col" data-testid={`tile-${testId}`}>
      <div className="flex items-center justify-between gap-2 border-b border-border py-2 pl-4 pr-2">
        <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">{translate(titleKey)}</span>
        </h2>
        <Link
          href={href}
          title={translate(linkLabelKey)}
          className="shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="sr-only">{translate(linkLabelKey)}</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </div>
      <div className="flex-1 px-4 py-3">
        <TileState query={query} emptyKey={emptyKey} render={render} />
      </div>
    </Card>
  );
}

function TileState<T>({
  query,
  emptyKey,
  render,
}: {
  query: UseQueryResult<T, Error>;
  emptyKey: MessageKey;
  render: (data: T) => React.ReactNode;
}): React.JSX.Element {
  if (query.isPending) {
    return (
      <div aria-busy="true">
        <span className="sr-only">{translate("overview.loading")}</span>
        <SkeletonBlock lines={3} />
      </div>
    );
  }
  if (query.isError) {
    return <TileUnavailable status={endpointStatus(query.error)} />;
  }
  const data = query.data as T;
  if (isEmptyResult(data)) {
    return <EmptyState title={translate(emptyKey)} />;
  }
  return <>{render(data)}</>;
}

function endpointStatus(error: Error): number {
  return error instanceof EndpointError ? error.status : 0;
}

/** Lists and `{ usage: [] }` or `{ flows: [] }` style payloads count as empty. */
function isEmptyResult(data: unknown): boolean {
  if (Array.isArray(data)) return data.length === 0;
  const { usage, flows } = (data ?? {}) as { usage?: unknown; flows?: unknown };
  if (Array.isArray(usage)) return usage.length === 0;
  if (Array.isArray(flows)) return flows.length === 0;
  return data === undefined || data === null;
}

function TileUnavailable({ status }: { status: number }): React.JSX.Element {
  const titleKey: MessageKey =
    status === 401 || status === 403
      ? "overview.unauthorized"
      : status === 404
        ? "overview.notDeployed"
        : "overview.unreachable";
  return (
    <EmptyState
      title={translate(titleKey)}
      description={translate("overview.unavailableHint", {
        status:
          status === 0 ? translate("overview.unavailableNoStatus") : String(status),
      })}
    />
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function OverviewPage(): React.JSX.Element {
  const { token, ready, isAuthenticated } = useAuth();
  const base = {
    enabled: ready && isAuthenticated,
    refetchInterval: REFRESH_INTERVAL_MS,
  };

  const readiness = useQuery<ReadinessResponse>({
    ...base,
    queryKey: ["overview", "readiness"],
    queryFn: () => getJson<ReadinessResponse>("/health/ready", token),
  });
  const approvals = useQuery<PendingApproval[]>({
    ...base,
    queryKey: ["overview", "approvals"],
    queryFn: () =>
      getJson<{ pending: PendingApproval[] }>("/monitoring/approvals", token).then(
        (d) => d.pending ?? [],
      ),
  });
  const posture = useQuery<PostureReport>({
    ...base,
    queryKey: ["overview", "posture"],
    queryFn: () => getJson<PostureReport>("/monitoring/posture", token),
  });
  const flowHealth = useQuery<FlowHealthReport>({
    ...base,
    queryKey: ["overview", "flowHealth"],
    queryFn: () =>
      getJson<Partial<FlowHealthReport>>("/monitoring/flow-health", token).then((d) => ({
        flows: d.flows ?? [],
        loadFailures: d.loadFailures ?? [],
      })),
  });
  const providers = useQuery<ProvidersReport>({
    ...base,
    queryKey: ["overview", "providers"],
    queryFn: () => getJson<ProvidersReport>("/monitoring/providers", token),
  });
  const mcp = useQuery<McpServer[]>({
    ...base,
    queryKey: ["overview", "mcp"],
    queryFn: () =>
      getJson<{ servers: McpServer[] }>("/mcp/servers", token).then(
        (d) => d.servers ?? [],
      ),
  });
  const agents = useQuery<AgentInventory["agents"]>({
    ...base,
    queryKey: ["overview", "agents"],
    queryFn: () => getJson<AgentInventory>("/monitoring/agents", token).then((d) => d.agents),
  });
  const failures = useQuery<FailureWindow>({
    ...base,
    queryKey: ["overview", "failures"],
    queryFn: () => getJson<FailureWindow>("/monitoring/failure-attribution?limit=200", token),
  });
  const usage = useQuery<UsageResponse>({
    ...base,
    queryKey: ["overview", "usage"],
    queryFn: () => getJson<UsageResponse>("/monitoring/usage?limit=5", token),
  });

  return (
    <PageShell
      page="/overview"
      title={translate("overview.title")}
      description={translate("overview.subtitle")}
    >
      <Attention
        sources={[readiness, approvals, agents, failures, posture, flowHealth, providers, mcp]}
        items={[
          {
            href: "/flows?tab=health",
            key: "overview.attention.notReady",
            count: readiness.data?.status === "not_ready" ? 1 : 0,
            urgent: true,
          },
          { href: "/approvals", key: "overview.attention.approvals", count: approvals.data?.length ?? 0 },
          {
            href: "/flows?tab=health",
            key: "overview.attention.loadFailures",
            count: flowHealth.data?.loadFailures.length ?? 0,
            urgent: true,
          },
          {
            href: "/providers",
            key: "overview.attention.providers",
            count: providers.data?.providers.filter((p) => p.status?.state === "open").length ?? 0,
            urgent: true,
          },
          {
            href: "/mcp",
            key: "overview.attention.mcp",
            count: mcp.data?.filter((s) => s.status === "error").length ?? 0,
            urgent: true,
          },
          {
            href: "/agents",
            key: "overview.attention.agents",
            count: agents.data?.filter((a) => a.verdict === "fail").length ?? 0,
            urgent: true,
          },
          { href: "/failures", key: "overview.attention.failures", count: failures.data?.window.candidates ?? 0 },
          {
            href: "/posture",
            key: "overview.attention.posture",
            count: posture.data?.summary?.fail ?? 0,
            urgent: true,
          },
        ]}
      />

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <ReadinessTile query={readiness} />
        <ApprovalsTile query={approvals} />
        <AgentsTile query={agents} />
        <FailuresTile query={failures} />
        <PostureTile query={posture} />
        <FlowHealthTile query={flowHealth} />
        <ProvidersTile query={providers} />
        <McpTile query={mcp} />
      </div>

      <UsageTile query={usage} />
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// What needs a person now, taken from the same answers the tiles show
// ---------------------------------------------------------------------------

interface AttentionItem {
  href: string;
  key: MessageKey;
  count: number;
  /** Something is broken, as opposed to waiting. */
  urgent?: boolean;
}

function Attention({
  items,
  sources,
}: {
  items: AttentionItem[];
  sources: UseQueryResult<unknown, Error>[];
}): React.JSX.Element | null {
  const open = items
    .filter((i) => i.count > 0)
    .sort((a, b) => Number(b.urgent ?? false) - Number(a.urgent ?? false));
  // "All clear" needs every answer; a source that failed is no good news.
  if (open.length === 0 && sources.some((s) => s.isPending)) return null;
  const unread = sources.filter((s) => s.isError).length;
  return (
    <section
      aria-label={translate("overview.attention.title")}
      data-testid="attention"
      className="rounded-lg border border-border bg-card p-4 shadow-sm"
    >
      {open.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-foreground">
          {unread === 0 && <CircleCheck className="h-4 w-4 text-success" aria-hidden="true" />}
          {unread === 0
            ? translate("overview.attention.none")
            : translate("overview.attention.unknown", { count: unread })}
        </p>
      ) : (
        <>
          <h2 className="mb-3 text-sm font-semibold">{translate("overview.attention.title")}</h2>
          <ul className="flex flex-wrap gap-2">
            {open.map((i) => (
              <li key={i.key}>
                <Link
                  href={i.href}
                  className={[
                    "inline-flex min-h-9 items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium transition-colors hover:border-accent",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    i.urgent
                      ? "border-danger-border bg-danger-soft text-danger"
                      : "border-warning-border bg-warning-soft text-warning",
                  ].join(" ")}
                >
                  {translate(i.key, { count: i.count })}
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Tiles
// ---------------------------------------------------------------------------

const DEPENDENCY_VARIANT: Record<DependencyStatus, BadgeVariant> = {
  ok: "success",
  degraded: "warning",
  unavailable: "destructive",
  unconfigured: "secondary",
};

function ReadinessTile({
  query,
}: {
  query: UseQueryResult<ReadinessResponse, Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="readiness"
      titleKey="overview.readiness.title"
      icon={Activity}
      href="/flows?tab=health"
      linkLabelKey="overview.readiness.link"
      emptyKey="overview.readiness.empty"
      query={query}
      render={(data) => {
        const entries = Object.entries(data.checks ?? {});
        const failing = entries.filter(
          ([, check]) =>
            check.status === "unavailable" || check.status === "degraded",
        );
        return (
          <div className="flex flex-col gap-2">
            <div>
              <Badge variant={data.status === "ready" ? "success" : "destructive"}>
                {translate(
                  data.status === "ready"
                    ? "overview.readiness.ready"
                    : "overview.readiness.notReady",
                )}
              </Badge>
            </div>
            {entries.length > 0 ? (
              <ul className="flex flex-wrap gap-1.5">
                {entries.map(([name, check]) => (
                  <li key={name}>
                    <Badge variant={DEPENDENCY_VARIANT[check.status] ?? "secondary"}>
                      {name}
                    </Badge>
                  </li>
                ))}
              </ul>
            ) : null}
            {failing.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                {translate("overview.readiness.failedHint", { count: failing.length })}
              </p>
            ) : null}
          </div>
        );
      }}
    />
  );
}

function ApprovalsTile({
  query,
}: {
  query: UseQueryResult<PendingApproval[], Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="approvals"
      titleKey="overview.approvals.title"
      icon={ShieldAlert}
      href="/approvals"
      linkLabelKey="overview.approvals.link"
      emptyKey="overview.approvals.empty"
      query={query}
      render={(pending) => (
        <div className="flex flex-col gap-2">
          <div>
            <Badge variant={pending.length > 0 ? "warning" : "success"}>
              {translate("overview.approvals.count", { count: pending.length })}
            </Badge>
          </div>
          <ul className="flex flex-col gap-1.5">
            {pending.slice(0, 4).map((approval) => (
              <li
                key={approval.id}
                data-testid="approval-row"
                className="flex items-baseline justify-between gap-2"
              >
                <code className="truncate text-xs">{approval.tool}</code>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {formatAge(approval.requestedAt)}
                </span>
              </li>
            ))}
          </ul>
          {pending.length > 4 ? (
            <p className="text-xs text-muted-foreground">
              {translate("overview.more", { count: pending.length - 4 })}
            </p>
          ) : null}
        </div>
      )}
    />
  );
}

const POSTURE_VARIANT: Record<PostureReport["status"], BadgeVariant> = {
  ok: "success",
  warn: "warning",
  fail: "destructive",
};

function PostureTile({
  query,
}: {
  query: UseQueryResult<PostureReport, Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="posture"
      titleKey="overview.posture.title"
      icon={ShieldCheck}
      href="/posture"
      linkLabelKey="overview.posture.link"
      emptyKey="overview.posture.empty"
      query={query}
      render={(report) => (
        <div className="flex flex-col gap-2">
          <div>
            <Badge variant={POSTURE_VARIANT[report.status] ?? "secondary"}>
              {translate(`overview.posture.state.${report.status}`)}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            {translate("overview.posture.summary", {
              ok: report.summary?.ok ?? 0,
              warn: report.summary?.warn ?? 0,
              fail: report.summary?.fail ?? 0,
            })}
          </p>
          {report.operationalProfile ? (
            <p className="text-xs text-muted-foreground">
              {translate("overview.posture.profile", {
                profile: report.operationalProfile,
              })}
            </p>
          ) : null}
        </div>
      )}
    />
  );
}

function AgentsTile({
  query,
}: {
  query: UseQueryResult<AgentInventory["agents"], Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="agents"
      titleKey="overview.agents.title"
      icon={Bot}
      href="/agents"
      linkLabelKey="overview.agents.link"
      emptyKey="agents.empty"
      query={query}
      render={(agents) => (
        <div className="flex flex-col gap-2">
          <p className="text-2xl font-semibold tabular-nums">{agents.length}</p>
          <ul className="flex flex-wrap gap-1.5">
            {(["fail", "warn", "ok"] as const).map((verdict) => {
              const count = agents.filter((a) => a.verdict === verdict).length;
              return count === 0 ? null : (
                <li key={verdict}>
                  <Badge variant={CHECK_VARIANT[verdict]}>
                    {translate(CHECK_STATUS_KEY[verdict])}: {count}
                  </Badge>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    />
  );
}

function FailuresTile({
  query,
}: {
  query: UseQueryResult<FailureWindow, Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="failures"
      titleKey="overview.failures.title"
      icon={AlertTriangle}
      href="/failures"
      linkLabelKey="overview.failures.link"
      emptyKey="failures.empty"
      query={query}
      render={({ window, summary }) => (
        <div className="flex flex-col gap-2">
          <p className="text-2xl font-semibold tabular-nums">{window.candidates}</p>
          <p className="text-xs text-muted-foreground">
            {translate("failures.scanned", { count: window.traces_scanned })}
          </p>
          <ul className="flex flex-col gap-1 text-xs">
            {[...summary]
              .sort((a, b) => b.executions - a.executions)
              .slice(0, 3)
              .map((s) => (
                <li key={s.flowId} className="flex justify-between gap-2">
                  <span className="truncate">{s.flowId}</span>
                  <span className="tabular-nums text-muted-foreground">{s.executions}</span>
                </li>
              ))}
          </ul>
        </div>
      )}
    />
  );
}

function FlowHealthTile({
  query,
}: {
  query: UseQueryResult<FlowHealthReport, Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="flow-health"
      titleKey="overview.flowHealth.title"
      icon={Workflow}
      href="/flows?tab=health"
      linkLabelKey="overview.flowHealth.link"
      emptyKey="overview.flowHealth.empty"
      query={query}
      render={({ flows }) => (
        <div className="flex flex-col gap-2">
          <ul className="flex flex-col gap-1.5">
            {flows.slice(0, 5).map((flow) => (
              <li
                key={`${flow.source}-${flow.id}`}
                data-testid="flow-row"
                className="flex items-baseline justify-between gap-2"
              >
                <span className="truncate">
                  {flow.id}
                  {flow.version ? (
                    <span className="text-xs text-muted-foreground">
                      {" "}
                      · v{flow.version}
                    </span>
                  ) : null}
                </span>
                <Badge variant={flow.shadowsFile ? "warning" : "secondary"}>
                  {translate(`overview.flowHealth.source.${flow.source}`)}
                </Badge>
              </li>
            ))}
          </ul>
          {flows.length > 5 ? (
            <p className="text-xs text-muted-foreground">
              {translate("overview.more", { count: flows.length - 5 })}
            </p>
          ) : null}
        </div>
      )}
    />
  );
}

function ProvidersTile({
  query,
}: {
  query: UseQueryResult<ProvidersReport, Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="providers"
      titleKey="overview.providers.title"
      icon={Cpu}
      href="/providers"
      linkLabelKey="overview.providers.link"
      emptyKey="overview.providers.empty"
      query={query}
      render={(report) => {
        const providers = report.providers ?? [];
        if (providers.length === 0) {
          return <EmptyState title={translate("overview.providers.empty")} />;
        }
        return (
          <div className="flex flex-col gap-2">
            <ul className="flex flex-col gap-1.5">
              {providers.slice(0, 5).map((provider) => {
                const variant: BadgeVariant = !provider.configured
                  ? "secondary"
                  : provider.status?.state === "open"
                    ? "destructive"
                    : "success";
                const stateKey = !provider.configured
                  ? "overview.providers.state.notConfigured"
                  : provider.status?.state === "open"
                    ? "overview.providers.state.open"
                    : "overview.providers.state.available";
                return (
                  <li
                    key={provider.name}
                    data-testid="provider-row"
                    className="flex items-baseline justify-between gap-2"
                  >
                    <span className="truncate">{provider.name}</span>
                    <Badge variant={variant}>{translate(stateKey)}</Badge>
                  </li>
                );
              })}
            </ul>
            {report.global ? (
              <p className="text-xs text-muted-foreground">
                {translate("overview.providers.global", {
                  active: report.global.activeExecutions,
                  queued: report.global.queueDepth,
                })}
              </p>
            ) : null}
          </div>
        );
      }}
    />
  );
}

const MCP_VARIANT: Record<McpServer["status"], BadgeVariant> = {
  connected: "success",
  disconnected: "secondary",
  error: "destructive",
};

function McpTile({
  query,
}: {
  query: UseQueryResult<McpServer[], Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="mcp"
      titleKey="overview.mcp.title"
      icon={Plug}
      href="/mcp"
      linkLabelKey="overview.mcp.link"
      emptyKey="overview.mcp.empty"
      query={query}
      render={(servers) => (
        <ul className="flex flex-col gap-1.5">
          {servers.slice(0, 5).map((server) => (
            <li
              key={server.id}
              data-testid="mcp-row"
              className="flex items-baseline justify-between gap-2"
            >
              <span className="truncate">{server.name}</span>
              <Badge variant={MCP_VARIANT[server.status] ?? "secondary"}>
                {translate(`overview.mcp.state.${server.status}`)}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    />
  );
}

function UsageTile({
  query,
}: {
  query: UseQueryResult<UsageResponse, Error>;
}): React.JSX.Element {
  return (
    <Tile
      testId="usage"
      titleKey="overview.usage.title"
      icon={Coins}
      href="/cost"
      linkLabelKey="overview.usage.link"
      emptyKey="overview.usage.empty"
      query={query}
      render={(report) => (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="text-muted-foreground">
                <th scope="col" className="py-1 pr-3 font-medium">
                  {translate("overview.usage.col.flow")}
                </th>
                <th scope="col" className="py-1 pr-3 font-medium">
                  {translate("overview.usage.col.model")}
                </th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">
                  {translate("overview.usage.col.tokens")}
                </th>
                <th scope="col" className="py-1 pr-3 text-right font-medium">
                  {translate("overview.usage.col.cost")}
                </th>
                <th scope="col" className="py-1 text-right font-medium">
                  {translate("overview.usage.col.when")}
                </th>
              </tr>
            </thead>
            <tbody>
              {(report.usage ?? []).map((row) => (
                <tr key={row.execution_id} data-testid="usage-row">
                  <td className="max-w-[16rem] truncate py-1 pr-3">
                    <Link
                      href={`/traces?execution=${encodeURIComponent(row.execution_id)}`}
                      className="hover:underline"
                      title={row.flow_id}
                    >
                      {row.flow_id}
                    </Link>
                  </td>
                  <td className="py-1 pr-3 text-muted-foreground">
                    {row.model ?? "—"}
                  </td>
                  <td className="py-1 pr-3 text-right tabular-nums">
                    {row.total_tokens ?? 0}
                  </td>
                  <td className="py-1 pr-3 text-right tabular-nums">
                    {formatCurrency(row.cost ?? 0)}
                  </td>
                  <td className="py-1 text-right text-muted-foreground tabular-nums">
                    {formatAge(row.created_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    />
  );
}

/** Compact "3 minutes ago" style age, following the active locale. */
function formatAge(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  const rtf = new Intl.RelativeTimeFormat(getActiveLocale(), { numeric: "auto" });
  if (seconds < 60) return rtf.format(-seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return rtf.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return rtf.format(-hours, "hour");
  return rtf.format(-Math.round(hours / 24), "day");
}
