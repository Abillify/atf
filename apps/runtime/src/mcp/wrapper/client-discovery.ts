// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * mcp/wrapper/client-discovery.ts
 *
 * Listing and reading what a server offers: tools, resources, prompts, tasks, the transaction capabilities and the filtered tool schema.
 *
 * Moved out of `client.ts` unchanged: each function is the body of a
 * `McpWrapper` method with `this` renamed to `self`; the class keeps a method
 * of the same name that delegates here.
 */

import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CapabilityDocument } from "../../transaction/types.js";
import { DEFAULT_PROTECTED_PARAMS, listAllTools } from "./schema.js";
import type {
  FilteredToolSchema,
  ToolAnnotations,
  ToolContract,
} from "./schema.js";
import { computeSchemaChecksum, diffToolContracts } from "./schema.js";
import { MCP_2026_PROTOCOL_VERSION, Stateless2026Client } from "./stateless-2026-client.js";
import type { McpCacheMetadata, McpPromptDescriptor, McpResourceDescriptor, McpResourceTemplateDescriptor, McpTaskStatus } from "./stateless-2026-client.js";
import { sessionIdentityHash } from "./client-internals.js";
import { parseCapabilityDocument } from "./client-support.js";
import type { McpWrapper } from "./client.js";

export async function listTools(
  self: McpWrapper,
  serverName: string,
  opts?: { authToken?: string; requestParams?: Record<string, unknown> },
): Promise<string[]> {
  const resolvedUrl = self._resolveEndpoint(
    self._requireConfig(serverName),
    opts?.requestParams,
  );
  const session = await self._getDiscoverySession(
    serverName,
    opts?.authToken,
    resolvedUrl,
  );
  try {
    const tools = await listAllTools(session.client);
    return tools.map((tool) => tool.name);
  } catch (err) {
    if (self._shouldRecover(serverName, err, session.authToken, resolvedUrl)) {
      await self._recoverClient(
        serverName,
        session.client,
        session.authToken,
        undefined,
        resolvedUrl,
      );
    } else {
      throw err;
    }
  } finally {
    session.release();
  }

  const recovered = await self._getDiscoverySession(
    serverName,
    opts?.authToken,
    resolvedUrl,
  );
  try {
    return (await listAllTools(recovered.client)).map((tool) => tool.name);
  } finally {
    recovered.release();
  }
}

/**
 * The same listing as {@link listTools}, but keeping each tool's
 * annotations. Used at startup to build the tool inventory the approver-rule
 * production scan judges (ADR 0060 Punkt 8) — the names-only listing cannot
 * tell a read-only tool from a write tool.
 */
export async function listToolInfos(
  self: McpWrapper,
  serverName: string,
  opts?: { authToken?: string; requestParams?: Record<string, unknown> },
): Promise<Array<{ name: string; annotations?: ToolAnnotations }>> {
  const resolvedUrl = self._resolveEndpoint(
    self._requireConfig(serverName),
    opts?.requestParams,
  );
  const session = await self._getDiscoverySession(
    serverName,
    opts?.authToken,
    resolvedUrl,
  );
  try {
    return (await listAllTools(session.client)).map((tool) => ({
      name: tool.name,
      ...(tool.annotations !== undefined
        ? { annotations: tool.annotations as ToolAnnotations }
        : {}),
    }));
  } catch (err) {
    if (self._shouldRecover(serverName, err, session.authToken, resolvedUrl)) {
      await self._recoverClient(
        serverName,
        session.client,
        session.authToken,
        undefined,
        resolvedUrl,
      );
    } else {
      throw err;
    }
  } finally {
    session.release();
  }

  const recovered = await self._getDiscoverySession(
    serverName,
    opts?.authToken,
    resolvedUrl,
  );
  try {
    return (await listAllTools(recovered.client)).map((tool) => ({
      name: tool.name,
      ...(tool.annotations !== undefined
        ? { annotations: tool.annotations as ToolAnnotations }
        : {}),
    }));
  } finally {
    recovered.release();
  }
}

export async function native2026ClientLease(self: McpWrapper, serverName: string, authToken?: string, resolvedUrl?: string): Promise<{ client: Stateless2026Client; release: () => void }> {
  const config = self._requireConfig(serverName);
  if (
    (config.profile ?? config.protocolVersion ?? "2025") !==
    MCP_2026_PROTOCOL_VERSION
  ) {
    throw new Error(
      `MCP server ${serverName} does not use the 2026-07-28 profile`,
    );
  }
  const lease =
    config.forwardAuthToken === true &&
    authToken !== undefined &&
    authToken !== ""
      ? await self._acquireTokenClient(serverName, authToken, resolvedUrl)
      : { client: await self._sharedClient(serverName), release: () => {} };
  if (!((lease.client as unknown) instanceof Stateless2026Client)) {
    lease.release();
    throw new Error(`MCP server ${serverName} has no native 2026 client`);
  }
  return {
    client: lease.client as unknown as Stateless2026Client,
    release: lease.release,
  };
}

export async function listResources(
  self: McpWrapper,
  serverName: string,
  opts?: { authToken?: string; requestParams?: Record<string, unknown> },
): Promise<{ resources: McpResourceDescriptor[] } & McpCacheMetadata> {
  const lease = await self._native2026ClientLease(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(self._requireConfig(serverName), opts?.requestParams),
  );
  const resources: McpResourceDescriptor[] = [];
  let cursor: string | undefined;
  let metadata: McpCacheMetadata = {};
  try {
    do {
      const page = await lease.client.listResources(
        cursor !== undefined ? { cursor } : {},
      );
      resources.push(...page.resources);
      metadata = {
        ...metadata,
        ...(page.ttlMs !== undefined ? { ttlMs: page.ttlMs } : {}),
        ...(page.cacheScope !== undefined
          ? { cacheScope: page.cacheScope }
          : {}),
      };
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return { resources, ...metadata };
  } finally {
    lease.release();
  }
}

export async function listResourceTemplates(
  self: McpWrapper,
  serverName: string,
  opts?: { authToken?: string; requestParams?: Record<string, unknown> },
): Promise<
    { resourceTemplates: McpResourceTemplateDescriptor[] } & McpCacheMetadata
  > {
  const lease = await self._native2026ClientLease(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(self._requireConfig(serverName), opts?.requestParams),
  );
  const resourceTemplates: McpResourceTemplateDescriptor[] = [];
  let cursor: string | undefined;
  let metadata: McpCacheMetadata = {};
  try {
    do {
      const page = await lease.client.listResourceTemplates(
        cursor !== undefined ? { cursor } : {},
      );
      resourceTemplates.push(...page.resourceTemplates);
      metadata = {
        ...metadata,
        ...(page.ttlMs !== undefined ? { ttlMs: page.ttlMs } : {}),
        ...(page.cacheScope !== undefined
          ? { cacheScope: page.cacheScope }
          : {}),
      };
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return { resourceTemplates, ...metadata };
  } finally {
    lease.release();
  }
}

export async function readResource(
  self: McpWrapper,
  serverName: string,
  uri: string,
  opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    },
): Promise<{ contents: unknown[] } & McpCacheMetadata> {
  const lease = await self._native2026ClientLease(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(self._requireConfig(serverName), opts?.requestParams),
  );
  try {
    return await lease.client.readResource(uri, opts?.signal);
  } finally {
    lease.release();
  }
}

export async function listPrompts(
  self: McpWrapper,
  serverName: string,
  opts?: { authToken?: string; requestParams?: Record<string, unknown> },
): Promise<{ prompts: McpPromptDescriptor[] } & McpCacheMetadata> {
  const lease = await self._native2026ClientLease(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(self._requireConfig(serverName), opts?.requestParams),
  );
  const prompts: McpPromptDescriptor[] = [];
  let cursor: string | undefined;
  let metadata: McpCacheMetadata = {};
  try {
    do {
      const page = await lease.client.listPrompts(
        cursor !== undefined ? { cursor } : {},
      );
      prompts.push(...page.prompts);
      metadata = {
        ...metadata,
        ...(page.ttlMs !== undefined ? { ttlMs: page.ttlMs } : {}),
        ...(page.cacheScope !== undefined
          ? { cacheScope: page.cacheScope }
          : {}),
      };
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return { prompts, ...metadata };
  } finally {
    lease.release();
  }
}

export async function getPrompt(
  self: McpWrapper,
  serverName: string,
  name: string,
  args: Record<string, unknown> = {},
  opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    },
): Promise<{ description?: string; messages: unknown[] }> {
  const lease = await self._native2026ClientLease(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(self._requireConfig(serverName), opts?.requestParams),
  );
  try {
    return await lease.client.getPrompt(name, args, opts?.signal);
  } finally {
    lease.release();
  }
}

export async function getTask(
  self: McpWrapper,
  serverName: string,
  taskId: string,
  opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    },
): Promise<McpTaskStatus> {
  const lease = await self._native2026ClientLease(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(self._requireConfig(serverName), opts?.requestParams),
  );
  try {
    return await lease.client.getTask(taskId, opts?.signal);
  } finally {
    lease.release();
  }
}

export async function updateTask(
  self: McpWrapper,
  serverName: string,
  taskId: string,
  input: Record<string, unknown>,
  opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    },
): Promise<McpTaskStatus> {
  const lease = await self._native2026ClientLease(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(self._requireConfig(serverName), opts?.requestParams),
  );
  try {
    return await lease.client.updateTask(taskId, input, opts?.signal);
  } finally {
    lease.release();
  }
}

export async function cancelTask(
  self: McpWrapper,
  serverName: string,
  taskId: string,
  opts?: {
      authToken?: string;
      signal?: AbortSignal;
      requestParams?: Record<string, unknown>;
    },
): Promise<McpTaskStatus> {
  const lease = await self._native2026ClientLease(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(self._requireConfig(serverName), opts?.requestParams),
  );
  try {
    return await lease.client.cancelTask(taskId, opts?.signal);
  } finally {
    lease.release();
  }
}

/**
 * Discovers the transaction contract through an advertised MCP tool. The
 * discovery call intentionally has neither `_meta` nor an invocation ID, so
 * it cannot recurse into or poison the normal invocation ledger.
 */
export async function getTransactionCapabilities(
  self: McpWrapper,
  serverName: string,
  opts?: { authToken?: string; requestParams?: Record<string, unknown> },
): Promise<CapabilityDocument | undefined> {
  // Discovery must observe the same MCP session the tool call will use.
  // A forwardAuthToken peer authenticates the transport per caller, so the
  // unauthenticated/bootstrap session may legitimately expose a different
  // tool list (or reject the request outright) than the caller's session.
  const config = self._requireConfig(serverName);
  const forwardAuth = config.forwardAuthToken === true;
  const authToken =
    forwardAuth && opts?.authToken !== undefined && opts.authToken !== ""
      ? opts.authToken
      : undefined;
  if (forwardAuth && authToken === undefined) {
    // Caller-scoped peers have no shared identity or bootstrap client. Do not
    // attempt unauthenticated capability discovery and do not cache this
    // absence across callers.
    return undefined;
  }
  // A urlTemplate peer resolves its endpoint from the request metadata; a
  // discovery without that context cannot know which peer to probe.
  const resolvedUrl = self._resolveEndpoint(config, opts?.requestParams);
  // Keyed per session identity so one caller's negative result cannot mask
  // another caller's advertised v1 support.
  const cacheKey =
    authToken === undefined
      ? serverName
      : `${serverName}\u0000${sessionIdentityHash(authToken, resolvedUrl)}`;
  const cached = self.capabilityCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const lease =
    authToken !== undefined
      ? await self._acquireTokenClient(serverName, authToken, resolvedUrl)
      : { client: await self._sharedClient(serverName), release: () => {} };
  let value: CapabilityDocument | undefined;
  try {
    const tools = await listAllTools(lease.client);
    const names = new Set(tools.map((tool) => tool.name));
    const preferred = serverName.toLowerCase().includes("mcpgate")
      ? ["mcpgate_transaction_capabilities", "transaction_capabilities"]
      : ["transaction_capabilities", "mcpgate_transaction_capabilities"];
    const toolName = preferred.find((name) => names.has(name));
    if (toolName !== undefined) {
      const result = await lease.client.callTool(
        { name: toolName, arguments: {} },
        CallToolResultSchema,
      );
      value = parseCapabilityDocument(serverName, result);
    }
  } catch {
    // Discovery is additive. Callers decide whether legacy fallback is legal.
    value = undefined;
  } finally {
    lease.release();
  }
  self.capabilityCache.set(cacheKey, {
    value,
    expiresAt: Date.now() + self.capabilityTtlMs,
  });
  return value;
}

// -------------------------------------------------------------------------
// getFilteredToolSchema
// -------------------------------------------------------------------------

/**
 * Fetches the tool schema, removes Protected Parameters, computes and stores
 * a SHA-256 checksum of the *original* schema, and returns the filtered schema.
 */
export async function getFilteredToolSchema(
  self: McpWrapper,
  serverName: string,
  toolName: string,
  opts?: { authToken?: string; requestParams?: Record<string, unknown> },
): Promise<FilteredToolSchema> {
  const config = self._requireConfig(serverName);
  const resolvedUrl = self._resolveEndpoint(config, opts?.requestParams);
  const doFetch = async (): Promise<FilteredToolSchema> => {
    const session = await self._getDiscoverySession(
      serverName,
      opts?.authToken,
      resolvedUrl,
    );
    try {
      const tool = await self.schemaCache.fetchRawTool(
        session.client,
        toolName,
        serverName,
        session.schemaScope,
      );
      const contract: ToolContract = {
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema !== undefined
          ? { outputSchema: tool.outputSchema }
          : {}),
        ...(tool.description !== undefined
          ? { description: tool.description }
          : {}),
        ...(tool.annotations !== undefined
          ? { annotations: tool.annotations }
          : {}),
      };
      const checksum = computeSchemaChecksum(contract);
      const storedChecksum = self.schemaCache.getStoredChecksum(
        serverName,
        toolName,
        session.schemaScope,
      );
      const previousContract = self.schemaCache.getStoredSchemaContract(
        serverName,
        toolName,
        session.schemaScope,
      );
      if (
        storedChecksum !== undefined &&
        checksum !== storedChecksum &&
        previousContract !== undefined
      ) {
        const diff = diffToolContracts(previousContract, contract);
        if (diff.breaking.length > 0 || diff.unknown.length > 0) {
          try {
            self.onSchemaCompatibility?.({
              serverName,
              toolName,
              mode: self.schemaCompatibilityMode,
              diff,
            });
          } catch {
            // Compatibility observability must not alter schema acceptance.
          }
        }
        if (
          self.schemaCompatibilityMode === "strict" &&
          diff.breaking.length > 0
        ) {
          // fetchRawTool cached the live candidate; remove it before rejecting
          // so no later caller can observe a schema that policy did not accept.
          self.schemaCache.invalidateDiscovery(
            serverName,
            session.schemaScope,
          );
          throw new Error(
            `Breaking MCP schema change rejected for ${serverName}/${toolName}: ` +
              diff.breaking
                .map((finding) => `${finding.path} ${finding.message}`)
                .join("; "),
          );
        }
      }
      if (storedChecksum === undefined || checksum !== storedChecksum) {
        self.schemaCache.storeChecksum(
          serverName,
          toolName,
          checksum,
          session.schemaScope,
        );
        self.schemaCache.storeSchemaContract(
          serverName,
          toolName,
          contract,
          session.schemaScope,
        );
      } else if (previousContract === undefined) {
        // Migration path for checksum-only cache entries.
        self.schemaCache.storeSchemaContract(
          serverName,
          toolName,
          contract,
          session.schemaScope,
        );
      }

      const protectedParams = [
        ...(config.protectedParams ?? [...DEFAULT_PROTECTED_PARAMS]),
        ...Object.keys(config.injectedParams ?? {}),
      ];
      const filteredProperties: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(
        tool.inputSchema.properties ?? {},
      )) {
        if (!protectedParams.includes(key)) filteredProperties[key] = value;
      }
      const filteredRequired = tool.inputSchema.required?.filter(
        (required) => !protectedParams.includes(required),
      );
      return {
        name: tool.name,
        description: tool.description,
        ...(tool.annotations !== undefined
          ? { annotations: tool.annotations }
          : {}),
        inputSchema: {
          type: tool.inputSchema.type,
          properties: filteredProperties,
          ...(filteredRequired !== undefined && filteredRequired.length > 0
            ? { required: filteredRequired }
            : {}),
        },
      };
    } finally {
      session.release();
    }
  };

  try {
    return await doFetch();
  } catch (err) {
    if (self._shouldRecover(serverName, err, opts?.authToken, resolvedUrl)) {
      const session = await self._getDiscoverySession(
        serverName,
        opts?.authToken,
        resolvedUrl,
      );
      try {
        await self._recoverClient(
          serverName,
          session.client,
          session.authToken,
          undefined,
          resolvedUrl,
        );
      } finally {
        session.release();
      }
      return await doFetch();
    }
    throw err;
  }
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
export async function refreshSchemaIfChanged(
  self: McpWrapper,
  serverName: string,
  toolName: string,
  opts?: { authToken?: string; requestParams?: Record<string, unknown> },
): Promise<boolean> {
  const session = await self._getDiscoverySession(
    serverName,
    opts?.authToken,
    self._resolveEndpoint(
      self._requireConfig(serverName),
      opts?.requestParams,
    ),
  );
  try {
    // Bypass cache to get the live schema from every tools/list page.
    const tools = await listAllTools(session.client);
    const rawTool = tools.find((tool) => tool.name === toolName);
    if (!rawTool) throw new Error(`Tool not found: ${toolName}`);
    const { type, properties, required, ...rest } = rawTool.inputSchema;
    const liveContract: ToolContract = {
      inputSchema: {
        type,
        properties: properties as Record<string, object> | undefined,
        required,
        ...rest,
      },
      ...("outputSchema" in rawTool && rawTool.outputSchema !== undefined
        ? {
            outputSchema: rawTool.outputSchema as Readonly<
              Record<string, unknown>
            >,
          }
        : {}),
      ...(rawTool.description !== undefined
        ? { description: rawTool.description }
        : {}),
      ...("annotations" in rawTool && rawTool.annotations !== undefined
        ? { annotations: rawTool.annotations as ToolAnnotations }
        : {}),
    };

    const newChecksum = computeSchemaChecksum(liveContract);
    const storedChecksum = self.schemaCache.getStoredChecksum(
      serverName,
      toolName,
      session.schemaScope,
    );
    const previousContract = self.schemaCache.getStoredSchemaContract(
      serverName,
      toolName,
      session.schemaScope,
    );

    if (newChecksum === storedChecksum) {
      // Backward-compatible migration path for a cache seeded before contract
      // snapshots existed: retain checksum semantics and seed lazily.
      if (previousContract === undefined) {
        self.schemaCache.storeSchemaContract(
          serverName,
          toolName,
          liveContract,
          session.schemaScope,
        );
      }
      return false;
    }

    if (previousContract !== undefined) {
      const diff = diffToolContracts(previousContract, liveContract);
      if (diff.breaking.length > 0 || diff.unknown.length > 0) {
        try {
          self.onSchemaCompatibility?.({
            serverName,
            toolName,
            mode: self.schemaCompatibilityMode,
            diff,
          });
        } catch {
          // Compatibility observability must not alter schema acceptance.
        }
      }
      if (
        self.schemaCompatibilityMode === "strict" &&
        diff.breaking.length > 0
      ) {
        throw new Error(
          `Breaking MCP schema change rejected for ${serverName}/${toolName}: ` +
            diff.breaking
              .map((finding) => `${finding.path} ${finding.message}`)
              .join("; "),
        );
      }
    }

    // invalidateTool deliberately clears all old state; install the accepted
    // checksum and contract only after compatibility policy succeeds.
    self.schemaCache.invalidateTool(
      serverName,
      toolName,
      session.schemaScope,
    );
    self.schemaCache.storeChecksum(
      serverName,
      toolName,
      newChecksum,
      session.schemaScope,
    );
    self.schemaCache.storeSchemaContract(
      serverName,
      toolName,
      liveContract,
      session.schemaScope,
    );
    return true;
  } finally {
    session.release();
  }
}
