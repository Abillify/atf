// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * A2A endpoint (`src/routes/a2a.ts`), ADR 0043. Experimental; mounted only with
 * `A2A_ENABLED=true`.
 *
 *   GET  /.well-known/agent-card.json   public card: deployment, no flow skills
 *   POST /a2a                            JSON-RPC 2.0 (authenticated like /v1/*)
 *
 * Invariant: this handler is translation only. A message becomes an internal
 * `POST /v1/chat/completions` carrying the caller's own credential, so
 * guardrails, the PII vault, budgets, admission, compliance rules, approvals,
 * receipts and audit apply because the request really runs through them. The
 * only policy-shaped code here is the skill filter on the extended card, and it
 * calls the same `decideFlowAccess` as `GET /v1/models` and the MCP catalog.
 */

import { createHash } from "node:crypto";
import { Hono } from "hono";
import {
  A2A_ERRORS,
  A2A_PATH,
  A2A_PROTOCOL_VERSION,
  buildAgentCard,
  classifyChatError,
  completedTask,
  failedTask,
  flowToSkill,
  jobToTask,
  messageText,
  parseRpc,
  resultText,
  rpcError,
  rpcResult,
  status,
  type RpcRequest,
} from "../a2a/a2a-protocol.js";
import { forwardableHeaders } from "../batch/batch-runner.js";
import type { FlowRegistry } from "../graph/flow-parser.js";
import {
  decideFlowAccess,
  type FlowAuthorizer,
} from "../graph/flow-authorizer.js";
import type { JobStore } from "../graph/job-store.js";
import {
  AUTH_PRINCIPAL_KEY,
  TOKEN_KEY,
  deriveAuthenticatedOwner,
  type AuthContext,
} from "../middleware/auth.js";
import type { RequestContext } from "../types/monitoring.js";
import { buildRequestContext } from "./chat/handler.js";

export interface A2aRouterDeps {
  flowRegistry: FlowRegistry;
  /** Runs an internal request through the whole app (the chat pipeline). */
  dispatch: (request: Request) => Promise<Response>;
  authorizer?: FlowAuthorizer;
  authzEnabled?: boolean;
  flowScopeClaims?: readonly string[];
  /** Backs `returnImmediately` and `GetTask`. Without it, async is refused. */
  jobStore?: JobStore;
  oidcIssuer?: string | undefined;
  apiKeysEnabled: boolean;
  version: string;
  /** True while the task waits for a human approval (shown as WORKING + message). */
  awaitingApproval?: (taskId: string) => Promise<boolean>;
}

const SSE_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
};

function ownerOf(ctx: { get: (key: never) => unknown }): {
  owner: string;
  tenantKey: string;
} {
  const token = (ctx.get(TOKEN_KEY as never) as string | undefined) ?? "";
  const principal = ctx.get(AUTH_PRINCIPAL_KEY as never) as
    | import("../middleware/auth.js").AuthPrincipal
    | undefined;
  const owner = deriveAuthenticatedOwner(principal, token);
  return {
    owner,
    tenantKey: createHash("sha256").update(owner).digest("hex").slice(0, 32),
  };
}

export function createA2aRouter(deps: A2aRouterDeps): Hono<AuthContext> {
  const router = new Hono<AuthContext>();
  const cardCtx = (url: string) => ({
    endpointUrl: `${new URL(url).origin}${A2A_PATH}`,
    oidcIssuer: deps.oidcIssuer,
    apiKeysEnabled: deps.apiKeysEnabled,
    version: deps.version,
  });

  // Public card: names the deployment, never a flow (ADR 0043 §2).
  router.get("/.well-known/agent-card.json", (ctx) =>
    ctx.json(buildAgentCard(cardCtx(ctx.req.url), [], false)),
  );

  const requestContextOf = (ctx: {
    get: (key: never) => unknown;
  }): RequestContext => {
    const principal = ctx.get(AUTH_PRINCIPAL_KEY as never) as
      | import("../middleware/auth.js").AuthPrincipal
      | undefined;
    return buildRequestContext({
      ssoToken: (ctx.get(TOKEN_KEY as never) as string | undefined) ?? "",
      claims: principal?.claims ?? null,
      metadata: {},
      identityClaimsVerified: principal?.verified === true,
      ...(principal?.tenantId !== undefined
        ? { verifiedTenantId: principal.tenantId }
        : {}),
    });
  };

  const extendedCard = (
    ctx: Parameters<typeof requestContextOf>[0] & { req: { url: string } },
  ) => {
    const requestCtx = requestContextOf(ctx);
    // Same filter as GET /v1/models: hidden flows are not discoverable.
    const skills = deps.flowRegistry
      .list()
      .filter((flow) => flow.metadata?.hidden !== true)
      .filter(
        (flow) =>
          decideFlowAccess(
            flow,
            requestCtx,
            deps.authorizer,
            deps.flowScopeClaims,
            deps.authzEnabled ?? true,
          ).allowed,
      )
      .map(flowToSkill);
    return buildAgentCard(cardCtx(ctx.req.url), skills, true);
  };

  /** Builds the internal chat request for an inbound A2A message. */
  const chatRequest = (
    source: Request,
    params: { text: string; skillId: string | undefined; messageId: string },
    opts: { stream: boolean; async: boolean; tenantKey: string },
  ): Request => {
    const headers = forwardableHeaders(source.headers);
    // The caller's body headers must not leak into the internal call.
    delete headers["content-length"];
    delete headers["content-type"];
    delete headers["accept"];
    delete headers["a2a-version"];
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = `a2a:${opts.tenantKey}:${params.messageId}`;
    if (opts.async) headers["x-async"] = "true";
    return new Request("http://a2a.internal/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: params.skillId ?? "auto",
        stream: opts.stream,
        messages: [{ role: "user", content: params.text }],
        metadata: { origin: "a2a" },
      }),
    });
  };

  const parseMessage = (
    params: unknown,
  ):
    | {
        text: string;
        skillId: string | undefined;
        messageId: string;
        contextId: string;
        returnImmediately: boolean;
      }
    | string => {
    if (typeof params !== "object" || params === null)
      return "params must be an object";
    const p = params as {
      message?: unknown;
      configuration?: { returnImmediately?: unknown };
    };
    const message = p.message as
      | {
          messageId?: unknown;
          contextId?: unknown;
          metadata?: { skillId?: unknown };
        }
      | undefined;
    const text = messageText(p.message);
    if (text === undefined)
      return "message.parts must be a non-empty list of text parts";
    if (typeof message?.messageId !== "string" || message.messageId === "") {
      return "message.messageId is required";
    }
    const skillId = message.metadata?.skillId;
    return {
      text,
      skillId:
        typeof skillId === "string" && skillId !== "" ? skillId : undefined,
      messageId: message.messageId,
      contextId:
        typeof message.contextId === "string" && message.contextId !== ""
          ? message.contextId
          : crypto.randomUUID(),
      returnImmediately: p.configuration?.returnImmediately === true,
    };
  };

  const errorTypeOf = async (
    res: Response,
  ): Promise<{ type?: string; message: string }> => {
    try {
      const body = (await res.json()) as {
        error?: { type?: string; message?: string };
      };
      return {
        ...(body.error?.type !== undefined ? { type: body.error.type } : {}),
        message:
          body.error?.message ?? `The run ended with HTTP ${res.status}.`,
      };
    } catch {
      return { message: `The run ended with HTTP ${res.status}.` };
    }
  };

  const sendMessage = async (
    ctx: Parameters<typeof ownerOf>[0] & { req: { raw: Request } },
    rpc: RpcRequest,
  ): Promise<unknown> => {
    const parsed = parseMessage(rpc.params);
    if (typeof parsed === "string")
      return rpcError(rpc.id, A2A_ERRORS.invalidParams, parsed);
    const { tenantKey } = ownerOf(ctx);

    if (parsed.returnImmediately) {
      if (deps.jobStore === undefined) {
        return rpcError(
          rpc.id,
          A2A_ERRORS.unsupportedOperation,
          "Asynchronous tasks are not available on this deployment.",
        );
      }
      const res = await deps.dispatch(
        chatRequest(ctx.req.raw, parsed, {
          stream: false,
          async: true,
          tenantKey,
        }),
      );
      if (res.status !== 202) {
        const err = await errorTypeOf(res);
        const kind = classifyChatError(res.status, err.type);
        return rpcResult(rpc.id, {
          task: failedTask(
            crypto.randomUUID(),
            parsed.contextId,
            kind,
            err.message,
          ),
        });
      }
      const body = (await res.json()) as { id: string };
      return rpcResult(rpc.id, {
        task: jobToTask(
          { id: body.id, status: "queued" },
          parsed.contextId,
          false,
        ),
      });
    }

    const res = await deps.dispatch(
      chatRequest(ctx.req.raw, parsed, {
        stream: false,
        async: false,
        tenantKey,
      }),
    );
    if (!res.ok) {
      const err = await errorTypeOf(res);
      const kind = classifyChatError(res.status, err.type);
      return rpcResult(rpc.id, {
        task: failedTask(
          crypto.randomUUID(),
          parsed.contextId,
          kind,
          err.message,
        ),
      });
    }
    const body = (await res.json()) as { id?: string };
    const taskId = (body.id ?? `a2a-${crypto.randomUUID()}`).replace(
      /^chatcmpl-/,
      "",
    );
    return rpcResult(rpc.id, {
      task: completedTask(taskId, parsed.contextId, resultText(body)),
    });
  };

  const sendStreaming = async (
    ctx: Parameters<typeof ownerOf>[0] & { req: { raw: Request } },
    rpc: RpcRequest,
  ): Promise<Response | unknown> => {
    const parsed = parseMessage(rpc.params);
    if (typeof parsed === "string")
      return rpcError(rpc.id, A2A_ERRORS.invalidParams, parsed);
    const { tenantKey } = ownerOf(ctx);
    const contextId = parsed.contextId;
    const res = await deps.dispatch(
      chatRequest(ctx.req.raw, parsed, {
        stream: true,
        async: false,
        tenantKey,
      }),
    );
    const encoder = new TextEncoder();
    let outCount = 0;
    const event = (result: unknown): Uint8Array => {
      outCount += 1;
      return encoder.encode(`data: ${JSON.stringify(rpcResult(rpc.id, result))}\n\n`);
    };

    const contentType = res.headers.get("content-type") ?? "";
    if (
      !res.ok ||
      !contentType.includes("text/event-stream") ||
      res.body === null
    ) {
      // Replayed idempotent answers and refusals arrive as JSON, not SSE.
      if (res.ok && !contentType.includes("text/event-stream")) {
        const body = (await res.json()) as { id?: string };
        const taskId = (body.id ?? crypto.randomUUID()).replace(
          /^chatcmpl-/,
          "",
        );
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                event({
                  task: completedTask(
                    taskId,
                    contextId,
                    resultText(body),
                  ),
                }),
              );
              controller.close();
            },
          }),
          { headers: SSE_HEADERS },
        );
      }
      const err = await errorTypeOf(res);
      const kind = classifyChatError(res.status, err.type);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              event({
                task: failedTask(
                  crypto.randomUUID(),
                  contextId,
                  kind,
                  err.message,
                ),
              }),
            );
            controller.close();
          },
        }),
        { headers: SSE_HEADERS },
      );
    }

    const upstream = res.body.getReader();
    const decoder = new TextDecoder();
    let taskId: string | undefined;
    let buffer = "";
    let sentTask = false;
    let failed: string | undefined;
    const ensureTask = (
      controller: ReadableStreamDefaultController<Uint8Array>,
    ): string => {
      if (!sentTask) {
        taskId ??= crypto.randomUUID();
        controller.enqueue(
          event({
            task: {
              id: taskId,
              contextId: contextId,
              status: status("TASK_STATE_WORKING"),
            },
          }),
        );
        sentTask = true;
      }
      return taskId as string;
    };

    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          // A pull that enqueues nothing is never called again, so keep reading
          // until an event went out or the upstream ended.
          for (;;) {
            if (await readOnce(controller)) return;
          }
        },
        cancel() {
          void upstream.cancel();
        },
      }),
      { headers: SSE_HEADERS },
    );

    async function readOnce(
      controller: ReadableStreamDefaultController<Uint8Array>,
    ): Promise<boolean> {
      let emitted = false;
      const before = outCount;
      const { done, value } = await upstream.read();
      if (done) {
        const id = ensureTask(controller);
        controller.enqueue(
          event({
            statusUpdate: {
              taskId: id,
              contextId: contextId,
              status:
                failed === undefined
                  ? status("TASK_STATE_COMPLETED")
                  : status("TASK_STATE_FAILED", failed),
              final: true,
            },
          }),
        );
        controller.close();
        return true;
      }
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n\n");
      while (idx !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        idx = buffer.indexOf("\n\n");
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "" || data === "[DONE]") continue;
          try {
            const chunk = JSON.parse(data) as {
              id?: string;
              error?: { message?: string };
              choices?: Array<{ delta?: { content?: unknown } }>;
            };
            if (chunk.error !== undefined) {
              failed = chunk.error.message ?? "The run failed.";
              continue;
            }
            if (taskId === undefined && typeof chunk.id === "string") {
              taskId = chunk.id.replace(/^chatcmpl-/, "");
            }
            const text = chunk.choices?.[0]?.delta?.content;
            if (typeof text === "string" && text !== "") {
              const id = ensureTask(controller);
              emitted = true;
              controller.enqueue(
                event({
                  artifactUpdate: {
                    taskId: id,
                    contextId: contextId,
                    artifact: {
                      artifactId: `${id}-answer`,
                      name: "answer",
                      parts: [{ text }],
                    },
                    append: true,
                    lastChunk: false,
                  },
                }),
              );
            }
          } catch {
            /* a non-JSON frame is not an answer chunk */
          }
        }
      }
      return emitted || outCount > before;
    }
  };

  const getTask = async (
    ctx: Parameters<typeof ownerOf>[0],
    rpc: RpcRequest,
  ): Promise<unknown> => {
    const id = (rpc.params as { id?: unknown } | undefined)?.id;
    if (typeof id !== "string" || id === "") {
      return rpcError(
        rpc.id,
        A2A_ERRORS.invalidParams,
        "params.id is required",
      );
    }
    const job =
      deps.jobStore === undefined ? undefined : await deps.jobStore.get(id);
    const { owner } = ownerOf(ctx);
    // Existence is not leaked across owners: a foreign job reads as not found.
    if (job === undefined || (job.owner !== undefined && job.owner !== owner)) {
      return rpcError(
        rpc.id,
        A2A_ERRORS.taskNotFound,
        `Task "${id}" not found.`,
      );
    }
    const waiting =
      job.status === "running" && deps.awaitingApproval !== undefined
        ? await deps.awaitingApproval(id)
        : false;
    return rpcResult(rpc.id, jobToTask(job, job.id, waiting));
  };

  router.post("/a2a", async (ctx) => {
    const callerToken = ctx.get(TOKEN_KEY);
    const principal = ctx.get(AUTH_PRINCIPAL_KEY);
    if (
      (callerToken === undefined || callerToken === "") &&
      principal === undefined
    ) {
      return ctx.json(
        {
          error: {
            message: "Authentication required.",
            type: "authentication_error",
          },
        },
        401,
      );
    }
    const version = ctx.req.header("A2A-Version");
    if (
      version !== undefined &&
      !version.startsWith(`${A2A_PROTOCOL_VERSION.split(".")[0]}.`)
    ) {
      return ctx.json(
        rpcError(
          null,
          A2A_ERRORS.unsupportedOperation,
          `A2A version "${version}" is not supported; this endpoint implements ${A2A_PROTOCOL_VERSION}.`,
        ),
      );
    }
    let body: unknown;
    try {
      body = await ctx.req.json();
    } catch {
      return ctx.json(
        rpcError(null, A2A_ERRORS.parse, "The body is not valid JSON."),
      );
    }
    const rpc = parseRpc(body);
    if (rpc === undefined) {
      return ctx.json(
        rpcError(
          null,
          A2A_ERRORS.invalidRequest,
          "Not a JSON-RPC 2.0 request.",
        ),
      );
    }
    const c = ctx as unknown as Parameters<typeof ownerOf>[0] & {
      req: { raw: Request; url: string };
    };
    switch (rpc.method) {
      case "SendMessage":
        return ctx.json(await sendMessage(c, rpc));
      case "SendStreamingMessage": {
        const out = await sendStreaming(c, rpc);
        return out instanceof Response ? out : ctx.json(out);
      }
      case "GetTask":
        return ctx.json(await getTask(c, rpc));
      case "GetExtendedAgentCard":
        return ctx.json(rpcResult(rpc.id, extendedCard(c)));
      case "CancelTask":
        return ctx.json(
          rpcError(
            rpc.id,
            A2A_ERRORS.taskNotCancelable,
            "Runs cannot be cancelled from outside.",
          ),
        );
      case "ListTasks":
      case "SubscribeToTask":
        return ctx.json(
          rpcError(
            rpc.id,
            A2A_ERRORS.unsupportedOperation,
            `${rpc.method} is not supported.`,
          ),
        );
      case "CreateTaskPushNotificationConfig":
      case "GetTaskPushNotificationConfig":
      case "ListTaskPushNotificationConfigs":
      case "DeleteTaskPushNotificationConfig":
        return ctx.json(
          rpcError(
            rpc.id,
            A2A_ERRORS.pushNotificationNotSupported,
            "Push notifications are not supported.",
          ),
        );
      default:
        return ctx.json(
          rpcError(
            rpc.id,
            A2A_ERRORS.methodNotFound,
            `Unknown method "${rpc.method}".`,
          ),
        );
    }
  });

  return router;
}
