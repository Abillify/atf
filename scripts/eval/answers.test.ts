// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerMap, cited, quantile, type Reply, scoreAnswers } from "./answers.ts";
import docsQuestions from "./docs-set/questions.json";
import { parseGoldenSet } from "./golden-set.ts";

const set = parseGoldenSet({
	version: "1",
	documents: [
		{ id: "a", reference: "/x/a.md", kind: "docx", title: "A", pages: 1 },
		{ id: "b", reference: "/x/b.md", kind: "docx", title: "B", pages: 1 },
	],
	questions: [
		{ id: "q1", document: "a", question: "?", expectedPages: [1] },
		{ id: "q2", document: "b", question: "?", expectedPages: [1] },
		{ id: "q3", document: "a", question: "?", abstain: true },
		{ id: "q4", document: "a", question: "?", abstain: true },
	],
});
const reply = (id: string, text: string, more: Partial<Reply> = {}): Reply => ({
	id,
	text,
	sources: [
		{ index: 1, title: "A" },
		{ index: 2, document_id: "/x/b.md" },
	],
	status: 200,
	firstTokenMs: 1,
	totalMs: 2,
	...more,
});

describe("answer scores", () => {
	test("count right sources, missing citations and declined questions", () => {
		const score = scoreAnswers(set, [
			reply("q1", "Yes [1]."),
			reply("q2", "Yes [1]."),
			reply("q3", "NO_ANSWER"),
			reply("q4", "Certainly [2]."),
		]);
		expect(score).toEqual({
			asked: 4,
			failed: 0,
			answeredRate: 1,
			rightSourceRate: 0.5,
			uncitedRate: 0,
			declinedRate: 0.5,
		});
	});

	test("a failed request is neither an answer nor a refusal", () => {
		const score = scoreAnswers(set, [reply("q1", "", { error: "HTTP 500" }), reply("q3", "x")]);
		expect(score.failed).toBe(1);
		expect(score.answeredRate).toBeNull();
		expect(score.declinedRate).toBe(0);
	});

	test("[1, 2] cites both; a number without a source cites nothing", () => {
		expect(cited(reply("q", "x [1, 2]"))).toEqual(["A", "/x/b.md"]);
		expect(cited(reply("q", "x [7]"))).toEqual([]);
	});

	test("quantiles", () => {
		expect(quantile([3, 1, 2, 4], 0.5)).toBe(2);
		expect(quantile([1, 2, 3, 4], 0.95)).toBe(4);
		expect(quantile([], 0.5)).toBeNull();
	});
});

test("every question of the docs set has an answer or says that it has none", () => {
	const ids = docsQuestions.questions.map((q) => q.id);
	expect(new Set(ids).size).toBe(ids.length);
	for (const q of docsQuestions.questions as { file?: string; abstain?: boolean }[])
		expect(q.file === undefined).toBe(q.abstain === true);
});

describe("answer map for groundedness --answers", () => {
	test("errored replies are missing, never empty; the last reply wins", () => {
		const map = answerMap([
			reply("q1", "first"),
			reply("q1", "second", { error: undefined }),
			reply("q2", "", { error: "HTTP 500" }),
		]);
		expect(map).toEqual({ q1: "second" });
	});

	test("CLI writes <out>.<label>.answers.json next to the report", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atf-answers-cli-"));
		const fixture = join(dir, "fixture.json");
		await writeFile(
			fixture,
			JSON.stringify({
				version: "1",
				documents: [{ id: "a", reference: "/x/a.md", kind: "docx", title: "A", pages: 1 }],
				questions: [
					{ id: "q1", document: "a", question: "plain", expectedPages: [1] },
					{ id: "q2", document: "a", question: "boom", expectedPages: [1] },
				],
			}),
		);
		// Minimal OpenAI-compatible streaming mock: answers every question with a
		// fixed citation, and fails the one whose prompt says "boom" — its answer
		// must be absent from the map, not empty.
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				const { messages } = (await req.json()) as { messages: { content: string }[] };
				if (messages[0]?.content.includes("boom"))
					return Response.json({ error: "boom" }, { status: 500 });
				const body =
					`data: ${JSON.stringify({ choices: [{ delta: { content: "Answer from the mock [1]." } }] })}\n\n` +
					`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
					"data: [DONE]\n\n";
				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			},
		});
		try {
			const proc = Bun.spawn(
				[
					"bun", "run", join(import.meta.dir, "answers.ts"),
					"--fixture", fixture,
					"--model", "test-flow",
					"--base-url", `http://127.0.0.1:${server.port}`,
					"--out", join(dir, "out"),
					"--label", "test",
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(stderr).toBe("");
			expect(exitCode).toBe(0);
			const report = JSON.parse(stdout) as { score: { failed: number } };
			expect(report.score.failed).toBe(1);
			const answers = JSON.parse(
				await readFile(join(dir, "out.test.answers.json"), "utf8"),
			) as Record<string, string>;
			expect(answers).toEqual({ q1: "Answer from the mock [1]." });
		} finally {
			server.stop();
		}
	});
});
