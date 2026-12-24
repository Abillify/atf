// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The choice between a static bearer and a token per tenant. The exchange itself
 * is covered where it is used: apps/extract/tests/search-credentials.test.ts.
 */

import { expect, test } from "bun:test";
import { TenantTokenError, tenantAuthorizationFor } from "../src/index.js";

const tenantTokens = {
	url: "http://idp.invalid/token",
	clientId: "c",
	clientSecret: "s",
	username: null,
	password: null,
	audience: "a",
	scopes: [],
	tenantParam: "tenant",
	publicHost: null,
};

test("sends the static token, or none, when no token endpoint is configured", async () => {
	expect(await tenantAuthorizationFor({ token: "t" })("acme")).toBe("Bearer t");
	expect(await tenantAuthorizationFor({ token: null, tenantTokens: null })("acme")).toBeNull();
});

test("never falls back to the static token once a token endpoint is configured", async () => {
	const authorize = tenantAuthorizationFor({ token: "t", tenantTokens });
	for (const tenant of [undefined, "", "  "]) {
		const error = await authorize(tenant).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(TenantTokenError);
		expect((error as TenantTokenError).retryable).toBe(false);
	}
});
