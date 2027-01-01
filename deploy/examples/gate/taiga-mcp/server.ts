// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Example MCP server that writes to Taiga as the calling user.
 *
 * It replaces the Gate tool type `taigaApi`, removed in 0.50. The Gate calls it
 * through an `mcp` tool with `server.tokenExchange`, so this process receives an
 * access token of the caller and no service credential exists. One file, no
 * dependencies: `bun run server.ts`. See README.md next to it.
 */

import { createHash } from "node:crypto";

type Json = Record<string, unknown>;

export interface TaigaMcpOptions {
  /** Taiga origin, without `/api/v1`. */
  taigaUrl: string;
  /** Limit for one request to Taiga. */
  timeoutMs?: number;
  /** Longest time an exchanged Taiga token is reused. */
  tokenCacheTtlMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  log?: (entry: Json) => void;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

interface Operation {
  description: string;
  inputSchema: Json;
  run(api: UserApi, args: Json): Promise<Json>;
}

/** Requests to Taiga in the name of one user. */
interface UserApi {
  call(method: "GET" | "POST" | "PATCH", path: string, body?: Json): Promise<{ status: number; value: unknown }>;
}

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_CACHED_TOKENS = 1000;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

class TaigaError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

const id = (description: string): Json => ({ type: "integer", minimum: 1, description });

const OPERATIONS: Record<string, Operation> = {
  task_create: {
    description: "Create a task in a user story. Not idempotent: do not retry after a timeout.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        project: id("Internal project id of the user story."),
        user_story: id("Internal id of the user story that gets the task."),
        subject: { type: "string", minLength: 1, maxLength: 500 },
        description: { type: "string", maxLength: 50_000 },
        status: id("Internal task status id."),
        assigned_to: id("Internal id of the responsible user."),
      },
      required: ["project", "user_story", "subject"],
    },
    async run(api, args) {
      const body: Json = {
        project: positiveInteger(args, "project"),
        user_story: positiveInteger(args, "user_story"),
        subject: text(args, "subject", 500),
      };
      if (body.subject === "") throw new TaigaError("TAIGA_INVALID_SUBJECT", 400);
      if ("description" in args) body.description = text(args, "description", 50_000);
      if ("status" in args) body.status = positiveInteger(args, "status");
      if ("assigned_to" in args) body.assigned_to = positiveInteger(args, "assigned_to");
      const { value } = await api.call("POST", "tasks", body);
      return { task: pick(value, TASK_FIELDS) };
    },
  },
  task_update: {
    description: "Change the status or the responsible user of a task. `assigned_to: null` unassigns it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        task_id: id("Internal task id."),
        status: id("New internal task status id."),
        assigned_to: { type: ["integer", "null"], description: "New internal user id, or null." },
      },
      required: ["task_id"],
    },
    async run(api, args) {
      const path = `tasks/${positiveInteger(args, "task_id")}`;
      const change: Json = {};
      if ("status" in args) change.status = positiveInteger(args, "status");
      if ("assigned_to" in args) {
        change.assigned_to = args.assigned_to === null ? null : positiveInteger(args, "assigned_to");
      }
      if (Object.keys(change).length === 0) throw new TaigaError("TAIGA_UPDATE_HAS_NO_CHANGES", 400);
      const current = await api.call("GET", path);
      const { value } = await api.call("PATCH", path, { ...change, version: versionOf(current.value) });
      return { task: pick(value, TASK_FIELDS) };
    },
  },
  story_points_update: {
    description: "Set the estimate of one project role on a user story. Other roles keep theirs.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        user_story_id: id("Internal user story id."),
        role_id: id("Internal id of the project role."),
        point_id: id("Internal id of the configured point value, not the number of points."),
      },
      required: ["user_story_id", "role_id", "point_id"],
    },
    async run(api, args) {
      const path = `userstories/${positiveInteger(args, "user_story_id")}`;
      const role = String(positiveInteger(args, "role_id"));
      const point = positiveInteger(args, "point_id");
      const { value: story } = await api.call("GET", path);
      if (!isRecord(story) || !isRecord(story.points)) throw new TaigaError("TAIGA_RESPONSE_INVALID", 502);
      const { value } = await api.call("PATCH", path, {
        version: versionOf(story),
        points: { ...story.points, [role]: point },
      });
      return { story: pick(value, STORY_FIELDS) };
    },
  },
};

const TASK_FIELDS = [
  "id", "ref", "subject", "project", "user_story", "status", "assigned_to",
  "version", "is_closed", "created_date", "modified_date",
];
const STORY_FIELDS = ["id", "ref", "subject", "project", "points", "version", "modified_date"];

/** The HTTP handler: `POST /mcp` (stateless Streamable HTTP) and `GET /healthz`. */
export function createTaigaMcpHandler(options: TaigaMcpOptions): (request: Request) => Promise<Response> {
  const base = `${new URL(options.taigaUrl).toString().replace(/\/$/, "")}/api/v1/`;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const cacheTtlMs = options.tokenCacheTtlMs ?? 300_000;
  const maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024;
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const log = options.log ?? (() => {});
  const tokens = new Map<string, CachedToken>();
  const pending = new Map<string, Promise<CachedToken>>();

  async function request(method: string, path: string, bearer?: string, body?: Json) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetchImpl(base + path, {
        method,
        signal,
        // A redirect could carry the token to another host.
        redirect: "manual",
        headers: {
          Accept: "application/json",
          ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const raw = await readCapped(response, maxResponseBytes);
      if (raw === undefined) throw new TaigaError("TAIGA_RESPONSE_TOO_LARGE", 502);
      return { status: response.status, ok: response.ok, value: parseJson(raw) };
    } catch (cause) {
      if (cause instanceof TaigaError) throw cause;
      throw new TaigaError(signal.aborted ? "TAIGA_REQUEST_TIMEOUT" : "TAIGA_REQUEST_FAILED", 502);
    }
  }

  async function exchange(userToken: string): Promise<CachedToken> {
    const response = await request("POST", "auth", undefined, { type: "openid", access_token: userToken });
    const token = isRecord(response.value) ? response.value.auth_token : undefined;
    if (!response.ok || typeof token !== "string" || token === "") {
      throw new TaigaError("TAIGA_TOKEN_EXCHANGE_FAILED", response.ok ? 502 : response.status);
    }
    return { token, expiresAt: Math.min(Date.now() + cacheTtlMs, expiryOf(userToken)) };
  }

  /**
   * The cache key is the hash of the whole caller token. This server does not
   * verify the token, Taiga does, so no claim in it may select a cached session.
   */
  async function taigaToken(userToken: string): Promise<string> {
    const key = keyOf(userToken);
    const now = Date.now();
    for (const [other, entry] of tokens) if (entry.expiresAt <= now) tokens.delete(other);
    const cached = tokens.get(key);
    if (cached) return cached.token;
    let running = pending.get(key);
    if (!running) {
      running = exchange(userToken).finally(() => pending.delete(key));
      pending.set(key, running);
    }
    const fresh = await running;
    if (tokens.size >= MAX_CACHED_TOKENS) {
      const oldest = tokens.keys().next().value;
      if (oldest !== undefined) tokens.delete(oldest);
    }
    tokens.set(key, fresh);
    return fresh.token;
  }

  function apiFor(userToken: string): UserApi {
    return {
      async call(method, path, body) {
        let response = await request(method, path, await taigaToken(userToken), body);
        // A revoked session: exchange again, once. Never repeat a POST, it creates.
        if (response.status === 401) {
          tokens.delete(keyOf(userToken));
          if (method !== "POST") response = await request(method, path, await taigaToken(userToken), body);
        }
        if (!response.ok) throw new TaigaError(codeFor(response.status), response.status);
        return response;
      },
    };
  }

  async function callTool(name: string, operation: Operation, params: Json, userToken: string): Promise<Json> {
    const args = isRecord(params.arguments) ? params.arguments : {};
    try {
      const allowed = Object.keys(operation.inputSchema.properties as Json);
      if (Object.keys(args).some((key) => !allowed.includes(key))) {
        throw new TaigaError("TAIGA_UNKNOWN_ARGUMENT", 400);
      }
      return toolResult({ operation: name, ...(await operation.run(apiFor(userToken), args)) });
    } catch (cause) {
      const error = cause instanceof TaigaError ? cause : new TaigaError("TAIGA_REQUEST_FAILED", 502);
      log({ level: "warn", message: "taiga tool failed", tool: name, code: error.code, status: error.status });
      return { ...toolResult({ error: error.code, status: error.status }), isError: true };
    }
  }

  return async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/healthz") return Response.json({ status: "ok" });
    if (pathname !== "/mcp") return new Response(null, { status: 404 });
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

    const userToken = /^Bearer ([^\s]+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (userToken === undefined) {
      return Response.json(
        { error: "TAIGA_USER_TOKEN_MISSING" },
        { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
      );
    }

    const raw = await readCapped(req, MAX_REQUEST_BYTES);
    if (raw === undefined) return new Response(null, { status: 413 });
    const message = parseJson(raw);
    if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return Response.json(rpcError(null, -32600, "Invalid request"), { status: 400 });
    }
    // Notifications have no id and get no answer.
    if (message.id === undefined) return new Response(null, { status: 202 });

    const params = isRecord(message.params) ? message.params : {};
    const reply = (result: Json) => Response.json({ jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
      case "initialize": {
        const asked = String(params.protocolVersion);
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "taiga-mcp-example", version: "1.0.0" },
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({
          tools: Object.entries(OPERATIONS).map(([name, { description, inputSchema }]) => ({
            name,
            description,
            inputSchema,
            annotations: { readOnlyHint: false },
          })),
        });
      case "tools/call": {
        const name = String(params.name);
        const operation = Object.hasOwn(OPERATIONS, name) ? OPERATIONS[name] : undefined;
        if (operation === undefined) return Response.json(rpcError(message.id, -32602, "Unknown tool"));
        return reply(await callTool(name, operation, params, userToken));
      }
      default:
        return Response.json(rpcError(message.id, -32601, "Method not found"));
    }
  };
}

function codeFor(status: number): string {
  if (status === 400 || status === 422) return "TAIGA_VALIDATION_FAILED";
  if (status === 401) return "TAIGA_AUTH_FAILED";
  if (status === 403) return "TAIGA_FORBIDDEN";
  if (status === 404) return "TAIGA_NOT_FOUND";
  if (status === 409 || status === 412) return "TAIGA_VERSION_CONFLICT";
  return "TAIGA_API_FAILED";
}

function toolResult(value: Json): Json {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

function rpcError(requestId: unknown, code: number, message: string): Json {
  return { jsonrpc: "2.0", id: requestId, error: { code, message } };
}

function keyOf(userToken: string): string {
  return createHash("sha256").update(userToken).digest("hex");
}

/** The unverified `exp` of a JWT. It is only ever used to shorten the cache time. */
function expiryOf(userToken: string): number {
  const payload = parseJson(Buffer.from(userToken.split(".")[1] ?? "", "base64url").toString("utf8"));
  return isRecord(payload) && typeof payload.exp === "number" ? payload.exp * 1000 : Number.POSITIVE_INFINITY;
}

function positiveInteger(args: Json, field: string): number {
  const value = args[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new TaigaError(`TAIGA_INVALID_${field.toUpperCase()}`, 400);
  }
  return value;
}

function text(args: Json, field: string, maxLength: number): string {
  const value = args[field];
  if (typeof value !== "string" || value.length > maxLength) {
    throw new TaigaError(`TAIGA_INVALID_${field.toUpperCase()}`, 400);
  }
  return field === "subject" ? value.trim() : value;
}

/** Taiga refuses an update without the version it is based on (optimistic locking). */
function versionOf(value: unknown): number {
  const version = isRecord(value) ? value.version : undefined;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    throw new TaigaError("TAIGA_RESPONSE_INVALID", 502);
  }
  return version;
}

/** Only named fields reach the model, whatever Taiga adds to its answers. */
function pick(value: unknown, fields: string[]): Json {
  if (!isRecord(value)) throw new TaigaError("TAIGA_RESPONSE_INVALID", 502);
  return Object.fromEntries(fields.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]]));
}

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** The body as text, or undefined when it is larger than the limit. */
async function readCapped(source: Request | Response, maxBytes: number): Promise<string | undefined> {
  const reader = source.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

if (import.meta.main) {
  const taigaUrl = process.env.TAIGA_URL;
  if (!taigaUrl) throw new Error("TAIGA_URL is required, for example https://taiga.example.com");
  const server = Bun.serve({
    hostname: process.env.HOST ?? "0.0.0.0",
    port: Number(process.env.PORT ?? 3010),
    // Three requests to Taiga can be needed for one call.
    idleTimeout: 120,
    fetch: createTaigaMcpHandler({ taigaUrl, log: (entry) => console.warn(JSON.stringify(entry)) }),
  });
  console.log(JSON.stringify({ level: "info", message: "taiga-mcp listening", port: server.port }));
}
