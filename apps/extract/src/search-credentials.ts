// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * search-credentials.ts
 *
 * The credential Extract presents to Search, per tenant.
 *
 * `SEARCH_TOKEN` is one static bearer and therefore one Search tenant: enough
 * for a single-tenant installation, wrong for an Extract that serves many. With
 * `SEARCH_TOKEN_URL` set, Extract instead obtains a short-lived token for the
 * tenant of the job from the identity provider:
 *
 *   1. client credentials of a service account → the subject token
 *   2. RFC 8693 token exchange with the tenant in `SEARCH_TOKEN_TENANT_PARAM`
 *      → an access token whose verified claim names that tenant
 *
 * Search keeps deriving the tenant from the verified token only; no header
 * asserts one. A job without a tenant is refused rather than written under a
 * default, and tokens are requested when needed, so a job that outlives one
 * token simply gets the next.
 */

import { createHash } from "node:crypto";

/** The identity provider configuration for tenant-scoped Search tokens. */
export interface SearchTokenConfig {
  /** SEARCH_TOKEN_URL — OAuth 2.0 token endpoint. */
  url: string;
  /** SEARCH_TOKEN_CLIENT_ID */
  clientId: string;
  /** SEARCH_TOKEN_CLIENT_SECRET */
  clientSecret: string;
  /** SEARCH_TOKEN_USERNAME — service account of the client-credentials grant. */
  username: string | null;
  /** SEARCH_TOKEN_PASSWORD */
  password: string | null;
  /** SEARCH_TOKEN_AUDIENCE — audience Search accepts. */
  audience: string;
  /** SEARCH_TOKEN_SCOPES */
  scopes: readonly string[];
  /** SEARCH_TOKEN_TENANT_PARAM — form field that names the tenant. */
  tenantParam: string;
  /** SEARCH_TOKEN_PUBLIC_HOST — issuer host when the URL is an internal one. */
  publicHost: string | null;
}

/** The `Authorization` value for a tenant; null sends the request without one. */
export type SearchAuthorization = (tenantId: string | undefined) => Promise<string | null>;

/** Obtaining a tenant token failed. `retryable` tells an outage from a refusal. */
export class SearchCredentialError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "SearchCredentialError";
    this.retryable = retryable;
  }
}

/** Renew this long before expiry, so a token never expires in flight. */
const REFRESH_MARGIN_MS = 60_000;
/** Lifetime assumed when the provider states none. */
const FALLBACK_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Bounds the cache of an installation with very many tenants. */
const MAX_CACHED_TENANTS = 1_000;

/** Token endpoint errors of RFC 6749 §5.2 and RFC 8693 §2.2.2. */
const OAUTH_ERRORS: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_target",
]);

interface Token {
  value: string;
  renewAt: number;
}

export function staticSearchAuthorization(token: string | null): SearchAuthorization {
  const value = token === null ? null : `Bearer ${token}`;
  return () => Promise.resolve(value);
}

export function createTenantSearchAuthorization(
  config: SearchTokenConfig,
  now: () => number = Date.now,
): SearchAuthorization {
  const scope = config.scopes.join(" ");
  const tokens = new Map<string, Token>();
  const inFlight = new Map<string, Promise<Token>>();

  async function requestToken(fields: Record<string, string>, what: string): Promise<Token> {
    let response: Response;
    try {
      response = await fetch(config.url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
          ...(config.publicHost !== null
            ? { "x-forwarded-host": config.publicHost, "x-forwarded-proto": "https" }
            : {}),
        },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          scope,
          ...fields,
        }),
        // The body carries credentials; a redirect must not take them elsewhere.
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new SearchCredentialError(
        `The token endpoint could not be reached for the ${what}: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
    if (!response.ok) {
      // The body may echo request fields; only the status and a registered
      // OAuth error code are reported.
      const refusal = (await response.json().catch(() => null)) as { error?: unknown } | null;
      const code = refusal?.error;
      const reason = typeof code === "string" && OAUTH_ERRORS.has(code) ? ` (${code})` : "";
      throw new SearchCredentialError(
        `The token endpoint refused the ${what} with HTTP ${response.status}${reason}`,
        response.status >= 500 || response.status === 429,
      );
    }
    const body = (await response.json().catch(() => ({}))) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (typeof body.access_token !== "string" || body.access_token === "") {
      throw new SearchCredentialError(`The token endpoint returned no token for the ${what}`, true);
    }
    const ttl =
      typeof body.expires_in === "number" && body.expires_in > 0
        ? body.expires_in * 1000
        : FALLBACK_TTL_MS;
    return {
      value: body.access_token,
      // A token shorter than the margin is still used for half its life.
      renewAt: now() + Math.max(ttl - REFRESH_MARGIN_MS, ttl / 2),
    };
  }

  /** One request per key at a time, reused until shortly before expiry. */
  async function cached(key: string, load: () => Promise<Token>): Promise<string> {
    const known = tokens.get(key);
    if (known !== undefined && known.renewAt > now()) return known.value;
    let pending = inFlight.get(key);
    if (pending === undefined) {
      pending = load().finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    const token = await pending;
    if (tokens.size >= MAX_CACHED_TENANTS) tokens.clear();
    tokens.set(key, token);
    return token.value;
  }

  const subjectToken = (): Promise<string> =>
    cached("subject", () =>
      requestToken(
        {
          grant_type: "client_credentials",
          ...(config.username !== null ? { username: config.username } : {}),
          ...(config.password !== null ? { password: config.password } : {}),
        },
        "service account",
      ),
    );

  return async (tenantId) => {
    const tenant = tenantId?.trim();
    if (!tenant) {
      throw new SearchCredentialError("Search needs the tenant of the job, and this one has none", false);
    }
    const key = `tenant:${createHash("sha256").update(tenant).digest("hex")}`;
    const token = await cached(key, async () =>
      requestToken(
        {
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token: await subjectToken(),
          subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
          audience: config.audience,
          [config.tenantParam]: tenant,
        },
        "tenant",
      ),
    );
    return `Bearer ${token}`;
  };
}

/** The authorization a Search target is configured for. */
export function searchAuthorizationFor(config: {
  token: string | null;
  tenantTokens?: SearchTokenConfig | null;
}): SearchAuthorization {
  return config.tenantTokens
    ? createTenantSearchAuthorization(config.tenantTokens)
    : staticSearchAuthorization(config.token);
}
