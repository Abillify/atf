// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** The answer does not wait for memory auto-capture; a shutdown does. */

import { describe, expect, it } from "bun:test";
import type { MemoryStore } from "../../../graph/memory-store.js";
import { drainMemoryCaptures, runMemoryCapture } from "../memory-capture-tasks.js";
import { createFinalize } from "../metering.js";

function finalizeWith(
	store: Partial<MemoryStore>,
	extract: () => Promise<string[]>,
) {
	return createFinalize({
		requestCtx: {
			ssoToken: "t",
			executionId: "exec-1",
			userId: "user-1",
			clientId: "tenant-a",
		},
		messages: [{ role: "user", content: "Mein Kürzel ist BETA-2" }],
		metadata: {},
		resolvedModel: "flow:f",
		streamMode: false,
		requestStart: Date.now(),
		memoryStore: store as MemoryStore,
		memoryAutoCapture: true,
		memoryExtractor: extract,
		flowToRun: "f",
		getRunUsage: () => undefined,
	});
}

describe("memory auto-capture", () => {
	it("does not hold back the answer while facts are extracted", async () => {
		let release: (facts: string[]) => void = () => undefined;
		const remembered: string[] = [];
		const finalize = finalizeWith(
			{
				remember: async (_scope, text) => {
					remembered.push(text);
					return "id";
				},
			},
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		await finalize("Antwort.", false);
		expect(remembered).toEqual([]);
		release(["fact"]);
		expect(await drainMemoryCaptures(1_000)).toBe(0);
		expect(remembered).toEqual(["fact"]);
	});

	it("does not hold back the answer for a consolidating store", async () => {
		let release: () => void = () => undefined;
		let done = false;
		const finalize = finalizeWith(
			{
				captureTurn: async () => {
					await new Promise<void>((resolve) => {
						release = resolve;
					});
					done = true;
					return { added: 0, updated: 0, invalidated: 0, rejected: 0 };
				},
			},
			async () => [],
		);
		await finalize("Antwort.", false);
		expect(done).toBe(false);
		release();
		await drainMemoryCaptures(1_000);
		expect(done).toBe(true);
	});

	it("swallows a failing capture and stops waiting at the timeout", async () => {
		runMemoryCapture(async () => {
			throw new Error("model down");
		});
		expect(await drainMemoryCaptures(1_000)).toBe(0);
		let release: () => void = () => undefined;
		runMemoryCapture(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		expect(await drainMemoryCaptures(10)).toBe(1);
		release();
		expect(await drainMemoryCaptures(1_000)).toBe(0);
	});
});
