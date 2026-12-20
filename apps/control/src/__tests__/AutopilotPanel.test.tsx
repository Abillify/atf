// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, test, expect, vi, afterEach } from "vitest";
import { AutopilotPanel } from "../components/AutopilotPanel";

const auth = vi.hoisted(() => ({
  current: {
    token: "test-token" as string | undefined,
    ready: true,
    isAuthenticated: true,
  },
}));

vi.mock("../lib/auth/useAuth", () => ({
  useAuth: () => auth.current,
}));

function mockFetchSequence(
  responses: Array<{ ok?: boolean; status?: number; body: unknown }>,
): void {
  let call = 0;
  global.fetch = vi.fn().mockImplementation(() => {
    const r = responses[Math.min(call, responses.length - 1)];
    call++;
    return Promise.resolve({
      ok: r.ok ?? true,
      status: r.status ?? ((r.ok ?? true) ? 200 : 500),
      json: async () => r.body,
    });
  }) as unknown as typeof fetch;
}

// Req 9.2: the panel uses TanStack Query; every test gets a fresh client
// (retry:false so error cases run without backoff).
function renderPanel(ui: React.ReactElement): void {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

describe("AutopilotPanel — governance display", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    auth.current = { token: "test-token", ready: true, isAuthenticated: true };
  });

  test("shows human-approval-required badge and drift-guard window", async () => {
    mockFetchSequence([
      { body: { runs: [] } },
      {
        body: {
          config: {
            requireHumanApproval: true,
            maxAutoPromotionsPerWindow: 3,
            driftWindowMs: 86_400_000,
          },
        },
      },
    ]);
    renderPanel(<AutopilotPanel />);
    await waitFor(() =>
      expect(screen.getByText("Human approval required")).toBeInTheDocument(),
    );
    expect(screen.getByText(/max 3 automatic canary release\(s\) \/ 24h/)).toBeInTheDocument();
  });

  test("shows the automatic-canary badge when governance is relaxed", async () => {
    mockFetchSequence([
      { body: { runs: [] } },
      {
        body: {
          config: {
            requireHumanApproval: false,
            maxAutoPromotionsPerWindow: 5,
            driftWindowMs: 43_200_000,
          },
        },
      },
    ]);
    renderPanel(<AutopilotPanel />);
    await waitFor(() =>
      expect(screen.getByText("Automatic canary enabled")).toBeInTheDocument(),
    );
    expect(screen.getByText(/max 5 automatic canary release\(s\) \/ 12h/)).toBeInTheDocument();
  });

  test("does not render a governance badge when /autopilot/config fails", async () => {
    mockFetchSequence([{ body: { runs: [] } }, { ok: false, body: {} }]);
    renderPanel(<AutopilotPanel />);
    await waitFor(() =>
      expect(
        screen.getByText(/No autopilot runs yet/),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("Human approval required")).not.toBeInTheDocument();
    expect(screen.queryByText("Automatic canary enabled")).not.toBeInTheDocument();
  });

  test("loads without a token when operator auth is open (AUTHN_MODE=disabled)", async () => {
    auth.current = { token: undefined, ready: true, isAuthenticated: true };
    mockFetchSequence([{ body: { runs: [] } }, { ok: false, body: {} }]);
    renderPanel(<AutopilotPanel />);
    await waitFor(() =>
      expect(screen.getByText(/No autopilot runs yet/)).toBeInTheDocument(),
    );
    const init = vi.mocked(global.fetch).mock.calls[0][1] as RequestInit;
    // lib/control-api passes a Headers instance; without a token no
    // Authorization header may be set.
    const headers = init.headers as Headers;
    expect(headers).toBeInstanceOf(Headers);
    expect(headers.get("Authorization")).toBeNull();
    expect([...headers.entries()]).toEqual([]);
  });

  test("explains why autopilot is unavailable instead of loading forever", async () => {
    mockFetchSequence([
      {
        ok: false,
        status: 503,
        body: { error: { message: "Autopilot requires RED_TEAM_ENABLED=true." } },
      },
    ]);
    renderPanel(<AutopilotPanel />);
    await waitFor(() =>
      expect(
        screen.getByText(/Autopilot requires RED_TEAM_ENABLED=true/),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Trigger" })).toBeDisabled();
  });

  test("offers a flow picker that follows the selected flow", () => {
    mockFetchSequence([{ body: { runs: [] } }]);
    renderPanel(
      <AutopilotPanel
        flowId="b"
        flows={[
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ]}
      />,
    );
    const picker = screen.getByRole("button", { name: "Flow for manual autopilot trigger" });
    expect(picker).toHaveTextContent("Beta (b)");
  });

  test("shows the host page's flow instead of another selector when fixed", () => {
    mockFetchSequence([{ body: { runs: [] } }]);
    renderPanel(<AutopilotPanel flowId="support-pii" fixedFlow />);
    expect(screen.queryByLabelText("Flow for manual autopilot trigger")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Flow ID for manual autopilot trigger")).not.toBeInTheDocument();
    expect(screen.getByText("support-pii")).toBeInTheDocument();
  });

  test("shows the canary version, and why a candidate was not released", async () => {
    const base = { flowId: "helpdesk", trigger: "manual", startedAt: new Date().toISOString(), status: "done" };
    mockFetchSequence([
      {
        body: {
          runs: [
            { ...base, id: "a", candidateVersion: 4, canaryRegistered: true },
            { ...base, id: "b", candidateVersion: 5, canaryGateReason: "no bench file" },
          ],
        },
      },
    ]);
    renderPanel(<AutopilotPanel />);
    await waitFor(() => expect(screen.getByText(/canary ↗ v4/)).toBeInTheDocument());
    expect(screen.getByText("Not released to canary: no bench file")).toBeInTheDocument();
    expect(screen.queryByText(/v5/)).not.toBeInTheDocument();
  });
});
