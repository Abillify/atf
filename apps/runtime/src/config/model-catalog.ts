// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Operator-supplied model catalog (`src/config/model-catalog.ts`, T14.7).
 *
 * A versioned per-model description — prices (input, output, cache read,
 * cache write), context window, max output and capabilities (vision, tools,
 * JSON schema, reasoning) — loaded once at startup from the file pointed to
 * by `MODEL_CATALOG_FILE`. The catalog feeds three consumers:
 *
 * - cost estimation (`observability/cost.ts`),
 * - context-window resolution (`graph/context-window.ts`),
 * - capability checks (`graph/model-capabilities.ts`).
 *
 * Precedence everywhere: explicit configuration (flow `parameters`,
 * `LLM_PRICING`) > catalog > built-in tables. When `MODEL_CATALOG_FILE` is
 * unset the registry stays empty and every lookup behaves exactly as before
 * (rule R1).
 *
 * Two file formats are accepted, per ENTRY (no format sniffing needed):
 *
 * 1. ATF native — keys `provider/model` (or bare model), fields mirroring
 *    `ModelPrice`: `prompt`, `completion`, `cacheRead`, `cacheWrite` (per 1M
 *    tokens), `contextLength`, `maxOutputTokens`, `vision`, `tools`,
 *    `structuredOutput`, `reasoning`. An optional top-level `models` wrapper
 *    is unwrapped.
 * 2. Per-token — the field names of the community `model_prices_and_context_
 *    window.json` (`input_cost_per_token`, `output_cost_per_token`,
 *    `cache_read_input_token_cost`, `cache_creation_input_token_cost`,
 *    `max_input_tokens`, `max_output_tokens`, `supports_vision`,
 *    `supports_function_calling`, `supports_response_schema`,
 *    `supports_reasoning`). Per-token prices are scaled to per-1M. The file
 *    itself is NOT copied into this repository (rule R2.15); operators point
 *    at their own copy.
 *
 * Prices are in the configured display currency and are NEVER converted —
 * same convention as the built-in pricing table.
 *
 * No `any` at module boundaries.
 */

import { readFileSync } from "node:fs";
import type { Logger } from "../observability/logger.js";

/** One catalog row; every field optional — absent means "catalog silent". */
export interface ModelCatalogEntry {
  /** Price per 1M prompt tokens (display currency). */
  prompt?: number;
  /** Price per 1M completion tokens (display currency). */
  completion?: number;
  /** Price per 1M CACHED prompt tokens (display currency). */
  cacheRead?: number;
  /** Price per 1M cache-WRITE (cache creation) tokens (display currency). */
  cacheWrite?: number;
  /** Total context window in tokens (input + output share it). */
  contextLength?: number;
  /** Maximum completion tokens the model accepts. */
  maxOutputTokens?: number;
  /** Model accepts image inputs. */
  vision?: boolean;
  /** Model supports native tool/function calling. */
  tools?: boolean;
  /** Model supports enforced JSON-schema output. */
  structuredOutput?: boolean;
  /** Model exposes a reasoning/thinking channel. */
  reasoning?: boolean;
}

export interface ModelCatalog {
  /** Number of catalog rows. */
  readonly size: number;
  /** Catalog row for a (provider, model) pair: `provider/model` key first, then bare model. */
  entry(provider: string, model: string): ModelCatalogEntry | undefined;
}

/** Scale factor from per-token prices to the per-1M convention. */
const PER_TOKEN_TO_PER_M = 1_000_000;

/** Round away float noise from the per-token scaling (10 decimals). */
function tidy(value: number): number {
  return Math.round(value * 1e10) / 1e10;
}

function readNumber(
  raw: Record<string, unknown>,
  atfKey: string,
  perTokenKey: string | undefined,
  scale = 1,
): number | undefined {
  const atf = raw[atfKey];
  if (typeof atf === "number" && Number.isFinite(atf) && atf >= 0) {
    return atf;
  }
  if (perTokenKey !== undefined) {
    const ll = raw[perTokenKey];
    if (typeof ll === "number" && Number.isFinite(ll) && ll >= 0) {
      return tidy(ll * scale);
    }
  }
  return undefined;
}

function readBoolean(
  raw: Record<string, unknown>,
  atfKey: string,
  perTokenKey: string | undefined,
): boolean | undefined {
  const atf = raw[atfKey];
  if (typeof atf === "boolean") return atf;
  if (perTokenKey !== undefined) {
    const ll = raw[perTokenKey];
    if (typeof ll === "boolean") return ll;
  }
  return undefined;
}

/** Parse one catalog row, accepting both the ATF and the per-token spelling. */
function parseEntry(raw: unknown): ModelCatalogEntry | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const entry: ModelCatalogEntry = {};
  const prompt = readNumber(obj, "prompt", "input_cost_per_token", PER_TOKEN_TO_PER_M);
  if (prompt !== undefined) entry.prompt = prompt;
  const completion = readNumber(
    obj,
    "completion",
    "output_cost_per_token",
    PER_TOKEN_TO_PER_M,
  );
  if (completion !== undefined) entry.completion = completion;
  const cacheRead = readNumber(
    obj,
    "cacheRead",
    "cache_read_input_token_cost",
    PER_TOKEN_TO_PER_M,
  );
  if (cacheRead !== undefined) entry.cacheRead = cacheRead;
  const cacheWrite = readNumber(
    obj,
    "cacheWrite",
    "cache_creation_input_token_cost",
    PER_TOKEN_TO_PER_M,
  );
  if (cacheWrite !== undefined) entry.cacheWrite = cacheWrite;
  const contextLength = readNumber(obj, "contextLength", "max_input_tokens");
  if (contextLength !== undefined) entry.contextLength = Math.floor(contextLength);
  const maxOutputTokens = readNumber(obj, "maxOutputTokens", "max_output_tokens");
  if (maxOutputTokens !== undefined) {
    entry.maxOutputTokens = Math.floor(maxOutputTokens);
  }
  const vision = readBoolean(obj, "vision", "supports_vision");
  if (vision !== undefined) entry.vision = vision;
  const tools = readBoolean(obj, "tools", "supports_function_calling");
  if (tools !== undefined) entry.tools = tools;
  const structuredOutput = readBoolean(obj, "structuredOutput", "supports_response_schema");
  if (structuredOutput !== undefined) entry.structuredOutput = structuredOutput;
  const reasoning = readBoolean(obj, "reasoning", "supports_reasoning");
  if (reasoning !== undefined) entry.reasoning = reasoning;
  return Object.keys(entry).length > 0 ? entry : undefined;
}

/**
 * Parse catalog content (already-read JSON text). Throws on invalid JSON or
 * a non-object document — an operator pointing `MODEL_CATALOG_FILE` at a
 * broken file must hear about it at startup, not silently lose prices.
 */
export function parseModelCatalog(content: string): ModelCatalog {
  let doc: unknown;
  try {
    doc = JSON.parse(content);
  } catch (error) {
    throw new Error(
      `MODEL_CATALOG_FILE is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw new Error(
      'MODEL_CATALOG_FILE must contain a JSON object ({"provider/model": {...}} or {"models": {...}}).',
    );
  }
  const obj = doc as Record<string, unknown>;
  const source =
    typeof obj.models === "object" && obj.models !== null && !Array.isArray(obj.models)
      ? (obj.models as Record<string, unknown>)
      : obj;
  const rows = new Map<string, ModelCatalogEntry>();
  for (const [key, raw] of Object.entries(source)) {
    const entry = parseEntry(raw);
    if (entry !== undefined) rows.set(key.toLowerCase(), entry);
  }
  return {
    get size(): number {
      return rows.size;
    },
    entry(provider: string, model: string): ModelCatalogEntry | undefined {
      const qualified = rows.get(`${provider.toLowerCase()}/${model.toLowerCase()}`);
      if (qualified !== undefined) return qualified;
      return rows.get(model.toLowerCase());
    },
  };
}

/**
 * Read and parse the catalog file. Throws when the file cannot be read —
 * startup fails fast so a typo in `MODEL_CATALOG_FILE` cannot quietly leave
 * the deployment unpriced.
 */
export function loadModelCatalog(filePath: string, logger?: Logger): ModelCatalog {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(
      `MODEL_CATALOG_FILE "${filePath}" cannot be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const catalog = parseModelCatalog(content);
  logger?.info("Loaded model catalog", {
    path: filePath,
    models: catalog.size,
  });
  return catalog;
}

// ---------------------------------------------------------------------------
// Process-wide registry
// ---------------------------------------------------------------------------

let activeCatalog: ModelCatalog | undefined;

/** Install the catalog (called once at startup; `undefined` clears it). */
export function setModelCatalog(catalog: ModelCatalog | undefined): void {
  activeCatalog = catalog;
}

/** The active catalog, or `undefined` when `MODEL_CATALOG_FILE` is unset. */
export function getModelCatalog(): ModelCatalog | undefined {
  return activeCatalog;
}
