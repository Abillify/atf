// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * MCP Wrapper — Connection & Session Handling
 *
 * Manages MCP client connections (http, sse, stdio transports), reconnection
 * on session expiry, per-caller token sessions for forwardAuthToken servers,
 * and error detection helpers.
 *
 */

import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
export { StreamableHTTPError };
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig } from "../../config/index.js";
import type { AgentExecutionContext } from "../../types/monitoring.js";
import type {
  CapabilityDocument,
  TransactionMeta,
} from "../../transaction/types.js";
import type {
  EvidenceActionContractMeta,
} from "../../transaction/evidence-contract.js";

import { SchemaCache, DEFAULT_PROTECTED_PARAMS, } from "./schema.js";
import type { FilteredToolSchema, ToolAnnotations } from "./schema.js";
import {
  isNonRetryableToolCallError,
  resolveInjectedParams,
  stripProtectedParams,
  withRetry,
} from "./tool-proxy.js";
import type { McpApprovalInputRequest, McpApprovalResolution, ToolResult } from "./tool-proxy.js";
import { Stateless2026Client } from "./stateless-2026-client.js";
import type { Logger } from "../../observability/logger.js";
import { egressFetch } from "../../security/egress.js";
import { withDpopProof } from "../../transaction/dpop.js";
import {
  AGENT_CHAIN_META_KEY,
  AGENT_CHAIN_USAGE_META_KEY,
  AgentChainError,
} from "../../transaction/agent-chain.js";
import {
  TokenExchanger,
  createTokenEndpointResolver,
  type TokenExchangeConfig as ResolvedTokenExchangeConfig,
} from "../../auth/token-exchange.js";
import type {
  McpCacheMetadata,
  McpPromptDescriptor,
  McpResourceDescriptor,
  McpResourceTemplateDescriptor,
  McpTaskHandle,
  McpTaskStatus,
} from "./stateless-2026-client.js";
import * as evidence from "./client-evidence.js";
import * as discovery from "./client-discovery.js";
import * as connection from "./client-connection.js";
import * as auth from "./client-auth.js";
import {
  DEFAULT_MAX_PREPARED_EVIDENCE_CALLS,
  DEFAULT_MAX_PREPARED_EVIDENCE_CALLS_PER_CALLER,
  DEFAULT_PREPARED_EVIDENCE_CALL_TTL_MS,
  MAX_PREPARED_EVIDENCE_CALL_TTL_MS,
  sessionIdentityHash,
  type ClientLease,
  type TokenClientEntry,
} from "./client-internals.js";
import type {
  McpWrapperService,
  SchemaCompatibilityMode,
  SchemaCompatibilityReport,
} from "./client-service.js";
import {
  buildTransactionMeta,
  nfcNormalizeDeep,
  parseApprovalInputRequests,
} from "./client-support.js";
export type {
  McpWrapperService,
  SchemaCompatibilityMode,
  SchemaCompatibilityReport,
} from "./client-service.js";
export {
  isAuthRejectedError,
  isConnectionError,
  isSessionExpiredError,
} from "./client-errors.js";
export {
  buildTransactionMeta,
  REQUIRED_APPROVER_RULE_META_KEY,
} from "./client-support.js";

// ---------------------------------------------------------------------------
// Transaction metadata propagation
// ---------------------------------------------------------------------------

/**
 * Factory that builds the underlying MCP SDK {@link Client}. Injectable so the
 * wrapper's connection/session logic can be exercised in tests without a real
 * MCP server. Defaults to constructing a real SDK `Client`.
 */
export type McpClientFactory = (info: { name: string; version: string }) => Client;

// The Runtime answers form elicitations with a decline (see
// `createClient` in client-connection.ts, ADR 0044 decision 5), so it
// declares the form mode it can actually respond to.
const defaultClientFactory: McpClientFactory = (info) =>
  new Client(info, { capabilities: { elicitation: { form: {} } } });

/** Shared, process-wide token-endpoint discovery cache for all exchangers. */
const sharedTokenEndpointResolver = createTokenEndpointResolver();

/**
 * Builds a {@link TokenExchanger} for a server config that declares
 * `tokenExchange`, or returns undefined. The loader has already resolved
 * `clientSecretEnv` → `clientSecret`, so the concrete secret is present here.
 */
const defaultTokenExchangerFactory = (
  config: McpServerConfig,
  logger?: Logger,
): TokenExchanger | undefined => {
  const tx = config.tokenExchange;
  if (tx === undefined) return undefined;
  if (tx.audience === undefined) {
    // An `audienceByOrigin` server gets one exchanger per resolved audience
    // (see McpWrapper._exchangerFor), each built from a config copy that
    // carries that audience; a base exchanger without one is never built.
    return undefined;
  }
  if (tx.clientSecret === undefined || tx.clientSecret === "") {
    throw new Error(
      `MCP server ${config.name} tokenExchange.clientSecret was not resolved before wrapper construction`,
    );
  }
  const resolved: ResolvedTokenExchangeConfig = {
    ...(tx.tokenEndpoint !== undefined ? { tokenEndpoint: tx.tokenEndpoint } : {}),
    ...(tx.issuer !== undefined ? { issuer: tx.issuer } : {}),
    clientId: tx.clientId,
    clientSecret: tx.clientSecret,
    ...(tx.clientAuth !== undefined ? { clientAuth: tx.clientAuth } : {}),
    audience: tx.audience,
    ...(tx.scope !== undefined ? { scope: tx.scope } : {}),
    ...(tx.requestedTokenType !== undefined ? { requestedTokenType: tx.requestedTokenType } : {}),
    ...(tx.timeoutMs !== undefined ? { timeoutMs: tx.timeoutMs } : {}),
    ...(tx.actor !== undefined
      ? {
          actor: {
            grant: tx.actor.grant,
            ...(tx.actor.tokenEndpoint !== undefined
              ? { tokenEndpoint: tx.actor.tokenEndpoint }
              : {}),
            clientId: tx.actor.clientId,
            clientSecret: tx.actor.clientSecret ?? "",
            ...(tx.actor.clientAuth !== undefined ? { clientAuth: tx.actor.clientAuth } : {}),
            ...(tx.actor.scope !== undefined ? { scope: tx.actor.scope } : {}),
            ...(tx.actor.audience !== undefined ? { audience: tx.actor.audience } : {}),
          },
        }
      : {}),
  };
  // The logger makes a rejected exchange visible (audience, IdP error code;
  // never token material) instead of surfacing only as an unavailable tool.
  return new TokenExchanger(resolved, {
    endpointResolver: sharedTokenEndpointResolver,
    ...(logger !== undefined ? { logger } : {}),
  });
};

export class McpWrapper implements McpWrapperService {
  /** Connected MCP clients, keyed by server name */
  readonly clients = new Map<string, Client>();

  /** Server configs, keyed by server name */
  readonly configs = new Map<string, McpServerConfig>();

  /**
   * Server-level MCP `instructions` captured from each server's `initialize`
   * response, keyed by server name. Refreshed on every connect/reconnect.
   */
  readonly instructions = new Map<string, string>();

  /** Short-lived discovery cache, including negative legacy results. */
  readonly capabilityCache = new Map<
    string,
    { value: CapabilityDocument | undefined; expiresAt: number }
  >();

  readonly capabilityTtlMs: number;

  /** Per-attempt MCP request timeout; injectable only to keep recovery tests fast. */
  readonly retryTimeoutMs: number;

  /**
   * Bound for the initial MCP handshake. It must stay below Bun's default
   * per-test timeout so an unreachable startup server cannot hold bootstrap
   * open indefinitely.
   */
  readonly connectTimeoutMs: number;

  /**
   * Per-caller MCP clients for `forwardAuthToken` servers. Each distinct caller
   * bearer token gets its own MCP session (authenticated with that token via
   * the `Authorization` header) so every tool call runs under the caller's
   * identity. Structure: serverName → SHA-256(token) → entry. Raw bearer tokens
   * are never retained as pool keys. Idle entries are bounded by
   * {@link maxTokenClientsPerServer}; active leases may temporarily exceed it.
   */
  readonly tokenClients = new Map<
    string,
    Map<string, TokenClientEntry>
  >();

  /** In-flight lazy client creation, deduplicated per server/token hash. */
  readonly tokenClientCreations = new Map<
    string,
    Map<string, Promise<TokenClientEntry>>
  >();

  /**
   * In-flight transport recovery or on-demand shared connect, deduplicated per
   * server/caller session (single-flight).
   */
  readonly reconnects = new Map<string, Promise<void>>();

  /**
   * Last failed shared connect per configured server. Drives the on-demand
   * connect backoff so a burst of tool calls against an unreachable server
   * does not open one handshake per call (no thundering herd).
   */
  readonly connectFailures = new Map<
    string,
    { failedAt: number; consecutive: number; message: string }
  >();

  /** First backoff window after a failed shared connect (doubles per failure). */
  readonly connectBackoffBaseMs: number;

  /** Upper bound of the shared-connect backoff window. */
  readonly connectBackoffMaxMs: number;

  /** One-time handles for evidence-bound calls; never accepts caller-supplied final args. */
  readonly preparedEvidenceCalls = new Map<
    string,
    {
      serverName: string;
      toolName: string;
      callerHash: string;
      args: Record<string, unknown>;
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  /** Maximum lifetime of a prepared Evidence-Bound Action Contract call. */
  readonly preparedEvidenceCallTtlMs: number;

  /** Hard process-wide cap for unused prepared calls. */
  readonly maxPreparedEvidenceCalls: number;

  /** Per-server/caller quota that prevents one caller from exhausting the cap. */
  readonly maxPreparedEvidenceCallsPerCaller: number;

  /** Max concurrent per-caller sessions retained per forwardAuthToken server. */
  readonly maxTokenClientsPerServer: number;

  /** Schema cache, checksum store, and last accepted contracts. */
  readonly schemaCache: SchemaCache;

  readonly schemaCompatibilityMode: SchemaCompatibilityMode;

  readonly onSchemaCompatibility?: (
    report: SchemaCompatibilityReport,
  ) => void;

  /**
   * Called with what the server reports about a tool before each call. Throwing
   * refuses the call.
   */
  readonly checkToolAnnotations?: (
    toolId: string,
    annotations: ToolAnnotations | undefined,
  ) => void;

  /** Builds the underlying MCP SDK client (injectable for tests). */
  readonly clientFactory: McpClientFactory;

  /**
   * Per-server RFC 8693 exchangers, keyed by server name. Present only for
   * servers configured with `tokenExchange`. When present, the bearer forwarded
   * to that server is the exchanged (right-audience) token; the per-caller pool,
   * reconnect and schema-cache keys stay bound to the caller's SUBJECT token.
   * A session's bearer is fixed, so a session whose exchanged token lapsed (see
   * {@link bearerExpiries}) or was rejected with 401 is rebuilt in place.
   */
  readonly tokenExchangers = new Map<string, TokenExchanger>();
  /**
   * Exchangers of `tokenExchange.audienceByOrigin` servers, one per
   * (server, audience), keyed `${server}\u0000${audience}` and built lazily on
   * the first request that resolves to an origin with that audience.
   */
  readonly audienceExchangers = new Map<string, TokenExchanger>();

  /** Builds a {@link TokenExchanger} for a server config (injectable for tests). */
  readonly tokenExchangerFactory: (
    config: McpServerConfig,
  ) => TokenExchanger | undefined;

  /**
   * Outbound fetch for the HTTP/SSE transports. Defaults to the process-wide
   * Egress_Guard (SSRF-safe, Req 7.1/7.2); tests may inject a stub.
   */
  readonly fetchFn: typeof fetch;

  /**
   * Expiry (epoch ms) of the exchanged bearer each token-exchange session was
   * created with. A session's bearer never changes, so a session past this
   * point (minus the refresh margin) is rebuilt with a freshly exchanged token.
   */
  readonly bearerExpiries = new WeakMap<Client, number>();

  constructor(
    options: {
      schemaTtlMs?: number;
      schemaCompatibilityMode?: SchemaCompatibilityMode;
      onSchemaCompatibility?: (report: SchemaCompatibilityReport) => void;
      checkToolAnnotations?: (
        toolId: string,
        annotations: ToolAnnotations | undefined,
      ) => void;
      capabilityTtlMs?: number;
      retryTimeoutMs?: number;
      connectTimeoutMs?: number;
      connectBackoffBaseMs?: number;
      connectBackoffMaxMs?: number;
      preparedEvidenceCallTtlMs?: number;
      maxPreparedEvidenceCalls?: number;
      maxPreparedEvidenceCallsPerCaller?: number;
      maxTokenClientsPerServer?: number;
      clientFactory?: McpClientFactory;
      tokenExchangerFactory?: (
        config: McpServerConfig,
      ) => TokenExchanger | undefined;
      /**
       * Outbound fetch for HTTP/SSE transports. Defaults to the process-wide
       * Egress_Guard (SSRF-safe); tests may inject a stub.
       */
      fetchFn?: typeof fetch;
      /** Receives token-exchange outcomes from the default exchanger factory. */
      logger?: Logger;
    } = {},
  ) {
    this.schemaCache = new SchemaCache(options.schemaTtlMs ?? 60_000);
    this.schemaCompatibilityMode = options.schemaCompatibilityMode ?? "report";
    this.onSchemaCompatibility = options.onSchemaCompatibility;
    this.checkToolAnnotations = options.checkToolAnnotations;
    this.capabilityTtlMs = options.capabilityTtlMs ?? 30_000;
    this.retryTimeoutMs = options.retryTimeoutMs ?? 5_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 4_000;
    this.connectBackoffBaseMs = options.connectBackoffBaseMs ?? 1_000;
    this.connectBackoffMaxMs = options.connectBackoffMaxMs ?? 30_000;
    if (
      !Number.isSafeInteger(this.connectBackoffBaseMs) ||
      this.connectBackoffBaseMs <= 0 ||
      !Number.isSafeInteger(this.connectBackoffMaxMs) ||
      this.connectBackoffMaxMs < this.connectBackoffBaseMs
    ) {
      throw new Error(
        "connectBackoffBaseMs must be a positive safe integer no greater than connectBackoffMaxMs",
      );
    }
    this.preparedEvidenceCallTtlMs =
      options.preparedEvidenceCallTtlMs ??
      DEFAULT_PREPARED_EVIDENCE_CALL_TTL_MS;
    this.maxPreparedEvidenceCalls =
      options.maxPreparedEvidenceCalls ?? DEFAULT_MAX_PREPARED_EVIDENCE_CALLS;
    this.maxPreparedEvidenceCallsPerCaller =
      options.maxPreparedEvidenceCallsPerCaller ??
      DEFAULT_MAX_PREPARED_EVIDENCE_CALLS_PER_CALLER;
    this.maxTokenClientsPerServer = options.maxTokenClientsPerServer ?? 500;
    if (
      !Number.isSafeInteger(this.preparedEvidenceCallTtlMs) ||
      this.preparedEvidenceCallTtlMs <= 0 ||
      this.preparedEvidenceCallTtlMs > MAX_PREPARED_EVIDENCE_CALL_TTL_MS
    ) {
      throw new Error(
        `preparedEvidenceCallTtlMs must be a positive safe integer up to ${MAX_PREPARED_EVIDENCE_CALL_TTL_MS}`,
      );
    }
    if (
      !Number.isSafeInteger(this.maxPreparedEvidenceCalls) ||
      this.maxPreparedEvidenceCalls <= 0
    ) {
      throw new Error(
        "maxPreparedEvidenceCalls must be a positive safe integer",
      );
    }
    if (
      !Number.isSafeInteger(this.maxPreparedEvidenceCallsPerCaller) ||
      this.maxPreparedEvidenceCallsPerCaller <= 0 ||
      this.maxPreparedEvidenceCallsPerCaller > this.maxPreparedEvidenceCalls
    ) {
      throw new Error(
        "maxPreparedEvidenceCallsPerCaller must be a positive safe integer no greater than maxPreparedEvidenceCalls",
      );
    }
    if (
      !Number.isSafeInteger(this.maxTokenClientsPerServer) ||
      this.maxTokenClientsPerServer <= 0
    ) {
      throw new Error(
        "maxTokenClientsPerServer must be a positive safe integer",
      );
    }
    this.clientFactory = options.clientFactory ?? defaultClientFactory;
    // DPoP (ADR 0070 (c)): every outbound POST that presents a
    // transaction token in its JSON-RPC _meta gains a fresh proof header.
    // Inactive (plain pass-through) unless the process binds via DPoP.
    this.fetchFn = withDpopProof(options.fetchFn ?? egressFetch);
    const logger = options.logger;
    this.tokenExchangerFactory =
      options.tokenExchangerFactory ??
      ((config) => defaultTokenExchangerFactory(config, logger));
  }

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
  connect(config: McpServerConfig): Promise<void> {
    return connection.connect(this, config);
  }

  getInstructions(serverName: string): string | undefined {
    // Initialize instructions may be identity-dependent. A bootstrap session
    // must never contribute guidance to a caller-authenticated LLM request.
    if (this.configs.get(serverName)?.forwardAuthToken === true)
      return undefined;
    return this.instructions.get(serverName);
  }

  /**
   * (Re)builds the token exchanger(s) of a server from its config. A plain
   * `tokenExchange` gets one exchanger for its `audience`; an
   * `audienceByOrigin` server drops every cached per-audience exchanger so a
   * changed map takes effect, and builds them again on demand.
   */
  _installTokenExchanger(config: McpServerConfig): void {
    auth.installTokenExchanger(this, config);
  }

  /** True when the server exchanges caller tokens at all (any audience mode). */
  _hasTokenExchange(serverName: string): boolean {
    return auth.hasTokenExchange(this, serverName);
  }

  /**
   * The exchanger for one request. For an `audienceByOrigin` server the
   * audience is looked up by the origin of the request-resolved endpoint
   * (falling back to `tokenExchange.audience`); an origin with neither throws,
   * fail-closed, instead of minting a token for some other deployment.
   */
  _exchangerFor(serverName: string, resolvedUrl: string | undefined): TokenExchanger | undefined {
    return auth.exchangerFor(this, serverName, resolvedUrl);
  }

  forwardsCallerSession(serverName: string): boolean {
    return auth.forwardsCallerSession(this, serverName);
  }

  targetSubject(serverName: string, subjectToken: string | undefined, requestParams?: Record<string, unknown>): Promise<string | undefined> {
    return auth.targetSubject(this, serverName, subjectToken, requestParams);
  }

  /**
   * Drops every cached capability document for a server — the bootstrap entry
   * and all per-caller entries alike. Called whenever a session for that
   * server is (re)established, since a fresh session may advertise a different
   * tool set than the one that produced the cached answer.
   */
  _invalidateCapabilities(serverName: string): void {
    const prefix = `${serverName}\u0000`;
    for (const key of this.capabilityCache.keys()) {
      if (key === serverName || key.startsWith(prefix)) {
        this.capabilityCache.delete(key);
      }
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
  _shouldExchangeSubjectToken(serverName: string, subjectToken: string): boolean {
    return auth.shouldExchangeSubjectToken(this, serverName, subjectToken);
  }

  /**
   * Resolves the bearer actually forwarded to a server from the caller's
   * subject token. For a token-exchange server this performs the RFC 8693
   * exchange (cached) when the subject token's issuer is eligible; for every
   * other server or non-matching issuer the subject token is returned
   * unchanged. A failed exchange throws — fail-closed — so a session is never
   * created with the wrong-audience subject token as a silent fallback.
   */
  async _resolveBearer(serverName: string, subjectToken: string | undefined, resolvedUrl?: string): Promise<{ bearer: string | undefined; expiresAt?: number }> {
    return auth.resolveBearer(this, serverName, subjectToken, resolvedUrl);
  }

  /**
   * Decides whether a failed request warrants rebuilding its session: session
   * expiry and connection loss always do; a 401 does only on a token-exchange
   * server with an exchange-eligible caller token, where the cached exchanged
   * token for that caller is dropped first so the rebuilt session carries a
   * fresh one.
   */
  _shouldRecover(serverName: string, err: unknown, subjectToken?: string, resolvedUrl?: string): boolean {
    return auth.shouldRecover(this, serverName, err, subjectToken, resolvedUrl);
  }

  /**
   * Best-effort session rebuild after a token-exchange server rejected the
   * exchanged bearer with 401. Recovery errors are swallowed so the caller
   * sees the original failure; a later call retries the rebuild on its own.
   */
  _recoverAfterAuthRejection(serverName: string, client: Client | undefined, subjectToken: string | undefined, error: unknown, resolvedUrl?: string): Promise<void> {
    return auth.recoverAfterAuthRejection(this, serverName, client, subjectToken, error, resolvedUrl);
  }

  /**
   * True when `client` was created with an exchanged bearer that is expired or
   * inside the refresh margin. The bearer is fixed for the lifetime of a
   * session, so such a session must be rebuilt (re-exchanging) before use.
   */
  _hasStaleBearer(client: Client): boolean {
    return auth.hasStaleBearer(this, client);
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
  _createClient(config: McpServerConfig, authToken?: string, resolvedUrl?: string): Promise<Client> {
    return connection.createClient(this, config, authToken, resolvedUrl);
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
  reconnect(serverName: string): Promise<void> {
    return connection.reconnect(this, serverName);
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
  _resolveEndpoint(config: McpServerConfig, requestParams: Record<string, unknown> | undefined): string | undefined {
    return connection.resolveEndpoint(this, config, requestParams);
  }

  async listTools(serverName: string, opts?: { authToken?: string; requestParams?: Record<string, unknown> }): Promise<string[]> {
    return discovery.listTools(this, serverName, opts);
  }

  async listToolInfos(serverName: string, opts?: { authToken?: string; requestParams?: Record<string, unknown> }): Promise<Array<{ name: string; annotations?: ToolAnnotations }>> {
    return discovery.listToolInfos(this, serverName, opts);
  }

  async _native2026ClientLease(serverName: string, authToken?: string, resolvedUrl?: string): Promise<{ client: Stateless2026Client; release: () => void }> {
    return discovery.native2026ClientLease(this, serverName, authToken, resolvedUrl);
  }

  async listResources(serverName: string, opts?: { authToken?: string; requestParams?: Record<string, unknown> }): Promise<{ resources: McpResourceDescriptor[] } & McpCacheMetadata> {
    return discovery.listResources(this, serverName, opts);
  }

  async listResourceTemplates(serverName: string, opts?: { authToken?: string; requestParams?: Record<string, unknown> }): Promise<
    { resourceTemplates: McpResourceTemplateDescriptor[] } & McpCacheMetadata
  > {
    return discovery.listResourceTemplates(this, serverName, opts);
  }

  async readResource(serverName: string, uri: string, opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    }): Promise<{ contents: unknown[] } & McpCacheMetadata> {
    return discovery.readResource(this, serverName, uri, opts);
  }

  async listPrompts(serverName: string, opts?: { authToken?: string; requestParams?: Record<string, unknown> }): Promise<{ prompts: McpPromptDescriptor[] } & McpCacheMetadata> {
    return discovery.listPrompts(this, serverName, opts);
  }

  async getPrompt(serverName: string, name: string, args: Record<string, unknown> = {}, opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    }): Promise<{ description?: string; messages: unknown[] }> {
    return discovery.getPrompt(this, serverName, name, args, opts);
  }

  async getTask(serverName: string, taskId: string, opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    }): Promise<McpTaskStatus> {
    return discovery.getTask(this, serverName, taskId, opts);
  }

  async updateTask(serverName: string, taskId: string, input: Record<string, unknown>, opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    }): Promise<McpTaskStatus> {
    return discovery.updateTask(this, serverName, taskId, input, opts);
  }

  async cancelTask(serverName: string, taskId: string, opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    }): Promise<McpTaskStatus> {
    return discovery.cancelTask(this, serverName, taskId, opts);
  }

  /**
   * Discovers the transaction contract through an advertised MCP tool. The
   * discovery call intentionally has neither `_meta` nor an invocation ID, so
   * it cannot recurse into or poison the normal invocation ledger.
   */
  async getTransactionCapabilities(serverName: string, opts?: { authToken?: string; requestParams?: Record<string, unknown> }): Promise<CapabilityDocument | undefined> {
    return discovery.getTransactionCapabilities(this, serverName, opts);
  }

  // -------------------------------------------------------------------------
  // getFilteredToolSchema
  // -------------------------------------------------------------------------

  /**
   * Fetches the tool schema, removes Protected Parameters, computes and stores
   * a SHA-256 checksum of the *original* schema, and returns the filtered schema.
   */
  async getFilteredToolSchema(serverName: string, toolName: string, opts?: { authToken?: string; requestParams?: Record<string, unknown> }): Promise<FilteredToolSchema> {
    return discovery.getFilteredToolSchema(this, serverName, toolName, opts);
  }

  // -------------------------------------------------------------------------
  // refreshSchemaIfChanged
  // -------------------------------------------------------------------------

  /**
   * Re-fetches the tool schema and compares it with the last accepted contract.
   * Report mode accepts drift after emitting compatibility findings. Strict mode
   * rejects breaking drift before mutating any cache state. Unknown findings are
   * observable but never blocking. The boolean return contract is unchanged.
   */
  async refreshSchemaIfChanged(serverName: string, toolName: string, opts?: { authToken?: string; requestParams?: Record<string, unknown> }): Promise<boolean> {
    return discovery.refreshSchemaIfChanged(this, serverName, toolName, opts);
  }

  /**
   * Rebinds evidence provenance to the exact arguments sent on the wire. This
   * mirrors `callTool`'s normalization and protected-parameter injection so
   * the action digest stays valid at mcpgate and in the signed transaction.
   */
  async prepareEvidenceActionContract(serverName: string, toolName: string, args: Record<string, unknown>, ctx: AgentExecutionContext, contract: EvidenceActionContractMeta): Promise<{
    preparedCallId: string;
    args: Record<string, unknown>;
    evidenceContract: EvidenceActionContractMeta;
  }> {
    return evidence.prepareEvidenceActionContract(this, serverName, toolName, args, ctx, contract);
  }

  // -------------------------------------------------------------------------
  // callTool
  // -------------------------------------------------------------------------

  /**
   * Calls a tool on the named MCP server, injecting Protected Parameters from ctx.
   *
   * Protected param mapping:
   *   ssoToken   → user_token   (required unless allowAnonymous=true)
   *   userEmail  → user_email   (injected only if present in ctx)
   *   clientId  → client_id   (injected only if present in ctx)
   *
   * Any `injectedParams` configured for the server are resolved against ctx and
   * the current clock and merged last into the tools that declare them, so the
   * model can neither see (filtered from the schema) nor override them.
   *
   * Session reconnection and retries are permitted only for tools that advertise
   * `readOnlyHint` or `idempotentHint`. Missing metadata fails safe: one attempt.
   * One stable invocation/idempotency ID is sent in MCP `_meta` across retries.
   */
  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    ctx: AgentExecutionContext,
    opts?: {
      signal?: AbortSignal;
      invocationId?: string;
      transaction?: TransactionMeta;
      evidenceContract?: EvidenceActionContractMeta;
      /** Internal, one-time handle for exact normalized/injected arguments. */
      preparedEvidenceCallId?: string;
    },
  ): Promise<ToolResult> {
    const config = this._requireConfig(serverName);
    const forwardAuth = config.forwardAuthToken === true;
    const allowAnonymous = config.allowAnonymous === true;

    // Caller identity is required unless this server was explicitly admitted as
    // anonymous by startup configuration validation.
    if (!ctx.ssoToken && !allowAnonymous) {
      throw new Error(
        `Missing required protected parameter value: user_token (ssoToken) is empty in request context`,
      );
    }

    // Canonicalize caller-supplied string args to Unicode NFC before anything
    // else. This is the one chokepoint every MCP tool call passes through, so a
    // path/reference the model copied in the precomposed (NFC) form matches an
    // NFC-normalizing store even when the store's keys originate from
    // NFD-decomposed macOS filenames. See nfcNormalizeDeep for the full
    // rationale (trace 7c8b7dc5). No-op for ASCII args.
    const preparedCall =
      opts?.preparedEvidenceCallId === undefined
        ? undefined
        : this._takePreparedEvidenceCall(
            opts.preparedEvidenceCallId,
            serverName,
            toolName,
            ctx,
          );
    args =
      preparedCall?.args ?? (nfcNormalizeDeep(args) as Record<string, unknown>);

    // Build enhanced args: strip protected params from caller-supplied args,
    // then inject system-determined values from RequestContext.
    // This ensures that even if the LLM injects protected parameter keys
    // (user_token, user_email, client_id, or server-specific injectedParams)
    // into args, they are removed before forwarding. Only system-injected
    // values are used.
    const buildEnhancedArgs = (
      declaredParams?: ReadonlySet<string>,
    ): Record<string, unknown> => {
      // Determine all protected param keys (default + server-configured injectedParams keys)
      const protectedKeys = [
        ...(allowAnonymous
          ? [...DEFAULT_PROTECTED_PARAMS, ...(config.protectedParams ?? [])]
          : (config.protectedParams ?? DEFAULT_PROTECTED_PARAMS)),
        ...Object.keys(config.injectedParams ?? {}),
      ];

      // Strip protected params from caller-supplied args
      const sanitizedArgs = stripProtectedParams(args, protectedKeys);

      const enhancedArgs: Record<string, unknown> = { ...sanitizedArgs };
      // For forwardAuthToken servers the caller identity travels in the
      // `Authorization` header, so it must NOT also be injected as tool arguments.
      if (!forwardAuth && !allowAnonymous) {
        enhancedArgs.user_token = ctx.ssoToken;
        if (ctx.userEmail !== undefined) {
          enhancedArgs.user_email = ctx.userEmail;
        }
        if (ctx.clientId !== undefined) {
          enhancedArgs.client_id = ctx.clientId;
        }
      }
      // Fixed/templated parameters configured for this server.
      const injectedParams = config.injectedParams;
      if (injectedParams !== undefined) {
        const resolved = resolveInjectedParams(injectedParams, ctx);
        for (const [key, value] of Object.entries(resolved)) {
          if (declaredParams === undefined || declaredParams.has(key)) {
            enhancedArgs[key] = value;
          }
        }
      }
      return enhancedArgs;
    };

    // For forwardAuthToken servers, route through per-caller session. If that
    // exact session is currently being replaced, wait for the shared recovery
    // instead of observing the intentional temporary cache gap.
    // A urlTemplate server resolves its endpoint from this request's metadata
    // once, up front: fail closed before any session work, and every retry /
    // recovery below reuses the same resolved URL so one logical call always
    // targets one peer.
    const resolvedUrl = this._resolveEndpoint(config, ctx.requestParams);
    const acquireClient = async (): Promise<ClientLease> => {
      if (!forwardAuth) {
        // Shared session: waits for an in-flight recovery and, when the
        // server is configured but currently has no client (failed startup or
        // failed recovery), reconnects on demand instead of failing.
        return {
          client: await this._sharedClient(serverName, opts?.signal),
          release: () => {},
        };
      }
      const recovery = this.reconnects.get(
        this._reconnectKey(serverName, ctx.ssoToken, resolvedUrl),
      );
      if (recovery !== undefined) await recovery;
      return await this._acquireTokenClient(
        serverName,
        ctx.ssoToken,
        resolvedUrl,
      );
    };

    // Generate this once for the entire logical call, not per transport
    // session. A reconnect must remain the same idempotent invocation.
    const invocationId = opts?.invocationId ?? crypto.randomUUID();
    // Resolve retry safety once, before spending the call budget. Annotation
    // lookup failures fail safe: unknown tools receive exactly one call.
    const metadataLease = await acquireClient();
    let rawTool: Awaited<ReturnType<SchemaCache["fetchRawTool"]>> | undefined;
    try {
      rawTool = await this.schemaCache.fetchRawTool(
        metadataLease.client,
        toolName,
        serverName,
        forwardAuth
          ? sessionIdentityHash(ctx.ssoToken, resolvedUrl)
          : undefined,
      );
    } catch {
      rawTool = undefined;
    } finally {
      metadataLease.release();
    }
    let declaredParams: Set<string> | undefined;
    if (config.injectedParams !== undefined && rawTool !== undefined) {
      declaredParams = new Set(
        Object.keys(rawTool.inputSchema.properties ?? {}),
      );
    }
    const annotations: ToolAnnotations | undefined = rawTool?.annotations;
    this.checkToolAnnotations?.(`${serverName}/${toolName}`, annotations);
    // Shadow/replay re-runs must not repeat side effects. Only a tool that
    // declares itself read-only may run; missing metadata fails safe.
    if (ctx.suppressSideEffects === true && annotations?.readOnlyHint !== true) {
      throw new Error(
        `Tool '${serverName}/${toolName}' was not called: it does not declare readOnlyHint, ` +
          "and side effects are suppressed in shadow and replay runs.",
      );
    }
    const retryable =
      annotations?.readOnlyHint === true ||
      annotations?.idempotentHint === true;
    // A server config can override the annotation gate: slow-but-recoverable
    // servers (embedding searches behind a loaded GPU) benefit from more
    // attempts even when a tool forgets to declare readOnlyHint.
    const maxAttempts = config.retryAttempts ?? (retryable ? 3 : 1);
    const enhancedArgs =
      preparedCall?.args ?? buildEnhancedArgs(declaredParams);
    let attemptClient: Client | undefined;
    let attemptCount = 0;
    const attemptFailures: Array<{ attempt: number; message: string }> = [];

    const transactionMeta = buildTransactionMeta(
      invocationId,
      opts?.transaction,
      opts?.evidenceContract,
    );
    if (config.agentChain === true && ctx.agentChain === undefined) {
      throw new Error(
        `MCP server '${serverName}' takes part in the agent-chain budget, but this call has none.`,
      );
    }
    const agentChain = config.agentChain === true ? ctx.agentChain : undefined;
    const callInput = {
      name: toolName,
      arguments: enhancedArgs,
      _meta: transactionMeta,
    };
    // withRetry wraps the final failure in a plain Error; keep the raw one so a
    // rejected exchanged bearer can still be recognised after the last attempt.
    let lastAttemptError: unknown;
    const result = await withRetry(
      async (attemptSignal) => {
        attemptCount += 1;
        const lease = await acquireClient();
        attemptClient = lease.client;
        try {
          // One slice per attempt: the token is single-use, and an attempt that
          // failed on the way back may have spent its slice.
          const delegation = await agentChain?.delegate();
          const answer = await lease.client.callTool(
            delegation !== undefined
              ? {
                  ...callInput,
                  _meta: { ...transactionMeta, [AGENT_CHAIN_META_KEY]: delegation.token },
                }
              : callInput,
            CallToolResultSchema,
            { signal: attemptSignal },
          );
          delegation?.settle(answer._meta?.[AGENT_CHAIN_USAGE_META_KEY]);
          return answer;
        } catch (error) {
          lastAttemptError = error;
          throw error;
        } finally {
          lease.release();
        }
      },
      {
        serverName,
        maxAttempts,
        // Per-server override: embedding-backed searches (hybrid + HyDE + rerank)
        // legitimately exceed the 5 s wrapper default under concurrent load.
        timeoutMs: config.requestTimeoutMs ?? this.retryTimeoutMs,
        // A rejected tool schema (JSON-RPC -32602) is deterministic: the same
        // arguments fail the same way, so the retries and their 1 s delays only
        // delayed the model's correction (~2 s per bad call in production traces).
        isRetryable: (error) =>
          !(error instanceof AgentChainError) && !isNonRetryableToolCallError(error),
        onAttemptFailure: async (error, attempt, signal) => {
          attemptFailures.push({ attempt, message: error.message });
          const timedOut = /^Attempt \d+ timed out after \d+ms$/u.test(
            error.message,
          );
          if (
            !timedOut &&
            !this._shouldRecover(
              serverName,
              error,
              forwardAuth ? ctx.ssoToken : undefined,
              resolvedUrl,
            )
          ) {
            return;
          }
          // A timed-out request can leave the SDK transport half-closed even
          // when no socket error surfaced. Replace exactly the client used by
          // this attempt; concurrent failures share one bounded recovery.
          if (attemptClient !== undefined) {
            await this._recoverClient(
              serverName,
              attemptClient,
              forwardAuth ? ctx.ssoToken : undefined,
              signal,
              resolvedUrl,
            );
          }
        },
        ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
      },
    ).catch(async (error: unknown) => {
      // Retries (and their recovery hook) do not run for the final or only
      // attempt — non-idempotent tools get exactly one. If that attempt's
      // exchanged bearer was rejected, rebuild the session anyway so the
      // caller's next call carries a fresh token. The call itself still fails:
      // it is never replayed with a different credential.
      await this._recoverAfterAuthRejection(
        serverName,
        attemptClient,
        forwardAuth ? ctx.ssoToken : undefined,
        lastAttemptError,
        resolvedUrl,
      );
      throw error;
    });
    const approvalRequests = parseApprovalInputRequests(
      "inputRequests" in result ? result.inputRequests : undefined,
    );
    const native2026 =
      result.resultType === "input_required" &&
      (attemptClient as unknown) instanceof Stateless2026Client
        ? (attemptClient as unknown as Stateless2026Client)
        : undefined;
    const mapResult = (
      value: Awaited<ReturnType<Stateless2026Client["callTool"]>>,
    ): ToolResult => ({
      content: value.content,
      ...(typeof value.isError === "boolean" ? { isError: value.isError } : {}),
      ...(value.resultType !== undefined
        ? { resultType: value.resultType }
        : {}),
      ...(value.structuredContent !== undefined
        ? { structuredContent: value.structuredContent }
        : {}),
      ...(value._meta !== undefined ? { _meta: value._meta } : {}),
      ...(value.task !== undefined ? { task: value.task } : {}),
      ...(parseApprovalInputRequests(value.inputRequests).length > 0
        ? { inputRequests: parseApprovalInputRequests(value.inputRequests) }
        : {}),
    });
    return {
      content: result.content,
      isError: typeof result.isError === "boolean" ? result.isError : undefined,
      ...(attemptCount > 1
        ? { retry: { attempts: attemptCount, failures: attemptFailures } }
        : {}),
      ...("resultType" in result &&
      (result.resultType === "complete" ||
        result.resultType === "input_required" ||
        result.resultType === "task")
        ? { resultType: result.resultType }
        : {}),
      ...("task" in result &&
      result.task !== null &&
      typeof result.task === "object" &&
      "taskId" in result.task &&
      typeof result.task.taskId === "string"
        ? { task: result.task as McpTaskHandle }
        : {}),
      ...("structuredContent" in result
        ? { structuredContent: result.structuredContent }
        : {}),
      ...("_meta" in result &&
      result._meta !== null &&
      typeof result._meta === "object" &&
      !Array.isArray(result._meta)
        ? { _meta: result._meta as Record<string, unknown> }
        : {}),
      ...(approvalRequests.length > 0
        ? { inputRequests: approvalRequests }
        : {}),
      ...(native2026 !== undefined
        ? {
            resolveApproval: async (
              request: McpApprovalInputRequest,
              resolution: McpApprovalResolution,
            ): Promise<ToolResult | undefined> => {
              const resumed = await native2026.resolveApproval(
                callInput,
                request.requestState,
                resolution,
                opts?.signal !== undefined
                  ? { signal: opts.signal }
                  : undefined,
              );
              return resumed === undefined ? undefined : mapResult(resumed);
            },
          }
        : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  _deletePreparedEvidenceCall(id: string): void {
    evidence.deletePreparedEvidenceCall(this, id);
  }

  _sweepPreparedEvidenceCalls(now = Date.now()): void {
    evidence.sweepPreparedEvidenceCalls(this, now);
  }

  _assertPreparedEvidenceCallCapacity(serverName: string, callerHash: string): void {
    evidence.assertPreparedEvidenceCallCapacity(this, serverName, callerHash);
  }

  _takePreparedEvidenceCall(id: string, serverName: string, toolName: string, ctx: AgentExecutionContext): { args: Record<string, unknown> } {
    return evidence.takePreparedEvidenceCall(this, id, serverName, toolName, ctx);
  }

  _bounded<T>(operation: Promise<T>, label: string, signal?: AbortSignal, timeoutMs: number = this.retryTimeoutMs): Promise<T> {
    return connection.bounded(this, operation, label, signal, timeoutMs);
  }

  /**
   * Selects the authenticated client and opaque schema-cache scope for discovery.
   * A forward-auth server must never fall back to bootstrap discovery: its tool
   * list and schemas can be caller-specific.
   */
  async _getDiscoverySession(serverName: string, authToken?: string, resolvedUrl?: string): Promise<{
    client: Client;
    authToken?: string;
    schemaScope: string;
    release: () => void;
  }> {
    return connection.getDiscoverySession(this, serverName, authToken, resolvedUrl);
  }

  /** Handshake bound for one server: per-server override, else wrapper default. */
  _connectTimeoutFor(config: McpServerConfig): number {
    return connection.connectTimeoutFor(this, config);
  }

  /**
   * How long a caller waits for a shared recovery/connect it did not start.
   * Must cover a slow handshake, otherwise a recovery that would succeed is
   * reported as failed to the waiting caller.
   */
  _recoveryWaitMs(config: McpServerConfig): number {
    return connection.recoveryWaitMs(this, config);
  }

  _hasBootstrapAuthorization(config: McpServerConfig): boolean {
    return connection.hasBootstrapAuthorization(this, config);
  }

  _recordConnectFailure(serverName: string, error: unknown): void {
    connection.recordConnectFailure(this, serverName, error);
  }

  _clearConnectFailure(serverName: string): void {
    connection.clearConnectFailure(this, serverName);
  }

  /** Remaining backoff (ms) before the next on-demand connect may start. */
  _connectBackoffRemaining(serverName: string): number {
    return connection.connectBackoffRemaining(this, serverName);
  }

  _unavailableError(serverName: string, cause?: unknown): Error {
    return connection.unavailableError(this, serverName, cause);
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
  _sharedClient(serverName: string, signal?: AbortSignal): Promise<Client> {
    return connection.sharedClient(this, serverName, signal);
  }

  /** Starts (and registers) the single-flight on-demand shared connect. */
  _startSharedConnect(serverName: string, config: McpServerConfig, key: string): Promise<void> {
    return connection.startSharedConnect(this, serverName, config, key);
  }

  _reconnectKey(serverName: string, token?: string, resolvedUrl?: string): string {
    return connection.reconnectKey(this, serverName, token, resolvedUrl);
  }

  _recoverClient(serverName: string, failedClient: Client, token?: string, signal?: AbortSignal, resolvedUrl?: string): Promise<void> {
    return connection.recoverClient(this, serverName, failedClient, token, signal, resolvedUrl);
  }

  _requireConfig(serverName: string): McpServerConfig {
    return connection.requireConfig(this, serverName);
  }

  /**
   * Returns the per-caller MCP client for a forwardAuthToken server, creating
   * and connecting it (authenticated with `token` as the bearer) on first use.
   * Concurrent cold starts share one creation promise. Failed creation promises
   * are removed so a later call can retry.
   */
  _getTokenClient(serverName: string, token: string, resolvedUrl?: string): Promise<Client> {
    return auth.getTokenClient(this, serverName, token, resolvedUrl);
  }

  _acquireTokenClient(serverName: string, token: string, resolvedUrl?: string): Promise<ClientLease> {
    return auth.acquireTokenClient(this, serverName, token, resolvedUrl);
  }

  /**
   * Removes least-recently-used sessions from the pool at the configured cap.
   * A leased victim is marked for retirement and closed only by its final
   * release, so the victim choice cannot change while its call is active.
   */
  _evictTokenClients(perServer: Map<string, TokenClientEntry>): void {
    auth.evictTokenClients(this, perServer);
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Creates a new, independent McpWrapperService instance.
 *
 * @param options.schemaTtlMs Tool-schema cache TTL in ms (default 60000).
 *                            Entries older than this are re-fetched on access
 *                            so runtime schema drift is detected without a
 *                            restart. 0 disables expiry.
 * @param options.clientFactory Builds the underlying MCP SDK client. Injectable
 *                            for tests; defaults to the real SDK `Client`.
 */
export function createMcpWrapper(options?: {
  schemaTtlMs?: number;
  schemaCompatibilityMode?: SchemaCompatibilityMode;
  onSchemaCompatibility?: (report: SchemaCompatibilityReport) => void;
  /**
   * Called with what the server reports about a tool before each call. Throwing
   * refuses the call.
   */
  checkToolAnnotations?: (
    toolId: string,
    annotations: ToolAnnotations | undefined,
  ) => void;
  capabilityTtlMs?: number;
  retryTimeoutMs?: number;
  connectTimeoutMs?: number;
  connectBackoffBaseMs?: number;
  connectBackoffMaxMs?: number;
  preparedEvidenceCallTtlMs?: number;
  maxPreparedEvidenceCalls?: number;
  maxPreparedEvidenceCallsPerCaller?: number;
  maxTokenClientsPerServer?: number;
  clientFactory?: McpClientFactory;
  tokenExchangerFactory?: (
    config: McpServerConfig,
  ) => TokenExchanger | undefined;
  /** Outbound fetch for HTTP/SSE transports (default: Egress_Guard). */
  fetchFn?: typeof fetch;
  logger?: Logger;
}): McpWrapperService {
  return new McpWrapper(options);
}
