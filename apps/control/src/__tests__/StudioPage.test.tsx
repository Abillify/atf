// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * /studio: the page loads the flow list, hands the selection and panel layout
 * to the builder, guards a flow switch with unsaved edits, saves and deletes
 * eval cases for the builder, and drives the sidebar accordion and the node
 * documentation. The builder and the side panels are stubbed; their own tests
 * cover them.
 */
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import StudioPage from "../app/(dashboard)/studio/page";
import { must, renderWithProviders, stubFetch } from "./test-utils";

function current(): BuilderProps {
	return must(builder.last, "builder props");
}

const auth = vi.hoisted(() => ({ role: "admin" as "admin" | "viewer" }));

vi.mock("../lib/auth/useAuth", () => ({
	useAuth: () => ({
		token: "test-token",
		ready: true,
		isAuthenticated: true,
		role: auth.role,
	}),
}));

interface BuilderProps {
	flow: { id: string } | null;
	onSaved: (id: string) => void;
	onDirtyChange: (dirty: boolean) => void;
	onInspect: (
		inspect: { nodeId: string; type: string; field?: string } | null,
	) => void;
	onSaveEvalCase: (
		prompt: string,
		flowId: string,
		result: { content: string },
		expected: string,
	) => Promise<string | undefined>;
	onDeleteEvalCase: (id: string) => Promise<void>;
	onTogglePanel: (panel: "copilot" | "runTrace") => void;
	panels: Record<string, boolean>;
	attachExecutionId?: string;
	onDetachExecution?: () => void;
}

const builder = vi.hoisted(() => ({ last: null as BuilderProps | null }));

vi.mock("../components/StudioBuilder", () => ({
	StudioBuilder: (props: BuilderProps) => {
		builder.last = props;
		return (
			<div data-testid="builder">
				<span data-testid="builder-flow">{props.flow?.id ?? "new"}</span>
				<span data-testid="builder-panels">{JSON.stringify(props.panels)}</span>
				<span data-testid="builder-attach">
					{props.attachExecutionId ?? ""}
				</span>
			</div>
		);
	},
}));
vi.mock("../components/OptimizePanel", () => ({
	OptimizePanel: ({ canvasLabel }: { canvasLabel: string }) => (
		<div>optimize-stub {canvasLabel}</div>
	),
}));
vi.mock("../components/AutopilotPanel", () => ({
	AutopilotPanel: ({ flowId }: { flowId?: string }) => (
		<div>autopilot-stub {flowId ?? "all"}</div>
	),
}));
vi.mock("../components/FlowDiffPanel", () => ({
	FlowDiffPanel: ({ flowId }: { flowId: string }) => (
		<div>diff-stub {flowId}</div>
	),
}));
vi.mock("../components/NodeTypeDocs", () => ({
	NodeTypeDocs: ({
		doc,
		focusedField,
	}: {
		doc: { title: string };
		focusedField?: string;
	}) => (
		<div>
			docs-stub {doc.title} {focusedField ?? ""}
		</div>
	),
}));

const FLOWS = {
	flows: [
		{
			id: "helpdesk",
			name: "Helpdesk",
			source: "file",
			status: "file",
			version: 1,
			hasDraft: false,
			draftDirty: false,
			editable: true,
			nodeCount: 3,
			edgeCount: 2,
		},
		{
			id: "claims",
			name: "Claims",
			source: "online",
			status: "published",
			version: 4,
			hasDraft: true,
			draftDirty: true,
			editable: true,
			nodeCount: 5,
			edgeCount: 4,
		},
	],
	onlineEditing: true,
	fileWriting: true,
};

const CATALOG = {
	common: [],
	types: [
		{
			type: "llm",
			title: "LLM node",
			summary: "",
			description: "",
			whenToUse: [],
			topLevel: [],
			config: [],
			examples: [],
			notes: [],
		},
	],
	tools: [],
	shortcuts: [],
};

beforeEach(() => {
	auth.role = "admin";
	builder.last = null;
	vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
	window.localStorage.clear();
	window.history.replaceState(null, "", "/studio");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

function routes(overrides: Record<string, unknown> = {}) {
	return {
		"/flows/node-types": CATALOG,
		"POST /eval/cases": { id: "case-9" },
		"DELETE /eval/cases/gone": 404,
		"DELETE /eval/cases/locked": () =>
			Response.json({ error: { message: "case is locked" } }, { status: 409 }),
		"DELETE /eval/cases/": {},
		"/flows": FLOWS,
		...overrides,
	};
}

async function pickFlow(name: RegExp) {
	fireEvent.click(
		screen.getByRole("button", { name: "Select flow to edit in Builder" }),
	);
	fireEvent.mouseDown(
		within(screen.getByRole("listbox")).getByRole("option", { name: name }),
	);
}

describe("/studio", () => {
	test("a deep link selects the flow and attaches the execution to Run & Trace", async () => {
		window.history.replaceState(
			null,
			"",
			"/studio?flow=claims&execution=exec-1",
		);
		stubFetch(routes());
		renderWithProviders(<StudioPage />);
		expect(await screen.findByTestId("builder-flow")).toHaveTextContent(
			"claims",
		);
		expect(screen.getByTestId("builder-attach")).toHaveTextContent("exec-1");
		expect(
			JSON.parse(screen.getByTestId("builder-panels").textContent ?? ""),
		).toMatchObject({ runTrace: true, palette: true });
		// The online flow with a draft offers the diff section.
		fireEvent.click(
			screen.getByRole("button", { name: /Diff \(live → draft\)/ }),
		);
		expect(await screen.findByText("diff-stub claims")).toBeInTheDocument();
		// Detaching drops the execution param from the address bar.
		act(() => must(current().onDetachExecution)());
		expect(window.location.search).toBe("?flow=claims");
		expect(screen.getByTestId("builder-attach")).toHaveTextContent("");
	});

	test("switching flows asks before discarding unsaved edits and mirrors the selection in the URL", async () => {
		stubFetch(routes());
		renderWithProviders(<StudioPage />);
		await screen.findByTestId("builder");
		await waitFor(() =>
			expect(screen.queryByText("Loading…")).not.toBeInTheDocument(),
		);
		await pickFlow(/Helpdesk/);
		await waitFor(() =>
			expect(screen.getByTestId("builder-flow")).toHaveTextContent("helpdesk"),
		);
		expect(window.location.search).toBe("?flow=helpdesk");
		// File flow with write access shows the Subflows section, no diff.
		expect(
			screen.getByRole("button", { name: /Subflows/ }),
		).toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: /Diff \(live → draft\)/ }),
		).not.toBeInTheDocument();

		act(() => current().onDirtyChange(true));
		await pickFlow(/Claims/);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Unsaved changes")).toBeInTheDocument();
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
		);
		expect(screen.getByTestId("builder-flow")).toHaveTextContent("helpdesk");

		await pickFlow(/Claims/);
		fireEvent.click(
			within(await screen.findByRole("dialog")).getByRole("button", {
				name: "Discard and switch",
			}),
		);
		await waitFor(() =>
			expect(screen.getByTestId("builder-flow")).toHaveTextContent("claims"),
		);

		// A saved new flow becomes the selection.
		act(() => current().onSaved("helpdesk"));
		await waitFor(() =>
			expect(screen.getByTestId("builder-flow")).toHaveTextContent("helpdesk"),
		);
		// Back to "new flow" clears the URL parameter.
		act(() => current().onDirtyChange(false));
		await pickFlow(/New flow/);
		await waitFor(() => expect(window.location.search).toBe(""));
	});

	test("eval cases are posted and deleted for the builder", async () => {
		const fetchMock = stubFetch(routes());
		renderWithProviders(<StudioPage />);
		await screen.findByTestId("builder");
		let id: string | undefined;
		await act(async () => {
			id = await current().onSaveEvalCase(
				"Where is handbook.pdf?",
				"helpdesk",
				{ content: "On the shelf." },
				"On the shelf.",
			);
		});
		expect(id).toBe("case-9");
		const post = fetchMock.calls().find((c) => c.method === "POST");
		expect(post?.body).toMatchObject({
			flowId: "helpdesk",
			prompt: "Where is handbook.pdf?",
			expected: "On the shelf.",
			tenantId: "default",
		});

		await expect(
			current().onSaveEvalCase("Prompt", "helpdesk", { content: "x" }, ""),
		).rejects.toThrow(/missing required fields: expected/);

		await act(async () => {
			await current().onDeleteEvalCase("case-9");
			await current().onDeleteEvalCase("gone");
		});
		expect(
			fetchMock
				.calls()
				.filter((c) => c.method === "DELETE")
				.map((c) => c.url),
		).toEqual(["/eval/cases/case-9", "/eval/cases/gone"]);
		await expect(current().onDeleteEvalCase("locked")).rejects.toThrow(
			"case is locked",
		);
	});

	test("sidebar accordion, layout toggles, focus mode and node documentation", async () => {
		stubFetch(routes());
		renderWithProviders(<StudioPage />);
		await screen.findByTestId("builder");

		// Nodes is open by default; opening Optimize closes it and is remembered.
		expect(screen.getByRole("button", { name: /Nodes/ })).toHaveAttribute(
			"aria-expanded",
			"true",
		);
		fireEvent.click(screen.getByRole("button", { name: /Optimize/ }));
		expect(await screen.findByText(/optimize-stub/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Nodes/ })).toHaveAttribute(
			"aria-expanded",
			"false",
		);
		expect(window.localStorage.getItem("atf.ui.studio.sidebarSection")).toBe(
			"optimize",
		);
		act(() => current().onDirtyChange(true));
		expect(screen.getByText(/optimize-stub/)).toHaveTextContent("unsaved");
		fireEvent.click(screen.getByRole("button", { name: /Autopilot/ }));
		expect(await screen.findByText("autopilot-stub all")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /Autopilot/ }));
		expect(window.localStorage.getItem("atf.ui.studio.sidebarSection")).toBe(
			"",
		);

		// Builder panel toggles.
		act(() => current().onTogglePanel("copilot"));
		act(() => current().onTogglePanel("runTrace"));
		expect(
			JSON.parse(screen.getByTestId("builder-panels").textContent ?? ""),
		).toMatchObject({ copilot: true, runTrace: true });

		// Selecting a node opens its documentation section.
		await waitFor(() => expect(builder.last).not.toBeNull());
		await act(async () => {
			current().onInspect({ nodeId: "n-1", type: "llm", field: "model" });
		});
		expect(
			await screen.findByText(/docs-stub LLM node model/),
		).toBeInTheDocument();
		fireEvent.click(
			screen.getByRole("button", { name: "Hide node documentation" }),
		);
		fireEvent.click(
			await screen.findByRole("button", {
				name: "Show LLM node node documentation",
			}),
		);
		expect(await screen.findByText(/docs-stub LLM node/)).toBeInTheDocument();

		// Hide the sidebar: docs stay on demand in their own column.
		fireEvent.click(screen.getByRole("button", { name: /^Hide$/ }));
		expect(
			JSON.parse(screen.getByTestId("builder-panels").textContent ?? ""),
		).toMatchObject({ palette: false });
		expect(screen.getByText(/docs-stub LLM node/)).toBeInTheDocument();
		await act(async () => current().onInspect(null));
		fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
		expect(screen.getByRole("button", { name: /Nodes/ })).toBeInTheDocument();

		// Properties toggle and focus mode.
		fireEvent.click(screen.getByRole("switch", { name: /Properties/ }));
		expect(
			JSON.parse(screen.getByTestId("builder-panels").textContent ?? ""),
		).toMatchObject({ properties: false });
		fireEvent.click(screen.getByRole("button", { name: /Focus canvas/ }));
		expect(screen.getByRole("button", { name: /Exit focus/ })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		expect(
			screen.queryByRole("button", { name: /Nodes/ }),
		).not.toBeInTheDocument();
	});

	test("a viewer gets the builder in a disabled container", async () => {
		auth.role = "viewer";
		stubFetch(routes());
		const { container } = renderWithProviders(<StudioPage />);
		await screen.findByTestId("builder");
		expect(container.querySelector("[inert]")).not.toBeNull();
	});
});
