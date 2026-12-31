// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Data hooks of the operator pages that talk to the Runtime through
 * `authFetch`: the URL each one requests, the shape it exposes, how it reports
 * a failing endpoint, and the request bodies of its actions.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { useApprovalRules } from "../hooks/useApprovalRules";
import { useCanary } from "../hooks/useCanary";
import { useCitationImpact } from "../hooks/useCitationImpact";
import { useCreateVariant } from "../hooks/useCreateVariant";
import { useDebugDownload } from "../hooks/useDebugDownload";
import { useFlowHealth } from "../hooks/useFlowHealth";
import { useHistoryFacets } from "../hooks/useHistoryFacets";
import { useOptimizer } from "../hooks/useOptimizer";
import { usePosture } from "../hooks/usePosture";
import { useSecurity } from "../hooks/useSecurity";
import { useTraceAnalysis } from "../hooks/useTraceAnalysis";
import { must, stubFetch } from "./test-utils";

beforeEach(() => {
	vi.stubEnv("NEXT_PUBLIC_BACKEND_URL", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const authHeader = (init: unknown): string | null =>
	new Headers((init as RequestInit | undefined)?.headers).get("Authorization");

describe("useSecurity", () => {
	const POSTURE = { enabled: true, flows: [] };
	const routes = {
		"/security/red-team/attacks": {
			attacks: [{ id: "prompt-injection", category: "injection" }],
		},
		"PUT /security/tool-authz": (
			_u: string,
			init: RequestInit | undefined,
		) => ({
			...(JSON.parse(String(init?.body)) as object),
			source: "store",
		}),
		"/security/tool-authz": { rules: [], defaultAction: "allow" },
		"/security/mcp": { servers: [] },
		"/security/red-team/posture": POSTURE,
		"/security/red-team/runs/run-1": { id: "run-1", flowId: "helpdesk" },
		"/security/red-team/runs/missing": 404,
		"/security/red-team/runs": { runs: [{ id: "run-1", flowId: "helpdesk" }] },
		"POST /security/red-team/helpdesk/run": { id: "run-2", flowId: "helpdesk" },
		"POST /security/red-team/locked/run": () =>
			Response.json(
				{ error: { message: "red team disabled" } },
				{ status: 403 },
			),
	};

	test("loads static and polled data and runs the actions", async () => {
		const fetchMock = stubFetch(routes);
		const seen: Array<string | null> = [];
		const { result } = renderHook(() => {
			const hook = useSecurity({ token: "test-token", intervalMs: 60_000 });
			seen.push(hook.error);
			return hook;
		});
		await waitFor(() => expect(result.current.isLoading).toBe(false));
		await waitFor(() => expect(result.current.attacks).toHaveLength(1));
		expect(result.current.posture).toEqual(POSTURE);
		expect(result.current.redTeamEnabled).toBe(true);
		expect(result.current.runs).toHaveLength(1);
		expect(result.current.toolAuthz).toEqual({
			rules: [],
			defaultAction: "allow",
		});
		expect(result.current.mcp).toEqual({ servers: [] });
		expect(authHeader(must(fetchMock.mock.mock.calls[0])[1])).toBe(
			"Bearer test-token",
		);

		let run: unknown;
		await act(async () => {
			run = await result.current.runRedTeam("helpdesk");
		});
		expect(run).toEqual({ id: "run-2", flowId: "helpdesk" });
		await act(async () => {
			run = await result.current.runRedTeam("locked");
		});
		expect(run).toBeNull();
		// The run refreshes the polled data, which clears the error again.
		await waitFor(() => expect(seen).toContain("red team disabled"));

		expect(await result.current.getRun("run-1")).toEqual({
			id: "run-1",
			flowId: "helpdesk",
		});
		expect(await result.current.getRun("missing")).toBeNull();

		let saved: unknown;
		await act(async () => {
			saved = await result.current.saveToolAuthz({
				rules: [],
				defaultAction: "deny",
			});
		});
		expect(saved).toEqual({
			ok: true,
			policy: { rules: [], defaultAction: "deny", source: "store" },
		});
		expect(result.current.toolAuthz).toMatchObject({ defaultAction: "deny" });
		act(() => result.current.refresh());
	});

	test("reports failing endpoints and rejected saves", async () => {
		stubFetch({
			"PUT /security/tool-authz": () =>
				Response.json({ error: { message: "invalid rule" } }, { status: 400 }),
			"/security/red-team/posture": 503,
			"POST /security/red-team/x/run": "throw",
		});
		const { result } = renderHook(() => useSecurity({ intervalMs: 60_000 }));
		await waitFor(() =>
			expect(result.current.error).toMatch(/^HTTP (404|503)$/),
		);
		expect(result.current.isLoading).toBe(false);
		expect(
			await result.current.saveToolAuthz({ rules: [], defaultAction: "allow" }),
		).toEqual({ ok: false, error: "invalid rule" });
		await act(async () => {
			expect(await result.current.runRedTeam("x")).toBeNull();
		});
		expect(result.current.error).toBe("connection refused");
	});

	test("a disabled hook makes no request", () => {
		const fetchMock = stubFetch(routes);
		renderHook(() => useSecurity({ enabled: false }));
		expect(fetchMock.mock).not.toHaveBeenCalled();
	});
});

describe("useOptimizer", () => {
	test("polls the runs of a flow and starts and promotes runs", async () => {
		const fetchMock = stubFetch({
			"/optimizer/helpdesk/runs": {
				runs: [{ id: "opt-1", flowId: "helpdesk", status: "completed" }],
			},
			"POST /optimizer/helpdesk/run": {
				id: "opt-2",
				flowId: "helpdesk",
				status: "running",
			},
			"POST /optimizer/broken/run": () =>
				Response.json(
					{ error: { message: "no judge model" } },
					{ status: 501 },
				),
			"POST /optimizer/runs/opt-1/promote": {},
			"POST /optimizer/runs/opt-x/promote": 409,
		});
		const seen: Array<string | null> = [];
		const { result } = renderHook(() => {
			const hook = useOptimizer({
				flowId: "helpdesk",
				token: "test-token",
				intervalMs: 60_000,
			});
			seen.push(hook.error);
			return hook;
		});
		await waitFor(() => expect(result.current.runs).toHaveLength(1));
		expect(result.current.isLoading).toBe(false);

		let started: unknown;
		await act(async () => {
			started = await result.current.run("helpdesk", {
				variantCount: 2,
			} as never);
		});
		expect(started).toMatchObject({ id: "opt-2" });
		const post = fetchMock
			.calls()
			.find(
				(c) => c.method === "POST" && c.url.includes("/optimizer/helpdesk/run"),
			);
		expect(post?.body).toEqual({ variantCount: 2, async: true });
		await act(async () => {
			started = await result.current.run("broken");
		});
		expect(started).toBeNull();
		await waitFor(() => expect(seen).toContain("no judge model"));

		let promoted = false;
		await act(async () => {
			promoted = await result.current.promote("opt-1", "variant-a");
		});
		expect(promoted).toBe(true);
		expect(
			fetchMock.calls().find((c) => c.url.includes("/promote"))?.body,
		).toEqual({ variantLabel: "variant-a" });
		await act(async () => {
			promoted = await result.current.promote("opt-x", "variant-a");
		});
		expect(promoted).toBe(false);
		await waitFor(() => expect(seen).toContain("status 409"));
	});

	test("without a flow it requests nothing; a failing list is reported", async () => {
		const fetchMock = stubFetch({
			"/optimizer/helpdesk/runs": 500,
			"POST /optimizer/": "throw",
		});
		const idle = renderHook(() => useOptimizer({}));
		await waitFor(() => expect(idle.result.current.isLoading).toBe(false));
		expect(fetchMock.mock).not.toHaveBeenCalled();
		const { result } = renderHook(() =>
			useOptimizer({ flowId: "helpdesk", intervalMs: 60_000 }),
		);
		await waitFor(() => expect(result.current.error).toBe("HTTP 500"));
		await act(async () => {
			expect(await result.current.run("helpdesk")).toBeNull();
			expect(await result.current.promote("opt-1", "a")).toBe(false);
		});
		expect(result.current.error).toBe("connection refused");
	});
});

describe("polled report hooks", () => {
	test("useCitationImpact asks for the window and base ref and flags a signed report", async () => {
		const fetchMock = stubFetch({
			"/monitoring/citation-impact": {
				affected: [{ documentId: "handbook.pdf" }],
				signature: { alg: "ES256" },
			},
		});
		const { result } = renderHook(() =>
			useCitationImpact({ days: 30, baseRef: " main ", token: "test-token" }),
		);
		await waitFor(() => expect(result.current.isLoading).toBe(false));
		expect(result.current.affected).toEqual([{ documentId: "handbook.pdf" }]);
		expect(result.current.signed).toBe(true);
		const url = new URL(must(fetchMock.calls()[0]).url, "http://x");
		expect(url.searchParams.get("base_ref")).toBe("main");
		expect(Date.parse(must(url.searchParams.get("since")))).toBeLessThan(
			Date.now() - 29 * 86_400_000,
		);
	});

	test("useCitationImpact reports the backend message", async () => {
		stubFetch({
			"/monitoring/citation-impact": () =>
				Response.json(
					{ error: { message: "CITATION_IMPACT_DSN unset" } },
					{ status: 503 },
				),
		});
		const { result } = renderHook(() => useCitationImpact());
		await waitFor(() =>
			expect(result.current.error).toBe("CITATION_IMPACT_DSN unset"),
		);
		expect(result.current.report).toBeNull();
		expect(result.current.signed).toBe(false);
	});

	test("usePosture exposes checks and status, and reports failures", async () => {
		stubFetch({
			"/monitoring/posture": {
				status: "warn",
				generatedAt: "2026-01-01T00:00:00Z",
				checks: [{ id: "tls" }],
			},
		});
		const ok = renderHook(() => usePosture({ token: "test-token" }));
		await waitFor(() => expect(ok.result.current.status).toBe("warn"));
		expect(ok.result.current.checks).toEqual([{ id: "tls" }]);
		expect(ok.result.current.generatedAt).toBe("2026-01-01T00:00:00Z");
		ok.unmount();
		stubFetch({ "/monitoring/posture": 403 });
		const failed = renderHook(() => usePosture());
		await waitFor(() => expect(failed.result.current.error).toBe("status 403"));
		expect(failed.result.current.checks).toEqual([]);
	});

	test("useCanary lists deployments and reports failures", async () => {
		stubFetch({
			"/monitoring/canary": { deployments: [{ flowId: "helpdesk" }] },
		});
		const ok = renderHook(() => useCanary({ token: "test-token" }));
		await waitFor(() => expect(ok.result.current.deployments).toHaveLength(1));
		ok.unmount();
		stubFetch({ "/monitoring/canary": 500 });
		const failed = renderHook(() => useCanary());
		await waitFor(() => expect(failed.result.current.error).toBe("HTTP 500"));
	});

	test("useApprovalRules distinguishes a report, a missing gate and a failure", async () => {
		stubFetch({ "/monitoring/approval-rules": { tools: [] } });
		const ok = renderHook(() => useApprovalRules());
		await waitFor(() =>
			expect(ok.result.current.report).toEqual({ tools: [] }),
		);
		expect(ok.result.current.available).toBe(true);
		ok.unmount();
		stubFetch({ "/monitoring/approval-rules": 501 });
		const off = renderHook(() => useApprovalRules());
		await waitFor(() => expect(off.result.current.available).toBe(false));
		expect(off.result.current.error).toBeNull();
		off.unmount();
		stubFetch({ "/monitoring/approval-rules": 500 });
		const failed = renderHook(() => useApprovalRules());
		await waitFor(() => expect(failed.result.current.error).toBe("HTTP 500"));
	});

	test("useFlowHealth exposes flows and load failures, and reports failures", async () => {
		stubFetch({
			"/monitoring/flow-health": {
				generatedAt: "2026-01-01T00:00:00Z",
				flows: [{ id: "helpdesk", source: "file", shadowsFile: false }],
				loadFailures: [
					{
						file: "broken.yaml",
						reason: "parse error",
						since: "2026-01-01T00:00:00Z",
					},
				],
			},
		});
		const ok = renderHook(() => useFlowHealth({ token: "test-token" }));
		await waitFor(() => expect(ok.result.current.flows).toHaveLength(1));
		expect(ok.result.current.loadFailures[0]?.file).toBe("broken.yaml");
		expect(ok.result.current.generatedAt).toBe("2026-01-01T00:00:00Z");
		ok.unmount();
		stubFetch({
			"/monitoring/flow-health": () =>
				Response.json({ error: { message: "store offline" } }, { status: 503 }),
		});
		const failed = renderHook(() => useFlowHealth());
		await waitFor(() =>
			expect(failed.result.current.error).toBe("store offline"),
		);
	});

	test("useHistoryFacets lists flows and users and reports failures", async () => {
		stubFetch({ "/monitoring/history/facets": { flows: ["helpdesk"] } });
		const ok = renderHook(() => useHistoryFacets({ token: "test-token" }));
		await waitFor(() => expect(ok.result.current.isLoading).toBe(false));
		expect(ok.result.current.facets).toEqual({
			flows: ["helpdesk"],
			users: [],
		});
		ok.unmount();
		stubFetch({ "/monitoring/history/facets": 500 });
		const failed = renderHook(() => useHistoryFacets());
		await waitFor(() => expect(failed.result.current.error).toBe("HTTP 500"));
	});
});

describe("action hooks", () => {
	test("useTraceAnalysis posts the scope and goal and explains each failure", async () => {
		const fetchMock = stubFetch({
			"/optimizer/analyze/exec-ok": {
				analysis: { summary: "fine", suggestions: [] },
			},
			"/optimizer/analyze/exec-empty": {},
			"/optimizer/analyze/exec-off": 501,
			"/optimizer/analyze/exec-gone": 404,
			"/optimizer/analyze/exec-auth": 401,
			"/optimizer/analyze/exec-500": () =>
				new Response("oops", { status: 500 }),
			"/optimizer/analyze/exec-net": "throw",
		});
		const { result } = renderHook(() =>
			useTraceAnalysis({ token: "test-token" }),
		);
		await act(() =>
			result.current.analyze("exec-ok", {
				scopeNodeIds: ["n-1"],
				goal: "fewer tokens",
			}),
		);
		expect(result.current.analysis).toEqual({
			summary: "fine",
			suggestions: [],
		});
		expect(must(fetchMock.calls()[0]).body).toEqual({
			scopeNodeIds: ["n-1"],
			goal: "fewer tokens",
		});
		await act(() =>
			result.current.analyze("exec-ok", { scopeNodeIds: [], goal: "" }),
		);
		expect(must(fetchMock.calls()[1]).body).toEqual({});

		const messages: Array<string | null> = [];
		for (const id of [
			"exec-empty",
			"exec-off",
			"exec-gone",
			"exec-auth",
			"exec-500",
			"exec-net",
		]) {
			await act(() => result.current.analyze(id));
			messages.push(result.current.error);
		}
		// 501 and 404 carry the backend message when there is one (here the stub's).
		expect(messages[1]).toBe("status 501");
		expect(messages[2]).toBe("status 404");
		expect(messages[3]).toMatch(/^Unauthorized/);
		expect(messages[4]).toBe("Analysis failed (HTTP 500).");
		expect(messages[5]).toBe("connection refused");
		expect(messages[0]).toBeTruthy();
		expect(result.current.analyzingId).toBeNull();
		act(() => result.current.clear());
		expect(result.current.error).toBeNull();
	});

	test("useCreateVariant posts a seeded run and explains each failure", async () => {
		const fetchMock = stubFetch({
			"/optimizer/helpdesk/run": {},
			"/optimizer/off/run": 501,
			"/optimizer/auth/run": 401,
			"/optimizer/bad/run": () =>
				Response.json({ error: { message: "edit rejected" } }, { status: 422 }),
			"/optimizer/net/run": "throw",
		});
		const { result } = renderHook(() =>
			useCreateVariant({ token: "test-token" }),
		);
		let created: string | null = null;
		await act(async () => {
			created = await result.current.create({
				flowId: "helpdesk",
				suggestionId: "s-1",
				edit: { op: "x" },
				targetNodeId: "n-1",
				scopeNodeIds: ["n-1"],
			});
		});
		expect(created).toBe("helpdesk");
		expect(must(fetchMock.calls()[0]).body).toEqual({
			seedEdits: [{ op: "x" }],
			variantCount: 0,
			allowStructural: true,
			async: true,
			targetNodeId: "n-1",
			scopeNodeIds: ["n-1"],
		});
		const messages: Array<string | null> = [];
		for (const flowId of ["off", "auth", "bad", "net"]) {
			await act(async () => {
				await result.current.create({ flowId, suggestionId: "s", edit: {} });
			});
			messages.push(result.current.error);
		}
		expect(messages[0]).toMatch(/optimizer is not enabled/);
		expect(messages[1]).toMatch(/^Unauthorized/);
		expect(messages[2]).toBe("edit rejected");
		expect(messages[3]).toBe("connection refused");
		act(() => result.current.clear());
		expect(result.current.error).toBeNull();
	});

	test("useDebugDownload saves the trace as a JSON file and reports failures", async () => {
		stubFetch({
			"/monitoring/debug/exec-1": { events: [] },
			"/monitoring/debug/missing": () =>
				Response.json(
					{ error: { message: "trace aged out" } },
					{ status: 404 },
				),
		});
		const createObjectURL = vi.fn(() => "blob:trace");
		const revokeObjectURL = vi.fn();
		Object.assign(URL, { createObjectURL, revokeObjectURL });
		const click = vi
			.spyOn(HTMLAnchorElement.prototype, "click")
			.mockImplementation(() => {});
		const { result } = renderHook(() =>
			useDebugDownload({ token: "test-token" }),
		);
		await act(() => result.current.download("exec-1"));
		expect(click).toHaveBeenCalledTimes(1);
		expect(createObjectURL).toHaveBeenCalledTimes(1);
		expect(revokeObjectURL).toHaveBeenCalledWith("blob:trace");
		expect(result.current.error).toBeNull();
		await act(() => result.current.download("missing"));
		expect(result.current.error).toBe("trace aged out");
		expect(result.current.downloadingId).toBeNull();
	});
});
