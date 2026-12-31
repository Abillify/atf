// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * FlowVersionBar: compares a past version or the draft with the live flow
 * through /flows/:id/diff, reports the overlay for the canvas, and rolls back
 * after an explicit confirmation.
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FlowVersionBar } from "../components/FlowVersionBar";
import type { RFEdge, RFNode } from "../lib/flow-graph";
import type { FlowDefinition } from "../types/flow";
import { must, renderWithProviders, stubFetch } from "./test-utils";

const auth = vi.hoisted(() => ({ role: "admin" as "admin" | "viewer" }));

vi.mock("../lib/auth/useAuth", () => ({
	useAuth: () => ({
		token: "test-token",
		ready: true,
		isAuthenticated: true,
		role: auth.role,
	}),
}));

const V1: FlowDefinition = {
	id: "helpdesk",
	name: "Helpdesk",
	nodes: [
		{ id: "router", type: "router" },
		{ id: "old-llm", type: "llm" },
	],
	edges: [{ source: "router", target: "old-llm" }],
} as FlowDefinition;
const V2: FlowDefinition = {
	...V1,
	nodes: [
		{ id: "router", type: "router" },
		{ id: "new-llm", type: "llm" },
	],
	edges: [{ source: "router", target: "new-llm" }],
} as FlowDefinition;

const VERSIONS = {
	versions: [
		{
			flowId: "helpdesk",
			version: 2,
			definition: V2,
			publishedAt: "2026-01-02T00:00:00Z",
			publishedBy: null,
		},
		{
			flowId: "helpdesk",
			version: 1,
			definition: V1,
			publishedAt: "2026-01-01T00:00:00Z",
			publishedBy: null,
		},
	],
};

const DIFF = {
	from: { kind: "version", version: 1 },
	to: { kind: "version", version: 2 },
	diff: {
		changed: true,
		metadataChanged: false,
		nodes: { added: ["new-llm"], removed: ["old-llm"], changed: [] },
		edges: {
			added: ["router->new-llm"],
			removed: ["router->old-llm"],
			changed: [],
		},
		summary: "1 node added, 1 node removed",
	},
};

const NODES = [
	{ id: "router", position: { x: 0, y: 0 }, data: {} },
	{ id: "new-llm", position: { x: 200, y: 0 }, data: {} },
] as unknown as RFNode[];
const EDGES = [
	{ id: "e-1", source: "router", target: "new-llm" },
] as unknown as RFEdge[];

beforeEach(() => {
	auth.role = "admin";
	vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

function renderBar(props: Partial<Parameters<typeof FlowVersionBar>[0]> = {}) {
	const onDiffOverlayChange = vi.fn();
	const onRolledBack = vi.fn();
	renderWithProviders(
		<FlowVersionBar
			flowId="helpdesk"
			token="test-token"
			hasDraft
			nodes={NODES}
			edges={EDGES}
			onDiffOverlayChange={onDiffOverlayChange}
			onRolledBack={onRolledBack}
			{...props}
		/>,
	);
	return { onDiffOverlayChange, onRolledBack };
}

describe("FlowVersionBar", () => {
	test("renders nothing without versions and without a draft", async () => {
		const fetchMock = stubFetch({
			"/flows/helpdesk/versions": { versions: [] },
		});
		renderWithProviders(
			<FlowVersionBar
				flowId="helpdesk"
				hasDraft={false}
				nodes={[]}
				edges={[]}
				onDiffOverlayChange={() => {}}
				onRolledBack={() => {}}
			/>,
		);
		await waitFor(() => expect(fetchMock.mock).toHaveBeenCalled());
		expect(screen.queryByLabelText("Compare")).not.toBeInTheDocument();
	});

	test("compares a past version, then rolls back after confirmation", async () => {
		const fetchMock = stubFetch({
			"/flows/helpdesk/versions": VERSIONS,
			"/flows/helpdesk/diff?from=1&to=2": DIFF,
			"POST /flows/helpdesk/rollback": { record: {} },
		});
		const { onDiffOverlayChange, onRolledBack } = renderBar();
		const select = await screen.findByLabelText("Compare");
		await screen.findByRole("option", { name: /v1 → v2/ });
		// The latest version is the comparison target, never an option.
		expect(
			screen.queryByRole("option", { name: /^v2 →/ }),
		).not.toBeInTheDocument();
		fireEvent.change(select, { target: { value: "1" } });
		expect(
			await screen.findByText("1 node added, 1 node removed"),
		).toBeInTheDocument();
		const overlay = must(onDiffOverlayChange.mock.calls.at(-1))[0] as
			| { nodeDiff: Map<string, unknown> }
			| undefined;
		expect(overlay?.nodeDiff.get("new-llm")).toEqual({ status: "added" });

		fireEvent.click(screen.getByRole("button", { name: "Rollback to v1" }));
		expect(screen.getByText("Really roll back?")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		fireEvent.click(screen.getByRole("button", { name: "Rollback to v1" }));
		fireEvent.click(screen.getByRole("button", { name: "Yes, rollback" }));
		expect(await screen.findByText("Rolled back to v1.")).toBeInTheDocument();
		expect(onRolledBack).toHaveBeenCalledTimes(1);
		expect(fetchMock.calls().find((c) => c.method === "POST")?.body).toEqual({
			version: 1,
		});
		expect(onDiffOverlayChange).toHaveBeenLastCalledWith(undefined);
	});

	test("compares the draft with the published definition and clears the selection", async () => {
		stubFetch({
			"/flows/helpdesk/versions": VERSIONS,
			"/flows/helpdesk/diff?draft=true": {
				...DIFF,
				diff: { ...DIFF.diff, summary: "draft changes 2 nodes" },
			},
			"/flows/helpdesk": { published: V1 },
		});
		const { onDiffOverlayChange } = renderBar();
		const select = await screen.findByLabelText("Compare");
		fireEvent.change(select, { target: { value: "draft" } });
		expect(
			await screen.findByText("draft changes 2 nodes"),
		).toBeInTheDocument();
		expect(must(onDiffOverlayChange.mock.calls.at(-1))[0]).toBeDefined();
		// A draft comparison offers no rollback.
		expect(
			screen.queryByRole("button", { name: /Rollback/ }),
		).not.toBeInTheDocument();
		fireEvent.change(select, { target: { value: "" } });
		expect(screen.queryByText("draft changes 2 nodes")).not.toBeInTheDocument();
		expect(onDiffOverlayChange).toHaveBeenLastCalledWith(undefined);
	});

	test("failed comparisons and a failed rollback are reported", async () => {
		stubFetch({
			"/flows/helpdesk/versions": VERSIONS,
			"/flows/helpdesk/diff": 500,
			"POST /flows/helpdesk/rollback": 409,
			"/flows/helpdesk": { published: null },
		});
		renderBar();
		const select = await screen.findByLabelText("Compare");
		await screen.findByRole("option", { name: /v1 → v2/ });
		fireEvent.change(select, { target: { value: "draft" } });
		expect(
			await screen.findByText("Could not load the draft comparison."),
		).toBeInTheDocument();
		fireEvent.change(select, { target: { value: "1" } });
		expect(
			await screen.findByText("Could not load version comparison."),
		).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Rollback to v1" }));
		fireEvent.click(screen.getByRole("button", { name: "Yes, rollback" }));
		expect(await screen.findByText("Rollback failed.")).toBeInTheDocument();
	});

	test("a viewer cannot roll back", async () => {
		auth.role = "viewer";
		stubFetch({
			"/flows/helpdesk/versions": VERSIONS,
			"/flows/helpdesk/diff": DIFF,
		});
		renderBar({ hasDraft: false });
		const select = await screen.findByLabelText("Compare");
		await screen.findByRole("option", { name: /v1 → v2/ });
		expect(
			screen.queryByRole("option", { name: "Draft ↔ live version" }),
		).not.toBeInTheDocument();
		fireEvent.change(select, { target: { value: "1" } });
		expect(
			await screen.findByRole("button", { name: "Rollback to v1" }),
		).toBeDisabled();
	});
});
