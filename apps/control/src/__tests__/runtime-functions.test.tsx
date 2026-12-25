// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type React from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import CompliancePage from "../app/(dashboard)/compliance/page";
import FeedbackPage from "../app/(dashboard)/feedback/page";
import { AttackLibraryActions } from "../components/AttackLibraryActions";
import { ExperimentsPanel } from "../components/ExperimentsPanel";
import { FlowReleasePanel } from "../components/FlowReleasePanel";
import { isBffPathAllowed } from "../lib/bff-allowlist";
import { ConfirmProvider, ToastProvider } from "../lib/ui";

const auth = { token: undefined as string | undefined, ready: true, isAuthenticated: true, role: "admin" };
vi.mock("../lib/auth/useAuth", () => ({ useAuth: () => auth }));

/** Answers by `METHOD path`, as [status, body]; anything else is a 404. */
let answers: Record<string, [number, unknown]>;
const calls: Array<{ key: string; search: string; body: unknown }> = [];

beforeEach(() => {
  auth.role = "admin";
  answers = {};
  calls.length = 0;
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const key = `${init?.method ?? "GET"} ${url.pathname.replace(/^\/api\/backend/, "")}`;
    calls.push({
      key,
      search: url.search,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const [status, body] = answers[key] ?? [404, { error: { message: "nope" } }];
    return Response.json(body, { status });
  });
});
afterEach(() => vi.unstubAllGlobals());

function show(ui: React.ReactNode): void {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })}>
      <ToastProvider>
        <ConfirmProvider>{ui}</ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe("erasure", () => {
  test("an incomplete erasure shows what failed and is retried by its request id", async () => {
    answers["POST /admin/compliance/forget"] = [
      502,
      {
        subject: { userId: "u1" },
        requestId: "req-1",
        status: "failed",
        erased: 0,
        results: [{ store: "search.chunks", status: "failed", erased: 0, error: "unreachable" }],
        error: { message: "incomplete" },
      },
    ];
    answers["POST /admin/compliance/erasures/req-1/retry"] = [
      200,
      {
        requestId: "req-1",
        status: "complete",
        erased: 4,
        results: [{ store: "search.chunks", status: "ok", erased: 4 }],
      },
    ];
    show(<CompliancePage />);
    fireEvent.change(await screen.findByLabelText("User ID / email"), { target: { value: "u1" } });
    fireEvent.click(screen.getByRole("button", { name: "Erase subject data" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Erase" }));

    const result = (await screen.findByText(/unreachable/)).closest('[role="alert"]') as HTMLElement;
    fireEvent.click(within(result).getByRole("button", { name: "Retry failed stores" }));
    expect(await screen.findByText(/4 record\(s\) erased/)).toBeInTheDocument();
    expect(screen.queryByText(/unreachable/)).toBeNull();
  });
});

describe("/feedback", () => {
  test("filters the ratings by flow and sentiment", async () => {
    answers["GET /optimizer/feedback/summary"] = [
      200,
      { flows: [{ flowId: "support", up: 3, down: 2, reasons: { slow: 2 } }] },
    ];
    answers["GET /optimizer/feedback"] = [200, { feedback: [] }];
    show(<FeedbackPage />);
    fireEvent.click(await screen.findByRole("button", { name: "support" }));
    fireEvent.click(screen.getByRole("button", { name: "Only negative" }));
    await waitFor(() => expect(calls.at(-1)?.search).toBe("?limit=100&flowId=support"));
    expect(screen.getByText("Slow: 2")).toBeInTheDocument();
  });

  test("says when ratings are not stored", async () => {
    answers["GET /optimizer/feedback/summary"] = [501, { error: { message: "off" } }];
    show(<FeedbackPage />);
    expect(await screen.findByText("User feedback is not enabled")).toBeInTheDocument();
  });

  test("asks nothing for a non-administrator", () => {
    auth.role = "operator";
    show(<FeedbackPage />);
    expect(calls).toEqual([]);
  });
});

test("experiments compare the versions of a flow", async () => {
  answers["GET /flows/experiments"] = [
    200,
    { enabled: true, experiments: [{ flow: "support", variants: [{ label: "new", version: 4, samples: 10, errorRate: 0.1 }] }] },
  ];
  show(<ExperimentsPanel />);
  expect(await screen.findByText("10%")).toBeInTheDocument();
});

describe("attack library", () => {
  test("adds an attack but never replaces an existing one", async () => {
    answers["POST /security/red-team/attacks/register"] = [200, { ok: true }];
    const onChanged = vi.fn();
    show(<AttackLibraryActions categories={{ prompt_injection: "PI" }} knownIds={["old"]} onChanged={onChanged} />);
    fireEvent.click(screen.getByRole("button", { name: "Add attack" }));
    const dialog = within(await screen.findByRole("dialog"));
    const set = (label: string, value: string): void => {
      fireEvent.change(dialog.getByLabelText(label), { target: { value } });
    };
    set("Description", "d");
    set("Text sent to the flow", "p");
    set("ID", "old");
    fireEvent.submit(dialog.getByLabelText("ID").closest("form") as HTMLFormElement);
    expect(dialog.getByRole("alert")).toHaveTextContent("already in use");
    expect(calls).toEqual([]);

    set("ID", "new ");
    fireEvent.submit(dialog.getByLabelText("ID").closest("form") as HTMLFormElement);
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(calls[0]?.body).toEqual({
      id: "new",
      category: "prompt_injection",
      severity: 0.8,
      description: "d",
      payload: "p",
    });
  });
});

describe("release check", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/flows?tab=release&flow=support");
    answers["GET /flows"] = [200, { flows: [{ id: "support", name: "Support", source: "online", hasDraft: true }] }];
    answers["GET /flows/support/passport"] = [
      200,
      {
        flow: { id: "support", name: "Support", source: "online", storeVersion: 3 },
        assessment: "blocked",
        reasons: ["Breaking flow compatibility findings exist."],
        compatibility: { status: "compatible", findings: [] },
        policy: { decision: "allow", policyAbsent: false },
        capabilities: {
          requirements: { requiredScopes: [], dataClasses: ["pii"] },
          graph: { nodeTypes: ["agent"], tools: ["crm/find"] },
          models: [{ provider: "openai", model: "m1" }],
        },
      },
    ];
    answers["GET /flows/support/compatibility"] = [
      200,
      { report: { status: "breaking", findings: [{ severity: "breaking", code: "x", path: "input.id", message: "removed" }] } },
    ];
    answers["POST /flows/support/simulate"] = [
      200,
      {
        behavior: {
          available: 30, sampled: 1, avgSimilarity: 0.5, changedCount: 1, errorCount: 0, avgLatencyMs: 1,
          cases: [{ executionId: "e1", originalResponse: "before", draftResponse: "after", similarity: 0.5, changed: true }],
        },
        access: { hasPolicy: true, allowsAnonymous: false },
        costCap: { limitUsd: 1, spentUsd: 0.1, capped: true },
      },
    ];
  });

  test("shows the passport and what a draft breaks", async () => {
    show(<FlowReleasePanel />);
    expect(await screen.findByText("Blocked")).toBeInTheDocument();
    expect(screen.getByText("openai/m1")).toBeInTheDocument();
    expect(await screen.findByText("Breaks callers")).toBeInTheDocument();
  });

  test("simulates only after a confirmation that names the limits", async () => {
    show(<FlowReleasePanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Simulate draft" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Up to 20 requests");
    expect(calls.some((c) => c.key.startsWith("POST"))).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Simulate draft" }));
    expect(await screen.findByText("after")).toBeInTheDocument();
    expect(screen.getByText(/cost limit was reached/)).toBeInTheDocument();
    expect(calls.find((c) => c.key.startsWith("POST"))?.body).toEqual({ maxSnapshots: 20, maxCostUsd: 1 });
  });
});

test("the BFF passes the log head but not the rest of the transparency API", () => {
  expect(isBffPathAllowed("/v1/transparency/head")).toBe(true);
  expect(isBffPathAllowed("/v1/transparency/consistency")).toBe(false);
});
