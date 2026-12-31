// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import AgentsPage from "../app/(dashboard)/agents/page";
import AgentSessionsPage from "../app/(dashboard)/agents/sessions/page";
import AuditPage from "../app/(dashboard)/audit/page";
import FailuresPage from "../app/(dashboard)/failures/page";
import KnowledgePage from "../app/(dashboard)/knowledge/page";
import { ConfirmProvider, ToastProvider } from "../lib/ui";
import type { AgentView } from "../types/agents";

const auth = { token: undefined as string | undefined, ready: true, isAuthenticated: true, role: "admin" };
vi.mock("../lib/auth/useAuth", () => ({ useAuth: () => auth }));

/** Answers by `METHOD path`, without the query; anything else is a 404. */
let answers: Record<string, unknown>;
const calls: string[] = [];

beforeEach(() => {
  auth.role = "admin";
  answers = {};
  calls.length = 0;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const key = `${init?.method ?? "GET"} ${url.pathname.replace(/^\/api\/backend/, "")}`;
    calls.push(`${key}${url.search}`);
    return key in answers
      ? Response.json(answers[key])
      : Response.json({ error: { message: "nope" } }, { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

function show(page: React.ReactNode): void {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <ConfirmProvider>{page}</ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const agent = (over: Partial<AgentView>): AgentView => ({
  flowId: "f",
  flowName: "Flow",
  nodeId: "n",
  label: "Agent",
  kind: "tool-agent",
  tools: [],
  delegates: [],
  delegatedBy: [],
  limits: { maxCost: "{{vars.budget}}" },
  observed: { runs: 0, errors: 0, toolCalls: 0, toolErrors: 0, refusedCalls: 0, tokens: 0, cost: 0 },
  checks: [],
  verdict: "ok",
  ...over,
});

describe("/agents", () => {
  beforeEach(() => {
    answers["GET /monitoring/agents"] = {
      generatedAt: "",
      window: { executions: 7, tenantScoped: false },
      agents: [
        agent({ label: "Calm", nodeId: "a" }),
        agent({
          label: "Risky",
          nodeId: "b",
          verdict: "fail",
          checks: [
            { id: "reliability", status: "fail", reason: "error_rate", value: 0.25 },
            { id: "from_the_future", status: "info", reason: "new_reason" },
          ],
        }),
      ],
    };
  });

  test("puts agents with problems first and says what is wrong", async () => {
    show(<AgentsPage />);
    const names = (await screen.findAllByRole("heading", { level: 2 })).map((h) => h.textContent);
    expect(names).toEqual(["Risky", "Calm"]);
    expect(screen.getByText("25% of the stored runs ended with an error.")).toBeInTheDocument();
  });

  test("filters by verdict and search", async () => {
    show(<AgentsPage />);
    fireEvent.click(await screen.findByRole("button", { name: /^OK/ }));
    expect(screen.queryByText("Risky")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz" } });
    expect(screen.getByText("No agent matches the filter")).toBeInTheDocument();
  });

  test("details show unresolved limits and checks this build does not know", async () => {
    show(<AgentsPage />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Details" }))[0] as HTMLElement);
    expect(screen.getByText("{{vars.budget}}")).toBeInTheDocument();
    expect(screen.getByText("from_the_future")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Reliability" })).toHaveAttribute("href", "/failures");
  });
});

describe("/agents/sessions", () => {
  const session = {
    id: "s1",
    agent: "coder",
    state: "active",
    created_at: "2026-02-01T12:00:00Z",
    expires_at: "2026-02-01T13:00:00Z",
    actions: { used: 1, pending: 0, limit: 5 },
    tainted: true,
    applied_changes: [],
    owner: "dev",
  };

  test("a runtime without external agents is explained, not an error", async () => {
    show(<AgentSessionsPage />);
    expect(await screen.findByText("Agent sessions are not enabled")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  test("ends a session only after confirmation", async () => {
    answers["GET /admin/agent-sessions"] = { profiles: [], sessions: [session] };
    answers["GET /admin/agent-sessions/s1"] = { ...session, action_log: [] };
    answers["DELETE /admin/agent-sessions/s1"] = { ...session, state: "closed" };
    show(<AgentSessionsPage />);
    fireEvent.click(await screen.findByRole("button", { name: /coder/ }));
    fireEvent.click(await screen.findByRole("button", { name: "End session" }));
    const dialog = await screen.findByRole("dialog");
    expect(calls.some((c) => c.startsWith("DELETE"))).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "End session" }));
    await waitFor(() => expect(calls).toContain("DELETE /admin/agent-sessions/s1"));
    expect(await screen.findByText("The session has ended.")).toBeInTheDocument();
  });

  test("a viewer can look but not end", async () => {
    auth.role = "viewer";
    answers["GET /admin/agent-sessions"] = { profiles: [], sessions: [session] };
    answers["GET /admin/agent-sessions/s1"] = { ...session, action_log: [] };
    show(<AgentSessionsPage />);
    fireEvent.click(await screen.findByRole("button", { name: /coder/ }));
    expect(await screen.findByRole("button", { name: "End session" })).toBeDisabled();
  });
});

describe("/failures", () => {
  test("names the cause and asks a model only on request", async () => {
    answers["GET /monitoring/failure-attribution"] = {
      window: { traces_scanned: 9, candidates: 1, returned: 1 },
      executions: [
        {
          execution_id: "e1",
          flow_id: "f",
          started_at: "2026-02-01T12:00:00Z",
          attribution: { class: "unknown", evidence: [] },
        },
      ],
      summary: [
        { flowId: "f", executions: 1, classes: [{ class: "unknown", count: 1, share: 1, exampleExecutionIds: [] }] },
      ],
    };
    show(<FailuresPage />);
    expect((await screen.findAllByText("Unknown")).length).toBe(2);
    expect(calls.some((c) => c.includes("refine"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Explain unclassified/ }));
    await waitFor(() => expect(calls.some((c) => c.includes("refine=true"))).toBe(true));
  });
});

describe("/audit", () => {
  test("is not requested without the admin role", async () => {
    auth.role = "operator";
    show(<AuditPage />);
    expect(screen.getByText(/only visible to administrators/)).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  test("filters and reports a broken chain", async () => {
    answers["GET /monitoring/audit"] = { entries: [] };
    answers["GET /monitoring/audit/verify"] = {
      valid: false,
      checked: 4,
      brokenAt: { id: 3, reason: "hash_mismatch" },
    };
    show(<AuditPage />);
    fireEvent.change(screen.getByLabelText("Action starts with"), { target: { value: "flows." } });
    fireEvent.click(screen.getByRole("button", { name: "Filter" }));
    await waitFor(() => expect(calls).toContain("GET /monitoring/audit?action=flows.&limit=100"));
    fireEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("broken at entry 3 (hash_mismatch)");
  });
});
describe("/knowledge", () => {
  test("is not requested without the operator role", () => {
    auth.role = "viewer";
    show(<KnowledgePage />);
    expect(screen.getByText(/only visible to operators and administrators/)).toBeInTheDocument();
    expect(calls).toEqual([]);
  });
  test("an operator gets the knowledge view", () => {
    auth.role = "operator";
    show(<KnowledgePage />);
    expect(screen.queryByText(/only visible to operators and administrators/)).not.toBeInTheDocument();
  });
});
