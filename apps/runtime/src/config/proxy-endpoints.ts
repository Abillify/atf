// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Configuration model for the governed OpenAI-compatible proxy endpoints
 * (T14.14, decision D7).
 *
 * Two environment variables drive this module and both default to "off":
 *
 * - `PROXY_ENDPOINTS` — comma-separated list of endpoint kinds to expose
 *   (`embeddings`, `images`, `rerank`). Empty or unset registers no routes at
 *   all, so the surface is opt-in and the default deployment is unchanged.
 * - `PROXY_ENDPOINT_MODELS` — JSON list of `{ kind, match, provider, model }`
 *   mappings, the analogue of `PROXY_MODELS` (ADR 0038) for these endpoints.
 *   A request whose `model` matches `match` (exact, or a prefix ending in `*`)
 *   is served by `provider`/`model`.
 *
 * Parsing lives here rather than inline in `schema.ts` so the same validation
 * is available to the config reference generator and to tests. Both parsers
 * return a discriminated result instead of throwing, which lets the Zod
 * transform report one clean issue per problem.
 *
 * No `any` at module boundaries.
 */

/** Endpoint kinds that can be switched on with `PROXY_ENDPOINTS`. */
export const PROXY_ENDPOINT_KINDS = ["embeddings", "images", "rerank"] as const;

/** One switchable endpoint kind. Audio is deliberately absent (D7: deferred). */
export type ProxyEndpointKind = (typeof PROXY_ENDPOINT_KINDS)[number];

/**
 * Upstream dialect for a mapping entry.
 *
 * - `openai` — OpenAI-compatible upstream (`/embeddings`,
 *   `/images/generations`, or a `{ results: [...] }` rerank service).
 * - `tei` — Hugging Face Text-Embeddings-Inference `/rerank`, which rejects a
 *   `model` field and answers with a bare `[{ index, score }]` array.
 *
 * `tei` is only meaningful for `kind: "rerank"`; the parser rejects it
 * elsewhere. When omitted, `rerank` defaults to `openai` and the response
 * shape is auto-detected, mirroring what `apps/search` already accepts.
 */
export const PROXY_ENDPOINT_UPSTREAMS = ["openai", "tei"] as const;

export type ProxyEndpointUpstream = (typeof PROXY_ENDPOINT_UPSTREAMS)[number];

/** One `{ kind, match, provider, model }` entry of `PROXY_ENDPOINT_MODELS`. */
export interface ProxyEndpointEntry {
  /** Which endpoint this entry serves. */
  readonly kind: ProxyEndpointKind;
  /** Exact model name, or a prefix ending in a single `*`. */
  readonly match: string;
  /** Provider instance name from `providers.json` / `PROVIDERS`. */
  readonly provider: string;
  /** Model name sent to that provider. */
  readonly model: string;
  /** Upstream dialect; only valid for `kind: "rerank"`. */
  readonly upstream?: ProxyEndpointUpstream;
}

/** Successful parse: the value plus the warnings worth surfacing at startup. */
export interface ProxyConfigValue<T> {
  value: T;
  warnings: string[];
}

/** Failed parse: human-readable reasons, one per problem found. */
export interface ProxyConfigError {
  error: string;
  issues: string[];
}

export type ProxyConfigResult<T> = ProxyConfigValue<T> | ProxyConfigError;

function isProxyConfigError<T>(
  result: ProxyConfigResult<T>,
): result is ProxyConfigError {
  return (result as ProxyConfigError).issues !== undefined;
}

/** Type guard for a value that came from untrusted JSON. */
export function isProxyEndpointKind(value: unknown): value is ProxyEndpointKind {
  return (
    typeof value === "string" &&
    (PROXY_ENDPOINT_KINDS as readonly string[]).includes(value)
  );
}

/** True when `raw` is a plain object (not an array, not null). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && Array.isArray(value) === false
  );
}

/**
 * Parse `PROXY_ENDPOINTS`. Empty / unset means "no endpoints" and is not an
 * error. Unknown names are rejected rather than ignored: a typo in a
 * security-relevant switch must fail loudly at startup, not silently leave a
 * route unregistered.
 */
export function parseProxyEndpoints(
  raw: string | undefined,
): ProxyConfigResult<ProxyEndpointKind[]> {
  if (raw === undefined || raw.trim() === "") {
    return { value: [], warnings: [] };
  }
  const issues: string[] = [];
  const kinds: ProxyEndpointKind[] = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (name === "") continue;
    if (!isProxyEndpointKind(name)) {
      issues.push(
        `unknown endpoint "${name}" (allowed: ${PROXY_ENDPOINT_KINDS.join(", ")})`,
      );
      continue;
    }
    if (!kinds.includes(name)) kinds.push(name);
  }
  if (issues.length > 0) {
    return { error: "PROXY_ENDPOINTS is invalid", issues };
  }
  return { value: kinds, warnings: [] };
}

/** `match` is an exact model name or a prefix ending in a single `*`. */
const MATCH_PATTERN = /^[^*]*\*?$/;

/**
 * Parse `PROXY_ENDPOINT_MODELS`. Empty / unset yields an empty list, which the
 * router treats as "every request model is rejected" — enabling an endpoint
 * without a mapping is allowed but useless, and reported as a warning.
 */
export function parseProxyEndpointModels(
  raw: string | undefined,
): ProxyConfigResult<ProxyEndpointEntry[]> {
  if (raw === undefined || raw.trim() === "") {
    return { value: [], warnings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      error: "PROXY_ENDPOINT_MODELS must be a JSON array",
      issues: ["the value is not valid JSON"],
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      error: "PROXY_ENDPOINT_MODELS must be a JSON array",
      issues: ["the value is valid JSON but not an array"],
    };
  }
  const issues: string[] = [];
  const warnings: string[] = [];
  const entries: ProxyEndpointEntry[] = [];
  parsed.forEach((item, index) => {
    if (!isRecord(item)) {
      issues.push(`entry ${index} must be an object`);
      return;
    }
    const known = new Set(["kind", "match", "provider", "model", "upstream"]);
    for (const key of Object.keys(item)) {
      if (!known.has(key)) {
        issues.push(`entry ${index} has an unknown field "${key}"`);
      }
    }
    const { kind, match, provider, model, upstream } = item;
    if (!isProxyEndpointKind(kind)) {
      issues.push(
        `entry ${index} field "kind" must be one of ${PROXY_ENDPOINT_KINDS.join(", ")}`,
      );
      return;
    }
    if (typeof match !== "string" || match.length === 0) {
      issues.push(`entry ${index} field "match" must be a non-empty string`);
      return;
    }
    if (!MATCH_PATTERN.test(match)) {
      issues.push(
        `entry ${index} field "match" must be an exact name or a prefix ending in a single *`,
      );
      return;
    }
    if (typeof provider !== "string" || provider.length === 0) {
      issues.push(`entry ${index} field "provider" must be a non-empty string`);
      return;
    }
    if (typeof model !== "string" || model.length === 0) {
      issues.push(`entry ${index} field "model" must be a non-empty string`);
      return;
    }
    let resolvedUpstream: ProxyEndpointUpstream | undefined;
    if (upstream !== undefined) {
      if (
        typeof upstream !== "string" ||
        !(PROXY_ENDPOINT_UPSTREAMS as readonly string[]).includes(upstream)
      ) {
        issues.push(
          `entry ${index} field "upstream" must be one of ${PROXY_ENDPOINT_UPSTREAMS.join(", ")}`,
        );
        return;
      }
      resolvedUpstream = upstream as ProxyEndpointUpstream;
      if (resolvedUpstream === "tei" && kind !== "rerank") {
        issues.push(
          `entry ${index} field "upstream" = "tei" is only valid for kind "rerank"`,
        );
        return;
      }
    }
    entries.push({
      kind,
      match,
      provider,
      model,
      ...(resolvedUpstream !== undefined ? { upstream: resolvedUpstream } : {}),
    });
  });
  if (issues.length > 0) {
    return { error: "PROXY_ENDPOINT_MODELS is invalid", issues };
  }
  return { value: entries, warnings };
}

/** True when `name` satisfies an entry's `match` (exact or `prefix*`). */
export function proxyEndpointEntryMatches(
  entry: ProxyEndpointEntry,
  kind: ProxyEndpointKind,
  name: string,
): boolean {
  if (entry.kind !== kind) return false;
  if (entry.match.endsWith("*")) {
    return name.startsWith(entry.match.slice(0, -1));
  }
  return entry.match === name;
}

/** First entry serving `kind` whose `match` covers `model`. */
export function findProxyEndpointEntry(
  entries: readonly ProxyEndpointEntry[],
  kind: ProxyEndpointKind,
  model: string,
): ProxyEndpointEntry | undefined {
  return entries.find((entry) => proxyEndpointEntryMatches(entry, kind, model));
}

/**
 * Mappings whose kind is not switched on by `PROXY_ENDPOINTS`. Reported at
 * startup so a half-configured surface is visible instead of mysterious.
 */
export function unmappedProxyEndpointKinds(
  entries: readonly ProxyEndpointEntry[],
  enabled: readonly ProxyEndpointKind[],
): ProxyEndpointKind[] {
  const missing: ProxyEndpointKind[] = [];
  for (const entry of entries) {
    if (!enabled.includes(entry.kind) && !missing.includes(entry.kind)) {
      missing.push(entry.kind);
    }
  }
  return missing;
}

export { isProxyConfigError };
