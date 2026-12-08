// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the T5.3 code-mode token comparison.
 *
 * These tests do not pin the measured numbers — the point of the harness is
 * the structural relation, and pinning an estimate would only freeze the
 * estimator. What must hold:
 * - the code-mode side really runs the production bridge: six bridged tool
 *   calls, one emitted digest, status `completed`;
 * - the digest is small: the six full documents never reach the model result;
 * - for the same task, code mode costs strictly fewer estimated tokens than
 *   the one-call-per-turn direct loop, and needs fewer model turns;
 * - the direct loop's prompt grows with every turn (results are re-sent);
 * - the whole comparison is deterministic across runs.
 */

import { describe, expect, test } from "bun:test";
import {
	compare,
	measureCodeMode,
	measureDirect,
	runCodeMode,
} from "./code-mode-token-compare.ts";

describe("code-mode token comparison (T5.3)", () => {
	test("the bridge run completes with six bridged calls and a digest", async () => {
		const run = await runCodeMode();
		expect(run.toolResult.status).toBe("completed");
		expect(run.bridgedCalls).toEqual([
			"search_documents",
			"search_documents",
			"search_documents",
			"search_documents",
			"search_documents",
			"search_documents",
		]);
		// The emitted value is the program's digest, not the documents. The
		// bridge returns it as a JSON string (bound to the output cap).
		expect(typeof run.toolResult.emitted).toBe("string");
		const emitted = JSON.parse(run.toolResult.emitted as string) as {
			documents: number;
			findings: { id: string; summary: string }[];
		};
		expect(emitted.documents).toBe(6);
		expect(emitted.findings.map((f) => f.id)).toEqual([
			"doc-alpha",
			"doc-bravo",
			"doc-charlie",
			"doc-delta",
			"doc-echo",
			"doc-foxtrot",
		]);
		// Each summary is the program's own 160-char slice, not the full text.
		for (const finding of emitted.findings) {
			expect(finding.summary.length).toBeLessThanOrEqual(160);
		}
		expect(run.toolDescription.length).toBeGreaterThan(0);
	}, 30_000);

	test("code mode costs strictly fewer tokens for the same task", async () => {
		const run = await runCodeMode();
		const direct = measureDirect();
		const codeMode = measureCodeMode(run);
		expect(codeMode.totalTokens).toBeLessThan(direct.totalTokens);
		expect(codeMode.modelTurns).toBeLessThan(direct.modelTurns);
		// The digest the model sees is far smaller than the six documents.
		expect(codeMode.charsIntoContext).toBeLessThan(direct.charsIntoContext / 4);
		// Both modes answer the same task with the same number of tool results.
		expect(direct.modelToolCalls).toBe(6);
		expect(codeMode.bridgedToolCalls).toBe(6);
	}, 30_000);

	test("the direct loop re-sends history: prompts grow monotonically", () => {
		const direct = measureDirect();
		expect(direct.turns.length).toBe(7);
		for (let i = 1; i < direct.turns.length; i += 1) {
			expect(direct.turns[i].prompt).toBeGreaterThan(direct.turns[i - 1].prompt);
		}
	});

	test("compare() is deterministic across runs", async () => {
		const first = await compare();
		const second = await compare();
		expect(second).toEqual(first);
		expect(first.ratio).toBeGreaterThan(1);
	}, 60_000);
});
