// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * /tenants: the admin-only tenant administration lists, creates, edits and
 * deletes tenants and manages API keys, usage and BYOK provider keys through
 * the /admin/tenants endpoints.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import TenantsPage from "../app/(dashboard)/tenants/page";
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

const TENANTS = {
	tenants: [
		{
			id: "tenant-a-0001",
			name: "Tenant A",
			plan: "pro",
			dailyBudget: 5,
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
		},
		{
			id: "tenant-b-0002",
			name: "Tenant B",
			plan: "free",
			createdAt: "2026-01-02T00:00:00Z",
			updatedAt: "2026-01-02T00:00:00Z",
		},
	],
};

const KEYS = {
	keys: [
		{
			id: "key-active-123456",
			name: "ci",
			tenantId: "tenant-a-0001",
			createdAt: "2026-01-01T00:00:00Z",
			lastUsedAt: "2026-01-03T00:00:00Z",
		},
		{
			id: "key-revoked-654321",
			name: "old",
			tenantId: "tenant-a-0001",
			createdAt: "2026-01-01T00:00:00Z",
			revoked: true,
		},
	],
};

const USAGE = {
	summary: {
		tenantId: "tenant-a-0001",
		from: "2026-01-01",
		totalRequests: 42,
		totalCost: 1.5,
		totalTokens: 12000,
		byModel: [
			{
				provider: "openai",
				model: "gpt-4o",
				requests: 42,
				cost: 0.004,
				tokens: 12000,
			},
		],
	},
};

function routes(overrides: Record<string, unknown> = {}) {
	return {
		"POST /admin/tenants/tenant-a-0001/keys": {
			key: {
				id: "key-new",
				name: "deploy",
				tenantId: "tenant-a-0001",
				createdAt: "2026-01-04T00:00:00Z",
				rawKey: "atf_raw_secret_value",
			},
		},
		"DELETE /admin/tenants/tenant-a-0001/keys/": {},
		"/admin/tenants/tenant-a-0001/keys": KEYS,
		"/admin/tenants/tenant-a-0001/usage/summary": USAGE,
		"PUT /admin/tenants/tenant-a-0001/provider-keys/": {},
		"DELETE /admin/tenants/tenant-a-0001/provider-keys/": {},
		"/admin/tenants/tenant-a-0001/provider-keys": {
			providerKeys: [{ provider: "openai", configured: true }],
		},
		"PATCH /admin/tenants/tenant-a-0001": {
			tenant: { ...TENANTS.tenants[0], name: "Tenant A2" },
		},
		"DELETE /admin/tenants/tenant-a-0001": {},
		"POST /admin/tenants": {
			tenant: { ...TENANTS.tenants[1], id: "tenant-c", name: "Tenant C" },
		},
		"/admin/tenants": TENANTS,
		...overrides,
	};
}

beforeEach(() => {
	auth.role = "admin";
	vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("/tenants", () => {
	test("a non-admin sees the access notice and no request is made", () => {
		auth.role = "viewer";
		const fetchMock = stubFetch(routes());
		renderWithProviders(<TenantsPage />);
		expect(screen.getByRole("alert")).toBeInTheDocument();
		expect(fetchMock.mock).not.toHaveBeenCalled();
	});

	test("lists and filters tenants", async () => {
		stubFetch(routes());
		renderWithProviders(<TenantsPage />);
		expect(await screen.findByText("Tenant A")).toBeInTheDocument();
		expect(screen.getByText("2 tenant(s)")).toBeInTheDocument();
		expect(screen.getByText("pro")).toBeInTheDocument();
		fireEvent.change(screen.getByPlaceholderText("Search by name or ID…"), {
			target: { value: "tenant-b" },
		});
		expect(screen.queryByText("Tenant A")).not.toBeInTheDocument();
		expect(screen.getByText("Tenant B")).toBeInTheDocument();
		fireEvent.change(screen.getByPlaceholderText("Search by name or ID…"), {
			target: { value: "nothing" },
		});
		expect(
			screen.getByText("No tenants match your search."),
		).toBeInTheDocument();
	});

	test("an empty list and a failing list are explained", async () => {
		stubFetch(routes({ "/admin/tenants": { tenants: [] } }));
		const { unmount } = renderWithProviders(<TenantsPage />);
		expect(
			await screen.findByText("No tenants yet. Create one above."),
		).toBeInTheDocument();
		unmount();
		stubFetch(routes({ "/admin/tenants": 500 }));
		renderWithProviders(<TenantsPage />);
		expect(await screen.findByRole("alert")).toHaveTextContent("HTTP 500");
	});

	test("creates a tenant with name, plan and daily budget", async () => {
		const fetchMock = stubFetch(routes());
		renderWithProviders(<TenantsPage />);
		await screen.findByText("Tenant A");
		fireEvent.click(screen.getByRole("button", { name: "+ New tenant" }));
		fireEvent.change(screen.getByLabelText("Name *"), {
			target: { value: " Tenant C " },
		});
		fireEvent.change(screen.getByLabelText("Plan"), { target: { value: "" } });
		fireEvent.change(screen.getByLabelText("Daily budget ($)"), {
			target: { value: "2.5" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Create tenant" }));
		await waitFor(() => {
			const post = fetchMock
				.calls()
				.find((c) => c.method === "POST" && c.url.endsWith("/admin/tenants"));
			expect(post?.body).toEqual({
				name: "Tenant C",
				plan: "free",
				dailyBudget: 2.5,
			});
		});
		await waitFor(() =>
			expect(screen.queryByLabelText("Name *")).not.toBeInTheDocument(),
		);
	});

	test("a rejected create shows the backend message", async () => {
		stubFetch(
			routes({
				"POST /admin/tenants": () =>
					Response.json({ error: { message: "name taken" } }, { status: 409 }),
			}),
		);
		renderWithProviders(<TenantsPage />);
		await screen.findByText("Tenant A");
		fireEvent.click(screen.getByRole("button", { name: "+ New tenant" }));
		fireEvent.change(screen.getByLabelText("Name *"), {
			target: { value: "Tenant A" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Create tenant" }));
		expect(await screen.findByText("name taken")).toBeInTheDocument();
		fireEvent.click(must(screen.getAllByRole("button", { name: "Cancel" })[0]));
	});

	test("an expanded tenant edits, manages keys, shows usage and BYOK, and deletes", async () => {
		const fetchMock = stubFetch(routes());
		renderWithProviders(<TenantsPage />);
		fireEvent.click(await screen.findByRole("button", { name: /Tenant A/ }));

		// Keys tab (default).
		expect(await screen.findByText("ci")).toBeInTheDocument();
		expect(screen.getByText("revoked")).toBeInTheDocument();
		expect(screen.getByText("active")).toBeInTheDocument();
		fireEvent.change(screen.getByPlaceholderText("Key name"), {
			target: { value: "deploy" },
		});
		fireEvent.click(screen.getByRole("button", { name: "+ Create key" }));
		expect(await screen.findByText("atf_raw_secret_value")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByText("atf_raw_secret_value")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
		const revokeDialog = await screen.findByRole("dialog");
		fireEvent.click(
			within(revokeDialog).getByRole("button", { name: "Revoke" }),
		);
		await waitFor(() =>
			expect(
				fetchMock
					.calls()
					.some(
						(c) =>
							c.method === "DELETE" &&
							c.url.includes("/keys/key-active-123456"),
					),
			).toBe(true),
		);

		// Usage tab.
		fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
		expect(
			await screen.findByText("42", { selector: "div" }),
		).toBeInTheDocument();
		expect(screen.getByText("openai/gpt-4o")).toBeInTheDocument();
		expect(screen.getByText(/Period: 2026-01-01/)).toHaveTextContent(
			"(last 30 days)",
		);
		expect(
			screen.getByRole("button", { name: "Export for billing" }),
		).toBeInTheDocument();

		// BYOK tab.
		fireEvent.click(screen.getByRole("tab", { name: "BYOK Keys" }));
		expect(await screen.findByText("configured")).toBeInTheDocument();
		expect(screen.getAllByText("not set").length).toBe(3);
		fireEvent.click(
			must(screen.getAllByRole("button", { name: "Set key" })[0]),
		);
		const save = screen.getByRole("button", { name: "Save" });
		expect(save).toBeDisabled();
		fireEvent.change(screen.getByPlaceholderText("Paste API key…"), {
			target: { value: " sk-test " },
		});
		fireEvent.click(save);
		await waitFor(() => {
			const put = fetchMock.calls().find((c) => c.method === "PUT");
			expect(put?.url).toContain("/provider-keys/google");
			expect(put?.body).toEqual({ key: "sk-test" });
		});
		fireEvent.click(screen.getByRole("button", { name: "Remove" }));
		const removeDialog = await screen.findByRole("dialog");
		fireEvent.click(
			within(removeDialog).getByRole("button", { name: "Remove" }),
		);
		await waitFor(() =>
			expect(
				fetchMock
					.calls()
					.some(
						(c) =>
							c.method === "DELETE" && c.url.includes("/provider-keys/openai"),
					),
			).toBe(true),
		);

		// Edit.
		fireEvent.click(screen.getByRole("button", { name: "Edit" }));
		expect(screen.getByLabelText("Name *")).toHaveValue("Tenant A");
		expect(screen.getByLabelText("Daily budget ($)")).toHaveValue("5");
		fireEvent.change(screen.getByLabelText("Name *"), {
			target: { value: "Tenant A2" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
		await waitFor(() => {
			const patch = fetchMock.calls().find((c) => c.method === "PATCH");
			expect(patch?.body).toEqual({
				name: "Tenant A2",
				plan: "pro",
				dailyBudget: 5,
			});
		});

		// Delete, with an explicit confirmation step.
		fireEvent.click(
			await screen.findByRole("button", { name: "Delete tenant" }),
		);
		expect(screen.getByText('Delete "Tenant A"?')).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		fireEvent.click(screen.getByRole("button", { name: "Delete tenant" }));
		fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
		await waitFor(() =>
			expect(
				fetchMock
					.calls()
					.some(
						(c) =>
							c.method === "DELETE" &&
							c.url.endsWith("/admin/tenants/tenant-a-0001"),
					),
			).toBe(true),
		);
	});

	test("failing usage and BYOK writes are shown", async () => {
		stubFetch(
			routes({
				"/admin/tenants/tenant-a-0001/usage/summary": 503,
				"PUT /admin/tenants/tenant-a-0001/provider-keys/": () =>
					Response.json(
						{ error: { message: "key rejected" } },
						{ status: 400 },
					),
			}),
		);
		renderWithProviders(<TenantsPage />);
		fireEvent.click(await screen.findByRole("button", { name: /Tenant A/ }));
		fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
		expect(await screen.findByText("HTTP 503")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("tab", { name: "BYOK Keys" }));
		fireEvent.click(await screen.findByRole("button", { name: "Replace" }));
		fireEvent.change(screen.getByPlaceholderText("Paste API key…"), {
			target: { value: "sk-bad" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("key rejected");
	});
});
