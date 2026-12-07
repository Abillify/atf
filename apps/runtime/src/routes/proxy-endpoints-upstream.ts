// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Upstream calls for the governed proxy endpoints (T14.14, decision D7).
 *
 * Each endpoint is a thin, protocol-correct relay to one named provider
 * instance. The relay is deliberately NOT a blind passthrough: the request body
 * is validated and rebuilt from the mapped model, so a client cannot address a
 * provider or a model that the operator did not map, and the response is parsed
 * into a typed result that carries the token usage the governance layer needs
 * (budget, cost, receipts).
 *
 * Upstream protocols supported:
 *
 * - `embeddings` — OpenAI `POST {base}/embeddings` (`{ model, input }` →
 *   `{ data: [{ embedding }], usage }`).
 * - `images` — OpenAI `POST {base}/images/generations`
 *   (`{ model, prompt, n, size }` → `{ data: [{ b64_json | url }] }`).
 * - `rerank` — either a Hugging Face Text-Embeddings-Inference `/rerank`
 *   (`{ model, query, texts, top_n }` → bare `[{ index, score }]`) or an
 *   OpenAI-compatible rerank service (`{ model, query, documents, top_n }` →
 *   `{ results: [{ index, relevance_score }] }`). Both dialects are the ones
 *   `apps/search/src/reranker-client.ts` already speaks, so anything Search can
 *   consume can be served through ATF.
 *
 * Every request goes through the injected `fetchFn`, which defaults to the
 * Egress_Guard (`egressFetch`) — no route in this file may use a bare `fetch`
 * (rule R2.10).
 *
 * No `any` at module boundaries.
 */

import { egressFetch } from "../security/egress.js";
import type { ProxyEndpointEntry, ProxyEndpointUpstream } from "../config/proxy-endpoints.js";
import {
  getProviderInstance,
  resolveProviderProtocol,
} from "../config/providers.js";

/** Default per-request timeout; `0` disables it. */
export const DEFAULT_PROXY_UPSTREAM_TIMEOUT_MS = 120_000;

/** Why an upstream call failed, mapped onto an HTTP status by the router. */
export type ProxyUpstreamErrorKind =
  | "unknown_provider"
  | "unsupported_protocol"
  | "invalid_response"
  | "unreachable"
  | "upstream_status";

/** Thrown by every relay in this module; the router renders it as JSON. */
export class ProxyUpstreamError extends Error {
  readonly kind: ProxyUpstreamErrorKind;
  readonly status?: number;
  readonly detail?: string;

  constructor(
    kind: ProxyUpstreamErrorKind,
    message: string,
    extra?: { status?: number; detail?: string },
  ) {
    super(message);
    this.name = "ProxyUpstreamError";
    this.kind = kind;
    this.status = extra?.status;
    this.detail = extra?.detail;
  }
}

/** Token counts as reported by the upstream, normalised to one shape. */
export interface ProxyUpstreamUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/** Common result fields every relay returns. */
interface UpstreamResultBase {
  usage: ProxyUpstreamUsage;
  /** Model name the upstream echoed back, when it reported one. */
  upstreamModel?: string;
}

export interface EmbeddingsUpstreamResult extends UpstreamResultBase {
  object: "list";
  data: Array<{ index: number; embedding: number[]; object: "embedding" }>;
}

export interface ImagesUpstreamResult extends UpstreamResultBase {
  created: number;
  data: Array<Record<string, unknown>>;
}

export interface RerankUpstreamResult extends UpstreamResultBase {
  results: Array<{ index: number; relevance_score: number }>;
}

/** Dependencies a relay needs; injectable so tests never touch the network. */
export interface ProxyUpstreamDeps {
  /** Transport for the upstream call. Defaults to the Egress_Guard. */
  fetchFn?: typeof fetch;
  /** Per-request timeout in ms; `0` disables. */
  timeoutMs?: number;
  /** Caller signal (client disconnect) combined with the timeout. */
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && Array.isArray(value) === false
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Resolve the base URL, protocol and bearer key for a mapped provider name.
 * The URL rules mirror `graph/llm-factory.ts` exactly, so a provider that works
 * for chat works here: an ollama instance URL is a host (its OpenAI-compatible
 * API lives under `/v1`), any other instance URL is already the API base.
 */
function resolveUpstreamTarget(entry: ProxyEndpointEntry): {
  base: string;
  apiKey?: string;
} {
  const protocol = resolveProviderProtocol(entry.provider);
  if (protocol === undefined) {
    throw new ProxyUpstreamError(
      "unknown_provider",
      `Provider "${entry.provider}" is not configured.`,
    );
  }
  if (protocol !== "openai" && protocol !== "ollama") {
    throw new ProxyUpstreamError(
      "unsupported_protocol",
      `Provider "${entry.provider}" speaks ${protocol}, which has no OpenAI-compatible ` +
        `endpoint for this proxy. Configure an openai or ollama provider.`,
    );
  }
  const instance = getProviderInstance(entry.provider);
  const rawBase =
    instance?.url ??
    (protocol === "ollama" ? "http://localhost:11434" : "https://api.openai.com/v1");
  const base =
    protocol === "ollama"
      ? `${rawBase.replace(/\/(api|v1)\/?$/, "").replace(/\/$/, "")}/v1`
      : rawBase.replace(/\/$/, "");
  const apiKey =
    instance?.apiKey ?? (instance?.url !== undefined ? "local" : undefined);
  return { base, ...(apiKey !== undefined ? { apiKey } : {}) };
}

/** POST one JSON body and parse the JSON answer, mapping failures to errors. */
async function postJson(
  url: string,
  body: Record<string, unknown>,
  apiKey: string | undefined,
  deps: ProxyUpstreamDeps,
): Promise<unknown> {
  const fetchFn = deps.fetchFn ?? egressFetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PROXY_UPSTREAM_TIMEOUT_MS;
  const controller = new AbortController();
  const timer =
    timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const signal =
    deps.signal !== undefined
      ? AbortSignal.any([controller.signal, deps.signal])
      : controller.signal;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey !== undefined ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    throw new ProxyUpstreamError(
      "unreachable",
      `Upstream request to ${url} failed: ${errorMessage(err)}`,
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!response.ok) {
    let detail: string | undefined;
    try {
      detail = (await response.text()).slice(0, 500);
    } catch {
      detail = undefined;
    }
    throw new ProxyUpstreamError(
      "upstream_status",
      `Upstream responded ${response.status} ${response.statusText}.`,
      { status: response.status, ...(detail !== undefined ? { detail } : {}) },
    );
  }
  try {
    return (await response.json()) as unknown;
  } catch {
    throw new ProxyUpstreamError(
      "invalid_response",
      `Upstream responded with a body that is not JSON.`,
    );
  }
}

/** Read the OpenAI `usage` object, tolerating providers that omit it. */
function readUsage(value: unknown): ProxyUpstreamUsage {
  const rec = isRecord(value) ? value : {};
  const prompt =
    typeof rec["prompt_tokens"] === "number" ? rec["prompt_tokens"] : 0;
  const completion =
    typeof rec["completion_tokens"] === "number" ? rec["completion_tokens"] : 0;
  const total = typeof rec["total_tokens"] === "number" ? rec["total_tokens"] : 0;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: total > 0 ? total : prompt + completion,
  };
}

function readModel(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value["model"] === "string" ? value["model"] : undefined;
}

/**
 * `POST {base}/embeddings`. `input` is forwarded as the client sent it (a string
 * or an array of strings) — the OpenAI contract allows both and the upstream is
 * the authority on which it accepts.
 */
export async function callEmbeddingsUpstream(
  entry: ProxyEndpointEntry,
  input: string | string[],
  deps: ProxyUpstreamDeps = {},
): Promise<EmbeddingsUpstreamResult> {
  const { base, apiKey } = resolveUpstreamTarget(entry);
  const body = await postJson(
    `${base}/embeddings`,
    { model: entry.model, input },
    apiKey,
    deps,
  );
  if (!isRecord(body) || !Array.isArray(body["data"])) {
    throw new ProxyUpstreamError(
      "invalid_response",
      "Embeddings upstream returned no `data` array.",
    );
  }
  const data: EmbeddingsUpstreamResult["data"] = [];
  for (const [index, item] of body["data"].entries()) {
    if (!isRecord(item) || !Array.isArray(item["embedding"])) {
      throw new ProxyUpstreamError(
        "invalid_response",
        `Embeddings upstream returned a malformed entry at index ${index}.`,
      );
    }
    data.push({
      index: typeof item["index"] === "number" ? item["index"] : index,
      embedding: item["embedding"] as number[],
      object: "embedding",
    });
  }
  const upstreamModel = readModel(body);
  return {
    object: "list",
    data,
    usage: readUsage(body["usage"]),
    ...(upstreamModel !== undefined ? { upstreamModel } : {}),
  };
}

/**
 * `POST {base}/images/generations`. Only `prompt`, `n` and `size` are forwarded
 * plus whatever the operator pinned into the mapping — client-side extras are
 * dropped so a tenant cannot inject provider-specific parameters.
 */
export async function callImagesUpstream(
  entry: ProxyEndpointEntry,
  request: { prompt: string; n?: number; size?: string },
  deps: ProxyUpstreamDeps = {},
): Promise<ImagesUpstreamResult> {
  const { base, apiKey } = resolveUpstreamTarget(entry);
  const body = await postJson(
    `${base}/images/generations`,
    {
      model: entry.model,
      prompt: request.prompt,
      ...(request.n !== undefined ? { n: request.n } : {}),
      ...(request.size !== undefined ? { size: request.size } : {}),
    },
    apiKey,
    deps,
  );
  if (!isRecord(body) || !Array.isArray(body["data"])) {
    throw new ProxyUpstreamError(
      "invalid_response",
      "Images upstream returned no `data` array.",
    );
  }
  const data: ImagesUpstreamResult["data"] = [];
  for (const item of body["data"]) {
    if (!isRecord(item)) {
      throw new ProxyUpstreamError(
        "invalid_response",
        "Images upstream returned a malformed entry.",
      );
    }
    data.push(item);
  }
  const upstreamModel = readModel(body);
  return {
    created: typeof body["created"] === "number" ? body["created"] : 0,
    data,
    usage: readUsage(body["usage"]),
    ...(upstreamModel !== undefined ? { upstreamModel } : {}),
  };
}

/**
 * Score one query against `documents`.
 *
 * `tei` sends the TEI body (which rejects an unexpected `model` field only in
 * some versions, so the model is included as `apps/search` does not) and reads a
 * bare `[{ index, score }]` array. `openai` sends `documents`/`top_n` and reads
 * `{ results: [{ index, relevance_score }] }`. When no dialect is configured the
 * response shape decides, exactly like `RerankerClient` in `apps/search`.
 */
export async function callRerankUpstream(
  entry: ProxyEndpointEntry,
  request: { query: string; documents: string[]; topN?: number },
  deps: ProxyUpstreamDeps = {},
): Promise<RerankUpstreamResult> {
  const upstream: ProxyEndpointUpstream = entry.upstream ?? "openai";
  const { base, apiKey } = resolveUpstreamTarget(entry);
  // Both dialects live at `<base>/rerank`: TEI serves it on the host root, an
  // OpenAI-compatible reranker behind the API base. Unlike `apps/search` (whose
  // `rerankUrl` is a full URL), a provider instance always names a base here.
  const url = `${base}/rerank`;
  const body = await postJson(
    url,
    upstream === "tei"
      ? {
          model: entry.model,
          query: request.query,
          texts: request.documents,
          top_n: request.topN ?? request.documents.length,
        }
      : {
          model: entry.model,
          query: request.query,
          documents: request.documents,
          ...(request.topN !== undefined ? { top_n: request.topN } : {}),
        },
    apiKey,
    deps,
  );
  const results = parseRerankResults(body, upstream);
  const upstreamModel = readModel(body);
  return {
    results,
    usage: readUsage(isRecord(body) ? body["usage"] : undefined),
    ...(upstreamModel !== undefined ? { upstreamModel } : {}),
  };
}

/** Accept both rerank dialects; `tei` forces the array form. */
function parseRerankResults(
  body: unknown,
  upstream: ProxyEndpointUpstream,
): Array<{ index: number; relevance_score: number }> {
  const rows: unknown[] | undefined = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body["results"])
      ? body["results"]
      : undefined;
  if (rows === undefined) {
    throw new ProxyUpstreamError(
      "invalid_response",
      upstream === "tei"
        ? "TEI rerank upstream did not return an array of scores."
        : "Rerank upstream returned no `results` array.",
    );
  }
  const out: Array<{ index: number; relevance_score: number }> = [];
  for (const [position, row] of rows.entries()) {
    if (!isRecord(row) || typeof row["index"] !== "number") {
      throw new ProxyUpstreamError(
        "invalid_response",
        `Rerank upstream returned a malformed entry at position ${position}.`,
      );
    }
    const raw = row["relevance_score"] ?? row["score"] ?? row["relevance"];
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      throw new ProxyUpstreamError(
        "invalid_response",
        `Rerank upstream returned a non-numeric score at position ${position}.`,
      );
    }
    out.push({ index: row["index"], relevance_score: raw });
  }
  return out;
}
