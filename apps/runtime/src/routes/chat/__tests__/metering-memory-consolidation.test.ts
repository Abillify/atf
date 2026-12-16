// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Finalize with a consolidating memory store (MEMORY_CONSOLIDATION=on, ADR 0052):
 * the turn goes to `captureTurn` with the run's provenance instead of through
 * the plain extractor, and the taint gate still comes first.
 */

import { describe, expect, it } from "bun:test";
import { createExecutionTaint } from "../../../graph/execution-taint.js";
import type {
	CaptureProvenance,
	MemoryStore,
} from "../../../graph/memory-store.js";
import type { RequestContext } from "../../../types/monitoring.js";
import { createFinalize } from "../metering.js";

async function run(opts: {
	taint?: "none" | "clean" | "tainted";
	skip?: boolean;
	/** Explicit `allow` to keep capturing on tainted runs (default is `skip`). */
	allow?: boolean;
	consolidating: boolean;
}) {
	const captured: Array<{ message: string; provenance: CaptureProvenance }> = [];
	const remembered: string[] = [];
	const store = {
		recall: async () => [],
		remember: async (_s: unknown, text: string) => {
			remembered.push(text);
			return "id";
		},
		...(opts.consolidating
			? {
					captureTurn: async (
						_s: unknown,
						input: { userMessage: string },
						provenance: CaptureProvenance,
					) => {
						captured.push({ message: input.userMessage, provenance });
						return { added: 0, updated: 0, invalidated: 0, rejected: 0 };
					},
				}
			: {}),
	} as unknown as MemoryStore;
	const requestCtx: RequestContext = {
		ssoToken: "t",
		executionId: "exec-7",
		userId: "user-1",
		clientId: "tenant-a",
	};
	if (opts.taint === "clean" || opts.taint === "tainted") {
		const taint = createExecutionTaint();
		if (opts.taint === "tainted") taint.mark("retrieval/kb");
		requestCtx.executionTaint = taint;
	}
	const finalize = createFinalize({
		requestCtx,
		messages: [{ role: "user", content: "Mein Kürzel ist BETA-2" }],
		metadata: {},
		resolvedModel: "flow:f",
		streamMode: false,
		requestStart: Date.now(),
		memoryStore: store,
		memoryAutoCapture: true,
		memoryExtractor: async () => ["plain fact"],
		flowToRun: "f",
		getRunUsage: () => undefined,
		...(opts.skip === true ? { memoryCaptureOnTaint: "skip" as const } : {}),
		...(opts.allow === true ? { memoryCaptureOnTaint: "allow" as const } : {}),
	});
	await finalize("Antwort.", false);
	return { captured, remembered };
}

describe("finalize with a consolidating store", () => {
	it("hands the turn to captureTurn with the execution id and no trust when there is no taint record", async () => {
		const { captured, remembered } = await run({ consolidating: true });
		expect(remembered).toEqual([]);
		expect(captured).toEqual([
			{ message: "Mein Kürzel ist BETA-2", provenance: { sourceExecutionId: "exec-7" } },
		]);
	});

	it("labels a clean run trusted and a tainted run untrusted", async () => {
		// `allow` keeps the capture alive on the tainted leg — this test pins
		// the provenance label, not the taint gate (default `skip`, ADR 0063).
		expect((await run({ consolidating: true, taint: "clean", allow: true })).captured[0]?.provenance.sourceTrust).toBe("trusted");
		expect((await run({ consolidating: true, taint: "tainted", allow: true })).captured[0]?.provenance.sourceTrust).toBe("untrusted");
	});

	it("the taint gate still wins: skip + tainted captures nothing", async () => {
		const { captured, remembered } = await run({ consolidating: true, taint: "tainted", skip: true });
		expect(captured).toEqual([]);
		expect(remembered).toEqual([]);
	});

	it("a store without captureTurn keeps the plain path", async () => {
		const { captured, remembered } = await run({ consolidating: false });
		expect(captured).toEqual([]);
		expect(remembered).toEqual(["plain fact"]);
	});
});
