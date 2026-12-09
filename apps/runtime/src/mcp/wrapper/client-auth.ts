// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * mcp/wrapper/client-auth.ts
 *
 * Token exchange, bearer resolution and recovery after an authorization rejection, plus the per-caller token clients.
 *
 * Moved out of `client.ts` unchanged: each function is the body of a
 * `McpWrapper` method with `this` renamed to `self`; the class keeps a method
 * of the same name that delegates here.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { decodeJwt } from "jose";
import type { McpServerConfig } from "../../config/index.js";
import { EXCHANGE_EXPIRY_MARGIN_MS, type TokenExchanger } from "../../auth/token-exchange.js";
import { isAuthRejectedError, isConnectionError, isSessionExpiredError } from "./client-errors.js";
import { normaliseIssuerUrl, sessionIdentityHash, type ClientLease, type TokenClientEntry } from "./client-internals.js";
import type { McpWrapper } from "./client.js";

/**
 * (Re)builds the token exchanger(s) of a server from its config. A plain
 * `tokenExchange` gets one exchanger for its `audience`; an
 * `audienceByOrigin` server drops every cached per-audience exchanger so a
 * changed map takes effect, and builds them again on demand.
 */
export function installTokenExchanger(self: McpWrapper, config: McpServerConfig): void {
  const prefix = `${config.name}\u0000`;
  for (const key of self.audienceExchangers.keys()) {
    if (key.startsWith(prefix)) self.audienceExchangers.delete(key);
  }
  if (config.tokenExchange?.audienceByOrigin !== undefined) {
    self.tokenExchangers.delete(config.name);
    return;
  }
  const exchanger = self.tokenExchangerFactory(config);
  if (exchanger !== undefined)
    self.tokenExchangers.set(config.name, exchanger);
  else self.tokenExchangers.delete(config.name);
}

/** True when the server exchanges caller tokens at all (any audience mode). */
export function hasTokenExchange(self: McpWrapper, serverName: string): boolean {
  return (
    self.tokenExchangers.has(serverName) ||
    self.configs.get(serverName)?.tokenExchange?.audienceByOrigin !== undefined
  );
}

/**
 * The exchanger for one request. For an `audienceByOrigin` server the
 * audience is looked up by the origin of the request-resolved endpoint
 * (falling back to `tokenExchange.audience`); an origin with neither throws,
 * fail-closed, instead of minting a token for some other deployment.
 */
export function exchangerFor(self: McpWrapper, serverName: string, resolvedUrl: string | undefined): TokenExchanger | undefined {
  const config = self.configs.get(serverName);
  const tx = config?.tokenExchange;
  if (config === undefined || tx?.audienceByOrigin === undefined) {
    return self.tokenExchangers.get(serverName);
  }
  if (resolvedUrl === undefined) {
    throw new Error(
      `Token exchange for MCP server ${serverName} needs the request-resolved endpoint to pick an audience`,
    );
  }
  const origin = new URL(resolvedUrl).origin;
  const audience = tx.audienceByOrigin[origin] ?? tx.audience;
  if (audience === undefined) {
    throw new Error(
      `Token exchange for MCP server ${serverName}: no audience configured for origin ${origin} ` +
        "(tokenExchange.audienceByOrigin has no entry and no fallback audience is set)",
    );
  }
  const key = `${serverName}\u0000${audience}`;
  const cached = self.audienceExchangers.get(key);
  if (cached !== undefined) return cached;
  const built = self.tokenExchangerFactory({
    ...config,
    tokenExchange: { ...tx, audience },
  });
  if (built === undefined) {
    throw new Error(
      `Token exchange for MCP server ${serverName}: no exchanger could be built for audience ${audience}`,
    );
  }
  self.audienceExchangers.set(key, built);
  return built;
}

export function forwardsCallerSession(self: McpWrapper, serverName: string): boolean {
  const config = self.configs.get(serverName);
  return config !== undefined && config.tokenExchange === undefined;
}

export async function targetSubject(
  self: McpWrapper,
  serverName: string,
  subjectToken: string | undefined,
  requestParams?: Record<string, unknown>,
): Promise<string | undefined> {
  if (!self._hasTokenExchange(serverName)) return undefined;
  if (subjectToken === undefined || subjectToken === "") return undefined;
  if (!self._shouldExchangeSubjectToken(serverName, subjectToken)) return undefined;
  const config = self.configs.get(serverName);
  const resolvedUrl =
    config !== undefined
      ? self._resolveEndpoint(config, requestParams)
      : undefined;
  // Same cached exchange the subsequent callTool uses — no extra IdP round
  // trip. The payload is only read (not trusted) to mirror the subject the
  // peer will verify itself; the peer still validates signature and claims.
  const { bearer } = await self._resolveBearer(
    serverName,
    subjectToken,
    resolvedUrl,
  );
  if (bearer === undefined) return undefined;
  try {
    const sub = decodeJwt(bearer).sub;
    return typeof sub === "string" && sub.trim() !== ""
      ? sub.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Returns true when a caller's subject token is eligible for RFC 8693 token
 * exchange on `serverName`. When `tokenExchange.subjectIssuers` is omitted,
 * every subject token is exchanged (existing behaviour). When configured,
 * only tokens whose decoded `iss` matches one of the listed issuers
 * (trailing slashes ignored) are exchanged; tokens from other trusted
 * issuers are passed through unchanged via `forwardAuthToken`.
 */
export function shouldExchangeSubjectToken(self: McpWrapper, serverName: string, subjectToken: string): boolean {
  const subjectIssuers =
    self.configs.get(serverName)?.tokenExchange?.subjectIssuers;
  if (subjectIssuers === undefined || subjectIssuers.length === 0) {
    return true;
  }
  let iss: unknown;
  try {
    iss = decodeJwt(subjectToken).iss;
  } catch {
    return false;
  }
  if (typeof iss !== "string" || iss.trim() === "") {
    return false;
  }
  const normalisedIss = normaliseIssuerUrl(iss);
  return subjectIssuers.some(
    (allowed) => normaliseIssuerUrl(allowed) === normalisedIss,
  );
}

/**
 * Resolves the bearer actually forwarded to a server from the caller's
 * subject token. For a token-exchange server this performs the RFC 8693
 * exchange (cached) when the subject token's issuer is eligible; for every
 * other server or non-matching issuer the subject token is returned
 * unchanged. A failed exchange throws — fail-closed — so a session is never
 * created with the wrong-audience subject token as a silent fallback.
 */
export async function resolveBearer(
  self: McpWrapper,
  serverName: string,
  subjectToken: string | undefined,
  resolvedUrl?: string,
): Promise<{ bearer: string | undefined; expiresAt?: number }> {
  if (
    !self._hasTokenExchange(serverName) ||
    subjectToken === undefined ||
    subjectToken === "" ||
    !self._shouldExchangeSubjectToken(serverName, subjectToken)
  ) {
    return { bearer: subjectToken };
  }
  const exchanger = self._exchangerFor(serverName, resolvedUrl);
  if (exchanger === undefined) return { bearer: subjectToken };
  const result = await exchanger.exchange(subjectToken);
  if (!result.ok) {
    throw new Error(
      `Token exchange for MCP server ${serverName} failed: ${result.detail}`,
    );
  }
  return { bearer: result.token.token, expiresAt: result.token.expiresAt };
}

/**
 * Decides whether a failed request warrants rebuilding its session: session
 * expiry and connection loss always do; a 401 does only on a token-exchange
 * server with an exchange-eligible caller token, where the cached exchanged
 * token for that caller is dropped first so the rebuilt session carries a
 * fresh one.
 */
export function shouldRecover(
  self: McpWrapper,
  serverName: string,
  err: unknown,
  subjectToken?: string,
  resolvedUrl?: string,
): boolean {
  if (isSessionExpiredError(err) || isConnectionError(err)) return true;
  let exchanger: TokenExchanger | undefined;
  try {
    exchanger = self._exchangerFor(serverName, resolvedUrl);
  } catch {
    exchanger = undefined;
  }
  if (
    exchanger !== undefined &&
    subjectToken !== undefined &&
    subjectToken !== "" &&
    self._shouldExchangeSubjectToken(serverName, subjectToken) &&
    isAuthRejectedError(err)
  ) {
    exchanger.invalidate(subjectToken);
    return true;
  }
  return false;
}

/**
 * Best-effort session rebuild after a token-exchange server rejected the
 * exchanged bearer with 401. Recovery errors are swallowed so the caller
 * sees the original failure; a later call retries the rebuild on its own.
 */
export async function recoverAfterAuthRejection(
  self: McpWrapper,
  serverName: string,
  client: Client | undefined,
  subjectToken: string | undefined,
  error: unknown,
  resolvedUrl?: string,
): Promise<void> {
  let exchanger: TokenExchanger | undefined;
  try {
    exchanger = self._exchangerFor(serverName, resolvedUrl);
  } catch {
    exchanger = undefined;
  }
  if (
    exchanger === undefined ||
    client === undefined ||
    subjectToken === undefined ||
    subjectToken === "" ||
    !isAuthRejectedError(error)
  ) {
    return;
  }
  exchanger.invalidate(subjectToken);
  try {
    await self._recoverClient(
      serverName,
      client,
      subjectToken,
      undefined,
      resolvedUrl,
    );
  } catch {
    // Intentionally ignored: the original 401 is the relevant failure.
  }
}

/**
 * True when `client` was created with an exchanged bearer that is expired or
 * inside the refresh margin. The bearer is fixed for the lifetime of a
 * session, so such a session must be rebuilt (re-exchanging) before use.
 */
export function hasStaleBearer(self: McpWrapper, client: Client): boolean {
  const expiresAt = self.bearerExpiries.get(client);
  return (
    expiresAt !== undefined &&
    expiresAt - EXCHANGE_EXPIRY_MARGIN_MS <= Date.now()
  );
}

/**
 * Returns the per-caller MCP client for a forwardAuthToken server, creating
 * and connecting it (authenticated with `token` as the bearer) on first use.
 * Concurrent cold starts share one creation promise. Failed creation promises
 * are removed so a later call can retry.
 */
export async function getTokenClient(self: McpWrapper, serverName: string, token: string, resolvedUrl?: string): Promise<Client> {
  const config = self._requireConfig(serverName);
  const tokenKey = sessionIdentityHash(token, resolvedUrl);

  let perServer = self.tokenClients.get(serverName);
  if (perServer === undefined) {
    perServer = new Map();
    self.tokenClients.set(serverName, perServer);
  }
  const existing = perServer.get(tokenKey);
  if (existing !== undefined && self._hasStaleBearer(existing.client)) {
    // The session's exchanged bearer has lapsed while the caller's subject
    // token is still valid: rebuild the session (the exchange cache misses
    // for a lapsed token, so this mints a fresh one). One attempt only — an
    // IdP issuing lifetimes below the margin must not cause a rebuild loop.
    await self._recoverClient(serverName, existing.client, token, undefined, resolvedUrl);
    const rebuilt = self.tokenClients.get(serverName)?.get(tokenKey);
    if (rebuilt !== undefined) {
      rebuilt.lastUsed = Date.now();
      return rebuilt.client;
    }
  } else if (existing !== undefined) {
    existing.lastUsed = Date.now();
    return existing.client;
  }

  let creations = self.tokenClientCreations.get(serverName);
  if (creations === undefined) {
    creations = new Map();
    self.tokenClientCreations.set(serverName, creations);
  }
  const inFlight = creations.get(tokenKey);
  if (inFlight !== undefined) return (await inFlight).client;

  const creation = (async (): Promise<TokenClientEntry> => {
    const client = await self._createClient(config, token, resolvedUrl);
    const raced = perServer.get(tokenKey);
    if (raced !== undefined) {
      void client.close().catch(() => {});
      return raced;
    }
    const entry: TokenClientEntry = {
      client,
      lastUsed: Date.now(),
      leases: 0,
      retireWhenIdle: false,
    };
    perServer.set(tokenKey, entry);
    self._evictTokenClients(perServer);
    return entry;
  })();
  creations.set(tokenKey, creation);
  try {
    return (await creation).client;
  } finally {
    if (creations.get(tokenKey) === creation) creations.delete(tokenKey);
    if (creations.size === 0) self.tokenClientCreations.delete(serverName);
  }
}

export async function acquireTokenClient(self: McpWrapper, serverName: string, token: string, resolvedUrl?: string): Promise<ClientLease> {
  const client = await self._getTokenClient(serverName, token, resolvedUrl);
  const perServer = self.tokenClients.get(serverName);
  const entry = perServer?.get(sessionIdentityHash(token, resolvedUrl));
  if (entry === undefined || entry.client !== client) {
    // Recovery may have replaced the just-created generation. Retry against
    // the current pool entry rather than leasing an untracked client.
    return await self._acquireTokenClient(serverName, token, resolvedUrl);
  }
  entry.leases += 1;
  entry.lastUsed = Date.now();
  let released = false;
  return {
    client,
    release: () => {
      if (released) return;
      released = true;
      entry.leases -= 1;
      entry.lastUsed = Date.now();
      if (entry.leases === 0 && entry.retireWhenIdle) {
        void entry.client.close().catch(() => {});
      }
      if (perServer !== undefined) self._evictTokenClients(perServer);
    },
  };
}

/**
 * Removes least-recently-used sessions from the pool at the configured cap.
 * A leased victim is marked for retirement and closed only by its final
 * release, so the victim choice cannot change while its call is active.
 */
export function evictTokenClients(self: McpWrapper, perServer: Map<string, TokenClientEntry>): void {
  if (perServer.size <= self.maxTokenClientsPerServer) return;
  const sorted = [...perServer.entries()].sort(
    (a, b) => a[1].lastUsed - b[1].lastUsed,
  );
  const removeCount = perServer.size - self.maxTokenClientsPerServer;
  for (const [tokenKey, entry] of sorted.slice(0, removeCount)) {
    perServer.delete(tokenKey);
    entry.retireWhenIdle = true;
    if (entry.leases === 0) void entry.client.close().catch(() => {});
  }
}
