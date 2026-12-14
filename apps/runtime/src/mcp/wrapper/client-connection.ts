// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * mcp/wrapper/client-connection.ts
 *
 * Connecting and reconnecting to MCP servers: client creation, the shared per-server connect, failure backoff and recovery.
 *
 * Moved out of `client.ts` unchanged: each function is the body of a
 * `McpWrapper` method with `this` renamed to `self`; the class keeps a method
 * of the same name that delegates here.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig } from "../../config/index.js";
import { MCP_2026_PROTOCOL_VERSION, Stateless2026Client } from "./stateless-2026-client.js";
import { resolveServerUrl } from "./url-template.js";
import { sessionIdentityHash } from "./client-internals.js";
import type { McpWrapper } from "./client.js";

// -------------------------------------------------------------------------
// connect
// -------------------------------------------------------------------------

/**
 * Register an MCP server and, when possible, establish its shared bootstrap
 * connection. A caller-authenticated server without a static Authorization
 * header deliberately has no shared session: its first connection is created
 * per caller with that caller's bearer token.
 *
 * Self-healing: a failed handshake still registers the server. Every later
 * tool/discovery call that finds no shared client connects on demand
 * (single-flight per server, exponential backoff after failures) instead of
 * failing with "not found"; only unconfigured servers report
 * `MCP server not found: <name> (not configured)`.
 */
export async function connect(self: McpWrapper, config: McpServerConfig): Promise<void> {
  // Build (or drop) the per-server token exchanger before anything else, so a
  // reconnect that changed the auth config takes effect immediately.
  self._installTokenExchanger(config);

  if (config.allowAnonymous === true && config.forwardAuthToken === true) {
    throw new Error(
      `MCP server ${config.name} cannot combine allowAnonymous=true with forwardAuthToken=true`,
    );
  }

  // Keep the config even when the first handshake fails so the periodic
  // reconnect or a caller-scoped session can recover the server.
  self.configs.set(config.name, config);

  const hasBootstrapAuthorization = Object.entries(config.headers ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === "authorization" && value.trim().length > 0,
  );
  if (
    config.urlTemplate !== undefined ||
    (config.forwardAuthToken === true && !hasBootstrapAuthorization)
  ) {
    // Startup has no caller identity — and a urlTemplate endpoint has no
    // fixed URL at all — so connecting here would issue an unauthenticated
    // initialize/server-discover request, produce a misleading 401, and
    // prevent otherwise valid caller-scoped flows from compiling.
    // _getTokenClient() establishes the authenticated session on first use.
    self.clients.delete(config.name);
    self.instructions.delete(config.name);
    self._invalidateCapabilities(config.name);
    return;
  }

  const pending = self._createClient(config);
  let client: Client;
  try {
    client = await self._bounded(
      pending,
      `MCP connect ${config.name}`,
      undefined,
      self._connectTimeoutFor(config),
    );
  } catch (error) {
    // A late SDK connection must not become an unhandled rejection or leak
    // a live transport after bootstrap has already moved on.
    void pending.then((lateClient) => lateClient.close()).catch(() => {});
    // The server stays registered: the first tool call connects on demand
    // (after the backoff window), the periodic reconnect retries as well.
    self._recordConnectFailure(config.name, error);
    throw error;
  }

  self.clients.set(config.name, client);
  self._clearConnectFailure(config.name);
  self._invalidateCapabilities(config.name);

  // Capture the server-level instructions advertised at initialize, so an LLM
  // node can inject this server's guidance when its tools are selected.
  const instr = client.getInstructions();
  if (instr !== undefined && instr.trim().length > 0) {
    self.instructions.set(config.name, instr);
  } else {
    self.instructions.delete(config.name);
  }
}

/**
 * Builds and connects a fresh MCP {@link Client} for the given config.
 *
 * When `authToken` is provided (forwardAuthToken servers, per-caller
 * session), it is sent as `Authorization: Bearer <authToken>`, overriding any
 * static `Authorization` from `config.headers`. Without it, the connection
 * uses the static `config.headers` as-is. For a token-exchange server the
 * subject token is first exchanged (see {@link _resolveBearer}).
 */
export async function createClient(self: McpWrapper, config: McpServerConfig, authToken?: string, resolvedUrl?: string): Promise<Client> {
  // A `urlTemplate` server has no static endpoint: the concrete URL resolved
  // for this request replaces `url` on a config copy, so every transport
  // below (and the stateless 2026 client) sees a plain concrete URL.
  const endpointUrl = resolvedUrl ?? config.url;
  if (endpointUrl === undefined) {
    throw new Error(
      `MCP server ${config.name} requires a request-resolved URL that is missing here`,
    );
  }
  const configuredProfile =
    config.profile ?? config.protocolVersion ?? "2025";
  if (
    config.profile !== undefined &&
    config.protocolVersion !== undefined &&
    config.profile !== config.protocolVersion
  ) {
    throw new Error(`Conflicting MCP profiles for ${config.name}`);
  }
  // Resolve the actual bearer once, here — the single chokepoint every session
  // creation (connect, per-caller cold start, recovery) passes through. For a
  // token-exchange server the subject token is swapped for a token minted for
  // THIS server's audience; for every other server it is forwarded unchanged.
  const { bearer, expiresAt: bearerExpiresAt } = await self._resolveBearer(
    config.name,
    authToken,
    resolvedUrl,
  );
  // Remember when an exchanged bearer lapses, so the session carrying it is
  // rebuilt before use instead of failing every call with 401.
  const trackBearer = (created: Client): Client => {
    if (bearerExpiresAt !== undefined)
      self.bearerExpiries.set(created, bearerExpiresAt);
    return created;
  };
  if (configuredProfile === MCP_2026_PROTOCOL_VERSION) {
    if (config.transport !== "http") {
      throw new Error(
        "MCP 2026-07-28 is supported only with the http transport",
      );
    }
    const native = new Stateless2026Client(
      { ...config, url: endpointUrl },
      bearer,
    );
    await native.connect();
    return trackBearer(native as unknown as Client);
  }

  const client = self.clientFactory({ name: "aiperator", version: "1.0.0" });

  // ADR 0044 (WS05-T26): a stateful server may answer an approval-required
  // tool call with an `elicitation/create` form (the Gate offers it behind
  // `policies.approval.elicitation`). The Runtime has no interactive
  // approval surface on this transport path yet, so the handler answers
  // every request with a clean decline: the server keeps its pending
  // approval open for its operator surfaces (approvals/resolve, Control
  // inbox) instead of blocking on an unanswered request — fail-closed,
  // upstream never blocks. Mapping an elicitation to a Runtime approval
  // request (inbox/widget) is a separate integration step.
  // Guarded because the client factory is injectable and test fakes may
  // not implement handler registration.
  if (typeof client.setRequestHandler === "function") {
    client.setRequestHandler(ElicitRequestSchema, async () => ({
      action: "decline" as const,
    }));
  }

  let transport:
    | StdioClientTransport
    | SSEClientTransport
    | StreamableHTTPClientTransport;

  // Shared for both HTTP transports: static config headers, with the
  // per-caller bearer overriding a static Authorization when present.
  const httpHeaders = (): Record<string, string> => {
    const headers: Record<string, string> = { ...(config.headers ?? {}) };
    if (bearer !== undefined) {
      headers.Authorization = `Bearer ${bearer}`;
    }
    return headers;
  };

  switch (config.transport) {
    case "http": {
      const headers = httpHeaders();
      transport = new StreamableHTTPClientTransport(new URL(endpointUrl), {
        requestInit:
          Object.keys(headers).length > 0 ? { headers } : undefined,
        // All SDK legs (POST JSON-RPC) go through the Egress_Guard.
        fetch: self.fetchFn,
      });
      break;
    }
    case "sse": {
      // The SSE transport needs the headers applied to BOTH legs: the
      // long-lived GET event stream (`eventSourceInit.fetch`) and the
      // POST-back channel (`requestInit`). Passing only `requestInit` would
      // leave the event stream unauthenticated, which is how this previously
      // silently dropped `config.headers` and `forwardAuthToken` entirely —
      // an SSE MCP server behind auth could not be reached at all.
      const headers = httpHeaders();
      transport = new SSEClientTransport(new URL(endpointUrl), {
        // POST-back legs of the SDK use this fetch — guarded too.
        fetch: self.fetchFn,
        ...(Object.keys(headers).length > 0
          ? {
              requestInit: { headers },
              eventSourceInit: {
                // The long-lived GET leg merges auth headers on top of the
                // SDK's own and delegates to the guarded fetch.
                fetch: (url: string | URL, init?: RequestInit) =>
                  self.fetchFn(url, {
                    ...init,
                    headers: {
                      ...(init?.headers as Record<string, string>),
                      ...headers,
                    },
                  }),
              },
            }
          : {}),
      });
      break;
    }
    case "stdio":
      transport = new StdioClientTransport({ command: endpointUrl });
      break;
    default: {
      const _exhaustive: never = config.transport;
      throw new Error(`Unsupported transport: ${String(_exhaustive)}`);
    }
  }

  try {
    await client.connect(transport);
    return trackBearer(client);
  } catch (error) {
    try {
      await client.close();
    } catch {
      // Best effort: preserve the original handshake failure.
    }
    throw error;
  }
}

// -------------------------------------------------------------------------
// reconnect
// -------------------------------------------------------------------------

/**
 * Re-establishes the shared client for the named server using the original
 * config, make-before-break: the replacement session is opened FIRST and the
 * old client is only closed once the new one is live. A failed reconnect
 * (e.g. a handshake timeout while the peer is busy) therefore keeps the
 * existing working session instead of taking every tool of that server
 * offline until the next successful attempt. The tool-schema cache for that
 * server is invalidated so the first call after a successful reconnect
 * fetches fresh schemas from the new session.
 */
export async function reconnect(self: McpWrapper, serverName: string): Promise<void> {
  const config = self._requireConfig(serverName);
  const oldClient = self.clients.get(serverName);

  // Keep parity with connect(): a reconnect may carry updated auth config.
  self._installTokenExchanger(config);

  const hasBootstrapAuthorization = Object.entries(config.headers ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === "authorization" && value.trim().length > 0,
  );
  if (
    config.urlTemplate !== undefined ||
    (config.forwardAuthToken === true && !hasBootstrapAuthorization)
  ) {
    // Caller-scoped server without a shared session — same semantics as
    // connect(): drop any stale shared client and let the next caller
    // establish its authenticated session on first use.
    if (oldClient) {
      try {
        await oldClient.close();
      } catch {
        // intentionally ignored
      }
      self.clients.delete(serverName);
    }
    self.instructions.delete(serverName);
    self._invalidateCapabilities(serverName);
    self.schemaCache.invalidateDiscovery(serverName);
    return;
  }

  if (oldClient === undefined) {
    // No shared client: share the single-flight of the on-demand connect
    // (_sharedClient) and transport recovery (_recoverClient) instead of
    // racing a second handshake into the empty slot. Same "first writer
    // wins" rule as _startSharedConnect/_recoverClient.
    const key = self._reconnectKey(serverName);
    const inFlight = self.reconnects.get(key);
    if (inFlight !== undefined) {
      await self._bounded(
        inFlight,
        `MCP reconnect ${serverName}`,
        undefined,
        self._connectTimeoutFor(config),
      );
      const current = self.clients.get(serverName);
      const instr = current?.getInstructions();
      if (instr !== undefined && instr.trim().length > 0) {
        self.instructions.set(serverName, instr);
      } else {
        self.instructions.delete(serverName);
      }
      self._invalidateCapabilities(serverName);
      self.schemaCache.invalidateDiscovery(serverName);
      return;
    }
    // Registers in the single-flight, records connect failures, sets the
    // client only into an empty slot and refreshes instructions + caches.
    await self._startSharedConnect(serverName, config, key);
    return;
  }

  const pending = self._createClient(config);
  let client: Client;
  try {
    client = await self._bounded(
      pending,
      `MCP reconnect ${serverName}`,
      undefined,
      self._connectTimeoutFor(config),
    );
  } catch (error) {
    // Make-before-break: the old session stays in place so tool calls keep
    // working; the periodic reconnect will try again later.
    // A late handshake must not leak a live transport past the timeout.
    void pending.then((lateClient) => lateClient.close()).catch(() => {});
    throw error;
  }
  self._clearConnectFailure(serverName);

  // Re-read the slot after the handshake: a transport recovery or an
  // on-demand connect may have replaced the old client meanwhile. First
  // writer wins — keep that client, close ours, and leave the old client to
  // whoever removed it (the recovery already closed it).
  const current = self.clients.get(serverName);
  if (current !== undefined && current !== oldClient) {
    void client.close().catch(() => {});
    self._invalidateCapabilities(serverName);
    self.schemaCache.invalidateDiscovery(serverName);
    return;
  }

  // Install the replacement first (no await between the slot check and the
  // write), then best-effort close the old client while it is still ours.
  self.clients.set(serverName, client);
  if (current === oldClient) {
    try {
      await oldClient.close();
    } catch {
      // intentionally ignored
    }
  }
  self._invalidateCapabilities(serverName);

  // Refresh server-level instructions from the new session's initialize.
  const instr = client.getInstructions();
  if (instr !== undefined && instr.trim().length > 0) {
    self.instructions.set(serverName, instr);
  } else {
    self.instructions.delete(serverName);
  }

  // Force fresh discovery without discarding the accepted compatibility baseline.
  self.schemaCache.invalidateDiscovery(serverName);
}

// -------------------------------------------------------------------------
// listTools
// -------------------------------------------------------------------------

/**
 * Returns the list of tool names available on the given server.
 * If the server returns a 404 (session expired) or a transport-level
 * connection error (server restarted / process died), the session is
 * re-initialised and the request is retried once.
 */
/**
 * Concrete request endpoint for a server config: undefined for a static
 * `url` (the historical single-session identity), the resolved URL for a
 * `urlTemplate` server. Throws fail-closed when the template cannot be
 * resolved from the request metadata — a templated server must never fall
 * back to a default peer.
 */
export function resolveEndpoint(
  _self: McpWrapper,
  config: McpServerConfig,
  requestParams: Record<string, unknown> | undefined,
): string | undefined {
  if (config.urlTemplate === undefined) return undefined;
  return resolveServerUrl(config, requestParams);
}

export async function bounded<T>(
  self: McpWrapper,
  operation: Promise<T>,
  label: string,
  signal?: AbortSignal,
  timeoutMs: number = self.retryTimeoutMs,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    if (signal !== undefined) {
      onAbort = () => reject(new Error(`${label} aborted`));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([operation, guard]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Selects the authenticated client and opaque schema-cache scope for discovery.
 * A forward-auth server must never fall back to bootstrap discovery: its tool
 * list and schemas can be caller-specific.
 */
export async function getDiscoverySession(self: McpWrapper, serverName: string, authToken?: string, resolvedUrl?: string): Promise<{
    client: Client;
    authToken?: string;
    schemaScope: string;
    release: () => void;
  }> {
  const config = self._requireConfig(serverName);
  if (config.forwardAuthToken === true) {
    if (authToken === undefined || authToken === "") {
      throw new Error(
        `Missing required auth token for MCP discovery: ${serverName}`,
      );
    }
    const recovery = self.reconnects.get(
      self._reconnectKey(serverName, authToken, resolvedUrl),
    );
    if (recovery !== undefined) await recovery;
    const lease = await self._acquireTokenClient(
      serverName,
      authToken,
      resolvedUrl,
    );
    return {
      client: lease.client,
      authToken,
      schemaScope: sessionIdentityHash(authToken, resolvedUrl),
      release: lease.release,
    };
  }
  return {
    client: await self._sharedClient(serverName),
    schemaScope: "shared",
    release: () => {},
  };
}

/** Handshake bound for one server: per-server override, else wrapper default. */
export function connectTimeoutFor(self: McpWrapper, config: McpServerConfig): number {
  return config.connectTimeoutMs ?? self.connectTimeoutMs;
}

/**
 * How long a caller waits for a shared recovery/connect it did not start.
 * Must cover a slow handshake, otherwise a recovery that would succeed is
 * reported as failed to the waiting caller.
 */
export function recoveryWaitMs(self: McpWrapper, config: McpServerConfig): number {
  return Math.max(
    self.retryTimeoutMs * 2,
    self._connectTimeoutFor(config) + self.retryTimeoutMs,
  );
}

export function hasBootstrapAuthorization(_self: McpWrapper, config: McpServerConfig): boolean {
  return Object.entries(config.headers ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === "authorization" && value.trim().length > 0,
  );
}

export function recordConnectFailure(self: McpWrapper, serverName: string, error: unknown): void {
  const previous = self.connectFailures.get(serverName);
  self.connectFailures.set(serverName, {
    failedAt: Date.now(),
    consecutive: (previous?.consecutive ?? 0) + 1,
    message: error instanceof Error ? error.message : String(error),
  });
}

export function clearConnectFailure(self: McpWrapper, serverName: string): void {
  self.connectFailures.delete(serverName);
}

/** Remaining backoff (ms) before the next on-demand connect may start. */
export function connectBackoffRemaining(self: McpWrapper, serverName: string): number {
  const failure = self.connectFailures.get(serverName);
  if (failure === undefined) return 0;
  const window = Math.min(
    self.connectBackoffBaseMs * 2 ** Math.min(failure.consecutive - 1, 30),
    self.connectBackoffMaxMs,
  );
  return Math.max(0, failure.failedAt + window - Date.now());
}

export function unavailableError(self: McpWrapper, serverName: string, cause?: unknown): Error {
  const lastMessage =
    cause instanceof Error
      ? cause.message
      : (self.connectFailures.get(serverName)?.message ?? "unknown error");
  const remaining = self._connectBackoffRemaining(serverName);
  const retry =
    remaining > 0 ? `retry in ${remaining} ms` : "retrying on next call";
  return new Error(
    `MCP server temporarily unavailable: ${serverName} (configured but not connected; last connect attempt failed: ${lastMessage}; ${retry})`,
  );
}

/**
 * Returns the shared (bootstrap) client of a configured server. When it is
 * missing — the startup handshake failed, or a transport recovery removed
 * the poisoned client and its replacement handshake failed — the client is
 * re-established on demand: one connect per server at a time (single-flight
 * via {@link reconnects}), and after a failure no new connect is started
 * until the exponential backoff window has elapsed. Callers inside the
 * window fail fast with "temporarily unavailable" instead of piling up
 * handshakes against a struggling peer.
 */
export async function sharedClient(self: McpWrapper, serverName: string, signal?: AbortSignal): Promise<Client> {
  const config = self._requireConfig(serverName);
  const existing = self.clients.get(serverName);
  const key = self._reconnectKey(serverName);
  let pending = self.reconnects.get(key);
  if (existing !== undefined && pending === undefined) return existing;
  if (pending === undefined) {
    if (
      config.urlTemplate !== undefined ||
      (config.forwardAuthToken === true &&
        !self._hasBootstrapAuthorization(config))
    ) {
      throw new Error(
        `MCP server not found: ${serverName} (caller-scoped server has no shared session)`,
      );
    }
    if (self._connectBackoffRemaining(serverName) > 0) {
      throw self._unavailableError(serverName);
    }
    pending = self._startSharedConnect(serverName, config, key);
  }
  try {
    await self._bounded(
      pending,
      `MCP connect ${serverName}`,
      signal,
      self._recoveryWaitMs(config),
    );
  } catch (error) {
    const recovered = self.clients.get(serverName);
    if (recovered !== undefined) return recovered;
    if (signal?.aborted === true) throw error;
    throw self._unavailableError(serverName, error);
  }
  const client = self.clients.get(serverName);
  if (client === undefined) throw self._unavailableError(serverName);
  return client;
}

/** Starts (and registers) the single-flight on-demand shared connect. */
export function startSharedConnect(self: McpWrapper, serverName: string, config: McpServerConfig, key: string): Promise<void> {
  const attempt = (async (): Promise<void> => {
    const pending = self._createClient(config);
    let client: Client;
    try {
      client = await self._bounded(
        pending,
        `MCP connect ${serverName}`,
        undefined,
        self._connectTimeoutFor(config),
      );
    } catch (error) {
      void pending.then((lateClient) => lateClient.close()).catch(() => {});
      self._recordConnectFailure(serverName, error);
      throw error;
    }
    if (self.clients.has(serverName)) {
      // A concurrent connect()/reconnect() won; keep its client.
      void client.close().catch(() => {});
    } else {
      self.clients.set(serverName, client);
      const instr = client.getInstructions();
      if (instr !== undefined && instr.trim().length > 0) {
        self.instructions.set(serverName, instr);
      } else {
        self.instructions.delete(serverName);
      }
    }
    self._clearConnectFailure(serverName);
    self.schemaCache.invalidateDiscovery(serverName);
    self._invalidateCapabilities(serverName);
  })();
  self.reconnects.set(key, attempt);
  void attempt.then(
    () => {
      if (self.reconnects.get(key) === attempt) self.reconnects.delete(key);
    },
    () => {
      if (self.reconnects.get(key) === attempt) self.reconnects.delete(key);
    },
  );
  return attempt;
}

export function reconnectKey(_self: McpWrapper, serverName: string, token?: string, resolvedUrl?: string): string {
  const tokenKey =
    token === undefined
      ? "shared"
      : sessionIdentityHash(token, resolvedUrl);
  return `${serverName}:${tokenKey}`;
}

export async function recoverClient(
  self: McpWrapper,
  serverName: string,
  failedClient: Client,
  token?: string,
  signal?: AbortSignal,
  resolvedUrl?: string,
): Promise<void> {
  const config = self._requireConfig(serverName);
  const key = self._reconnectKey(serverName, token, resolvedUrl);
  // Shared session: a failed recovery surfaces in the same "temporarily
  // unavailable" form as the on-demand connect in _sharedClient (cause kept
  // in the text), never as the raw handshake error. A caller abort keeps its
  // original error; token-scoped clients are unchanged.
  const awaitRecovery = async (recovery: Promise<void>): Promise<void> => {
    try {
      await self._bounded(
        recovery,
        `MCP reconnect ${serverName}`,
        signal,
        self._recoveryWaitMs(config),
      );
    } catch (error) {
      if (token !== undefined || signal?.aborted === true) throw error;
      throw self._unavailableError(serverName, error);
    }
  };
  const inFlight = self.reconnects.get(key);
  if (inFlight !== undefined) {
    await awaitRecovery(inFlight);
    return;
  }

  const tokenKey =
    token === undefined ? undefined : sessionIdentityHash(token, resolvedUrl);
  const currentEntry =
    tokenKey === undefined
      ? undefined
      : self.tokenClients.get(serverName)?.get(tokenKey);
  const current =
    token === undefined ? self.clients.get(serverName) : currentEntry?.client;
  if (current !== failedClient) return;

  const recovery = (async (): Promise<void> => {
    // Remove the poisoned generation before close: no new caller may borrow it.
    if (token === undefined) {
      self.clients.delete(serverName);
      try {
        await self._bounded(
          Promise.resolve(failedClient.close()),
          `MCP close ${serverName}`,
        );
      } catch {
        // Best effort. A stuck close must not prevent creating a replacement.
      }
    } else if (currentEntry !== undefined && tokenKey !== undefined) {
      self.tokenClients.get(serverName)?.delete(tokenKey);
      currentEntry.retireWhenIdle = true;
      if (currentEntry.leases === 0) {
        try {
          await self._bounded(
            Promise.resolve(failedClient.close()),
            `MCP close ${serverName}`,
          );
        } catch {
          // Best effort. A stuck close must not prevent creating a replacement.
        }
      }
    }

    const pending = self._createClient(config, token, resolvedUrl);
    let replacement: Client;
    try {
      // Handshake bound, not the per-request retry timeout: a slow but
      // healthy peer must not lose its shared client to a 5 s request bound.
      replacement = await self._bounded(
        pending,
        `MCP connect ${serverName}`,
        undefined,
        self._connectTimeoutFor(config),
      );
    } catch (error) {
      void pending.then((lateClient) => lateClient.close()).catch(() => {});
      // Shared session: the server stays registered without a client; the
      // next call reconnects on demand once the backoff window has elapsed.
      if (token === undefined) self._recordConnectFailure(serverName, error);
      throw error;
    }

    if (token === undefined) {
      self._clearConnectFailure(serverName);
      if (!self.clients.has(serverName))
        self.clients.set(serverName, replacement);
      else void replacement.close().catch(() => {});
    } else if (tokenKey !== undefined) {
      let perServer = self.tokenClients.get(serverName);
      if (perServer === undefined) {
        perServer = new Map();
        self.tokenClients.set(serverName, perServer);
      }
      if (!perServer.has(tokenKey)) {
        perServer.set(tokenKey, {
          client: replacement,
          lastUsed: Date.now(),
          leases: 0,
          retireWhenIdle: false,
        });
        self._evictTokenClients(perServer);
      } else {
        void replacement.close().catch(() => {});
      }
    }
    const schemaScope =
      token === undefined
        ? "shared"
        : sessionIdentityHash(token, resolvedUrl);
    self.schemaCache.invalidateDiscovery(serverName, schemaScope);
    self._invalidateCapabilities(serverName);
  })();
  self.reconnects.set(key, recovery);
  void recovery.then(
    () => {
      if (self.reconnects.get(key) === recovery) self.reconnects.delete(key);
    },
    () => {
      if (self.reconnects.get(key) === recovery) self.reconnects.delete(key);
    },
  );
  // The shared recovery is independent of this caller. Its signal only
  // bounds this caller's wait, so one disconnected request cannot cancel
  // recovery needed by other concurrent requests.
  await awaitRecovery(recovery);
}

export function requireConfig(self: McpWrapper, serverName: string): McpServerConfig {
  const config = self.configs.get(serverName);
  if (!config) {
    throw new Error(`MCP server not found: ${serverName} (not configured)`);
  }
  return config;
}
