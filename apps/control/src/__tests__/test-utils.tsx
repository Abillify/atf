// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Shared helpers for page and hook tests: a fetch stub that answers by URL
 * substring and a render wrapper with a fresh, non-retrying query client.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { vi } from "vitest";
import { LocaleProvider } from "../lib/i18n";
import { ConfirmProvider, ToastProvider } from "../lib/ui";

/** A route answer: a JSON payload, an HTTP status, or a function of the request. */
export type RouteAnswer =
	| unknown
	| number
	| "throw"
	| ((url: string, init: RequestInit | undefined) => unknown);

export interface StubbedFetch {
	mock: ReturnType<typeof vi.fn>;
	/** Every requested URL with its method, in call order. */
	calls: () => Array<{ url: string; method: string; body: unknown }>;
}

function respond(answer: unknown): Response {
	if (typeof answer === "number") {
		return new Response(
			JSON.stringify({ error: { message: `status ${answer}`, type: "test" } }),
			{
				status: answer,
				headers: { "content-type": "application/json" },
			},
		);
	}
	if (answer instanceof Response) return answer;
	return Response.json(answer);
}

/**
 * Replaces `global.fetch`. The first route key contained in the URL wins; a key
 * may be prefixed with a method (`"POST /flows"`). Unmatched URLs answer 404.
 */
export function stubFetch(routes: Record<string, RouteAnswer>): StubbedFetch {
	const mock = vi.fn(async (input: unknown, init?: RequestInit) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: String((input as Request).url ?? input);
		const method = (init?.method ?? "GET").toUpperCase();
		for (const [key, answer] of Object.entries(routes)) {
			const spaced = key.indexOf(" ");
			const keyMethod =
				spaced > 0 && /^[A-Z]+$/.test(key.slice(0, spaced))
					? key.slice(0, spaced)
					: null;
			const path = keyMethod ? key.slice(spaced + 1) : key;
			if (keyMethod && keyMethod !== method) continue;
			if (!url.includes(path)) continue;
			if (answer === "throw") throw new Error("connection refused");
			if (typeof answer === "function") {
				return respond(
					await (answer as (u: string, i: RequestInit | undefined) => unknown)(
						url,
						init,
					),
				);
			}
			return respond(answer);
		}
		return respond(404);
	});
	global.fetch = mock as unknown as typeof fetch;
	return {
		mock,
		calls: () =>
			mock.mock.calls.map(([input, init]) => {
				const i = init as RequestInit | undefined;
				let body: unknown;
				if (typeof i?.body === "string") {
					try {
						body = JSON.parse(i.body);
					} catch {
						body = i.body;
					}
				}
				return {
					url: String(input),
					method: (i?.method ?? "GET").toUpperCase(),
					body,
				};
			}),
	};
}

export function newQueryClient(): QueryClient {
	return new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
}

export function Providers({
	children,
	client,
}: {
	children: ReactNode;
	client?: QueryClient;
}) {
	return (
		<QueryClientProvider client={client ?? newQueryClient()}>
			<LocaleProvider>
				<ToastProvider>
					<ConfirmProvider>{children}</ConfirmProvider>
				</ToastProvider>
			</LocaleProvider>
		</QueryClientProvider>
	);
}

export function renderWithProviders(ui: ReactElement): RenderResult {
	const client = newQueryClient();
	return render(<Providers client={client}>{ui}</Providers>);
}

/** Narrows a value a test relies on; throws with a readable message when it is absent. */
export function must<T>(value: T | null | undefined, what = "value"): T {
	if (value === null || value === undefined)
		throw new Error(`expected ${what} to be present`);
	return value;
}
