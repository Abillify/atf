// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Governed OpenAI-compatible proxy endpoints (T14.14, decision D7)
 *
 * `POST /v1/embeddings`, `POST /v1/images/generations` and `POST /v1/rerank`
 * relay one request to one mapped provider instance while keeping the controls
 * that make ATF the authority for inference: tenant authentication, the daily
 * budget, PII tokenization where text leaves the tenant, the audit trail,
 * metrics, cost accounting and a signed Decision_Receipt.
 *
 * These routes are **not flow-backed** — there is no graph, no prompt template
 * and no tool loop. That is the point: an embedding or rerank call is a single
 * upstream request, and running it through ATF exists so a deployment can put
 * one authenticated, metered, audited door in front of every model API instead
 * of letting side-calls bypass it.
 *
 * Enablement is opt-in and total: without `PROXY_ENDPOINTS` the router is never
 * mounted, so the routes do not exist (they appear in the route reference as a
 * conditional group). Enabling an endpoint is still not enough to serve
 * traffic — a request model must be mapped by `PROXY_ENDPOINT_MODELS`, and an
 * unmapped model is rejected rather than passed through.
 *
 * Audio endpoints are deliberately absent (D7 defers them); see ROADMAP.md.
 *
 * Auth and rate limiting are inherited: the global middleware in
 * `bootstrap/http-middleware.ts` already covers `/v1/*`, so this router only
 * reads the identity the middleware resolved.
 *
 * No `any` at module boundaries.
 */

import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import {
  C2PA_UNAVAILABLE_CODE,
  type C2paImageMarking,
} from "../compliance/c2pa-sidecar.js";
import type {
  ProxyEndpointEntry,
  ProxyEndpointKind,
} from "../config/proxy-endpoints.js";
import { findProxyEndpointEntry } from "../config/proxy-endpoints.js";
import type { PiiVault } from "../graph/pii-vault.js";
import {
  API_KEY_IDENTITY_KEY,
  AUTH_PRINCIPAL_KEY,
  TOKEN_KEY,
  deriveAuthenticatedOwner,
  type AuthContext,
} from "../middleware/auth.js";
import type { AuditLog } from "../observability/audit-log.js";
import type { BudgetService, ModelPrice } from "../observability/cost.js";
import { estimateCost, estimateTokensFromText } from "../observability/cost.js";
import type { Logger } from "../observability/logger.js";
import type { Metrics } from "../observability/metrics.js";
import type { ReceiptSigningKey } from "../receipts/signing-key.js";
import type { ReceiptStore } from "../receipts/receipt-store.js";
import type { TransparencyLog } from "../receipts/transparency-log.js";
import {
  issueProxyEndpointReceipt,
  type ProxyEndpointReceiptDeps,
} from "../receipts/proxy-endpoint-receipt.js";
import { sha256Hex } from "../receipts/receipt-builder.js";
import { checkBudget, type AdmissionResult } from "./chat/metering.js";
import {
  callEmbeddingsUpstream,
  callImagesUpstream,
  callRerankUpstream,
  ProxyUpstreamError,
  type ProxyUpstreamDeps,
  type ProxyUpstreamUsage,
} from "./proxy-endpoints-upstream.js";

/** Largest accepted `input` array on the embeddings endpoint. */
export const PROXY_EMBEDDINGS_MAX_INPUTS = 2048;

/** Largest accepted `documents` array on the rerank endpoint. */
export const PROXY_RERANK_MAX_DOCUMENTS = 1000;

/** Largest accepted image count per request. */
export const PROXY_IMAGES_MAX_N = 10;

/** `size` is validated as `WIDTHxHEIGHT` with a sane floor, as in media tools. */
const SIZE_PATTERN = /^\d{2,5}x\d{2,5}$/;

export interface ProxyEndpointsRouterOptions {
  /** Enabled endpoint kinds (`PROXY_ENDPOINTS`). */
  endpoints: readonly ProxyEndpointKind[];
  /** Model mappings (`PROXY_ENDPOINT_MODELS`). */
  entries: readonly ProxyEndpointEntry[];
  logger: Logger;
  metrics?: Metrics;
  auditLog?: AuditLog;
  /** Budget tracker; absent = no budget enforcement (mirrors the chat router). */
  costTracker?: BudgetService;
  /** Daily per-tenant cap; 0 = unlimited. */
  budgetDailyPerTenant?: number;
  /**
   * Operator pricing overrides (`LLM_PRICING`). Passed to `estimateCost` so a
   * proxy call is priced exactly like a flow node on the same provider/model —
   * without it an unpriced model would cost 0 and the budget would never bind.
   */
  pricingOverrides?: Record<string, ModelPrice>;
  /** PII vault — tokenizes outbound text when enabled. */
  vault?: PiiVault;
  /** Receipt wiring; all three required before a receipt is issued. */
  receiptStore?: ReceiptStore;
  transparencyLog?: TransparencyLog;
  receiptSigningKey?: ReceiptSigningKey;
  getToolAuthzHash?: () => string;
  getCompliancePolicy?: () => unknown;
  /** Transport override for tests; production uses the Egress_Guard. */
  fetchFn?: typeof fetch;
  /** Per-upstream-request timeout; 0 disables. */
  upstreamTimeoutMs?: number;
  /**
   * C2PA marking for generated images (WS15-T04, ADR 0071). Absent = the
   * endpoint answers exactly as before; present = every image item carries a
   * signed manifest or the request fails visibly with `C2PA_UNAVAILABLE`.
   */
  c2pa?: C2paImageMarking;
}

/** OpenAI-shaped error body — these endpoints are read by OpenAI SDK clients. */
function errorBody(
  message: string,
  type: string,
  extra?: { code?: string; param?: string },
): { error: { message: string; type: string; code?: string; param?: string } } {
  return {
    error: {
      message,
      type,
      ...(extra?.code !== undefined ? { code: extra.code } : {}),
      ...(extra?.param !== undefined ? { param: extra.param } : {}),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && Array.isArray(value) === false
  );
}

/**
 * Resolve the caller's tenant for budget and cost attribution. An `aip-…` API
 * key is authoritative; a verified JWT claim comes next; otherwise the request
 * is unattributed and the budget falls back to the shared "default" bucket —
 * exactly the chat router's precedence.
 */
function resolveClientId(ctx: Context<AuthContext>): string | undefined {
  const apiKey = ctx.get(API_KEY_IDENTITY_KEY);
  if (typeof apiKey?.tenantId === "string") return apiKey.tenantId;
  return ctx.get(AUTH_PRINCIPAL_KEY)?.tenantId;
}

/**
 * Who to name in the audit trail. The tenant when the call is attributed, the
 * authenticated credential otherwise — the same owner the chat path derives
 * with {@link deriveAuthenticatedOwner}, so an unauthenticated call is still
 * traceable to the credential that made it.
 */
function resolveActor(
  ctx: Context<AuthContext>,
  clientId: string | undefined,
): string {
  if (clientId !== undefined) return clientId;
  return deriveAuthenticatedOwner(
    ctx.get(AUTH_PRINCIPAL_KEY),
    ctx.get(TOKEN_KEY) ?? "",
  );
}

/**
 * Build the router. Mounted by `bootstrap/routes-inference.ts` only when
 * `PROXY_ENDPOINTS` names at least one endpoint.
 */
export function createProxyEndpointsRouter(
  options: ProxyEndpointsRouterOptions,
): Hono<AuthContext> {
  const router = new Hono<AuthContext>();
  const {
    endpoints,
    entries,
    logger,
    metrics,
    auditLog,
    costTracker,
    budgetDailyPerTenant = 0,
    vault,
  } = options;
  const enabled = new Set(endpoints);

  const upstreamDeps: ProxyUpstreamDeps = {
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    ...(options.upstreamTimeoutMs !== undefined
      ? { timeoutMs: options.upstreamTimeoutMs }
      : {}),
  };

  const receiptsEnabled =
    options.receiptStore !== undefined &&
    options.receiptSigningKey !== undefined;

  /**
   * Resolve the mapping for one endpoint, answering with the OpenAI-shaped
   * error the client's SDK will surface when nothing matches.
   */
  function resolveEntry(
    kind: ProxyEndpointKind,
    model: unknown,
  ):
    | { entry: ProxyEndpointEntry }
    | { response: ReturnType<typeof errorBody>; status: 400 | 404 } {
    if (typeof model !== "string" || model.trim() === "") {
      return {
        response: errorBody(
          "Missing required parameter: 'model'.",
          "invalid_request_error",
          { param: "model" },
        ),
        status: 400,
      };
    }
    const entry = findProxyEndpointEntry(entries, kind, model.trim());
    if (entry === undefined) {
      return {
        response: errorBody(
          `The model '${model}' is not served by this endpoint. Ask your operator to map it in PROXY_ENDPOINT_MODELS.`,
          "invalid_request_error",
          { code: "model_not_mapped", param: "model" },
        ),
        status: 404,
      };
    }
    return { entry };
  }

  /** Shared admission gate: budget only (no flow, so no token-limit/flow-authz). */
  async function admit(
    clientId: string | undefined,
    ctx: Context<AuthContext>,
  ): Promise<Response | undefined> {
    const result: AdmissionResult = await checkBudget({
      ...(costTracker !== undefined ? { costTracker } : {}),
      budgetCap: budgetDailyPerTenant,
      ...(clientId !== undefined ? { clientId } : {}),
      ...(metrics !== undefined ? { metrics } : {}),
      ctx,
    });
    if (result.rejected) return result.response;
    return undefined;
  }

  /** Tokenize outbound text; a vault failure is fail-closed for this request. */
  async function tokenize(
    executionId: string,
    clientId: string | undefined,
    text: string,
  ): Promise<string> {
    if (vault === undefined || !vault.enabled) return text;
    return vault.tokenize(executionId, clientId ?? "default", text);
  }

  /** One audit + metric + cost + receipt record set for one finished call. */
  async function finalize(args: {
    kind: ProxyEndpointKind;
    entry: ProxyEndpointEntry;
    actor: string;
    clientId: string | undefined;
    apiKeyId: string | undefined;
    executionId: string;
    startedAt: string;
    usage: ProxyUpstreamUsage;
    status: "completed" | "error";
    responseView?: string;
    errorMessage?: string;
  }): Promise<string | undefined> {
    const finishedAt = new Date().toISOString();
    const cost = estimateCost(
      args.entry.provider,
      args.entry.model,
      {
        prompt_tokens: args.usage.promptTokens,
        completion_tokens: args.usage.completionTokens,
      },
      options.pricingOverrides,
    );
    costTracker?.record(args.clientId, cost, {
      provider: args.entry.provider,
      model: args.entry.model,
      promptTokens: args.usage.promptTokens,
      completionTokens: args.usage.completionTokens,
      ...(args.apiKeyId !== undefined ? { apiKeyId: args.apiKeyId } : {}),
    });
    metrics?.recordCounter("aiperator_proxy_endpoint_requests_total", {
      endpoint: args.kind,
      provider: args.entry.provider,
      model: args.entry.model,
      status: args.status,
    });
    auditLog?.record({
      actor: args.actor,
      action: `proxy.${args.kind}`,
      target: `${args.entry.provider}/${args.entry.model}`,
      outcome: args.status === "error" ? "error" : "success",
      details: {
        executionId: args.executionId,
        promptTokens: args.usage.promptTokens,
        completionTokens: args.usage.completionTokens,
        cost,
        ...(args.errorMessage !== undefined
          ? { error: args.errorMessage.slice(0, 300) }
          : {}),
      },
    });
    if (!receiptsEnabled || options.receiptStore === undefined) return undefined;
    const receiptDeps: ProxyEndpointReceiptDeps = {
      receiptStore: options.receiptStore,
      // `receiptsEnabled` guarantees the key; narrowed once for the deps object.
      signingKey: options.receiptSigningKey as ReceiptSigningKey,
      logger: logger.child({ component: "proxy-endpoint-receipts" }),
      getToolAuthzHash: options.getToolAuthzHash ?? (() => "a".repeat(64)),
      getCompliancePolicy: options.getCompliancePolicy ?? (() => undefined),
      ...(options.transparencyLog !== undefined
        ? { transparencyLog: options.transparencyLog }
        : {}),
      ...(vault !== undefined ? { vault } : {}),
    };
    return issueProxyEndpointReceipt(receiptDeps, {
      endpoint: args.kind,
      executionId: args.executionId,
      tenantId: args.clientId ?? null,
      provider: args.entry.provider,
      model: args.entry.model,
      usage: {
        promptTokens: args.usage.promptTokens,
        completionTokens: args.usage.completionTokens,
        totalTokens: args.usage.totalTokens,
      },
      cost,
      startedAt: args.startedAt,
      finishedAt,
      status: args.status,
      ...(args.responseView !== undefined ? { responseView: args.responseView } : {}),
      ...(args.errorMessage !== undefined ? { errorMessage: args.errorMessage } : {}),
    });
  }

  /** Turn any thrown error into the JSON answer, after recording the failure. */
  async function fail(args: {
    kind: ProxyEndpointKind;
    entry: ProxyEndpointEntry | undefined;
    actor: string;
    clientId: string | undefined;
    apiKeyId: string | undefined;
    executionId: string;
    startedAt: string;
    err: unknown;
    ctx: { json: (body: unknown, status?: number) => Response };
  }): Promise<Response> {
    const message =
      args.err instanceof Error ? args.err.message : String(args.err);
    if (args.entry !== undefined) {
      await finalize({
        kind: args.kind,
        entry: args.entry,
        actor: args.actor,
        clientId: args.clientId,
        apiKeyId: args.apiKeyId,
        executionId: args.executionId,
        startedAt: args.startedAt,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        status: "error",
        errorMessage: message,
      });
    }
    if (args.err instanceof ProxyUpstreamError) {
      const status =
        errKindToStatus(args.err.kind, args.err.status) ?? 502;
      logger.warn("proxy endpoint upstream failure", {
        endpoint: args.kind,
        executionId: args.executionId,
        kind: args.err.kind,
        status: args.err.status,
        error: message,
      });
      return args.ctx.json(
        errorBody(message, "upstream_error", {
          code: args.err.kind,
          ...(args.err.detail !== undefined ? { param: args.err.detail } : {}),
        }),
        status,
      );
    }
    logger.error("proxy endpoint request failed", {
      endpoint: args.kind,
      executionId: args.executionId,
      error: message,
    });
    return args.ctx.json(errorBody(message, "server_error"), 500);
  }

  router.post("/v1/embeddings", async (ctx) => {
    if (!enabled.has("embeddings")) {
      return ctx.json(
        errorBody("The embeddings endpoint is not enabled.", "not_found_error"),
        404,
      );
    }
    const startedAt = new Date().toISOString();
    const executionId = randomUUID();
    const clientId = resolveClientId(ctx);
    const actor = resolveActor(ctx, clientId);
    const apiKeyId = ctx.get(API_KEY_IDENTITY_KEY)?.keyId;
    const body = await readJsonBody(ctx);
    if (!isRecord(body)) return invalidBody(ctx);

    const resolved = resolveEntry("embeddings", body["model"]);
    if ("response" in resolved) {
      return ctx.json(resolved.response, resolved.status);
    }
    const { entry } = resolved;

    const rejected = await admit(clientId, ctx);
    if (rejected !== undefined) return rejected;

    const rawInput = body["input"];
    const texts = toStringArray(rawInput);
    if (texts === undefined || texts.length === 0) {
      return ctx.json(
        errorBody(
          "Missing required parameter: 'input'. Provide a string or an array of strings.",
          "invalid_request_error",
          { param: "input" },
        ),
        400,
      );
    }
    if (texts.length > PROXY_EMBEDDINGS_MAX_INPUTS) {
      return ctx.json(
        errorBody(
          `'input' may hold at most ${PROXY_EMBEDDINGS_MAX_INPUTS} entries.`,
          "invalid_request_error",
          { param: "input" },
        ),
        400,
      );
    }

    try {
      const outbound = await Promise.all(
        texts.map((text) => tokenize(executionId, clientId, text)),
      );
      const input =
        typeof rawInput === "string" ? outbound[0] ?? "" : outbound;
      const result = await callEmbeddingsUpstream(
        entry,
        input,
        withSignal(upstreamDeps, ctx.req.raw.signal),
      );
      const usage = withUsageFallback(result.usage, outbound);
      const receiptId = await finalize({
        kind: "embeddings",
        entry,
        actor,
        clientId,
        apiKeyId,
        executionId,
        startedAt,
        usage,
        status: "completed",
        responseView: JSON.stringify({
          count: result.data.length,
          dimensions: result.data[0]?.embedding.length ?? 0,
        }),
      });
      return ctx.json(
        {
          object: "list",
          data: result.data,
          model: result.upstreamModel ?? entry.model,
          usage: {
            prompt_tokens: usage.promptTokens,
            total_tokens: usage.totalTokens,
          },
        },
        receiptHeader(receiptId),
      );
    } catch (err) {
      return fail({
        kind: "embeddings",
        entry,
        actor,
        clientId,
        apiKeyId,
        executionId,
        startedAt,
        err,
        ctx,
      });
    }
  });

  router.post("/v1/images/generations", async (ctx) => {
    if (!enabled.has("images")) {
      return ctx.json(
        errorBody("The images endpoint is not enabled.", "not_found_error"),
        404,
      );
    }
    const startedAt = new Date().toISOString();
    const executionId = randomUUID();
    const clientId = resolveClientId(ctx);
    const actor = resolveActor(ctx, clientId);
    const apiKeyId = ctx.get(API_KEY_IDENTITY_KEY)?.keyId;
    const body = await readJsonBody(ctx);
    if (!isRecord(body)) return invalidBody(ctx);

    const resolved = resolveEntry("images", body["model"]);
    if ("response" in resolved) {
      return ctx.json(resolved.response, resolved.status);
    }
    const { entry } = resolved;

    const rejected = await admit(clientId, ctx);
    if (rejected !== undefined) return rejected;

    const prompt = body["prompt"];
    if (typeof prompt !== "string" || prompt.trim() === "") {
      return ctx.json(
        errorBody(
          "Missing required parameter: 'prompt'.",
          "invalid_request_error",
          { param: "prompt" },
        ),
        400,
      );
    }
    const n = body["n"];
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > PROXY_IMAGES_MAX_N)) {
      return ctx.json(
        errorBody(
          `'n' must be an integer between 1 and ${PROXY_IMAGES_MAX_N}.`,
          "invalid_request_error",
          { param: "n" },
        ),
        400,
      );
    }
    const size = body["size"];
    if (size !== undefined && (typeof size !== "string" || !SIZE_PATTERN.test(size))) {
      return ctx.json(
        errorBody(
          "'size' must look like '1024x1024'.",
          "invalid_request_error",
          { param: "size" },
        ),
        400,
      );
    }

    try {
      // The prompt is the one piece of tenant content leaving ATF here, so it
      // goes through the vault exactly as a chat prompt would.
      const outboundPrompt = await tokenize(executionId, clientId, prompt);
      const result = await callImagesUpstream(
        entry,
        {
          prompt: outboundPrompt,
          ...(typeof n === "number" ? { n } : {}),
          ...(typeof size === "string" ? { size } : {}),
        },
        withSignal(upstreamDeps, ctx.req.raw.signal),
      );
      const usage = withUsageFallback(result.usage, [outboundPrompt]);
      // Only the shape of the answer is hashed — never the image bytes. The
      // view is a variable because the C2PA manifest carries its hash: the
      // receipt and the manifest then attest the same answer (ADR 0071).
      const responseView = JSON.stringify({
        count: result.data.length,
        formats: result.data.map((row) =>
          typeof row["b64_json"] === "string" ? "b64_json" : "url",
        ),
      });
      const receiptId = await finalize({
        kind: "images",
        entry,
        actor,
        clientId,
        apiKeyId,
        executionId,
        startedAt,
        usage,
        status: "completed",
        responseView,
      });
      let data = result.data;
      if (options.c2pa !== undefined) {
        // Marking runs after the receipt exists so the manifest can carry the
        // receipt linkage. A missing receipt id with marking enabled is a
        // deployment contradiction (signing without attestation); answering
        // unsigned is not an option, so it fails like any marking failure.
        if (receiptId === undefined) {
          logger.error("proxy images: C2PA marking enabled without receipt issuance", {
            executionId,
          });
          return ctx.json(
            errorBody(
              "C2PA marking is enabled but this deployment issues no Decision_Receipt; " +
                "enable receipts or set C2PA_MODE=off.",
              "server_error",
              { code: C2PA_UNAVAILABLE_CODE },
            ),
            503,
          );
        }
        try {
          data = await options.c2pa.mark({
            model: result.upstreamModel ?? entry.model,
            receiptId,
            responseHash: sha256Hex(responseView),
            items: result.data,
            signal: ctx.req.raw.signal,
          });
        } catch (err) {
          // The upstream call succeeded and is metered/audited by finalize();
          // only the answer changes. Fail-visible per ADR 0071: an enabled
          // deployment never returns a silently unsigned image.
          logger.error("proxy images: C2PA marking failed", {
            executionId,
            error: err instanceof Error ? err.message : String(err),
          });
          return ctx.json(
            errorBody(
              err instanceof Error ? err.message : String(err),
              "server_error",
              { code: C2PA_UNAVAILABLE_CODE },
            ),
            503,
          );
        }
      }
      return ctx.json({ created: result.created, data }, receiptHeader(receiptId));
    } catch (err) {
      return fail({
        kind: "images",
        entry,
        actor,
        clientId,
        apiKeyId,
        executionId,
        startedAt,
        err,
        ctx,
      });
    }
  });

  router.post("/v1/rerank", async (ctx) => {
    if (!enabled.has("rerank")) {
      return ctx.json(
        errorBody("The rerank endpoint is not enabled.", "not_found_error"),
        404,
      );
    }
    const startedAt = new Date().toISOString();
    const executionId = randomUUID();
    const clientId = resolveClientId(ctx);
    const actor = resolveActor(ctx, clientId);
    const apiKeyId = ctx.get(API_KEY_IDENTITY_KEY)?.keyId;
    const body = await readJsonBody(ctx);
    if (!isRecord(body)) return invalidBody(ctx);

    const resolved = resolveEntry("rerank", body["model"]);
    if ("response" in resolved) {
      return ctx.json(resolved.response, resolved.status);
    }
    const { entry } = resolved;

    const rejected = await admit(clientId, ctx);
    if (rejected !== undefined) return rejected;

    const query = body["query"];
    if (typeof query !== "string" || query.trim() === "") {
      return ctx.json(
        errorBody(
          "Missing required parameter: 'query'.",
          "invalid_request_error",
          { param: "query" },
        ),
        400,
      );
    }
    const rawDocuments = body["documents"] ?? body["texts"];
    const documents = toStringArray(rawDocuments);
    if (documents === undefined || documents.length === 0) {
      return ctx.json(
        errorBody(
          "Missing required parameter: 'documents'. Provide an array of strings.",
          "invalid_request_error",
          { param: "documents" },
        ),
        400,
      );
    }
    if (documents.length > PROXY_RERANK_MAX_DOCUMENTS) {
      return ctx.json(
        errorBody(
          `'documents' may hold at most ${PROXY_RERANK_MAX_DOCUMENTS} entries.`,
          "invalid_request_error",
          { param: "documents" },
        ),
        400,
      );
    }
    const topN = body["top_n"];
    if (
      topN !== undefined &&
      (typeof topN !== "number" || !Number.isInteger(topN) || topN < 1)
    ) {
      return ctx.json(
        errorBody(
          "'top_n' must be a positive integer.",
          "invalid_request_error",
          { param: "top_n" },
        ),
        400,
      );
    }

    try {
      const outboundQuery = await tokenize(executionId, clientId, query);
      const outboundDocuments = await Promise.all(
        documents.map((doc) => tokenize(executionId, clientId, doc)),
      );
      const result = await callRerankUpstream(
        entry,
        {
          query: outboundQuery,
          documents: outboundDocuments,
          ...(typeof topN === "number" ? { topN } : {}),
        },
        withSignal(upstreamDeps, ctx.req.raw.signal),
      );
      const usage = withUsageFallback(result.usage, [
        outboundQuery,
        ...outboundDocuments,
      ]);
      const receiptId = await finalize({
        kind: "rerank",
        entry,
        actor,
        clientId,
        apiKeyId,
        executionId,
        startedAt,
        usage,
        status: "completed",
        responseView: JSON.stringify(result.results),
      });
      return ctx.json(
        {
          model: result.upstreamModel ?? entry.model,
          results: result.results,
          usage: {
            prompt_tokens: usage.promptTokens,
            total_tokens: usage.totalTokens,
          },
        },
        receiptHeader(receiptId),
      );
    } catch (err) {
      return fail({
        kind: "rerank",
        entry,
        actor,
        clientId,
        apiKeyId,
        executionId,
        startedAt,
        err,
        ctx,
      });
    }
  });

  return router;
}

/**
 * Response init carrying the receipt id, so a client can fetch and verify the
 * receipt it just earned without a second lookup — the same `X-ATF-Receipt`
 * header the chat and responses routes send.
 */
function receiptHeader(receiptId: string | undefined): { headers: Record<string, string> } | undefined {
  return receiptId === undefined ? undefined : { headers: { "X-ATF-Receipt": receiptId } };
}

/** Parse the JSON body, returning `undefined` for anything unparseable. */
async function readJsonBody(ctx: {
  req: { json: () => Promise<unknown> };
}): Promise<unknown> {
  try {
    return await ctx.req.json();
  } catch {
    return undefined;
  }
}

function invalidBody(ctx: { json: (body: unknown, status?: number) => Response }): Response {
  return ctx.json(
    errorBody(
      "Request body must be a JSON object.",
      "invalid_request_error",
    ),
    400,
  );
}

/** Accept a string or a string array; anything else yields `undefined`. */
function toStringArray(value: unknown): string[] | undefined {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return undefined;
    out.push(item);
  }
  return out;
}

/** Combine the shared upstream deps with the caller's abort signal. */
function withSignal(
  deps: ProxyUpstreamDeps,
  signal: AbortSignal | undefined,
): ProxyUpstreamDeps {
  return signal !== undefined ? { ...deps, signal } : deps;
}

/**
 * Some embedding and rerank servers report no usage. Fall back to the same
 * ~4-characters-per-token estimate the chat path uses when a stream omits it,
 * so budget and cost accounting stay meaningful instead of recording zero.
 */
function withUsageFallback(
  usage: ProxyUpstreamUsage,
  outboundTexts: readonly string[],
): ProxyUpstreamUsage {
  if (usage.totalTokens > 0) return usage;
  const promptTokens = outboundTexts.reduce(
    (sum, text) => sum + estimateTokensFromText(text),
    0,
  );
  return {
    promptTokens,
    completionTokens: 0,
    totalTokens: promptTokens,
  };
}

/** Upstream failure kind + status → the HTTP status the client should see. */
function errKindToStatus(
  kind: string,
  upstreamStatus: number | undefined,
): number | undefined {
  switch (kind) {
    case "unknown_provider":
    case "unsupported_protocol":
      // A mapping the operator got wrong is a server-side configuration fault.
      return 500;
    case "unreachable":
      return 502;
    case "invalid_response":
      return 502;
    case "upstream_status":
      // Relay the upstream's own status when it is a sane client/upstream code.
      return upstreamStatus !== undefined &&
        upstreamStatus >= 400 &&
        upstreamStatus <= 599
        ? upstreamStatus
        : 502;
    default:
      return undefined;
  }
}
