"use client";
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * /mcp — MCP server + tools + tool-authz management (Req. 13.5).
 *
 * Lists registered MCP servers and their tool authorizations via GET /mcp/servers.
 */

import { useAuth } from "../../../lib/auth/useAuth";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { backendUrl } from "../../../lib/backend-url";
import { authFetch } from "../../../lib/auth-fetch";
import { useCanWrite } from "../../../lib/auth/useCanWrite";
import { json } from "../../../lib/control-api";
import { Badge, Button, useToast } from "../../../lib/ui";
import type { BadgeVariant } from "../../../lib/ui";
import { translate } from "../../../lib/i18n";
import { PageShell } from "../../../components/PageShell";
import { PageTabs } from "../../../components/PageTabs";
import { ServiceLinksPanel } from "../../../components/ServiceLinksPanel";

interface McpTool {
  name: string;
  description: string;
  authorized: boolean;
}

interface McpServer {
  id: string;
  name: string;
  url: string;
  transport?: string;
  status: "connected" | "disconnected" | "error";
  error?: string;
  tools: McpTool[];
}

function fetchMcpServers(token: string | undefined): Promise<McpServer[]> {
  return authFetch(backendUrl("/mcp/servers"), token).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json() as Promise<{ servers: McpServer[] }>;
  }).then((d) => d.servers);
}

const STATUS_VARIANT: Record<McpServer["status"], BadgeVariant> = {
  connected: "success",
  disconnected: "secondary",
  error: "destructive",
};

function McpServersPanel() {
  // isAuthenticated instead of !!token: also loads with AUTHN_MODE=disabled (no
  // token; the backend serves the operator plane anonymously). authFetch omits
  // the Authorization header for an undefined token.
  const { token, ready, isAuthenticated } = useAuth();

  const {
    data: servers = [],
    isLoading,
    error,
  } = useQuery<McpServer[], Error>({
    queryKey: ["mcp", "servers"],
    queryFn: () => fetchMcpServers(token),
    enabled: ready && isAuthenticated,
  });

  const gate = useCanWrite("admin");
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const reconnect = useMutation({
    mutationFn: (id: string) =>
      json<{ tools: string[] }>(`/mcp/${encodeURIComponent(id)}/reconnect`, {
        target: "backend",
        token,
        method: "POST",
      }),
    onSuccess: ({ tools }, id) =>
      addToast({
        title: translate("mcp.reconnected", { server: id, count: tools.length }),
        variant: "success",
      }),
    onError: (e: Error) => addToast({ title: e.message, variant: "destructive" }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["mcp", "servers"] }),
  });

  return (
    <>
      {isLoading && (
        <div
          className="flex items-center gap-2 text-sm text-muted-foreground"
          aria-busy="true"
        >
          <div className="h-4 w-4 animate-spin rounded-full border-2 border-accent border-t-transparent" />
          {translate("mcp.loadingMCPServers2")}
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-md bg-danger-soft p-4 text-sm text-danger"
        >
          {translate("mcp.failedToLoadMCPServers", { message: error.message })}
        </div>
      )}

      {!isLoading && !error && servers.length === 0 && (
        <div className="rounded-lg border border-dashed border-border bg-card py-12 text-center text-muted-foreground">
          {translate("mcp.noMCPServersRegistered")}
        </div>
      )}

      <div className="space-y-4">
        {servers.map((server) => (
          <div
            key={server.id}
            className="rounded-lg border border-border bg-card shadow-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
              <div>
                <span className="font-medium text-foreground">
                  {server.name}
                </span>
                <code className="ml-2 text-xs text-muted-foreground">
                  {server.transport !== undefined ? `${server.transport} · ` : ""}
                  {server.url}
                </code>
              </div>
              <div className="flex items-center gap-2">
                <Badge variant={STATUS_VARIANT[server.status]}>
                  {translate(`overview.mcp.state.${server.status}`)}
                </Badge>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!gate.allowed || reconnect.isPending}
                  title={gate.title}
                  loading={reconnect.isPending && reconnect.variables === server.id}
                  onClick={() => reconnect.mutate(server.id)}
                >
                  {translate("mcp.reconnect")}
                </Button>
              </div>
            </div>
            <div className="p-4">
              {server.error !== undefined && (
                <p role="alert" className="mb-3 break-words text-sm text-danger">
                  {server.error}
                </p>
              )}
              <p className="mb-2 text-xs font-medium text-muted-foreground uppercase tracking-wide">
                {translate("mcp.tools")}
              </p>
              {server.tools.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {translate("mcp.noToolsRegistered")}
                </p>
              )}
              <div className="space-y-1">
                {server.tools.map((tool) => (
                  <div
                    key={tool.name}
                    className="flex items-center justify-between rounded px-2 py-1 hover:bg-muted"
                  >
                    <div>
                      <span className="text-sm font-medium text-foreground">
                        {tool.name}
                      </span>
                      {tool.description && (
                        <span className="ml-2 text-xs text-muted-foreground">
                          {tool.description}
                        </span>
                      )}
                    </div>
                    <span
                      className={`text-xs font-medium ${tool.authorized ? "text-success" : "text-danger"}`}
                    >
                      {tool.authorized ? translate("mcp.authorized") : translate("mcp.blocked")}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

export default function McpPage() {
  return (
    <PageShell page="/mcp">
      <PageTabs
        page="/mcp"
        panels={{ servers: () => <McpServersPanel />, services: () => <ServiceLinksPanel /> }}
      />
    </PageShell>
  );
}
