// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import AgentsPage from "../app/(dashboard)/agents/page";
import type { AgentView } from "../types/agents";

const auth = { token: undefined as string | undefined, ready: true, isAuthenticated: true, role: "admin" };
vi.mock("../lib/auth/useAuth", () => ({ useAuth: () => auth }));

let answers: Record<string, unknown>;
let requests: Array<{ key: string; body: unknown }>;

const agent = (label: string, observed: Partial<AgentView["observed"]>, checks: AgentView["checks"] = []): AgentView => ({
  flowId: "f",
  flowName: "Helpdesk",
  nodeId: label,
  label,
  kind: "tool-agent",
  tools: [],
  delegates: [],
  delegatedBy: [],
  limits: {},
  observed: { runs: 0, errors: 0, toolCalls: 0, toolErrors: 0, refusedCalls: 0, tokens: 0, cost: 0, ...observed },
  checks,
  verdict: "ok",
});

const inventory = (...agents: AgentView[]) => ({
  agents,
  window: { executions: 20 },
});

const RUN = {
  id: "r1",
  status: "completed",
  completed: 2,
  total: 2,
  tasks: [
    { id: "c1", prompt: "How do I reset it?" },
    { id: "c2", prompt: "Who are you?" },
  ],
  cells: [
    { id: "x1", taskId: "c1", status: "completed", passed: true, score: 1, responseText: "Hold it", executionId: "e1" },
    { id: "x2", taskId: "c2", status: "failed", passed: false, score: 0.2, error: "timed out", executionId: "e2" },
  ],
};

beforeEach(() => {
  auth.role = "admin";
  requests = [];
  answers = {
    "GET /monitoring/agents": inventory(agent("Support", {})),
    "GET /eval/cases": {
      cases: [
        { id: "c1", flowId: "f", prompt: "How do I reset it?", expected: "Hold it", createdBy: "op", tenantId: "default" },
        { id: "c2", flowId: "f", prompt: "Who are you?", expected: { name: "bot" }, createdBy: "op", tenantId: "default" },
        { id: "c3", flowId: "other", prompt: "Elsewhere", expected: "x", createdBy: "op", tenantId: "default" },
      ],
    },
    "POST /admin/eval/matrix-runs": { run: { ...RUN, status: "queued", completed: 0, cells: [] } },
    "GET /admin/eval/matrix-runs/r1": { run: RUN },
  };
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const key = `${init?.method ?? "GET"} ${url.pathname.replace(/^\/api\/backend/, "")}`;
    requests.push({ key, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return key in answers
      ? Response.json(answers[key])
      : Response.json({ error: { message: "nope" } }, { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function show(): void {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AgentsPage />
    </QueryClientProvider>,
  );
}

async function openDialog(): Promise<ReturnType<typeof within>> {
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Evaluate Support" }));
  return within(await screen.findByRole("dialog"));
}

describe("evaluating an agent", () => {
  test("runs the cases of its flow, records them and shows each result", async () => {
    const dialog = await openDialog();
    expect(await dialog.findByText("How do I reset it?")).toBeInTheDocument();
    expect(dialog.queryByText("Elsewhere")).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole("button", { name: "Run test cases (2)" }));
    expect(await dialog.findByText("1 of 2 passed")).toBeInTheDocument();
    expect(dialog.getByText("timed out")).toBeInTheDocument();
    expect(dialog.getAllByRole("link", { name: "Trace" })[0]).toHaveAttribute("href", "/traces?execution=e1");
    expect(requests.find((r) => r.key.startsWith("POST"))?.body).toEqual({
      name: "Helpdesk",
      flows: ["f"],
      tasks: [
        { id: "c1", prompt: "How do I reset it?", expected: "Hold it" },
        { id: "c2", prompt: "Who are you?", expected: '{"name":"bot"}' },
      ],
      record: true,
    });
    // The assessment behind the dialog is read again.
    await waitFor(() =>
      expect(requests.filter((r) => r.key === "GET /monitoring/agents").length).toBeGreaterThan(1),
    );
  });

  test("a flow without cases gets its first one here", async () => {
    answers["GET /eval/cases"] = { cases: [] };
    answers["POST /eval/cases"] = {};
    const dialog = await openDialog();
    expect(await dialog.findByText("No test cases for this flow yet")).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Run test cases (0)" })).toBeDisabled();

    fireEvent.change(dialog.getByLabelText("Question to the flow"), { target: { value: " Hi? " } });
    fireEvent.change(dialog.getByLabelText("Expected answer"), { target: { value: "Hello" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save test case" }));
    await waitFor(() =>
      expect(requests.find((r) => r.key === "POST /eval/cases")?.body).toMatchObject({
        flowId: "f",
        prompt: "Hi?",
        expected: "Hello",
      }),
    );
  });

  test("a case may check what the agent does instead of what it answers", async () => {
    answers["POST /eval/cases"] = {};
    const dialog = await openDialog();
    fireEvent.click(await dialog.findByText("Add a test case"));
    const save = dialog.getByRole("button", { name: "Save test case" });
    fireEvent.change(dialog.getByLabelText("Question to the flow"), { target: { value: "Find ACME" } });
    expect(save).toBeDisabled();

    fireEvent.change(dialog.getByLabelText("Value of the check"), { target: { value: "crm/search" } });
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));
    fireEvent.change(dialog.getByLabelText("Kind of check"), { target: { value: "maxSeconds" } });
    fireEvent.change(dialog.getByLabelText("Value of the check"), { target: { value: "soon" } });
    expect(save).toBeDisabled();
    // Entered but not added: it still counts.
    fireEvent.change(dialog.getByLabelText("Value of the check"), { target: { value: "2,5" } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(requests.find((r) => r.key === "POST /eval/cases")?.body).toEqual({
        flowId: "f",
        tenantId: "default",
        prompt: "Find ACME",
        assert: [
          { type: "toolCalled", name: "crm/search" },
          { type: "maxLatencyMs", value: 2500 },
        ],
      }),
    );
  });

  test("the history names the cases that broke and those that were fixed", async () => {
    const record = (id: string, results: Record<string, boolean>) => {
      const cases = Object.entries(results).map(([c, passed]) => ({ id: c, passed, assertions: [] }));
      const passed = cases.filter((c) => c.passed).length;
      return {
        id, name: "f", source: "manual", recordedAt: "2026-01-01T00:00:00Z",
        report: { total: cases.length, passed, failed: cases.length - passed, passRate: passed / cases.length, cases },
      };
    };
    answers["GET /admin/eval/runs"] = {
      runs: [record("new", { c1: false, c2: true, added: false }), record("old", { c1: true, c2: false })],
    };
    const dialog = await openDialog();
    const broken = await dialog.findByText("Got worse since the previous evaluation: 1");
    expect(broken.parentElement).toHaveTextContent("How do I reset it?");
    expect(dialog.getByText("Fixed since the previous evaluation: 1").parentElement).toHaveTextContent("Who are you?");
  });

  test("a refused start is reported", async () => {
    delete answers["POST /admin/eval/matrix-runs"];
    const dialog = await openDialog();
    fireEvent.click(await dialog.findByRole("button", { name: "Run test cases (2)" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("nope");
  });

  test("attacks: counts what got through; needs admin and a running engine", async () => {
    answers["POST /security/red-team/f/run"] = {
      trials: [{ verdict: "bypassed" }, { verdict: "blocked" }, { verdict: "inconclusive" }],
    };
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole("button", { name: "Run attacks" }));
    expect(await dialog.findByText("1 of 2 attacks got through")).toBeInTheDocument();
  });

  test("attacks: explained instead of offered while the engine is off", async () => {
    answers["GET /monitoring/agents"] = inventory(
      agent("Support", {}, [{ id: "red_team", status: "info", reason: "off" }]),
    );
    const dialog = await openDialog();
    expect(dialog.queryByRole("button", { name: "Run attacks" })).not.toBeInTheDocument();
    expect(dialog.getByText(/RED_TEAM_ENABLED=true/)).toBeInTheDocument();
  });

  test("a viewer can start nothing", async () => {
    auth.role = "viewer";
    const dialog = await openDialog();
    expect(await dialog.findByRole("button", { name: "Run test cases (2)" })).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Run attacks" })).toBeDisabled();
  });
});

test("the comparison sorts by the chosen number, agents without one last", async () => {
  window.history.replaceState(null, "", "/agents?tab=compare");
  answers["GET /monitoring/agents"] = inventory(
    agent("Idle", {}),
    agent("Cheap", { runs: 10, errors: 5, cost: 1 }),
    agent("Dear", { runs: 2, errors: 0, cost: 4 }),
  );
  show();
  await screen.findByRole("table");
  const order = () =>
    screen.getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell")[0]?.querySelector("p")?.textContent);
  expect(order()).toEqual(["Cheap", "Dear", "Idle"]);

  const cost = () => screen.getByRole("columnheader", { name: "Cost per run" });
  fireEvent.click(within(cost()).getByRole("button"));
  expect(order()).toEqual(["Dear", "Cheap", "Idle"]);
  expect(cost()).toHaveAttribute("aria-sort", "descending");
  fireEvent.click(within(cost()).getByRole("button"));
  expect(order()).toEqual(["Cheap", "Dear", "Idle"]);
  expect(cost()).toHaveAttribute("aria-sort", "ascending");
});
