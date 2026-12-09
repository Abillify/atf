// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Generic external guardrail protocol (T14.9).
 *
 * One fixed HTTP contract lets ANY external checker — a commercial API, a
 * local Llama-Guard server, a Presidio PII service — plug into the ATF
 * guardrail chain without per-vendor code. The contract (see
 * `docs/openapi/guardrail-api.json` and the example adapter under
 * `deploy/examples/guardrail-mock/`):
 *
 *   POST <provider url>
 *   { "direction": "input" | "output" | "tool_input" | "tool_output",
 *     "text": "...", "flow": "...", "tenant": "...", "metadata": { ... } }
 *   → { "decision": "allow" | "block" | "redact",
 *       "score": 0..1, "category": "...", "reason": "...",
 *       "spans": [{ "start": n, "end": n, "replacement": "...",
 *                   "category": "...", "score": 0..1 }] }
 *
 * Semantics (plan T14.9, modelled on the generic guardrail APIs of common LLM gateways):
 * - Providers are configured via `GUARDRAIL_PROVIDERS` (JSON list of
 *   `{ name, url, directions, failMode, timeoutMs }`). Unset = no provider
 *   is ever called — every hook is a no-op (R1).
 * - Results combine into the existing chain by `max` score; a `block`
 *   verdict from ANY provider blocks, otherwise the first `redact` applies
 *   its spans (offsets refer to the request text; overlapping spans from
 *   multiple providers merge first-wins, application is right-to-left).
 * - Transport goes through the Egress_Guard (R2.10, `egressFetch`); tests
 *   inject a `fetchImpl` seam.
 * - Provider failure (timeout, HTTP error, malformed response) follows the
 *   provider's `failMode`: `open` (default) allows with a degraded marker,
 *   `closed` blocks. Per-provider, per-direction metrics make either mode
 *   auditable.
 */

import { z } from "zod";
import { egressFetch } from "../security/egress.js";
import type { Metrics } from "../observability/metrics.js";
import type { Logger } from "../observability/logger.js";

// ---------------------------------------------------------------------------
// Provider configuration (GUARDRAIL_PROVIDERS)
// ---------------------------------------------------------------------------

/** The four check points a provider can subscribe to. */
export const EXTERNAL_GUARDRAIL_DIRECTIONS = [
  "input",
  "output",
  "tool_input",
  "tool_output",
] as const;

export type ExternalGuardrailDirection =
  (typeof EXTERNAL_GUARDRAIL_DIRECTIONS)[number];

export const ExternalGuardrailProviderSchema = z.object({
  /** Stable identifier used in metrics, verdicts and diagnostics. */
  name: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, {
      message:
        "name must be a slug (letters, digits, '_' or '-', starting alphanumeric)",
    }),
  /** HTTP(S) endpoint implementing the guardrail contract. */
  url: z.string().url(),
  /** Which check points this provider is called for. At least one. */
  directions: z
    .array(z.enum(EXTERNAL_GUARDRAIL_DIRECTIONS))
    .min(1)
    .max(EXTERNAL_GUARDRAIL_DIRECTIONS.length),
  /**
   * Behaviour when the provider errors, times out or answers invalid.
   * Default `open` (R2.14: availability first, the failure is counted and
   * logged); `closed` blocks the checked content instead.
   */
  failMode: z.enum(["open", "closed"]).default("open"),
  /** Per-request timeout in ms. Default 2000. */
  timeoutMs: z.coerce.number().int().min(50).max(60_000).default(2_000),
});

export type ExternalGuardrailProviderConfig = z.infer<
  typeof ExternalGuardrailProviderSchema
>;

// ---------------------------------------------------------------------------
// Protocol payloads
// ---------------------------------------------------------------------------

/** One redaction span; `start`/`end` are offsets into the REQUEST text. */
export interface ExternalGuardrailSpan {
  start: number;
  end: number;
  /** Replacement text; defaults to `[REDACTED]`. */
  replacement?: string;
  category?: string;
  score?: number;
}

/** A single provider's answer, normalised (invalid answers never surface). */
export interface ExternalGuardrailVerdict {
  provider: string;
  decision: "allow" | "block" | "redact";
  /** Risk score in [0,1]; 0 for a plain allow. */
  score: number;
  category?: string;
  reason?: string;
  /** Validated spans (only meaningful for `redact`). */
  spans: ExternalGuardrailSpan[];
  /**
   * Set when the provider did not answer properly: `timeout`, `error`
   * (transport/HTTP) or `invalid_response`. The decision then follows the
   * provider's `failMode` (`block` when closed, `allow` when open).
   */
  degraded?: "timeout" | "error" | "invalid_response";
}

/** Combined result of all providers subscribed to one direction. */
export interface ExternalGuardrailOutcome {
  /** Worst decision across providers: block > redact > allow. */
  decision: "allow" | "block" | "redact";
  /** Max score across providers. */
  score: number;
  /**
   * The text to use downstream: the original, or the span-redacted copy when
   * `decision === "redact"`. Always the SAME reference when nothing changed.
   */
  text: string;
  /** True when `text` differs from the input (spans were applied). */
  redacted: boolean;
  /** Union of categories reported by non-allow verdicts. */
  categories: string[];
  /** Per-provider verdicts that did something (non-allow or degraded). */
  verdicts: ExternalGuardrailVerdict[];
}

/** Context attached to every check request. */
export interface ExternalGuardrailCheckContext {
  flow?: string;
  tenant?: string;
  metadata?: Record<string, unknown>;
}

/** Response fields accepted from a provider (unknown fields are stripped). */
const ProviderResponseSchema = z.object({
  decision: z.enum(["allow", "block", "redact"]),
  score: z.number().min(0).max(1).optional(),
  category: z.string().max(200).optional(),
  reason: z.string().max(1_000).optional(),
  spans: z
    .array(
      z.object({
        start: z.number().int().min(0),
        end: z.number().int().min(0),
        replacement: z.string().max(10_000).optional(),
        category: z.string().max(200).optional(),
        score: z.number().min(0).max(1).optional(),
      }),
    )
    .max(10_000)
    .optional(),
});

/** Injected fetch seam — defaults to the Egress_Guard (R2.10). */
export type ExternalGuardrailFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

export interface ExternalGuardrailClientOptions {
  providers: readonly ExternalGuardrailProviderConfig[];
  /** Test seam; defaults to `egressFetch` (Egress_Guard). */
  fetchImpl?: ExternalGuardrailFetch;
  metrics?: Metrics;
  logger?: Logger;
  /**
   * Upper bound for the text sent to a provider (tool outputs can be huge).
   * Longer texts are truncated for the CHECK only — redaction spans beyond
   * the bound are dropped. Default 100_000 characters.
   */
  maxTextChars?: number;
}

export interface ExternalGuardrailClient {
  enabled: true;
  /** Configured providers (read-only). */
  readonly providers: readonly ExternalGuardrailProviderConfig[];
  /**
   * Runs all providers subscribed to `direction` in parallel and combines
   * their verdicts. Never throws: provider failures follow `failMode`.
   */
  check(
    direction: ExternalGuardrailDirection,
    text: string,
    ctx?: ExternalGuardrailCheckContext,
  ): Promise<ExternalGuardrailOutcome>;
}

const DEFAULT_MAX_TEXT_CHARS = 100_000;
const DEFAULT_REPLACEMENT = "[REDACTED]";

/**
 * Merge span lists (all referring to the same original text) into one
 * non-overlapping set: sorted by start, a span overlapping the previous
 * kept span is dropped (first-wins), and malformed spans (end <= start or
 * beyond `textLength`) are dropped. Pure.
 */
export function mergeGuardrailSpans(
  spans: readonly ExternalGuardrailSpan[],
  textLength: number,
): ExternalGuardrailSpan[] {
  const valid = spans
    .filter(
      (s) =>
        Number.isInteger(s.start) &&
        Number.isInteger(s.end) &&
        s.start >= 0 &&
        s.end > s.start &&
        s.end <= textLength,
    )
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: ExternalGuardrailSpan[] = [];
  let lastEnd = -1;
  for (const span of valid) {
    if (span.start < lastEnd) continue; // overlaps the kept span — first wins
    merged.push(span);
    lastEnd = span.end;
  }
  return merged;
}

/**
 * Apply redaction spans to `text`: right-to-left so earlier offsets stay
 * valid, `replacement` defaulting to `[REDACTED]`. Returns the original
 * reference when nothing was applied. Pure.
 */
export function applyGuardrailSpans(
  text: string,
  spans: readonly ExternalGuardrailSpan[],
): { text: string; applied: number } {
  const merged = mergeGuardrailSpans(spans, text.length);
  if (merged.length === 0) return { text, applied: 0 };
  let out = text;
  for (let i = merged.length - 1; i >= 0; i--) {
    const span = merged[i];
    if (span === undefined) continue;
    out =
      out.slice(0, span.start) +
      (span.replacement ?? DEFAULT_REPLACEMENT) +
      out.slice(span.end);
  }
  return { text: out, applied: merged.length };
}

function classifyFetchError(err: unknown): "timeout" | "error" {
  const name = err instanceof Error ? err.name : "";
  return name === "TimeoutError" || name === "AbortError"
    ? "timeout"
    : "error";
}

/**
 * Build the external guardrail client, or `undefined` when no provider is
 * configured — every call site treats `undefined` as "feature off", so an
 * unset `GUARDRAIL_PROVIDERS` changes nothing (R1).
 */
export function createExternalGuardrailClient(
  options: ExternalGuardrailClientOptions,
): ExternalGuardrailClient | undefined {
  const providers = options.providers.filter(() => true);
  if (providers.length === 0) return undefined;
  const fetchImpl: ExternalGuardrailFetch =
    options.fetchImpl ?? (egressFetch as unknown as ExternalGuardrailFetch);
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const { metrics, logger } = options;

  logger?.info("External guardrail providers enabled", {
    providers: providers.map((p) => ({
      name: p.name,
      directions: p.directions,
      failMode: p.failMode,
      timeoutMs: p.timeoutMs,
    })),
  });

  async function checkOne(
    provider: ExternalGuardrailProviderConfig,
    direction: ExternalGuardrailDirection,
    text: string,
    ctx: ExternalGuardrailCheckContext | undefined,
  ): Promise<ExternalGuardrailVerdict> {
    const checkedText =
      text.length > maxTextChars ? text.slice(0, maxTextChars) : text;
    const body = JSON.stringify({
      direction,
      text: checkedText,
      flow: ctx?.flow ?? null,
      tenant: ctx?.tenant ?? null,
      metadata: {
        ...(ctx?.metadata ?? {}),
        ...(checkedText.length < text.length
          ? { text_truncated: true, text_full_length: text.length }
          : {}),
      },
    });
    let parsed: z.infer<typeof ProviderResponseSchema> | undefined;
    let failure: "timeout" | "error" | "invalid_response" | undefined;
    try {
      const response = await fetchImpl(provider.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(provider.timeoutMs),
      });
      if (!response.ok) {
        failure = "error";
      } else {
        const raw: unknown = await response.json().catch(() => undefined);
        const result = ProviderResponseSchema.safeParse(raw);
        parsed = result.success ? result.data : undefined;
        if (parsed === undefined) failure = "invalid_response";
      }
    } catch (err) {
      failure = classifyFetchError(err);
    }

    if (parsed === undefined) {
      const kind = failure ?? "error";
      metrics?.recordCounter("aiperator_external_guardrail_error_total", {
        provider: provider.name,
        direction,
        fail_mode: provider.failMode,
        kind,
      });
      logger?.warn("External guardrail provider unavailable", {
        provider: provider.name,
        direction,
        kind,
        failMode: provider.failMode,
      });
      return {
        provider: provider.name,
        decision: provider.failMode === "closed" ? "block" : "allow",
        score: provider.failMode === "closed" ? 1 : 0,
        spans: [],
        degraded: kind,
      };
    }

    metrics?.recordCounter("aiperator_external_guardrail_total", {
      provider: provider.name,
      direction,
      decision: parsed.decision,
    });

    const score =
      typeof parsed.score === "number" && Number.isFinite(parsed.score)
        ? Math.min(1, Math.max(0, parsed.score))
        : parsed.decision === "allow"
          ? 0
          : 1;
    return {
      provider: provider.name,
      decision: parsed.decision,
      score,
      ...(parsed.category !== undefined ? { category: parsed.category } : {}),
      ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
      spans: parsed.spans ?? [],
    };
  }

  return {
    enabled: true,
    providers,
    async check(
      direction,
      text,
      ctx,
    ): Promise<ExternalGuardrailOutcome> {
      const active = providers.filter((p) =>
        p.directions.includes(direction),
      );
      if (active.length === 0 || text.length === 0) {
        return {
          decision: "allow",
          score: 0,
          text,
          redacted: false,
          categories: [],
          verdicts: [],
        };
      }
      const verdicts = await Promise.all(
        active.map((p) => checkOne(p, direction, text, ctx)),
      );

      let decision: ExternalGuardrailOutcome["decision"] = "allow";
      let score = 0;
      const categories: string[] = [];
      const spanPool: ExternalGuardrailSpan[] = [];
      const notable: ExternalGuardrailVerdict[] = [];
      for (const verdict of verdicts) {
        if (verdict.score > score) score = verdict.score;
        if (
          verdict.decision !== "allow" ||
          verdict.degraded !== undefined ||
          verdict.category !== undefined
        ) {
          notable.push(verdict);
        }
        if (verdict.category !== undefined && !categories.includes(verdict.category)) {
          categories.push(verdict.category);
        }
        if (verdict.decision === "block") decision = "block";
        else if (verdict.decision === "redact" && decision !== "block") {
          decision = "redact";
          spanPool.push(...verdict.spans);
        }
      }

      // A block wins outright — redaction is pointless then.
      if (decision === "block") {
        return {
          decision,
          score,
          text,
          redacted: false,
          categories,
          verdicts: notable,
        };
      }
      if (decision === "redact") {
        const applied = applyGuardrailSpans(text, spanPool);
        if (applied.applied === 0) {
          // The provider asked to redact but no span was applicable
          // (all out of bounds) — treat as allow with the reported score.
          return {
            decision: "allow",
            score,
            text,
            redacted: false,
            categories,
            verdicts: notable,
          };
        }
        return {
          decision,
          score,
          text: applied.text,
          redacted: true,
          categories,
          verdicts: notable,
        };
      }
      return {
        decision: "allow",
        score,
        text,
        redacted: false,
        categories,
        verdicts: notable,
      };
    },
  };
}

/**
 * T14.9: run one direction of the protocol over a STRUCTURED value (tool
 * arguments, tool outputs). The value is serialised to JSON for the check;
 * a `redact` verdict applies its spans to the serialised form and re-parses.
 * When re-parsing fails (the spans broke the JSON structure) the value is
 * treated as blocked — a half-redacted payload must never reach the model.
 * `client === undefined` returns the input unchanged (feature off, R1).
 */
export async function checkExternalStructured(
  client: ExternalGuardrailClient | undefined,
  direction: ExternalGuardrailDirection,
  value: unknown,
  ctx?: ExternalGuardrailCheckContext,
): Promise<{ blocked: boolean; value: unknown }> {
  if (client === undefined) return { blocked: false, value };
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = undefined;
  }
  if (serialized === undefined) {
    // Not serialisable (circular, function, symbol) — nothing safe to check.
    return { blocked: false, value };
  }
  const outcome = await client.check(direction, serialized, ctx);
  if (outcome.decision === "block") return { blocked: true, value };
  if (outcome.decision === "redact" && outcome.redacted) {
    try {
      return { blocked: false, value: JSON.parse(outcome.text) };
    } catch {
      return { blocked: true, value };
    }
  }
  return { blocked: false, value };
}
