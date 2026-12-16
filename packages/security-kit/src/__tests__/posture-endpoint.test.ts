// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
	buildPeerPostureReport,
	createPeerPostureHandler,
	parsePeerPostureReport,
	verifyBearerToken,
	worstPeerPostureStatus,
	type PeerPostureCheck,
	type PostureRequestLike,
	type PostureResponseLike,
} from "../server/posture-endpoint.ts";

describe("worstPeerPostureStatus", () => {
	test("ok for empty or all-ok checks", () => {
		expect(worstPeerPostureStatus([])).toBe("ok");
		expect(
			worstPeerPostureStatus([
				{ id: "a", status: "ok" },
				{ id: "b", status: "ok" },
			]),
		).toBe("ok");
	});
	test("warn dominates ok", () => {
		expect(
			worstPeerPostureStatus([
				{ id: "a", status: "ok" },
				{ id: "b", status: "warn" },
			]),
		).toBe("warn");
	});
	test("fail dominates everything", () => {
		expect(
			worstPeerPostureStatus([
				{ id: "a", status: "fail" },
				{ id: "b", status: "warn" },
				{ id: "c", status: "ok" },
			]),
		).toBe("fail");
	});
});

describe("buildPeerPostureReport", () => {
	test("derives the aggregate status and stamps checkedAt", () => {
		const now = () => new Date("2026-06-01T12:00:00.000Z");
		const report = buildPeerPostureReport(
			"search",
			[
				{ id: "auth_mode", status: "ok" },
				{ id: "transport", status: "warn", message: "tls off" },
			],
			now,
		);
		expect(report).toEqual({
			service: "search",
			status: "warn",
			checkedAt: "2026-06-01T12:00:00.000Z",
			checks: [
				{ id: "auth_mode", status: "ok" },
				{ id: "transport", status: "warn", message: "tls off" },
			],
		});
	});
});

describe("parsePeerPostureReport", () => {
	const valid = {
		service: "gate",
		status: "ok",
		checkedAt: "2026-06-01T12:00:00.000Z",
		checks: [{ id: "auth_mode", status: "ok", message: "token auth" }],
	} as const;

	test("accepts a valid report", () => {
		expect(parsePeerPostureReport(valid)).toEqual(valid);
	});
	test("rejects non-objects and arrays", () => {
		expect(parsePeerPostureReport(null)).toBeUndefined();
		expect(parsePeerPostureReport("nope")).toBeUndefined();
		expect(parsePeerPostureReport([])).toBeUndefined();
	});
	test("rejects a missing or empty service", () => {
		expect(
			parsePeerPostureReport({ ...valid, service: "" }),
		).toBeUndefined();
	});
	test("rejects an unknown top-level status", () => {
		expect(
			parsePeerPostureReport({ ...valid, status: "degraded" }),
		).toBeUndefined();
	});
	test("rejects an empty checks array", () => {
		expect(parsePeerPostureReport({ ...valid, checks: [] })).toBeUndefined();
	});
	test("rejects checks with an unknown status", () => {
		expect(
			parsePeerPostureReport({
				...valid,
				checks: [{ id: "x", status: "maybe" }],
			}),
		).toBeUndefined();
	});
	test("rejects a non-string message", () => {
		expect(
			parsePeerPostureReport({
				...valid,
				checks: [{ id: "x", status: "ok", message: 42 }],
			}),
		).toBeUndefined();
	});
	test("accepts a check without a message", () => {
		const parsed = parsePeerPostureReport({
			...valid,
			checks: [{ id: "x", status: "warn" }],
		});
		expect(parsed?.checks).toEqual([{ id: "x", status: "warn" }]);
	});
});

describe("verifyBearerToken", () => {
	const tokens = ["secret-token-value-1234"];

	test("accepts the configured token", () => {
		expect(
			verifyBearerToken("Bearer secret-token-value-1234", tokens),
		).toEqual({ authorized: true });
	});
	test("accepts a rotation token presented alongside", () => {
		expect(
			verifyBearerToken("Bearer rotation-token-5678", [
				"secret-token-value-1234",
				null,
				"rotation-token-5678",
			]),
		).toEqual({ authorized: true });
	});
	test("rejects a wrong token", () => {
		expect(verifyBearerToken("Bearer wrong-token-here-9999", tokens)).toEqual(
			{ authorized: false, reason: "invalid_token" },
		);
	});
	test("rejects a missing header", () => {
		expect(verifyBearerToken(undefined, tokens)).toEqual({
			authorized: false,
			reason: "missing_token",
		});
	});
	test("rejects a non-bearer scheme", () => {
		expect(verifyBearerToken("Basic dXNlcjpwYXNz", tokens)).toEqual({
			authorized: false,
			reason: "missing_token",
		});
	});
	test("rejects an empty bearer value", () => {
		expect(verifyBearerToken("Bearer    ", tokens)).toEqual({
			authorized: false,
			reason: "missing_token",
		});
	});
	test("rejects everything when no token is configured", () => {
		expect(verifyBearerToken("Bearer anything", [null, undefined, ""])).toEqual(
			{ authorized: false, reason: "invalid_token" },
		);
	});
	test("is scheme-case-insensitive", () => {
		expect(
			verifyBearerToken("bearer secret-token-value-1234", tokens),
		).toEqual({ authorized: true });
	});
});

/** Minimal fake response capturing the status and JSON body. */
function fakeResponse(): {
	res: PostureResponseLike;
	status: () => number | undefined;
	body: () => unknown;
} {
	let statusCode: number | undefined;
	let jsonBody: unknown;
	return {
		res: {
			status(code: number) {
				statusCode = code;
				return {
					json(body: unknown) {
						jsonBody = body;
						return undefined;
					},
				};
			},
		},
		status: () => statusCode,
		body: () => jsonBody,
	};
}

function fakeRequest(authorization?: string): PostureRequestLike {
	return {
		header(name: string) {
			return name.toLowerCase() === "authorization" ? authorization : undefined;
		},
	};
}

describe("createPeerPostureHandler", () => {
	const checks: readonly PeerPostureCheck[] = [
		{ id: "auth_mode", status: "ok" },
		{ id: "transport", status: "warn", message: "tls off" },
	];
	const now = () => new Date("2026-06-01T12:00:00.000Z");

	test("404 when no token is configured", () => {
		const handler = createPeerPostureHandler({
			service: "search",
			checks: () => checks,
			tokens: () => [null, undefined, ""],
			now,
		});
		const { res, status, body } = fakeResponse();
		handler(fakeRequest("Bearer whatever-token-123"), res);
		expect(status()).toBe(404);
		expect(body()).toEqual({ error: "posture_endpoint_disabled" });
	});
	test("401 without a token header", () => {
		const handler = createPeerPostureHandler({
			service: "search",
			checks: () => checks,
			tokens: () => ["configured-posture-token"],
			now,
		});
		const { res, status, body } = fakeResponse();
		handler(fakeRequest(undefined), res);
		expect(status()).toBe(401);
		expect(body()).toEqual({ error: "missing_token" });
	});
	test("401 for a wrong token — no details leak", () => {
		const handler = createPeerPostureHandler({
			service: "search",
			checks: () => checks,
			tokens: () => ["configured-posture-token"],
			now,
		});
		const { res, status, body } = fakeResponse();
		handler(fakeRequest("Bearer wrong-token-000"), res);
		expect(status()).toBe(401);
		expect(JSON.stringify(body())).not.toContain("auth_mode");
	});
	test("200 with the full report for a valid token", () => {
		const handler = createPeerPostureHandler({
			service: "search",
			checks: () => checks,
			tokens: () => ["configured-posture-token"],
			now,
		});
		const { res, status, body } = fakeResponse();
		handler(fakeRequest("Bearer configured-posture-token"), res);
		expect(status()).toBe(200);
		expect(body()).toEqual({
			service: "search",
			status: "warn",
			checkedAt: "2026-06-01T12:00:00.000Z",
			checks,
		});
	});
	test("accepts a rotation token", () => {
		const handler = createPeerPostureHandler({
			service: "gate",
			checks: () => checks,
			tokens: () => ["old-token-aaaa", "new-token-bbbb"],
			now,
		});
		const { res, status } = fakeResponse();
		handler(fakeRequest("Bearer new-token-bbbb"), res);
		expect(status()).toBe(200);
	});
});
