// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Knowledge view routes (`src/routes/knowledge.ts`, ADR 0037)
 *
 * A thin, read-only proxy from the operator plane to Search and Extract, so
 * Control can show the knowledge base without talking to either service:
 *
 *   GET /monitoring/knowledge/collections → Search  GET /collections (+ GET /collection-stats with `collection`);
 *                                           only collections with documents of the tenant are listed
 *   GET /monitoring/knowledge/documents   → Search  GET /documents and GET /folders
 *   GET /monitoring/knowledge/summaries   → Search  GET /summaries
 *   GET /monitoring/knowledge/stats       → Search  GET /admin/stats
 *   GET /monitoring/knowledge/jobs        → Extract GET /v2/jobs and GET /v2/jobs/summary
 *   GET /monitoring/knowledge/jobs/:id    → Extract GET /v2/jobs/{id}
 *
 * Gated by `knowledge:read`. Every read targets exactly one tenant: a
 * verified tenant claim wins (a differing `tenant_id` is 403), an identity
 * without one must pass `tenant_id`. The upstream call carries a
 * transaction token for the target service's audience with
 * `purpose: "operator-read"` and that tenant (plus a DPoP proof when the
 * Runtime binds its tokens with DPoP); Search and Extract scope the read to
 * the token's tenant. Only the listed query parameters are forwarded, each
 * only to the upstream path that documents it; `token` and `tenant_id` are
 * the Runtime's own and never forwarded; anything else is a 400. Every
 * successful read is audited durably as `knowledge.read` before the
 * response; denied and failed reads are recorded best-effort.
 *
 * No `any` at module boundaries.
 */
import { OPERATOR_READ_PURPOSE, trimTrailingSlashes } from "@atf/security-kit";
import { Hono } from "hono";
import type { Context } from "hono";
import {
  AUDIT_UNAVAILABLE_BODY,
  AUDIT_UNAVAILABLE_STATUS,
} from "../compliance/regulated-actions.js";
import type { AppConfig } from "../config/schema.js";
import {
  createOperatorAuthorizer,
  type OperatorAuthorizer,
  type OperatorIdentity,
} from "../middleware/operator-rbac.js";
import type { AuditLog } from "../observability/audit-log.js";
import { egressFetch } from "../security/egress.js";
import type { DpopHolder } from "../transaction/dpop.js";
import {
  TransactionTokenIssuer,
  type TransactionTokenConfig,
} from "../transaction/token.js";

export interface KnowledgeRouterDeps {
  config: AppConfig;
  authRequired?: boolean;
  operatorAuth?: OperatorAuthorizer;
  auditLog: AuditLog;
  /** Transaction signing configuration; absent = the routes answer 503. */
  transactionConfig?: TransactionTokenConfig;
  /** Egress seam for the upstream reads; defaults to the guarded fetch. */
  fetchFn?: typeof fetch;
  /** The process DPoP holder when the Runtime binds tokens with DPoP. */
  dpopHolder?: () => DpopHolder | undefined;
  /** Clock seam (epoch milliseconds) for the token issuer. */
  now?: () => number;
}

type Service = "search" | "extract";

const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_TENANT_LENGTH = 256;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The Runtime's own parameters: consumed here, never forwarded. */
const RUNTIME_PARAMS: ReadonlySet<string> = new Set(["token", "tenant_id"]);

const SERVICE_VARIABLE: Record<Service, string> = {
  search: "KNOWLEDGE_SEARCH_URL",
  extract: "KNOWLEDGE_EXTRACT_URL",
};

function errorBody(message: string, type: string, extra: Record<string, unknown> = {}) {
  return { error: { message, type, ...extra } };
}

/** A failed upstream read, mapped to the Runtime's answer. */
class UpstreamFailure extends Error {
  constructor(
    readonly path: string,
    readonly upstreamStatus: number | undefined,
    readonly upstreamCode: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

/** One prepared read: who, which tenant, and how to call the service. */
interface PreparedRead {
  actor: OperatorIdentity;
  tenantId: string;
  /** GET `path` upstream with the named query parameters from the request. */
  get(path: string, params: readonly string[]): Promise<Record<string, unknown>>;
  /** Upstream paths read so far (for the audit entry). */
  upstream: string[];
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function stripStatus(body: Record<string, unknown>): Record<string, unknown> {
  const { status: _status, ...rest } = body;
  return rest;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Search's collection registry is tenant-neutral; its `totalDocs` is scoped
 * to the token's tenant. A collection without documents of this tenant is
 * another tenant's (or empty) and is not listed.
 */
function hasOwnDocuments(item: unknown): boolean {
  if (typeof item !== "object" || item === null) return false;
  const totalDocs = (item as { totalDocs?: unknown }).totalDocs;
  return typeof totalDocs === "number" && totalDocs > 0;
}

/**
 * Search lists its collections with zero counts, flagged `countsUnavailable`,
 * when the counts fail. Filtering on them would show an empty list, so the
 * read fails instead.
 */
function countsUnavailable(item: unknown): boolean {
  return typeof item === "object" && item !== null && (item as { countsUnavailable?: unknown }).countsUnavailable === true;
}

export function createKnowledgeRouter(deps: KnowledgeRouterDeps): Hono {
  const app = new Hono();
  const authRequired = deps.authRequired ?? false;
  const operatorAuth =
    deps.operatorAuth ?? createOperatorAuthorizer({ authRequired });
  const fetchFn = deps.fetchFn ?? egressFetch;
  const now = deps.now ?? (() => Date.now());

  function baseUrlOf(service: Service): string | undefined {
    const url =
      service === "search"
        ? deps.config.knowledgeSearchUrl
        : deps.config.knowledgeExtractUrl;
    return url === undefined || url === "" ? undefined : trimTrailingSlashes(url);
  }

  function audienceOf(service: Service): string {
    return service === "search"
      ? (deps.config.knowledgeSearchAudience ?? "vectorsearch")
      : (deps.config.knowledgeExtractAudience ?? "extract");
  }

  /**
   * Authorize, check the parameters, resolve the tenant and the upstream
   * configuration. Returns the prepared read or the response to send.
   */
  async function prepare(
    ctx: Context,
    service: Service,
    allowed: readonly string[],
  ): Promise<PreparedRead | Response> {
    const r = await operatorAuth.authorize(
      ctx.req.header("Authorization"),
      ctx.req.query("token"),
      "knowledge:read",
    );
    if (!r.ok || r.actor === undefined) {
      return ctx.json(
        errorBody("Unauthorized knowledge access.", "authentication_error"),
        401,
      );
    }
    const actor = r.actor;
    const target = ctx.req.path;
    const query = new URL(ctx.req.url).searchParams;
    for (const name of new Set(query.keys())) {
      if (!RUNTIME_PARAMS.has(name) && !allowed.includes(name)) {
        return ctx.json(
          errorBody(`unknown query parameter: ${name}`, "invalid_request_error"),
          400,
        );
      }
    }
    const requested = ctx.req.query("tenant_id")?.trim();
    let tenantId: string;
    if (actor.tenantId !== undefined) {
      if (requested !== undefined && requested !== "" && requested !== actor.tenantId) {
        deps.auditLog.record({
          actor: actor.name,
          role: actor.role,
          action: "knowledge.read",
          target,
          outcome: "denied",
          details: { tenantId: actor.tenantId, requestedTenantId: requested },
        });
        return ctx.json(
          errorBody(
            "tenant_id differs from the tenant of the operator identity",
            "authorization_error",
          ),
          403,
        );
      }
      tenantId = actor.tenantId;
    } else {
      if (requested === undefined || requested === "") {
        return ctx.json(
          errorBody(
            "tenant_id is required: a knowledge read always targets exactly one tenant",
            "invalid_request_error",
          ),
          400,
        );
      }
      if (requested.length > MAX_TENANT_LENGTH || hasControlCharacter(requested)) {
        return ctx.json(
          errorBody(
            `tenant_id must be 1-${MAX_TENANT_LENGTH} characters without control characters`,
            "invalid_request_error",
          ),
          400,
        );
      }
      tenantId = requested;
    }
    const baseUrl = baseUrlOf(service);
    if (baseUrl === undefined) {
      return ctx.json(
        errorBody(
          `knowledge view is not configured (${SERVICE_VARIABLE[service]})`,
          "service_unavailable",
        ),
        503,
      );
    }
    if (deps.transactionConfig === undefined) {
      return ctx.json(
        errorBody(
          "knowledge view needs transaction tokens (TRANSACTION_SIGNING_KEY)",
          "service_unavailable",
        ),
        503,
      );
    }
    let issuer: TransactionTokenIssuer;
    try {
      issuer = new TransactionTokenIssuer(
        { ...deps.transactionConfig, audience: audienceOf(service) },
        now,
      );
    } catch (err) {
      return ctx.json(
        errorBody(
          `transaction token issuer unavailable: ${err instanceof Error ? err.message : String(err)}`,
          "service_unavailable",
        ),
        503,
      );
    }
    const invocationId = crypto.randomUUID();
    let token: Promise<string> | undefined;
    const accessToken = () =>
      (token ??= issuer.issue({
        executionId: `operator-read:${invocationId}`,
        invocationId,
        userId: actor.subjects?.[0] ?? actor.name,
        tenantId,
        agentId: "agent-runtime",
        scopes: ["read"],
        groups: [],
        purpose: OPERATOR_READ_PURPOSE,
        budget: {},
        delegationChain: [],
        trace: {},
      }));
    const upstream: string[] = [];
    const get = async (
      path: string,
      params: readonly string[],
    ): Promise<Record<string, unknown>> => {
      upstream.push(path);
      const forwarded = new URLSearchParams();
      for (const name of params) {
        const value = ctx.req.query(name);
        if (value !== undefined) forwarded.set(name, value);
      }
      const htu = `${baseUrl}${path}`;
      const url = forwarded.size > 0 ? `${htu}?${forwarded.toString()}` : htu;
      const bearer = await accessToken();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${bearer}`,
        Accept: "application/json",
      };
      const holder = deps.dpopHolder?.();
      if (holder !== undefined) {
        headers.DPoP = await holder.proof({ htm: "GET", htu, accessToken: bearer });
      }
      let resp: Response;
      try {
        resp = await fetchFn(url, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
      } catch (err) {
        throw new UpstreamFailure(
          path,
          undefined,
          undefined,
          `knowledge upstream request failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      let body: unknown;
      try {
        body = await resp.json();
      } catch {
        body = undefined;
      }
      if (!resp.ok) {
        const code =
          body !== null && typeof body === "object" && typeof (body as Record<string, unknown>).code === "string"
            ? ((body as Record<string, unknown>).code as string)
            : undefined;
        throw new UpstreamFailure(path, resp.status, code, `knowledge upstream ${path} responded HTTP ${resp.status}`);
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new UpstreamFailure(path, resp.status, undefined, `knowledge upstream ${path} returned invalid JSON`);
      }
      return body as Record<string, unknown>;
    };
    return { actor, tenantId, get, upstream };
  }

  /**
   * Run a prepared read: build the body, map upstream failures, audit.
   * `notFoundIs404` maps an upstream 404 to the Runtime's 404 (single job).
   */
  async function respond(
    ctx: Context,
    read: PreparedRead,
    build: () => Promise<{ body: Record<string, unknown>; resultCount: number }>,
    notFoundIs404 = false,
  ): Promise<Response> {
    const target = ctx.req.path;
    let result: { body: Record<string, unknown>; resultCount: number };
    try {
      result = await build();
    } catch (err) {
      if (!(err instanceof UpstreamFailure)) throw err;
      deps.auditLog.record({
        actor: read.actor.name,
        role: read.actor.role,
        action: "knowledge.read",
        target,
        outcome: "error",
        details: {
          tenantId: read.tenantId,
          upstream: read.upstream,
          ...(err.upstreamStatus !== undefined ? { upstreamStatus: err.upstreamStatus } : {}),
        },
      });
      if (notFoundIs404 && err.upstreamStatus === 404) {
        return ctx.json(errorBody("job not found", "not_found_error"), 404);
      }
      return ctx.json(
        errorBody(err.message, "upstream_error", {
          ...(err.upstreamStatus !== undefined ? { upstreamStatus: err.upstreamStatus } : {}),
          ...(err.upstreamCode !== undefined ? { upstreamCode: err.upstreamCode } : {}),
        }),
        502,
      );
    }
    try {
      await deps.auditLog.recordRequired({
        actor: read.actor.name,
        role: read.actor.role,
        action: "knowledge.read",
        target,
        outcome: "success",
        details: {
          tenantId: read.tenantId,
          upstream: read.upstream,
          resultCount: result.resultCount,
        },
      });
    } catch {
      return ctx.json(AUDIT_UNAVAILABLE_BODY, AUDIT_UNAVAILABLE_STATUS);
    }
    return ctx.json({ tenantId: read.tenantId, ...result.body });
  }

  const collections = async (ctx: Context): Promise<Response> => {
    const read = await prepare(ctx, "search", ["collection", "path_prefix"]);
    if (read instanceof Response) return read;
    const collection = ctx.req.query("collection");
    return respond(ctx, read, async () => {
      const [list, stats] = await Promise.all([
        read.get("/collections", []),
        collection !== undefined && collection !== ""
          ? read.get("/collection-stats", ["collection", "path_prefix"])
          : Promise.resolve(undefined),
      ]);
      const all = asArray(list.collections);
      if (all.some(countsUnavailable)) {
        throw new UpstreamFailure(
          "/collections",
          undefined,
          "COUNTS_UNAVAILABLE",
          "knowledge upstream /collections could not count the tenant's documents",
        );
      }
      const items = all.filter(hasOwnDocuments);
      return {
        body: { collections: items, ...(stats !== undefined ? { stats: stats.stats } : {}) },
        resultCount: items.length,
      };
    });
  };

  const documents = async (ctx: Context): Promise<Response> => {
    const read = await prepare(ctx, "search", ["collection", "path_prefix", "limit", "offset", "depth"]);
    if (read instanceof Response) return read;
    return respond(ctx, read, async () => {
      const [docs, folders] = await Promise.all([
        read.get("/documents", ["collection", "path_prefix", "limit", "offset"]),
        read.get("/folders", ["collection", "path_prefix", "depth"]),
      ]);
      const items = asArray(docs.documents);
      return {
        body: {
          documents: items,
          total: typeof docs.total === "number" ? docs.total : items.length,
          folders: asArray(folders.folders),
          files: typeof folders.files === "number" ? folders.files : 0,
        },
        resultCount: items.length,
      };
    });
  };

  const summaries = async (ctx: Context): Promise<Response> => {
    const read = await prepare(ctx, "search", ["collection", "path_prefix", "limit", "offset"]);
    if (read instanceof Response) return read;
    return respond(ctx, read, async () => {
      const body = await read.get("/summaries", ["collection", "path_prefix", "limit", "offset"]);
      const items = asArray(body.summaries);
      return {
        body: { summaries: items, total: typeof body.total === "number" ? body.total : items.length },
        resultCount: items.length,
      };
    });
  };

  const stats = async (ctx: Context): Promise<Response> => {
    const read = await prepare(ctx, "search", ["collection", "limit"]);
    if (read instanceof Response) return read;
    return respond(ctx, read, async () => {
      const body = await read.get("/admin/stats", ["collection", "limit"]);
      return { body: { stats: stripStatus(body) }, resultCount: 1 };
    });
  };

  const jobs = async (ctx: Context): Promise<Response> => {
    const read = await prepare(ctx, "extract", ["limit", "offset", "order", "status", "include"]);
    if (read instanceof Response) return read;
    return respond(ctx, read, async () => {
      const [list, summary] = await Promise.all([
        read.get("/v2/jobs", ["limit", "offset", "order", "status", "include"]),
        read.get("/v2/jobs/summary", []),
      ]);
      const items = asArray(list.jobs);
      return {
        body: {
          jobs: items,
          total: typeof list.total === "number" ? list.total : items.length,
          limit: list.limit,
          offset: list.offset,
          summary,
        },
        resultCount: items.length,
      };
    });
  };

  const job = async (ctx: Context): Promise<Response> => {
    const id = ctx.req.param("id") ?? "";
    const read = await prepare(ctx, "extract", []);
    if (read instanceof Response) return read;
    if (!UUID.test(id)) {
      return ctx.json(errorBody("job id must be a UUID", "invalid_request_error"), 400);
    }
    return respond(
      ctx,
      read,
      async () => ({ body: { job: await read.get(`/v2/jobs/${id.toLowerCase()}`, []) }, resultCount: 1 }),
      true,
    );
  };

  app.get("/monitoring/knowledge/collections", collections);
  app.get("/monitoring/knowledge/documents", documents);
  app.get("/monitoring/knowledge/summaries", summaries);
  app.get("/monitoring/knowledge/stats", stats);
  app.get("/monitoring/knowledge/jobs", jobs);
  app.get("/monitoring/knowledge/jobs/:id", job);
  return app;
}
