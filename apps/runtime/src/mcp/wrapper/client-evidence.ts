// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * mcp/wrapper/client-evidence.ts
 *
 * Prepared evidence calls: the contract preparation and the bounded registry that holds them.
 *
 * Moved out of `client.ts` unchanged: each function is the body of a
 * `McpWrapper` method with `this` renamed to `self`; the class keeps a method
 * of the same name that delegates here.
 */

import crypto from "node:crypto";
import type { AgentExecutionContext } from "../../types/monitoring.js";
import { bindEvidenceActionContract, type EvidenceActionContractMeta } from "../../transaction/evidence-contract.js";
import { type SchemaCache, DEFAULT_PROTECTED_PARAMS } from "./schema.js";
import { resolveInjectedParams, stripProtectedParams } from "./tool-proxy.js";
import { nfcNormalizeDeep, sha256 } from "./client-support.js";
import { sessionIdentityHash, type ClientLease } from "./client-internals.js";
import type { McpWrapper } from "./client.js";

// -------------------------------------------------------------------------
// Private helpers
// -------------------------------------------------------------------------

export function deletePreparedEvidenceCall(self: McpWrapper, id: string): void {
  const prepared = self.preparedEvidenceCalls.get(id);
  if (prepared !== undefined) {
    clearTimeout(prepared.timer);
    self.preparedEvidenceCalls.delete(id);
  }
}

export function sweepPreparedEvidenceCalls(self: McpWrapper, now = Date.now()): void {
  for (const [id, prepared] of self.preparedEvidenceCalls) {
    if (prepared.expiresAt <= now) self._deletePreparedEvidenceCall(id);
  }
}

export function assertPreparedEvidenceCallCapacity(self: McpWrapper, serverName: string, callerHash: string): void {
  if (self.preparedEvidenceCalls.size >= self.maxPreparedEvidenceCalls) {
    throw new Error(
      "Prepared Evidence-Bound Action Contract capacity exceeded",
    );
  }
  let callerEntries = 0;
  for (const prepared of self.preparedEvidenceCalls.values()) {
    if (
      prepared.serverName === serverName &&
      prepared.callerHash === callerHash
    ) {
      callerEntries += 1;
    }
  }
  if (callerEntries >= self.maxPreparedEvidenceCallsPerCaller) {
    throw new Error(
      "Prepared Evidence-Bound Action Contract caller capacity exceeded",
    );
  }
}

export function takePreparedEvidenceCall(
  self: McpWrapper,
  id: string,
  serverName: string,
  toolName: string,
  ctx: AgentExecutionContext,
): { args: Record<string, unknown> } {
  const prepared = self.preparedEvidenceCalls.get(id);
  const callerHash = ctx.ssoToken === undefined ? "" : sha256(ctx.ssoToken);
  if (prepared === undefined || prepared.expiresAt <= Date.now()) {
    if (prepared !== undefined) self._deletePreparedEvidenceCall(id);
    throw new Error(
      "Invalid or expired prepared Evidence-Bound Action Contract call",
    );
  }
  if (
    prepared.serverName !== serverName ||
    prepared.toolName !== toolName ||
    prepared.callerHash !== callerHash
  ) {
    throw new Error(
      "Invalid or expired prepared Evidence-Bound Action Contract call",
    );
  }
  self._deletePreparedEvidenceCall(id);
  return { args: prepared.args };
}

/**
 * Rebinds evidence provenance to the exact arguments sent on the wire. This
 * mirrors `callTool`'s normalization and protected-parameter injection so
 * the action digest stays valid at mcpgate and in the signed transaction.
 */
export async function prepareEvidenceActionContract(
  self: McpWrapper,
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
  ctx: AgentExecutionContext,
  contract: EvidenceActionContractMeta,
): Promise<{
    preparedCallId: string;
    args: Record<string, unknown>;
    evidenceContract: EvidenceActionContractMeta;
  }> {
  const config = self._requireConfig(serverName);
  const forwardAuth = config.forwardAuthToken === true;
  const allowAnonymous = config.allowAnonymous === true;
  if (!ctx.ssoToken && !allowAnonymous) {
    throw new Error(
      "Missing required protected parameter value: user_token (ssoToken) is empty in request context",
    );
  }
  // Fail closed before any session work when a urlTemplate endpoint cannot
  // be resolved from this request's metadata.
  const resolvedUrl = self._resolveEndpoint(config, ctx.requestParams);
  const normalizedArgs = nfcNormalizeDeep(args) as Record<string, unknown>;
  let lease: ClientLease;
  if (forwardAuth) {
    const recovery = self.reconnects.get(
      self._reconnectKey(serverName, ctx.ssoToken, resolvedUrl),
    );
    if (recovery !== undefined) await recovery;
    lease = await self._acquireTokenClient(
      serverName,
      ctx.ssoToken,
      resolvedUrl,
    );
  } else {
    // _sharedClient awaits an in-flight recovery and connects on demand.
    lease = { client: await self._sharedClient(serverName), release: () => {} };
  }
  let rawTool: Awaited<ReturnType<SchemaCache["fetchRawTool"]>> | undefined;
  try {
    rawTool = await self.schemaCache.fetchRawTool(
      lease.client,
      toolName,
      serverName,
      forwardAuth
        ? sessionIdentityHash(ctx.ssoToken, resolvedUrl)
        : undefined,
    );
  } catch {
    rawTool = undefined;
  } finally {
    lease.release();
  }
  const declaredParams =
    config.injectedParams !== undefined && rawTool !== undefined
      ? new Set(Object.keys(rawTool.inputSchema.properties ?? {}))
      : undefined;
  const protectedKeys = [
    ...(allowAnonymous
      ? [...DEFAULT_PROTECTED_PARAMS, ...(config.protectedParams ?? [])]
      : (config.protectedParams ?? DEFAULT_PROTECTED_PARAMS)),
    ...Object.keys(config.injectedParams ?? {}),
  ];
  const enhancedArgs: Record<string, unknown> = {
    ...stripProtectedParams(normalizedArgs, protectedKeys),
  };
  if (!forwardAuth && !allowAnonymous) {
    enhancedArgs.user_token = ctx.ssoToken;
    if (ctx.userEmail !== undefined) enhancedArgs.user_email = ctx.userEmail;
    if (ctx.clientId !== undefined) enhancedArgs.client_id = ctx.clientId;
  }
  if (config.injectedParams !== undefined) {
    for (const [key, value] of Object.entries(
      resolveInjectedParams(config.injectedParams, ctx),
    )) {
      if (declaredParams === undefined || declaredParams.has(key))
        enhancedArgs[key] = value;
    }
  }
  const now = Date.now();
  const callerHash = sha256(ctx.ssoToken);
  self._sweepPreparedEvidenceCalls(now);
  self._assertPreparedEvidenceCallCapacity(serverName, callerHash);
  const preparedCallId = crypto.randomUUID();
  const preparedArgs = structuredClone(enhancedArgs);
  const expiresAt = now + self.preparedEvidenceCallTtlMs;
  const timer = setTimeout(() => {
    const prepared = self.preparedEvidenceCalls.get(preparedCallId);
    if (prepared?.expiresAt === expiresAt) {
      self.preparedEvidenceCalls.delete(preparedCallId);
    }
  }, self.preparedEvidenceCallTtlMs);
  timer.unref?.();
  self.preparedEvidenceCalls.set(preparedCallId, {
    serverName,
    toolName,
    callerHash,
    args: preparedArgs,
    expiresAt,
    timer,
  });
  return {
    preparedCallId,
    args: structuredClone(preparedArgs),
    evidenceContract: bindEvidenceActionContract(
      contract.contract,
      enhancedArgs,
    ),
  };
}
