// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * search-credentials.test.ts
 *
 * The credential Extract presents to Search: one token per tenant, never the
 * token of another tenant, and no request at all for a job without one.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRevisionClient,
  RevisionPermanentError,
  RevisionTransientError,
} from "../src/revision-client.js";
import { createTenantSearchAuthorization, type SearchTokenConfig } from "../src/search-credentials.js";
import { testLogger } from "./helpers.js";

const TOKENS: SearchTokenConfig = {
  url: "http://idp.test/token",
  clientId: "extract",
  clientSecret: "geheim",
  username: "indexer",
  password: "app-password",
  audience: "atf-api",
  scopes: ["openid", "vectorsearch.write"],
  tenantParam: "tenant",
  publicHost: "login.example.org",
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** An identity provider that names the tenant in the token. */
function identityProvider() {
  const requests: URLSearchParams[] = [];
  const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    const form = init?.body as URLSearchParams;
    requests.push(form);
    return form.get("grant_type") === "client_credentials"
      ? json(200, { access_token: "subject", expires_in: 300 })
      : json(200, { access_token: `for-${form.get("tenant")}`, expires_in: 300 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { requests, fetchMock };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("tenant tokens", () => {
  it("names the OAuth error code of a refusal, and nothing else from the body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(400, { error: "invalid_target", error_description: "geheim" })));
    await expect(createTenantSearchAuthorization(TOKENS)("a")).rejects.toThrow(/HTTP 400 \(invalid_target\)$/);
    vi.stubGlobal("fetch", vi.fn(async () => json(400, { error: "geheim" })));
    await expect(createTenantSearchAuthorization(TOKENS)("a")).rejects.toThrow(/HTTP 400$/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 400 })));
    await expect(createTenantSearchAuthorization(TOKENS)("a")).rejects.toThrow(/HTTP 400$/);
  });

  it("exchanges the service account token once per tenant and renews it before expiry", async () => {
    const { requests, fetchMock } = identityProvider();
    let now = 0;
    const authorize = createTenantSearchAuthorization(TOKENS, () => now);
    const [a, again, b] = await Promise.all([authorize("a"), authorize("a"), authorize("b")]);
    expect([a, again, b]).toEqual(["Bearer for-a", "Bearer for-a", "Bearer for-b"]);
    expect(requests).toHaveLength(3);
    expect(Object.fromEntries(requests[1] as URLSearchParams)).toMatchObject({
      subject_token: "subject",
      audience: "atf-api",
      tenant: "a",
      scope: "openid vectorsearch.write",
    });
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.headers).toMatchObject({ "x-forwarded-host": "login.example.org" });
    expect(init?.redirect).toBe("error");

    now = 239_000;
    await authorize("a");
    expect(requests).toHaveLength(3);
    now = 241_000;
    await authorize("a");
    expect(requests).toHaveLength(5);
  });

  it("refuses a job without a tenant before any request", async () => {
    const { fetchMock } = identityProvider();
    const client = createRevisionClient(
      { url: "http://search.test", token: "static", tenantTokens: TOKENS, collection: "c", timeoutMs: 0, caCertFile: null },
      testLogger,
    );
    await expect(client.getState({ reference: "r", revisionId: "v" })).rejects.toBeInstanceOf(RevisionPermanentError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats an identity provider outage as transient and does not leak the answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(503, { error: "geheim" })));
    const client = createRevisionClient(
      { url: "http://search.test", token: null, tenantTokens: TOKENS, collection: "c", timeoutMs: 0, caCertFile: null },
      testLogger,
    );
    const error = await client.getState({ reference: "r", revisionId: "v", tenantId: "a" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RevisionTransientError);
    expect(String(error)).not.toContain("geheim");
  });

  it("asks again after a failed request", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(503, {})));
    const authorize = createTenantSearchAuthorization(TOKENS);
    await expect(authorize("a")).rejects.toMatchObject({ retryable: true });
    identityProvider();
    await expect(authorize("a")).resolves.toBe("Bearer for-a");
  });
});
