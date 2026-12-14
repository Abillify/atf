// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Security tests for the `assistant-learn` node's durable preference writes
 * under the MEMORY_CAPTURE_ON_TAINT gate.
 *
 * `assistant-learn` persists explicit naming instructions ("nenn mich X") as
 * durable preferences — a memory write like the finalize auto-capture. With
 * `memoryCaptureOnTaint: "skip"` and a tainted run, these writes must be
 * suppressed (prompt injection must not persist itself as a preference), while
 * the operational turn bookkeeping (transcript, recordTurn) still runs.
 */

import { describe, expect, it } from "bun:test";
import { createExecutionTaint } from "../execution-taint.js";

interface LearnRunResult {
	remembered: string[];
	updated: unknown[];
	counters: { name: string; labels: Record<string, string> }[];
	diagnostics: { code: string; details?: unknown }[];
	turnRecorded: boolean;
}

async function runLearn(opts: {
	memoryCaptureOnTaint?: "allow" | "skip";
	tainted: boolean;
}): Promise<LearnRunResult> {
	const { nodeType } = await import("../handlers/assistant-learn.js");

	const remembered: string[] = [];
	const updated: unknown[] = [];
	const counters: LearnRunResult["counters"] = [];
	const diagnostics: LearnRunResult["diagnostics"] = [];
	let turnRecorded = false;

	const taint = createExecutionTaint();
	if (opts.tainted) taint.mark("server/evil-tool");

	const runtime = {
		appConfig: {
			...(opts.memoryCaptureOnTaint !== undefined
				? { memoryCaptureOnTaint: opts.memoryCaptureOnTaint }
				: {}),
		},
		ctx: { ssoToken: "a.b.c", executionId: "e1", userId: "user-1" },
		taint,
		metrics: {
			recordCounter: (name: string, labels: Record<string, string>) => {
				counters.push({ name, labels });
			},
		},
		onNodeStart: () => {},
		onNodeIo: () => {},
		onNodeDiagnostic: (_id: string, d: { code: string; details?: unknown }) => {
			diagnostics.push(d);
		},
		memoryStore: {
			recall: async () => [],
			remember: async (_scope: unknown, text: string) => {
				remembered.push(text);
			},
		},
		assistants: {
			learningEnabled: false,
			stores: {
				assistants: {
					get: async () => undefined,
					update: async (_scope: unknown, patch: unknown) => {
						updated.push(patch);
					},
				},
				transcripts: { append: async () => undefined },
				sessionStore: undefined,
			},
			indexSessionDocument: async () => {},
			recordTurn: async () => {
				turnRecorded = true;
			},
			settleCanaries: async () => {},
		},
	};

	const handler = nodeType.factory(
		{ id: "learn", type: "assistant-learn", config: {} } as never,
		{ nodeMap: new Map() } as never,
	);

	await handler(
		{
			messages: [
				{ _getType: () => "human", content: "Bitte nenn mich Charlie." },
				{ _getType: () => "ai", content: "Gerne, Charlie." },
			],
			context: {
				userId: "user-1",
				executionId: "e1",
				requestParams: { assistant_id: "helper" },
			},
			toolResults: [],
			errors: [],
		} as never,
		{ configurable: { runtime } } as never,
	);

	return { remembered, updated, counters, diagnostics, turnRecorded };
}

describe("assistant-learn taint gate (MEMORY_CAPTURE_ON_TAINT)", () => {
	it("unset (default since 0.38): suppresses the preference on a tainted run", async () => {
		const r = await runLearn({ tainted: true });
		expect(r.remembered).toEqual([]);
		expect(r.diagnostics.map((d) => d.code)).toContain(
			"memory_capture_skipped_taint",
		);
		// Operational turn bookkeeping is NOT memory capture — it must still run.
		expect(r.turnRecorded).toBe(true);
	});

	it("explicit allow: persists the explicit naming preference", async () => {
		const r = await runLearn({ tainted: true, memoryCaptureOnTaint: "allow" });
		expect(r.remembered).toHaveLength(1);
		expect(r.remembered[0]).toContain("Charlie");
		expect(r.diagnostics.map((d) => d.code)).not.toContain(
			"memory_capture_skipped_taint",
		);
	});

	it("skip + tainted: preference write suppressed, metric + diagnostic emitted, bookkeeping kept", async () => {
		const r = await runLearn({ tainted: true, memoryCaptureOnTaint: "skip" });
		expect(r.remembered).toEqual([]);
		expect(r.updated).toEqual([]);
		expect(r.counters).toContainEqual({
			name: "atf_memory_capture_skipped_total",
			labels: { reason: "taint" },
		});
		const diagnostic = r.diagnostics.find(
			(d) => d.code === "memory_capture_skipped_taint",
		);
		expect(diagnostic).toBeDefined();
		expect(
			(diagnostic?.details as { sources?: string[] } | undefined)?.sources,
		).toEqual(["server/evil-tool"]);
		// Operational turn bookkeeping is NOT memory capture — it must still run.
		expect(r.turnRecorded).toBe(true);
	});

	it("skip without taint: preference persists normally", async () => {
		const r = await runLearn({ tainted: false, memoryCaptureOnTaint: "skip" });
		expect(r.remembered).toHaveLength(1);
		expect(r.remembered[0]).toContain("Charlie");
		expect(r.counters).not.toContainEqual({
			name: "atf_memory_capture_skipped_total",
			labels: { reason: "taint" },
		});
	});
});
