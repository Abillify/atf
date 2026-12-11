// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * A2A protocol translation (`src/a2a/a2a-protocol.ts`), ADR 0043.
 *
 * Pure functions only: agent-card construction, flow → skill mapping, task state
 * mapping and the JSON-RPC envelope. No policy, no budget logic and no graph
 * access lives here or in the route; execution is the chat pipeline.
 *
 * Pinned to Agent2Agent 1.0.0.
 */

import type { FlowDefinition } from "../types/flow.js";

export const A2A_PROTOCOL_VERSION = "1.0";
export const A2A_PATH = "/a2a";
export const AGENT_CARD_PATH = "/.well-known/agent-card.json";

/** JSON-RPC and A2A error codes (JSON-RPC binding). */
export const A2A_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  pushNotificationNotSupported: -32003,
  unsupportedOperation: -32004,
  contentTypeNotSupported: -32005,
  authenticatedExtendedCardNotConfigured: -32007,
} as const;

export type A2aTaskState =
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_REJECTED";

export interface A2aPart {
  text: string;
}

export interface A2aStatus {
  state: A2aTaskState;
  message?: { role: "ROLE_AGENT"; messageId: string; parts: A2aPart[] };
  timestamp: string;
}

export interface A2aTask {
  id: string;
  contextId: string;
  status: A2aStatus;
  artifacts?: Array<{ artifactId: string; name?: string; parts: A2aPart[] }>;
}

export interface A2aSkill {
  id: string;
  name: string;
  description: string;
  tags: string[];
  securityRequirements?: Array<{ schemes: Record<string, { list: string[] }> }>;
  inputModes?: string[];
  outputModes?: string[];
}

export interface CardContext {
  /** Absolute URL of the JSON-RPC endpoint. */
  endpointUrl: string;
  /** OIDC issuer, when one is configured. */
  oidcIssuer?: string | undefined;
  /** True when managed API keys authenticate the inference plane. */
  apiKeysEnabled: boolean;
  version: string;
}

/** Maps one flow to a skill. No new flow field is introduced (ADR 0043 §3). */
export function flowToSkill(flow: FlowDefinition): A2aSkill {
  const dataClasses = (flow.dataClasses ?? []).map(String);
  return {
    id: flow.id,
    name: flow.name,
    description: flow.description ?? flow.name,
    tags: ["atf-flow", ...dataClasses],
    inputModes: ["text/plain"],
    outputModes: ["text/plain"],
    ...(flow.requiredScopes !== undefined && flow.requiredScopes.length > 0
      ? {
          securityRequirements: [
            { schemes: { oidc: { list: [...flow.requiredScopes] } } },
          ],
        }
      : {}),
  };
}

/**
 * The deployment card. `skills` is always empty on the public card; the
 * extended card passes the flows the caller may run.
 */
export function buildAgentCard(
  ctx: CardContext,
  skills: readonly A2aSkill[],
  extended: boolean,
): Record<string, unknown> {
  const securitySchemes: Record<string, unknown> = {};
  const requirements: Array<{ schemes: Record<string, { list: string[] }> }> =
    [];
  if (ctx.oidcIssuer !== undefined) {
    securitySchemes.oidc = {
      openIdConnectSecurityScheme: {
        openIdConnectUrl: `${ctx.oidcIssuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
      },
    };
    requirements.push({ schemes: { oidc: { list: [] } } });
  }
  if (ctx.apiKeysEnabled) {
    securitySchemes.apiKey = {
      httpAuthSecurityScheme: { scheme: "Bearer" },
    };
    requirements.push({ schemes: { apiKey: { list: [] } } });
  }
  return {
    name: "ATF",
    description:
      "Governed AI flows. Calls run through the platform's guardrails, budgets, approvals and audit.",
    version: ctx.version,
    supportedInterfaces: [
      {
        url: ctx.endpointUrl,
        protocolBinding: "JSONRPC",
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: !extended,
    },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    securitySchemes,
    securityRequirements: requirements,
    skills: extended ? skills : [],
  };
}

export type JobLikeStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

/** Error classes the translator distinguishes (ADR 0043 §7). */
export type RefusalKind = "refused" | "failed";

/** Classifies a chat-pipeline error body: policy/authorization/compliance → refused. */
export function classifyChatError(
  status: number,
  errorType: string | undefined,
): RefusalKind {
  if (status === 403 || status === 404 || status === 400 || status === 422)
    return "refused";
  if (errorType === "permission_error" || errorType === "guardrail_violation")
    return "refused";
  return "failed";
}

export function status(
  state: A2aTaskState,
  text?: string,
  now: () => Date = () => new Date(),
): A2aStatus {
  return {
    state,
    timestamp: now().toISOString(),
    ...(text !== undefined
      ? {
          message: {
            role: "ROLE_AGENT" as const,
            messageId: crypto.randomUUID(),
            parts: [{ text }],
          },
        }
      : {}),
  };
}

export function completedTask(
  id: string,
  contextId: string,
  answer: string,
): A2aTask {
  return {
    id,
    contextId,
    status: status("TASK_STATE_COMPLETED"),
    artifacts: [
      { artifactId: `${id}-answer`, name: "answer", parts: [{ text: answer }] },
    ],
  };
}

export function failedTask(
  id: string,
  contextId: string,
  kind: RefusalKind,
  reason: string,
): A2aTask {
  return {
    id,
    contextId,
    status: status(
      kind === "refused" ? "TASK_STATE_REJECTED" : "TASK_STATE_FAILED",
      reason,
    ),
  };
}

/** Maps a stored job onto a task. A human approval is `WORKING`, not input. */
export function jobToTask(
  job: {
    id: string;
    status: JobLikeStatus;
    result?: unknown;
    error?: string | { message?: string } | undefined;
  },
  contextId: string,
  waitingForApproval: boolean,
): A2aTask {
  const errorText =
    typeof job.error === "string"
      ? job.error
      : job.error !== undefined && typeof job.error.message === "string"
        ? job.error.message
        : "The run failed.";
  switch (job.status) {
    case "queued":
      return { id: job.id, contextId, status: status("TASK_STATE_SUBMITTED") };
    case "running":
    case "waiting_approval":
      return {
        id: job.id,
        contextId,
        status: status(
          "TASK_STATE_WORKING",
          waitingForApproval || job.status === "waiting_approval" ? "Waiting for a human approval." : undefined,
        ),
      };
    case "completed":
      return completedTask(job.id, contextId, resultText(job.result));
    case "cancelled":
      return { id: job.id, contextId, status: status("TASK_STATE_CANCELED") };
    case "failed":
      return failedTask(job.id, contextId, "failed", errorText);
  }
}

/** Extracts answer text from a stored job result (chat completion or string). */
export function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (typeof result === "object" && result !== null) {
    const choices = (
      result as { choices?: Array<{ message?: { content?: unknown } }> }
    ).choices;
    const content = choices?.[0]?.message?.content;
    if (typeof content === "string") return content;
    const text = (result as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return "";
}

export interface RpcRequest {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: unknown;
}

export function rpcResult(
  id: RpcRequest["id"],
  result: unknown,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

export function rpcError(
  id: RpcRequest["id"],
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function parseRpc(body: unknown): RpcRequest | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const b = body as Record<string, unknown>;
  if (b.jsonrpc !== "2.0" || typeof b.method !== "string") return undefined;
  const id = b.id;
  if (id !== null && typeof id !== "string" && typeof id !== "number")
    return undefined;
  return { jsonrpc: "2.0", id, method: b.method, params: b.params };
}

/** Joins the text parts of an inbound message; `undefined` when a part is not text. */
export function messageText(message: unknown): string | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const parts = (message as { parts?: unknown }).parts;
  if (!Array.isArray(parts) || parts.length === 0) return undefined;
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null) return undefined;
    const text = (part as { text?: unknown }).text;
    if (typeof text !== "string") return undefined;
    texts.push(text);
  }
  return texts.join("\n");
}
