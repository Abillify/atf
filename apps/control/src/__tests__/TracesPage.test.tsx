// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * /traces: the step replay renders node I/O, approval outcomes and routing
 * decisions from the history and approvals endpoints, and the waterfall tab
 * reads the OTel spans.
 */
import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import TracesPage from "../app/(dashboard)/traces/page";
import { must, renderWithProviders, stubFetch } from "./test-utils";

vi.mock("../lib/auth/useAuth", () => ({
	useAuth: () => ({ token: "test-token", ready: true, isAuthenticated: true }),
}));

const EXEC = "exec-1";

const EVENTS = [
	{
		execution_id: EXEC,
		node_id: "route",
		status: "completed",
		start_time: "2026-01-01T10:00:02.000Z",
		end_time: "2026-01-01T10:00:03.000Z",
		latency_ms: 12,
		sequence: 2,
		routing_decision: {
			target: "answer",
			candidates: [
				{
					target: "answer",
					condition: "intent == 'faq'",
					label: "FAQ",
					matched: true,
				},
				{ target: "__end__", matched: false },
			],
		},
	},
	{
		execution_id: EXEC,
		node_id: "agent",
		label: "Support agent",
		status: "completed",
		start_time: "2026-01-01T10:00:00.000Z",
		end_time: "2026-01-01T10:00:01.000Z",
		latency_ms: 850,
		model: "openai/gpt-4o",
		input_tokens: 120,
		output_tokens: 40,
		cost: 0.0042,
		sequence: 1,
		prompt: "You are a helpful agent.",
		response: "Here is the handbook.pdf summary.",
		tool_calls: [
			{
				id: "tc-1",
				name: "crm__lookup",
				args_json: '{"case":"A-1"}',
				exec_time_seconds: 0.25,
			},
			{ id: "tc-2", name: "crm__lookup", args_json: '{"case":"A-2"}' },
			{ id: "tc-3", name: "crm__notify", args_json: "{}" },
		],
	},
	{
		execution_id: EXEC,
		node_id: "tool-1",
		kind: "tool",
		status: "error",
		start_time: "2026-01-01T10:00:04.000Z",
		end_time: null,
		latency_ms: null,
		sequence: 3,
		error_message: "upstream timeout",
	},
];

const APPROVALS = {
	pending: [
		{
			id: "p-1",
			executionId: EXEC,
			nodeId: "agent",
			tool: "crm/notify",
			args: {},
			requestedAt: "2026-01-01T10:00:00.500Z",
		},
		{
			id: "p-other",
			executionId: "exec-other",
			nodeId: "agent",
			tool: "crm/notify",
			args: {},
			requestedAt: "2026-01-01T10:00:00.500Z",
		},
	],
	resolved: [
		{
			id: "r-1",
			approved: true,
			tool: "crm/lookup",
			nodeId: "agent",
			executionId: EXEC,
			args: { case: "A-2" },
			by: "reviewer-a",
			requestedAt: "2026-01-01T10:00:00.000Z",
			decidedAt: "2026-01-01T10:00:00.400Z",
		},
		{
			id: "r-2",
			approved: false,
			tool: "crm/lookup",
			nodeId: "agent",
			executionId: EXEC,
			args: { case: "A-1" },
			by: "reviewer-b",
			requestedAt: "2026-01-01T10:00:00.000Z",
			decidedAt: "2026-01-01T10:00:05.000Z",
		},
		{
			id: "r-3",
			approved: false,
			timedOut: true,
			tool: "crm/delete",
			nodeId: "agent",
			executionId: EXEC,
			requestedAt: "2026-01-01T10:00:00.000Z",
			decidedAt: "2026-01-01T10:02:05.000Z",
		},
		{
			id: "r-4",
			approved: false,
			tool: "bare_tool",
			executionId: EXEC,
			decidedAt: "2026-01-01T10:00:05.000Z",
		},
	],
};

beforeEach(() => {
	vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
	window.history.replaceState(null, "", "/traces");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("/traces", () => {
	test("idle state lists recent runs and a pick loads that run", async () => {
		const fetchMock = stubFetch({
			"/monitoring/history?limit=15": {
				executions: [
					{
						execution_id: EXEC,
						flow_id: "helpdesk",
						status: "completed",
						started_at: "2026-01-01T10:00:00.000Z",
					},
				],
			},
			[`/monitoring/history/${EXEC}`]: { events: EVENTS },
			"/monitoring/approvals": APPROVALS,
		});
		renderPage();
		expect(
			screen.getByRole("heading", { name: "Execution Trace Viewer" }),
		).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Load" })).toBeDisabled();
		const recent = await screen.findAllByRole("button", {
			name: /helpdesk|exec-1/,
		});
		fireEvent.click(must(recent[0]));
		expect(
			await screen.findByRole("heading", { name: "Support agent" }),
		).toBeInTheDocument();
		expect(
			fetchMock
				.calls()
				.some((c) => c.url.includes(`/monitoring/history/${EXEC}`)),
		).toBe(true);
	});

	test("step replay renders node I/O, approvals and routing, and navigates", async () => {
		stubFetch({
			[`/monitoring/history/${EXEC}`]: { events: EVENTS },
			"/monitoring/approvals": APPROVALS,
		});
		renderPage();
		loadExecution(EXEC);

		// Sorted by sequence: the agent comes first.
		expect(
			await screen.findByRole("heading", { name: "Support agent" }),
		).toBeInTheDocument();
		expect(screen.getByText("3 steps")).toBeInTheDocument();
		expect(screen.getByText("openai/gpt-4o")).toBeInTheDocument();
		expect(
			screen.getAllByText("850 ms", { exact: false }).length,
		).toBeGreaterThan(0);
		expect(screen.getByText("Approvals (5)")).toBeInTheDocument();
		expect(screen.getAllByText("✓ approved").length).toBeGreaterThan(0);
		expect(screen.getAllByText("✕ denied").length).toBeGreaterThan(0);
		expect(screen.getByText("⏱ auto-closed")).toBeInTheDocument();
		expect(screen.getAllByText("⏳ awaiting approval").length).toBeGreaterThan(
			0,
		);
		expect(screen.getAllByText("tool not executed").length).toBe(3);
		expect(screen.getAllByText("by reviewer-a").length).toBeGreaterThan(0);
		expect(screen.getByText("Tool Calls (3)")).toBeInTheDocument();
		expect(screen.getByText("250 ms")).toBeInTheDocument();
		// Another execution's pending approval never leaks into this trace.
		expect(screen.getAllByText("⏳ awaiting approval").length).toBe(2);

		// Prompt and response are collapsed until toggled.
		expect(
			screen.queryByText("You are a helpful agent."),
		).not.toBeInTheDocument();
		const promptToggle = screen.getByRole("button", {
			name: "Toggle System Prompt / Input",
		});
		expect(promptToggle).toHaveAttribute("aria-expanded", "false");
		fireEvent.click(promptToggle);
		expect(screen.getByText("You are a helpful agent.")).toBeInTheDocument();
		fireEvent.click(
			screen.getByRole("button", { name: "Toggle Model Response" }),
		);
		expect(
			screen.getByText("Here is the handbook.pdf summary."),
		).toBeInTheDocument();

		expect(
			screen.getByRole("button", { name: "Previous step" }),
		).toBeDisabled();
		fireEvent.click(screen.getByRole("button", { name: "Next step" }));
		expect(screen.getByRole("heading", { name: "route" })).toBeInTheDocument();
		expect(screen.getByText(/Routing Decision →/)).toHaveTextContent(
			"Routing Decision → answer",
		);
		expect(screen.getByText("intent == 'faq'")).toBeInTheDocument();
		expect(screen.getByText("FAQ")).toBeInTheDocument();
		expect(screen.getByText("2 / 3")).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Next step" }));
		expect(screen.getByText("upstream timeout")).toBeInTheDocument();
		expect(screen.getByText("tool-1(tool)")).toBeInTheDocument();
		expect(screen.getByText("error")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Next step" })).toBeDisabled();

		fireEvent.click(screen.getByRole("button", { name: "Previous step" }));
		expect(screen.getByRole("heading", { name: "route" })).toBeInTheDocument();
		// The step list selects a step directly and marks approval activity.
		const stepButtons = screen.getAllByRole("button", {
			name: /Support agent|route|tool-1/,
		});
		fireEvent.click(
			must(stepButtons.find((b) => b.textContent?.includes("Support agent"))),
		);
		expect(
			screen.getByRole("heading", { name: "Support agent" }),
		).toBeInTheDocument();
		expect(
			screen.getAllByRole("img", { name: /approvals?$/ }).length,
		).toBeGreaterThan(0);
	});

	test("an empty history and a failing history are explained", async () => {
		stubFetch({
			"/monitoring/history/empty": { events: [] },
			"/monitoring/history/broken": 500,
			"/monitoring/approvals": 503,
		});
		renderPage();
		loadExecution("empty");
		expect(
			await screen.findByText("No events found for this execution."),
		).toBeInTheDocument();
		loadExecution("broken");
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Failed to load events:",
		);
	});

	test("the waterfall tab renders OTel spans and the explained empty and error states", async () => {
		const fetchMock = stubFetch({
			[`/monitoring/history/${EXEC}`]: { events: EVENTS },
			"/monitoring/approvals": APPROVALS,
			[`/api/traces/${EXEC}`]: {
				executionId: EXEC,
				spans: [
					{
						spanId: "s-2",
						parentSpanId: "s-1",
						name: "llm.call",
						startTime: 10,
						endTime: 60,
						status: "ok",
					},
					{
						spanId: "s-1",
						name: "flow.run",
						startTime: 0,
						endTime: 100,
						status: "ok",
					},
					{
						spanId: "s-3",
						parentSpanId: "s-1",
						name: "tool.call",
						startTime: 60,
						endTime: 90,
						status: "error",
					},
				],
			},
			"/api/traces/no-spans": { executionId: "no-spans", spans: [] },
			"/api/traces/broken": 502,
			"/monitoring/history/": { events: [] },
		});
		renderPage();
		loadExecution(EXEC);
		fireEvent.click(await screen.findByRole("tab", { name: "Span Waterfall" }));
		expect(await screen.findByText("flow.run")).toBeInTheDocument();
		expect(screen.getByText("llm.call")).toBeInTheDocument();
		expect(screen.getByText("100 ms")).toBeInTheDocument();
		expect(screen.getByText(/3 spans/)).toHaveTextContent("· 100 ms total");
		expect(
			fetchMock.calls().some((c) => c.url.includes(`/api/traces/${EXEC}`)),
		).toBe(true);

		loadExecution("no-spans");
		expect(
			await screen.findByText("No OTel spans found for this execution."),
		).toBeInTheDocument();
		loadExecution("broken");
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"OTel spans unavailable:",
		);
	});

	test("a deep link opens one execution on the requested tab", async () => {
		window.history.replaceState(
			null,
			"",
			`/traces?execution=${EXEC}&tab=waterfall`,
		);
		stubFetch({
			[`/monitoring/history/${EXEC}`]: { events: EVENTS },
			"/monitoring/approvals": APPROVALS,
			[`/api/traces/${EXEC}`]: { executionId: EXEC, spans: [] },
		});
		renderPage();
		expect(
			await screen.findByText("No OTel spans found for this execution."),
		).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Execution ID" })).toHaveValue(
			EXEC,
		);
		const tabs = screen.getByRole("tablist");
		expect(
			within(tabs).getByRole("tab", { name: "Span Waterfall" }),
		).toHaveAttribute("aria-selected", "true");
	});
});

function renderPage() {
	return renderWithProviders(<TracesPage />);
}

function loadExecution(id: string) {
	const input = screen.getByRole("textbox", { name: "Execution ID" });
	fireEvent.change(input, { target: { value: id } });
	fireEvent.keyDown(input, { key: "Enter" });
}
