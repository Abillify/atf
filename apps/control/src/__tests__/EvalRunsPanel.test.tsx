// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { describe, test, expect, vi, afterEach } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EvalRunsPanel } from "../components/EvalRunsPanel";

vi.mock("../lib/auth/useAuth", () => ({
  useAuth: () => ({ token: "test-token", ready: true, isAuthenticated: true, role: "operator" }),
}));

function renderWithQueryClient(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

function mockFetchOnce(body: unknown, ok = true): void {
  global.fetch = vi.fn(async () =>
    Response.json(body, { status: ok ? 200 : 500 }),
  ) as unknown as typeof fetch;
}

const sampleRun = {
  id: "eval-1",
  name: "helpdesk-dataset",
  source: "ci" as const,
  recordedAt: "2025-01-01T00:00:00Z",
  report: {
    name: "helpdesk-dataset",
    total: 10,
    passed: 9,
    failed: 1,
    passRate: 0.9,
    totalCost: 0.001234,
    avgLatencyMs: 420,
    avgScore: 0.87,
    cases: [
      {
        id: "case-1",
        flow: "helpdesk",
        passed: false,
        latencyMs: 500,
        cost: 0.0002,
        responseText: "wrong answer",
        assertions: [
          {
            assertion: { type: "contains" },
            passed: false,
            detail: 'expected text to contain "Paris"',
          },
        ],
      },
    ],
  },
};

describe("EvalRunsPanel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("shows a loading state, then the fetched run", async () => {
    mockFetchOnce({ runs: [sampleRun] });
    renderWithQueryClient(<EvalRunsPanel />);

    await waitFor(() =>
      expect(screen.getByText("helpdesk-dataset")).toBeInTheDocument(),
    );
    expect(screen.getByText("90.0% (9/10)")).toBeInTheDocument();
    expect(screen.getByText("87%")).toBeInTheDocument();
    expect(screen.getByText("ci")).toBeInTheDocument();
  });

  test("shows an empty state when there are no runs", async () => {
    mockFetchOnce({ runs: [] });
    renderWithQueryClient(<EvalRunsPanel />);
    await waitFor(() =>
      expect(screen.getByText(/No eval runs recorded yet/)).toBeInTheDocument(),
    );
  });

  test("shows an error state when the fetch fails", async () => {
    mockFetchOnce({}, false);
    renderWithQueryClient(<EvalRunsPanel />);
    await waitFor(() =>
      expect(screen.getByText(/Failed to load eval runs/)).toBeInTheDocument(),
    );
  });

  test("expands a run row to reveal failed-case detail", async () => {
    mockFetchOnce({ runs: [sampleRun] });
    renderWithQueryClient(<EvalRunsPanel />);
    await waitFor(() =>
      expect(screen.getByText("helpdesk-dataset")).toBeInTheDocument(),
    );

    // Failed-case detail is not shown until the row is expanded.
    expect(screen.queryByText(/case-1/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("helpdesk-dataset"));
    expect(screen.getByText(/case-1/)).toBeInTheDocument();
    expect(
      screen.getByText(/expected text to contain "Paris"/),
    ).toBeInTheDocument();
  });

  test("runs the chosen saved cases against the chosen flows", async () => {
    const posted: unknown[] = [];
    global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posted.push(JSON.parse(String(init.body)));
        return Response.json({ run: { id: "m1" } }, { status: 202 });
      }
      if (String(url).endsWith("/flows")) return Response.json({ flows: [{ id: "a", name: "A" }, { id: "b", name: "B" }] });
      if (String(url).includes("/eval/cases")) {
        return Response.json({
          cases: [
            { id: "c1", flowId: "a", prompt: "One", expected: "1" },
            { id: "c2", flowId: "a", prompt: "Two", assert: [{ type: "maxCost", value: 1 }] },
          ],
        });
      }
      return Response.json({ runs: [] });
    }) as unknown as typeof fetch;
    renderWithQueryClient(<EvalRunsPanel />);
    const start = () => fireEvent.click(screen.getByRole("button", { name: /Start comparison/ }));

    fireEvent.click(await screen.findByRole("checkbox", { name: /^A/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^B/ }));
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent("Select at least one test case.");
    expect(posted).toEqual([]);

    fireEvent.click(await screen.findByRole("checkbox", { name: /Two/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Count as evaluation/ }));
    start();
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({
      flows: ["a", "b"],
      record: true,
      tasks: [{ id: "c2", prompt: "Two", assert: [{ type: "maxCost", value: 1 }] }],
    });
  });

  test("ranks the flows of a comparison, the best first", async () => {
    const cell = (id: string, flowId: string, passed: boolean) => ({
      id, taskId: "t", flowId, passed, status: "completed", score: passed ? 1 : 0, latencyMs: 100, cost: 0, traceAvailable: false,
    });
    const run = {
      id: "m1", name: "Models", status: "completed", createdAt: "2026-01-01T00:00:00Z", total: 2, completed: 2, failed: 0,
      tasks: [{ id: "t", prompt: "Q", assert: [{ type: "toolCalled", name: "crm/search" }] }],
      flows: ["weak", "strong"],
      cells: [cell("1", "weak", false), cell("2", "strong", true)],
    };
    global.fetch = vi.fn(async (url: string) =>
      Response.json(String(url).includes("matrix-runs/") ? { run } : String(url).includes("matrix-runs") ? { runs: [run] } : {}),
    ) as unknown as typeof fetch;
    const { container } = renderWithQueryClient(<EvalRunsPanel />);
    const details = (await screen.findByText("Models")).closest("details") as HTMLDetailsElement;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await screen.findByText("Calls crm/search");
    const rows = [...container.querySelectorAll("details tbody tr")].map((r) => r.textContent);
    expect(rows[0]).toContain("strong1/1");
    expect(rows[1]).toContain("weak0/1");
  });
});
