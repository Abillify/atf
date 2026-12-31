// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * /triggers: lists webhook-triggered flows from GET /triggers and test-fires
 * one synchronously through POST /triggers/:flowId?sync=true.
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import TriggersPage from "../app/(dashboard)/triggers/page";
import { must, renderWithProviders, stubFetch } from "./test-utils";

const auth = vi.hoisted(() => ({ role: "operator" as "operator" | "viewer" }));

vi.mock("../lib/auth/useAuth", () => ({
	useAuth: () => ({
		token: "test-token",
		ready: true,
		isAuthenticated: true,
		role: auth.role,
	}),
}));

const TRIGGERS = {
	flows: [
		{
			flowId: "github-push",
			flowName: "GitHub push",
			mode: "webhook",
			synchronous: true,
			hasSecret: true,
			tenantId: "tenant-a",
		},
		{
			flowId: "open-hook",
			mode: "webhook",
			synchronous: false,
			hasSecret: false,
		},
	],
};

beforeEach(() => {
	auth.role = "operator";
	vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("/triggers", () => {
	test("lists trigger flows with their mode, signature and tenant", async () => {
		stubFetch({ "/triggers": TRIGGERS });
		renderWithProviders(<TriggersPage />);
		expect(await screen.findByText("GitHub push")).toBeInTheDocument();
		expect(screen.getByText("github-push")).toBeInTheDocument();
		expect(screen.getByText("signed")).toBeInTheDocument();
		expect(screen.getByText("open")).toBeInTheDocument();
		expect(screen.getByText("sync")).toBeInTheDocument();
		expect(screen.getByText("async")).toBeInTheDocument();
		expect(screen.getByText("tenant-a")).toBeInTheDocument();
		expect(
			screen.getByText(/POST .*\/triggers\/open-hook/),
		).toBeInTheDocument();
	});

	test("test-fires a flow and shows the answer, the accepted id and errors", async () => {
		let answer: () => Response = () =>
			Response.json({
				execution_id: "exec-12345678-abc",
				choices: [{ message: { content: "Build queued." } }],
			});
		const fetchMock = stubFetch({
			"POST /triggers/": () => answer(),
			"/triggers": TRIGGERS,
		});
		renderWithProviders(<TriggersPage />);
		await screen.findByText("GitHub push");
		fireEvent.click(
			must(screen.getAllByRole("button", { name: "Test fire" })[0]),
		);
		const payload = screen.getByLabelText("Payload (JSON or plain text)");
		fireEvent.change(payload, { target: { value: '{"ref":"main"}' } });
		fireEvent.click(screen.getByRole("button", { name: "Fire (sync)" }));
		expect(await screen.findByText("Build queued.")).toBeInTheDocument();
		expect(screen.getByText("(exec-123)")).toBeInTheDocument();
		const post = fetchMock.calls().find((c) => c.method === "POST");
		expect(post?.url).toContain("/triggers/github-push?sync=true");
		expect(post?.body).toEqual({ ref: "main" });

		answer = () =>
			Response.json({ execution_id: "exec-async-1" }, { status: 202 });
		fireEvent.click(screen.getByRole("button", { name: "Fire (sync)" }));
		expect(await screen.findByText("(exec-asy)")).toBeInTheDocument();
		expect(screen.queryByText("Build queued.")).not.toBeInTheDocument();

		answer = () =>
			Response.json(
				{ error: { message: "signature required" } },
				{ status: 401 },
			);
		fireEvent.click(screen.getByRole("button", { name: "Fire (sync)" }));
		expect(await screen.findByText("✗ signature required")).toBeInTheDocument();

		answer = () => {
			throw new Error("network down");
		};
		fireEvent.click(screen.getByRole("button", { name: "Fire (sync)" }));
		expect(await screen.findByText("✗ network down")).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "✕" }));
		expect(
			screen.queryByLabelText("Payload (JSON or plain text)"),
		).not.toBeInTheDocument();
	});

	test("empty and failing lists are explained, refresh reloads", async () => {
		let list: unknown = { flows: [] };
		const fetchMock = stubFetch({ "/triggers": () => list });
		renderWithProviders(<TriggersPage />);
		expect(
			await screen.findByText(/No webhook-trigger flows found/),
		).toBeInTheDocument();
		list = Response.json({}, { status: 500 });
		fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
		expect(await screen.findByText(/HTTP 500/)).toBeInTheDocument();
		await waitFor(() => expect(fetchMock.mock).toHaveBeenCalledTimes(2));
	});

	test("a viewer cannot test-fire", async () => {
		auth.role = "viewer";
		stubFetch({ "/triggers": TRIGGERS });
		renderWithProviders(<TriggersPage />);
		await screen.findByText("GitHub push");
		for (const button of screen.getAllByRole("button", { name: "Test fire" })) {
			expect(button).toBeDisabled();
		}
	});
});
