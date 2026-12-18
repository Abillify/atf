// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * In-memory tracing test helper (`@atf/observability` — testing surface).
 *
 * Why: services build span trees (flow → node → `chat`/`execute_tool` children)
 * through the real {@link BatchingTracer}, and asserting on those trees needs
 * the *finished* spans — including attributes set after `startSpan`, parent
 * links and statuses. A hand-rolled fake `Tracer` records only what it is told
 * at creation time, so it silently misses exactly the things WS-22 span tests
 * must verify (late `setAttribute`, `setStatus`, `updateName`, child parenting
 * via `SpanContext`).
 *
 * This helper instead runs the REAL tracer and captures the OTLP/HTTP JSON
 * payload its exporter would send to a collector, decoded back into a flat
 * {@link RecordedSpan} shape. Tests therefore assert on the same serialization
 * a GenAI-aware backend would receive — no second implementation to drift.
 *
 * Usage:
 *   const { tracer, spans } = createInMemoryTracer();
 *   ... build spans, end them ...
 *   await tracer.flush();
 *   expect(spans()).toHaveLength(5);
 *
 * No `any` at module boundaries; the OTLP payload is decoded from `unknown`.
 */

import { createTracer, type SpanKind, type SpanStatus, type Tracer } from "./tracing.js";

/** Attribute value shape after OTLP round-trip (same as the wire model). */
export type RecordedAttributeValue = string | number | boolean;

/** One finished span as decoded from the OTLP/HTTP JSON export payload. */
export interface RecordedSpan {
  name: string;
  kind: SpanKind;
  traceId: string;
  spanId: string;
  /** Present only for child spans — the tree shape tests assert on. */
  parentSpanId?: string;
  attributes: Record<string, RecordedAttributeValue>;
  status: SpanStatus;
  statusMessage?: string;
}

/** Handle returned by {@link createInMemoryTracer}. */
export interface InMemoryTracer {
  /** Real tracer whose OTLP export is captured instead of sent. */
  readonly tracer: Tracer;
  /** Captured spans — call `await tracer.flush()` before reading. */
  spans(): RecordedSpan[];
  /** Forget all captured spans. */
  reset(): void;
}

const KIND_BY_CODE: Record<number, SpanKind> = {
  1: "internal",
  2: "server",
  3: "client",
  4: "producer",
  5: "consumer",
};

const STATUS_BY_CODE: Record<number, SpanStatus> = {
  0: "unset",
  1: "ok",
  2: "error",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Decodes one OTLP `AnyValue` (only the scalar types the tracer emits). */
function decodeAttributeValue(value: unknown): RecordedAttributeValue {
  if (isRecord(value)) {
    if (typeof value.stringValue === "string") return value.stringValue;
    if (typeof value.intValue === "string") return Number(value.intValue);
    if (typeof value.doubleValue === "number") return value.doubleValue;
    if (typeof value.boolValue === "boolean") return value.boolValue;
  }
  // Unreachable for payloads this package produces; keep the value visible in
  // test failures rather than dropping it.
  return String(value);
}

function decodeSpan(span: unknown): RecordedSpan {
  if (!isRecord(span)) throw new Error("in-memory tracer: malformed OTLP span");
  const attributes: Record<string, RecordedAttributeValue> = {};
  for (const entry of asArray(span.attributes)) {
    if (isRecord(entry) && typeof entry.key === "string") {
      attributes[entry.key] = decodeAttributeValue(entry.value);
    }
  }
  const status = isRecord(span.status) ? span.status : {};
  const recorded: RecordedSpan = {
    name: typeof span.name === "string" ? span.name : "",
    kind: KIND_BY_CODE[typeof span.kind === "number" ? span.kind : 1] ?? "internal",
    traceId: typeof span.traceId === "string" ? span.traceId : "",
    spanId: typeof span.spanId === "string" ? span.spanId : "",
    attributes,
    status: STATUS_BY_CODE[typeof status.code === "number" ? status.code : 0] ?? "unset",
  };
  if (typeof span.parentSpanId === "string") recorded.parentSpanId = span.parentSpanId;
  if (typeof status.message === "string") recorded.statusMessage = status.message;
  return recorded;
}

/**
 * Creates a real tracer whose OTLP export is captured in memory. The exporter
 * runs unchanged (batching, serialization, flush); only the outbound `fetch`
 * is replaced by a collector stub that decodes the payload into
 * {@link RecordedSpan}s. Pass `enabled: false` to verify the zero-export
 * posture of a disabled tracer: spans become no-ops and nothing is captured.
 */
export function createInMemoryTracer(opts?: {
  serviceName?: string;
  enabled?: boolean;
}): InMemoryTracer {
  const recorded: RecordedSpan[] = [];
  // Only the request body is inspected; the extra members of `typeof fetch`
  // (`preconnect` on Bun) are irrelevant here, so the collector stub is cast
  // the same way `test/tracing.test.ts` casts its fetch stubs.
  const capture = (async (_input: unknown, init?: RequestInit) => {
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (isRecord(body)) {
      for (const resourceSpans of asArray(body.resourceSpans)) {
        if (!isRecord(resourceSpans)) continue;
        for (const scopeSpans of asArray(resourceSpans.scopeSpans)) {
          if (!isRecord(scopeSpans)) continue;
          for (const span of asArray(scopeSpans.spans)) {
            recorded.push(decodeSpan(span));
          }
        }
      }
    }
    return new Response("", { status: 200 });
  }) as unknown as typeof fetch;
  const tracer = createTracer(
    {
      tracingEnabled: opts?.enabled ?? true,
      otelServiceName: opts?.serviceName ?? "in-memory-test",
      // Never dialed — `capture` replaces fetch. .invalid is RFC 2606.
      otelExporterOtlpEndpoint: "http://in-memory.invalid/v1/traces",
    },
    undefined,
    // Large batch: tests flush explicitly, so a capture is one complete tree.
    { fetchFn: capture, maxBatch: 100_000 },
  );
  return {
    tracer,
    spans: () => recorded.slice(),
    reset: () => {
      recorded.length = 0;
    },
  };
}
