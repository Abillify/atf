// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	buildPrompt,
	generateAnswers,
	parseGroundednessSet,
	renderReport,
	scoreAnswers,
	scoreReference,
	type FetchLike,
} from "./groundedness.ts";

const FIXTURE = resolve(import.meta.dir, "groundedness", "answer-set.v1.json");
const set = parseGroundednessSet(JSON.parse(readFileSync(FIXTURE, "utf8")));

describe("groundedness mini set", () => {
	test("ships German items with one grounded and one unsupported candidate each", () => {
		expect(set.items.length).toBeGreaterThanOrEqual(10);
		for (const item of set.items) {
			expect(item.language).toBe("de");
			expect(item.candidates.map((c) => c.label).sort()).toEqual([
				"grounded",
				"ungrounded",
			]);
		}
	});

	test("the runtime checker separates the curated candidates", () => {
		const report = scoreReference(set);
		const wrong = report.scores.filter((s) => !s.correct).map((s) => s.id);
		expect(wrong).toEqual([]);
		expect(report.accuracy).toBe(1);
		expect(report.unsupportedDetectionRate).toBe(1);
		expect(report.falseFlagRate).toBe(0);
		expect(report.meanGroundedScore).toBeGreaterThan(report.meanUngroundedScore);
	});

	test("scores supplied model answers and reports missing ones (live-model structure, mocked)", () => {
		const first = set.items[0];
		const second = set.items[1];
		if (first === undefined || second === undefined) throw new Error("fixture");
		const grounded = first.candidates.find((c) => c.label === "grounded");
		const answers = {
			[first.id]: grounded?.answer ?? "",
			[second.id]: "   ",
		};
		const report = scoreAnswers(set, answers);
		expect(report.answered).toBe(1);
		expect(report.missing).toContain(second.id);
		expect(report.passRate).toBe(1);
		expect(renderReport(set, report)).toContain("requires live model");
	});

	test("the reference report states it calibrates the checker, not a model", () => {
		expect(renderReport(set, scoreReference(set))).toContain(
			"not a measurement of any LLM",
		);
	});

	test("buildPrompt includes the numbered context by default", () => {
		const item = set.items[0];
		if (item === undefined) throw new Error("fixture");
		const prompt = buildPrompt(item, true);
		expect(prompt).toContain(item.question);
		expect(prompt).toContain("[1] ");
		for (const passage of item.context) {
			expect(prompt).toContain(passage);
		}
		expect(buildPrompt(item, false)).toBe(item.question);
	});

	test("generateAnswers calls the chat endpoint per item and maps the replies", async () => {
		const calls: { url: string; body: Record<string, unknown> }[] = [];
		const stub: FetchLike = async (url, init) => {
			const body = JSON.parse(init.body) as Record<string, unknown>;
			calls.push({ url, body });
			return {
				ok: true,
				status: 200,
				text: async () => "",
				json: async () => ({
					choices: [
						{
							message: {
								role: "assistant",
								content: `Antwort ${String(calls.length)}`,
							},
						},
					],
				}),
			};
		};
		const answers = await generateAnswers(
			set,
			{ runtimeUrl: "http://127.0.0.1:9/", model: "m1", token: "t0k" },
			stub,
		);
		expect(Object.keys(answers)).toHaveLength(set.items.length);
		expect(calls[0]?.url).toBe("http://127.0.0.1:9/v1/chat/completions");
		expect(calls[0]?.body.model).toBe("m1");
		expect(answers[set.items[0]?.id ?? ""]).toBe("Antwort 1");
		expect(calls).toHaveLength(set.items.length);
	});

	test("generateAnswers fails fast on a non-2xx response", async () => {
		const stub: FetchLike = async () => ({
			ok: false,
			status: 503,
			text: async () => "upstream unavailable",
			json: async () => ({}),
		});
		await expect(
			generateAnswers(set, { runtimeUrl: "http://x", model: "m" }, stub),
		).rejects.toThrow(/503.*upstream unavailable/);
	});

	test("generateAnswers rejects an empty completion instead of scoring it", async () => {
		const stub: FetchLike = async () => ({
			ok: true,
			status: 200,
			text: async () => "",
			json: async () => ({ choices: [{ message: { content: "  " } }] }),
		});
		await expect(
			generateAnswers(set, { runtimeUrl: "http://x", model: "m" }, stub),
		).rejects.toThrow(/no answer text/);
	});

	test("a generated answers report records endpoint provenance", () => {
		const first = set.items[0];
		if (first === undefined) throw new Error("fixture");
		const grounded = first.candidates.find((c) => c.label === "grounded");
		const report = scoreAnswers(set, { [first.id]: grounded?.answer ?? "" });
		report.generated = {
			runtime_url: "http://127.0.0.1:8090",
			model: "mock-gpt",
			context_in_prompt: true,
		};
		const rendered = renderReport(set, report);
		expect(rendered).toContain("mock-gpt");
		expect(rendered).toContain("http://127.0.0.1:8090");
		expect(rendered).toContain("context included in the prompt");
	});

	test("rejects malformed sets", () => {
		expect(() => parseGroundednessSet({ version: "1", items: [] })).toThrow(
			/non-empty/,
		);
		expect(() =>
			parseGroundednessSet({
				version: "1",
				items: [
					{
						id: "a",
						language: "de",
						question: "?",
						context: ["c"],
						candidates: [{ id: "x", label: "maybe", answer: "a" }],
					},
				],
			}),
		).toThrow(/label/);
	});
});
