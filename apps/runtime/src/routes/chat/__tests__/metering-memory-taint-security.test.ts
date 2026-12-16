// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Security tests for the memory-capture taint gate (MEMORY_CAPTURE_ON_TAINT).
 *
 * A run whose execution taint fired had untrusted (injection-flagged) content
 * reach the model. Persisting facts extracted from such a run's answer would
 * make the injection durable — memory poisoning. With
 * `memoryCaptureOnTaint: "skip"` — the default since 0.38 (ADR 0063), and
 * also the fallback when the option is unset — the finalize step must store
 * nothing and leave an observable trace instead (metric + debug-trace
 * diagnostic). Only an explicit `allow` keeps the historical behaviour.
 *
 * The taint travels back to finalize on the shared request context
 * (`ctx.executionTaint`) — the same object the engine hands node handlers —
 * so these tests set it directly, mirroring what `handler-factories.ts` does
 * at run start.
 */

import { describe, expect, it } from "bun:test";
import { createExecutionTaint } from "../../../graph/execution-taint.js";
import type { MemoryStore } from "../../../graph/memory-store.js";
import type { Metrics } from "../../../observability/metrics.js";
import type { DebugNodeTrace } from "../../../types/debug-trace.js";
import type { RequestContext } from "../../../types/monitoring.js";
import { createFinalize } from "../metering.js";

const BASE_CTX = (): RequestContext => ({
	ssoToken: "test-token",
	executionId: "exec-1",
	userId: "user-1",
	clientId: "tenant-a",
});

/** Memory store fake recording remember() calls. */
function memoryFake(): { store: MemoryStore; written: string[] } {
	const written: string[] = [];
	const store = {
		recall: async () => [],
		remember: async (
			_scope: unknown,
			text: string,
			_opts?: unknown,
		): Promise<void> => {
			written.push(text);
		},
		forget: async () => {},
		list: async () => [],
	} as unknown as MemoryStore;
	return { store, written };
}

interface CounterCall {
	name: string;
	labels: Record<string, string>;
}

function metricsFake(): { metrics: Metrics; counters: CounterCall[] } {
	const counters: CounterCall[] = [];
	const metrics = {
		recordCounter: (name: string, labels: Record<string, string>) => {
			counters.push({ name, labels });
		},
		recordRejected: () => {},
	} as unknown as Metrics;
	return { metrics, counters };
}

/** Debug trace store fake capturing upsertNode calls. */
function traceStoreFake(): {
	store: import("../../../monitoring/debug-trace-store.js").DebugTraceStore;
	nodes: DebugNodeTrace[];
} {
	const nodes: DebugNodeTrace[] = [];
	const store = {
		upsertNode: (_executionId: string, node: DebugNodeTrace) => {
			nodes.push(node);
		},
	} as unknown as import("../../../monitoring/debug-trace-store.js").DebugTraceStore;
	return { store, nodes };
}

async function finalizeOnce(opts: {
	memoryCaptureOnTaint?: "allow" | "skip";
	tainted: boolean;
	hasTaintObject?: boolean;
}) {
	const { store, written } = memoryFake();
	const { metrics, counters } = metricsFake();
	const { store: debugStore, nodes: traceNodes } = traceStoreFake();
	const requestCtx = BASE_CTX();
	if (opts.hasTaintObject !== false) {
		const taint = createExecutionTaint();
		if (opts.tainted) taint.mark("retrieval/kb");
		requestCtx.executionTaint = taint;
	}
	const finalize = createFinalize({
		requestCtx,
		messages: [{ role: "user", content: "Was ist mein Projekt?" }],
		metadata: {},
		resolvedModel: "flow:test-flow",
		streamMode: false,
		requestStart: Date.now(),
		memoryStore: store,
		memoryAutoCapture: true,
		memoryExtractor: async () => ["The user works on project Falcon."],
		flowToRun: "test-flow",
		getRunUsage: () => undefined,
		...(opts.memoryCaptureOnTaint !== undefined
			? { memoryCaptureOnTaint: opts.memoryCaptureOnTaint }
			: {}),
		metrics,
		debugTraceStore: debugStore,
	});
	await finalize("Antwort des Assistenten.", false);
	return { written, counters, traceNodes };
}

describe("memory capture taint gate (MEMORY_CAPTURE_ON_TAINT)", () => {
	it("unset (default since 0.38): stores nothing for a tainted run", async () => {
		const { written, counters } = await finalizeOnce({ tainted: true });
		expect(written).toEqual([]);
		expect(counters).toContainEqual({
			name: "atf_memory_capture_skipped_total",
			labels: { reason: "taint" },
		});
	});

	it("explicit allow: stores extracted facts for a tainted run", async () => {
		const { written, counters } = await finalizeOnce({
			tainted: true,
			memoryCaptureOnTaint: "allow",
		});
		expect(written).toEqual(["The user works on project Falcon."]);
		expect(counters).not.toContainEqual({
			name: "atf_memory_capture_skipped_total",
			labels: { reason: "taint" },
		});
	});

	it("skip + tainted: stores nothing, counts the metric, diagnoses the trace", async () => {
		const { written, counters, traceNodes } = await finalizeOnce({
			tainted: true,
			memoryCaptureOnTaint: "skip",
		});
		expect(written).toEqual([]);
		expect(counters).toContainEqual({
			name: "atf_memory_capture_skipped_total",
			labels: { reason: "taint" },
		});
		const marker = traceNodes.find((n) => n.node_id === "__memory_capture__");
		expect(marker).toBeDefined();
		const diagnostic = marker?.diagnostics?.find(
			(d) => d.code === "memory_capture_skipped_taint",
		);
		expect(diagnostic?.level).toBe("info");
		expect(
			(diagnostic?.details as { reason?: string } | undefined)?.reason,
		).toBe("taint");
		expect(
			(diagnostic?.details as { sources?: string[] } | undefined)?.sources,
		).toEqual(["retrieval/kb"]);
	});

	it("skip without taint: stores normally (clean runs unaffected)", async () => {
		const { written, counters, traceNodes } = await finalizeOnce({
			tainted: false,
			memoryCaptureOnTaint: "skip",
		});
		expect(written).toEqual(["The user works on project Falcon."]);
		expect(counters).not.toContainEqual({
			name: "atf_memory_capture_skipped_total",
			labels: { reason: "taint" },
		});
		expect(
			traceNodes.find((n) => n.node_id === "__memory_capture__"),
		).toBeUndefined();
	});

	it("skip without a taint record (taint tracking off): stores normally", async () => {
		const { written } = await finalizeOnce({
			tainted: false,
			hasTaintObject: false,
			memoryCaptureOnTaint: "skip",
		});
		expect(written).toEqual(["The user works on project Falcon."]);
	});
});
