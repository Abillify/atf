// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * LimitsPanel: configured token limits with consumption, inline edit, delete
 * and the add form against /monitoring/limits, plus the usage time-series
 * filters against /monitoring/usage/timeseries.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { LimitsPanel } from "../components/LimitsPanel";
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

const used = {
	promptTokens: 600,
	completionTokens: 300,
	totalTokens: 900,
	cost: 0.01,
};

const LIMITS = {
	limits: [
		{
			id: "l-1",
			scopeType: "global",
			scopeId: null,
			model: null,
			period: "day",
			limitTokens: 1000,
			createdAt: "",
			updatedAt: "",
			used,
			usedFraction: 0.9,
			windowStart: "",
		},
		{
			id: "l-2",
			scopeType: "user",
			scopeId: "user-a",
			model: "gpt-4o",
			period: "week",
			limitTokens: 500,
			createdAt: "",
			updatedAt: "",
			used,
			usedFraction: 1.8,
			windowStart: "",
		},
		{
			id: "l-3",
			scopeType: "flow",
			scopeId: "helpdesk",
			model: null,
			period: "month",
			limitTokens: 10000,
			createdAt: "",
			updatedAt: "",
			used,
			usedFraction: 0.09,
			windowStart: "",
		},
	],
};

const SERIES = {
	series: [
		{
			bucket: "2026-01-01T00:00:00Z",
			promptTokens: 10,
			completionTokens: 5,
			totalTokens: 15,
			cost: 0,
		},
		{
			bucket: "2026-01-02T00:00:00Z",
			promptTokens: 20,
			completionTokens: 5,
			totalTokens: 25,
			cost: 0,
		},
	],
};

function routes(overrides: Record<string, unknown> = {}) {
	return {
		"/monitoring/usage/models": { models: ["gpt-4o", "claude"] },
		"/monitoring/usage/timeseries": SERIES,
		"POST /monitoring/limits": {},
		"PUT /monitoring/limits/": {},
		"DELETE /monitoring/limits/": {},
		"/monitoring/limits": LIMITS,
		...overrides,
	};
}

beforeEach(() => {
	auth.role = "operator";
	vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("LimitsPanel", () => {
	test("renders each limit with scope, period and consumption", async () => {
		stubFetch(routes());
		renderWithProviders(<LimitsPanel enabled token="test-token" />);
		expect(
			await screen.findByRole("cell", { name: "Global" }),
		).toBeInTheDocument();
		expect(screen.getByText("User: user-a")).toBeInTheDocument();
		expect(screen.getByText("Flow: helpdesk")).toBeInTheDocument();
		expect(screen.getByText("per week")).toBeInTheDocument();
		expect(screen.getByText("per month")).toBeInTheDocument();
		expect(screen.getByText("90%")).toBeInTheDocument();
		expect(screen.getByText("100%")).toHaveClass("text-danger");
		expect(screen.getByText("9%")).toBeInTheDocument();
	});

	test("edits a limit inline and deletes after confirmation", async () => {
		const fetchMock = stubFetch(routes());
		renderWithProviders(<LimitsPanel enabled token="test-token" />);
		await screen.findByRole("cell", { name: "Global" });
		const row = must(
			screen.getByRole("cell", { name: "Global" }).closest("tr"),
		);
		fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
		fireEvent.change(within(row).getByRole("spinbutton"), {
			target: { value: "2500.7" },
		});
		fireEvent.click(within(row).getByRole("button", { name: "Save" }));
		await waitFor(() => {
			const put = fetchMock.calls().find((c) => c.method === "PUT");
			expect(put?.url).toContain("/monitoring/limits/l-1");
			expect(put?.body).toEqual({
				scopeType: "global",
				scopeId: null,
				model: null,
				period: "day",
				limitTokens: 2500,
			});
		});

		// Cancel restores the read-only view without a request.
		fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
		fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
		expect(
			within(row).getByRole("button", { name: "Edit" }),
		).toBeInTheDocument();

		fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
		const dialog = await screen.findByRole("dialog");
		fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
		await waitFor(() =>
			expect(
				fetchMock
					.calls()
					.some(
						(c) =>
							c.method === "DELETE" && c.url.includes("/monitoring/limits/l-1"),
					),
			).toBe(true),
		);
	});

	test("the add form validates and posts a scoped limit", async () => {
		const fetchMock = stubFetch(routes());
		renderWithProviders(<LimitsPanel enabled token="test-token" />);
		await screen.findByRole("cell", { name: "Global" });
		const save = screen.getByRole("button", { name: "Save limit" });
		fireEvent.click(save);
		expect(
			await screen.findByText("Enter a positive token limit."),
		).toBeInTheDocument();

		fireEvent.change(screen.getByDisplayValue("Global"), {
			target: { value: "flow" },
		});
		fireEvent.change(screen.getByPlaceholderText("e.g. 1000000"), {
			target: { value: "5000" },
		});
		fireEvent.click(save);
		expect(await screen.findByText(/needs a/)).toBeInTheDocument();

		const scopeLabel = screen
			.getAllByText("Flow id")
			.find((el) => el.closest("label")?.querySelector("input"));
		fireEvent.change(
			must(must(scopeLabel).closest("label")?.querySelector("input")),
			{ target: { value: " helpdesk " } },
		);
		const modelSelects = screen.getAllByDisplayValue("All models");
		fireEvent.change(must(modelSelects[modelSelects.length - 1]), {
			target: { value: "gpt-4o" },
		});
		fireEvent.change(screen.getByDisplayValue("Per day"), {
			target: { value: "week" },
		});
		fireEvent.click(save);
		await waitFor(() => {
			const post = fetchMock.calls().find((c) => c.method === "POST");
			expect(post?.body).toEqual({
				scopeType: "flow",
				scopeId: "helpdesk",
				model: "gpt-4o",
				period: "week",
				limitTokens: 5000,
			});
		});
		await waitFor(() =>
			expect(screen.getByPlaceholderText("e.g. 1000000")).toHaveValue(null),
		);
	});

	test("a rejected save shows the backend message", async () => {
		stubFetch(
			routes({
				"POST /monitoring/limits": () =>
					Response.json(
						{ error: { message: "duplicate limit" } },
						{ status: 409 },
					),
			}),
		);
		renderWithProviders(<LimitsPanel enabled token="test-token" />);
		await screen.findByRole("cell", { name: "Global" });
		fireEvent.change(screen.getByPlaceholderText("e.g. 1000000"), {
			target: { value: "10" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save limit" }));
		expect(await screen.findByText("duplicate limit")).toBeInTheDocument();
	});

	test("time-series filters shape the request", async () => {
		const fetchMock = stubFetch(routes());
		renderWithProviders(<LimitsPanel enabled token="test-token" />);
		await screen.findByRole("cell", { name: "Global" });
		const seriesUrls = () =>
			fetchMock
				.calls()
				.filter((c) => c.url.includes("/monitoring/usage/timeseries"))
				.map((c) => new URL(c.url, "http://x"));
		await waitFor(() => expect(seriesUrls().length).toBeGreaterThan(0));
		expect(must(seriesUrls()[0]).searchParams.get("bucket")).toBe("day");

		fireEvent.click(screen.getByRole("button", { name: "24h" }));
		fireEvent.change(screen.getByDisplayValue("Daily"), {
			target: { value: "hour" },
		});
		fireEvent.change(screen.getByDisplayValue("All"), {
			target: { value: "user" },
		});
		fireEvent.change(screen.getByPlaceholderText("(all)"), {
			target: { value: "user-a" },
		});
		fireEvent.change(must(screen.getAllByDisplayValue("All models")[0]), {
			target: { value: "claude" },
		});
		await waitFor(() => {
			const last = must(seriesUrls().at(-1));
			expect(last.searchParams.get("bucket")).toBe("hour");
			expect(last.searchParams.get("scopeType")).toBe("user");
			expect(last.searchParams.get("scopeId")).toBe("user-a");
			expect(last.searchParams.get("model")).toBe("claude");
		});

		fireEvent.click(screen.getByRole("button", { name: "Custom" }));
		const from = must(
			screen.getByText("From").closest("label")?.querySelector("input"),
		);
		fireEvent.change(from, { target: { value: "2026-01-01T00:00" } });
		fireEvent.change(
			must(screen.getByText("To").closest("label")?.querySelector("input")),
			{ target: { value: "2026-01-08T00:00" } },
		);
		await waitFor(() => {
			const last = must(seriesUrls().at(-1));
			expect(last.searchParams.get("from")).toBe(
				new Date("2026-01-01T00:00").toISOString(),
			);
		});
	});

	test("empty and failing endpoints are explained", async () => {
		stubFetch(
			routes({
				"/monitoring/limits": 500,
				"/monitoring/usage/timeseries": { series: [] },
			}),
		);
		const { unmount } = renderWithProviders(
			<LimitsPanel enabled token="test-token" />,
		);
		expect(
			await screen.findByText("No usage recorded in this range."),
		).toBeInTheDocument();
		expect(await screen.findByText(/HTTP 500/)).toBeInTheDocument();
		unmount();
		stubFetch(
			routes({
				"/monitoring/limits": { limits: [] },
				"/monitoring/usage/timeseries": () =>
					Response.json(
						{ error: { message: "ledger offline" } },
						{ status: 503 },
					),
			}),
		);
		renderWithProviders(<LimitsPanel enabled token="test-token" />);
		expect(await screen.findByText(/ledger offline/)).toBeInTheDocument();
		expect(
			await screen.findByText(/No limits configured yet/),
		).toBeInTheDocument();
	});

	test("a viewer cannot edit, delete or save", async () => {
		auth.role = "viewer";
		stubFetch(routes());
		renderWithProviders(<LimitsPanel enabled token="test-token" />);
		await screen.findByRole("cell", { name: "Global" });
		expect(screen.getAllByRole("button", { name: "Edit" })[0]).toBeDisabled();
		expect(screen.getAllByRole("button", { name: "Delete" })[0]).toBeDisabled();
		expect(screen.getByRole("button", { name: "Save limit" })).toBeDisabled();
	});
});
