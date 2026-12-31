// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * /history: the page wires the persisted history to the Runtime (filters,
 * sorting and paging become query parameters), runs replays, trace analyses
 * and optimizer variants, and falls back to the live event list when the
 * history store fails. The presentational panels are stubbed; their own tests
 * cover the rendering.
 */
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import HistoryPage from "../app/(dashboard)/history/page";
import { must, renderWithProviders, stubFetch } from "./test-utils";

vi.mock("../lib/auth/useAuth", () => ({
	useAuth: () => ({
		token: "test-token",
		ready: true,
		isAuthenticated: true,
		role: "admin",
		renewNow: () => {},
	}),
}));
vi.mock("../hooks/useMonitoringEvents", () => ({
	useMonitoringEvents: () => ({ events: [{ execution_id: "live-1" }] }),
}));

type Props = Record<string, unknown>;
const panels = vi.hoisted(() => ({
	history: null as Props | null,
	replay: null as Props | null,
	analysis: null as Props | null,
}));

vi.mock("../components/PersistedHistory", () => ({
	PersistedHistory: (props: Props) => {
		panels.history = props;
		return (
			<div data-testid="persisted">
				{(props.executions as unknown[]).length} runs
			</div>
		);
	},
}));
vi.mock("../components/ReplayResultCard", () => ({
	ReplayResultCard: (props: Props) => {
		panels.replay = props;
		return (
			<div data-testid="replay">
				{props.error
					? `replay error: ${String(props.error)}`
					: props.result
						? "replay done"
						: "no replay"}
			</div>
		);
	},
}));
vi.mock("../components/TraceAnalysisPanel", () => ({
	TraceAnalysisPanel: (props: Props) => {
		panels.analysis = props;
		return (
			<div data-testid="analysis">
				{props.analysis ? "analysis ready" : "no analysis"}
			</div>
		);
	},
}));
vi.mock("../components/ExecutionHistory", () => ({
	ExecutionHistory: ({ events }: { events: unknown[] }) => (
		<div data-testid="live">{events.length} live events</div>
	),
}));

const EXECUTIONS = {
	executions: [
		{ execution_id: "exec-1", flow_id: "helpdesk", status: "completed" },
	],
	total: 120,
};

function historyCalls(fetchMock: ReturnType<typeof stubFetch>) {
	return fetchMock
		.calls()
		.filter((c) => c.url.includes("/monitoring/history?"))
		.map((c) => new URL(c.url, "http://x").searchParams);
}

const call = (name: string, ...args: unknown[]) =>
	act(async () => {
		(must(panels.history)[name] as (...a: unknown[]) => void)(...args);
	});

beforeEach(() => {
	panels.history = null;
	panels.replay = null;
	panels.analysis = null;
	vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("/history", () => {
	test("filters, sorting and paging shape the history request", async () => {
		const fetchMock = stubFetch({
			"/monitoring/history/facets": { flows: ["helpdesk"], users: ["user-a"] },
			"/monitoring/history?": EXECUTIONS,
			"/flows": { flows: [{ id: "helpdesk", name: "Helpdesk" }] },
		});
		renderWithProviders(<HistoryPage />);
		expect(await screen.findByText("1 runs")).toBeInTheDocument();
		await waitFor(() =>
			expect(must(panels.history).flowOptions).toEqual(["helpdesk"]),
		);
		await waitFor(() =>
			expect(
				(must(panels.history).flowNames as Map<string, string>).get("helpdesk"),
			).toBe("Helpdesk"),
		);
		expect(must(panels.history).total).toBe(120);
		expect(must(panels.history).userOptions).toEqual(["user-a"]);
		const first = must(historyCalls(fetchMock)[0]);
		expect(first.get("limit")).toBe("50");
		expect(first.get("sortBy")).toBe("started_at");
		expect(first.get("sortDir")).toBe("desc");

		await call("onOffsetChange", 50);
		await waitFor(() =>
			expect(must(historyCalls(fetchMock).at(-1)).get("offset")).toBe("50"),
		);
		// A filter change resets paging.
		await call("onIncludeFlowsChange", ["helpdesk"]);
		await call("onExcludeFlowsChange", ["claims"]);
		await call("onUserFilterChange", "user-a");
		await waitFor(() => {
			const last = must(historyCalls(fetchMock).at(-1));
			expect(last.get("offset")).toBe("0");
			expect(last.get("includeFlows")).toBe("helpdesk");
			expect(last.get("excludeFlows")).toBe("claims");
			expect(last.get("user")).toBe("user-a");
		});
		// The active column flips direction; a new column starts descending.
		await call("onSortChange", "started_at");
		await waitFor(() =>
			expect(must(historyCalls(fetchMock).at(-1)).get("sortDir")).toBe("asc"),
		);
		await call("onSortChange", "cost");
		await waitFor(() => {
			const last = must(historyCalls(fetchMock).at(-1));
			expect(last.get("sortBy")).toBe("cost");
			expect(last.get("sortDir")).toBe("desc");
		});
	});

	test("replay, debug download and trace analysis run against their endpoints", async () => {
		const fetchMock = stubFetch({
			"/monitoring/history/facets": { flows: [], users: [] },
			"/monitoring/history?": EXECUTIONS,
			"POST /monitoring/replay": (_u: string, init: RequestInit | undefined) =>
				JSON.parse(String(init?.body)).execution_id === "exec-bad"
					? Response.json(
							{ error: { message: "trace expired" } },
							{ status: 404 },
						)
					: { output: "same answer" },
			"/monitoring/debug/exec-1": { events: [] },
			"POST /optimizer/analyze/exec-1": {
				analysis: {
					flowId: "helpdesk",
					scopeNodeIds: ["n-1"],
					suggestions: [],
				},
			},
			"POST /optimizer/helpdesk/run": 401,
			"/flows": { flows: [] },
		});
		Object.assign(URL, {
			createObjectURL: vi.fn(() => "blob:x"),
			revokeObjectURL: vi.fn(),
		});
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
		window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
		renderWithProviders(<HistoryPage />);
		await screen.findByText("1 runs");

		await call("onReplay", "exec-1");
		expect(await screen.findByText("replay done")).toBeInTheDocument();
		const replayPost = fetchMock
			.calls()
			.find((c) => c.url.includes("/monitoring/replay"));
		expect(replayPost?.body).toEqual({ execution_id: "exec-1" });
		await call("onReplay", "exec-bad");
		expect(
			await screen.findByText("replay error: trace expired"),
		).toBeInTheDocument();
		await waitFor(() => expect(must(panels.history).replayingId).toBeNull());
		act(() => (must(panels.replay).onClear as () => void)());
		expect(await screen.findByText("no replay")).toBeInTheDocument();

		await call("onDownloadDebug", "exec-1");
		await waitFor(() =>
			expect(
				fetchMock
					.calls()
					.some((c) => c.url.includes("/monitoring/debug/exec-1")),
			).toBe(true),
		);

		await call("onAnalyze", "exec-1");
		expect(await screen.findByText("analysis ready")).toBeInTheDocument();
		expect(window.scrollTo).toHaveBeenCalled();

		// A suggestion becomes a seeded optimizer run for the analysed flow.
		await act(async () => {
			(must(panels.analysis).onCreateVariant as (s: unknown) => void)({
				id: "s-1",
				edit: { nodes: [{ nodeId: "n-1" }] },
			});
		});
		await waitFor(() =>
			expect(must(panels.analysis).variantError).toMatch(/^Unauthorized/),
		);
		const variantPost = fetchMock
			.calls()
			.find((c) => c.url.includes("/optimizer/helpdesk/run"));
		expect(variantPost?.body).toMatchObject({
			targetNodeId: "n-1",
			scopeNodeIds: ["n-1"],
			seedEdits: [{ nodes: [{ nodeId: "n-1" }] }],
		});
	});

	test("a failing history store falls back to the live event list", async () => {
		stubFetch({
			"/monitoring/history/facets": 500,
			"/monitoring/history?": 503,
			"/flows": 500,
		});
		renderWithProviders(<HistoryPage />);
		expect(await screen.findByText("1 live events")).toBeInTheDocument();
		expect(screen.queryByTestId("persisted")).not.toBeInTheDocument();
		expect(screen.getByText(/HTTP 503/)).toBeInTheDocument();
	});
});
