// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * AG-UI conformance against the official protocol types (ADR 0072,
 * decision 8; WS17-T08).
 *
 * `@ag-ui/core` (MIT) is a dev-dependency of this app only: the runtime
 * adapter emits plain JSON and takes no dependency on the package, so the
 * shipped artifact is unchanged. These tests are the conformance gate —
 * every event the adapter or the route produces must parse under the
 * published Zod schemas, every event type the adapter can emit must be a
 * member of the official `EventType` enum, and the `RunAgentInput` a stock
 * client sends (which the schemas define) must be accepted by the route.
 * A negative-control test proves the schemas are not vacuous.
 */
import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { EventType, PROTOCOL_VERSION } from "@ag-ui/core";
import { EventSchema, RunAgentInputSchema } from "@ag-ui/core/schemas";
import { Hono } from "hono";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import type { GraphEngineService } from "../../graph/graph-engine.js";
import type { AuthContext } from "../../middleware/auth.js";
import { TOKEN_KEY } from "../../middleware/auth.js";
import { AgUiEventTranslator } from "../ag-ui-adapter.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { ChatCompletionChunk } from "../../types/openai.js";
import { createAgUiRouter } from "../../routes/ag-ui.js";
import { createChatRouter } from "../../routes/chat.js";

const FLOW: FlowDefinition = {
	id: "support",
	name: "Support",
	nodes: [{ id: "n1", type: "llm", label: "LLM" }],
	edges: [],
};

function chunk(
	delta: Record<string, unknown>,
	finish: string | null = null,
): ChatCompletionChunk {
	return {
		id: "c",
		object: "chat.completion.chunk",
		created: 1,
		model: "m",
		choices: [{ index: 0, delta, finish_reason: finish }],
	} as unknown as ChatCompletionChunk;
}

function chunkFrame(delta: Record<string, unknown>): string {
	return `data: ${JSON.stringify(chunk(delta))}\n\n`;
}

function parseEvents(text: string): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const block of text.split("\n\n")) {
		if (block === "" || block.startsWith(":")) continue;
		const dataLines = block
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).trimStart());
		if (dataLines.length === 0) continue;
		out.push(JSON.parse(dataLines.join("\n")) as Record<string, unknown>);
	}
	return out;
}

/**
 * Validate every event of a translated stream against the official
 * `EventSchema` (the discriminated union over all AG-UI event types) and
 * return the events. A schema failure fails with the official issue list.
 */
function validateEvents(
	text: string,
	label: string,
): Record<string, unknown>[] {
	const events = parseEvents(text);
	expect(events.length).toBeGreaterThan(0);
	for (const ev of events) {
		const res = EventSchema.safeParse(ev);
		if (!res.success) {
			throw new Error(
				`${label}: event ${JSON.stringify(ev.type)} fails the official schema: ${JSON.stringify(res.error.issues)}`,
			);
		}
	}
	return events;
}

describe("AG-UI adapter conformance to @ag-ui/core event schemas", () => {
	it("every event of a full feature run parses under EventSchema", () => {
		const t = new AgUiEventTranslator("thread-1", "run-1");
		let out = t.start();
		// Tool result inside a details block (engine passthrough form). A
		// details block only parses as a tool call at the start of a reasoning
		// fragment, so it precedes the plain reasoning here.
		out += t.push(
			chunkFrame({
				reasoning_content:
					'<details type="tool_calls" done="true" id="call_1" name="lookup" arguments="{&quot;q&quot;:&quot;x&quot;}">\n<summary>lookup (1ms)</summary>found 3 rows\n</details>',
			}),
		);
		// Reasoning span.
		out += t.push(chunkFrame({ reasoning_content: "thinking " }));
		out += t.push(chunkFrame({ reasoning_content: "hard" }));
		// Caller-supplied tool-call passthrough.
		out += t.push(
			chunkFrame({
				tool_calls: [
					{
						index: 0,
						id: "call_2",
						type: "function",
						function: { name: "weather", arguments: "" },
					},
				],
			}),
		);
		out += t.push(
			chunkFrame({
				tool_calls: [
					{ index: 0, function: { arguments: '{"city":"Berlin"}' } },
				],
			}),
		);
		// Harness progress: snapshot then delta.
		out += t.push(
			'event: atf.progress\ndata: {"phase":"planning","tasksDone":0,"tasksTotal":2}\n\n',
		);
		out += t.push(
			'event: atf.progress\ndata: {"phase":"research","tasksDone":1,"tasksTotal":2}\n\n',
		);
		// Answer text.
		out += t.push(chunkFrame({ content: "sunny" }));
		// Citations and quorum progress as CUSTOM, plus usage.
		out += t.push(
			`data: ${JSON.stringify({
				id: "c",
				choices: [],
				sources: [{ title: "Weather", url: "https://example.test/w" }],
				usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
			})}\n\n`,
		);
		out += t.push(
			`data: ${JSON.stringify({
				id: "c",
				choices: [],
				approval_progress: { approval_id: "ap-1", approved: 1, required: 2 },
			})}\n\n`,
		);
		out += t.push("data: [DONE]\n\n");
		out += t.end();

		const events = validateEvents(out, "full feature run");
		// Lifecycle: opens with RUN_STARTED, closes with RUN_FINISHED.
		expect(events[0]?.type).toBe("RUN_STARTED");
		expect(events[events.length - 1]?.type).toBe("RUN_FINISHED");
		// The declared protocol version is the one the package pins.
		expect(events[0]?.protocolVersion).toBe(PROTOCOL_VERSION);
		// ATF-specific CUSTOM events stay under the reserved `atf:` prefix
		// (ADR 0072, decision 2).
		for (const ev of events.filter((e) => e.type === "CUSTOM")) {
			expect(String(ev.name)).toMatch(/^atf:/);
		}
	});

	it("RUN_ERROR and the interrupt boundary parse under EventSchema", () => {
		// Mid-run failure: RUN_ERROR replaces the terminal event.
		const t = new AgUiEventTranslator("thread-1", "run-1");
		const errOut =
			t.start() +
			t.push(chunkFrame({ content: "partial" })) +
			t.push(
				`data: ${JSON.stringify({ id: "c", choices: [], error: { message: "boom", type: "execution_error" } })}\n\n`,
			) +
			t.end();
		const errEvents = validateEvents(errOut, "error run");
		expect(errEvents[errEvents.length - 1]?.type).toBe("RUN_ERROR");

		// Approval interrupt: RUN_FINISHED with outcome.type "interrupt" plus
		// the state snapshot the spec requires at the boundary.
		const a = new AgUiEventTranslator("thread-1", "run-1");
		const intOut =
			a.start() +
			a.push(
				'event: atf.progress\ndata: {"phase":"research","tasksDone":1}\n\n',
			) +
			a.push(
				`data: ${JSON.stringify({
					id: "c",
					choices: [],
					approval_required: {
						id: "apv_1",
						execution_id: "ex_1",
						node_id: "n1",
						tool: "send_mail",
						args: { to: "ops@example.test" },
						requested_at: "2026-12-15T10:00:00Z",
					},
				})}\n\n`,
			) +
			a.end();
		const intEvents = validateEvents(intOut, "interrupt run");
		const finished = intEvents[intEvents.length - 1];
		expect(finished?.type).toBe("RUN_FINISHED");
		const outcome = finished?.outcome as Record<string, unknown>;
		expect(outcome.type).toBe("interrupt");
		expect(Array.isArray(outcome.interrupts)).toBe(true);
	});

	it("covers every event type the adapter source can emit", async () => {
		// Structural check: every `type: "..."` literal the adapter can put on
		// the wire is a member of the official EventType enum. This catches a
		// new event type added without a conformance scenario or a typo the
		// stock client would reject.
		const source = await Bun.file(
			fileURLToPath(new URL("../ag-ui-adapter.ts", import.meta.url)),
		).text();
		const emitted = new Set<string>();
		for (const m of source.matchAll(/type:\s*"([A-Z][A-Z_]+)"/g)) {
			emitted.add(m[1] as string);
		}
		expect(emitted.size).toBeGreaterThan(10);
		const official = new Set<string>(Object.values(EventType));
		for (const type of emitted) {
			expect(
				official.has(type),
				`adapter emits ${type}, which is not an official AG-UI EventType`,
			).toBe(true);
		}

		// And every one of those types is schema-validated by at least one
		// scenario above: replay the full feature set and the interrupt/error
		// scenarios, union their types, and require the union to cover the
		// source set.
		const validated = new Set<string>();
		for (const text of allScenarioStreams()) {
			for (const ev of parseEvents(text)) validated.add(String(ev.type));
		}
		for (const type of emitted) {
			expect(
				validated.has(type),
				`adapter can emit ${type} but no conformance scenario validates it`,
			).toBe(true);
		}
	});
});

describe("AG-UI route conformance to the official RunAgentInput schema", () => {
	/** A stock-client RunAgentInput: exactly the fields the schema defines. */
	function stockBody(extra: Record<string, unknown> = {}) {
		return {
			threadId: "thread-conf",
			runId: "run-conf",
			tools: [
				{
					name: "weather",
					description: "Weather lookup",
					parameters: {
						type: "object",
						properties: { city: { type: "string" } },
					},
				},
			],
			context: [{ description: "locale", value: "de-DE" }],
			state: {},
			messages: [{ id: "m1", role: "user", content: "hi" }],
			forwardedProps: { model: "support" },
			...extra,
		};
	}

	function app(): Hono<AuthContext> {
		const a = new Hono<AuthContext>();
		a.use("*", async (ctx, next) => {
			ctx.set(TOKEN_KEY, "header.payload.sig");
			await next();
		});
		const reg: FlowRegistry = {
			get: (id: string) => (id === "support" ? FLOW : undefined),
			list: () => [FLOW],
		};
		const eng = {
			buildGraph: () => {
				throw new Error("unused");
			},
			invalidateCache: () => {},
			hasCapacity: () => true,
			getQueueState: () => ({
				active: 0,
				waiting: 0,
				available: 50,
				queueLimit: 0,
			}),
			executeFlow: async (
				_f: string,
				_m: unknown,
				_c: unknown,
				onChunk: (c: ChatCompletionChunk) => Promise<void>,
				onDone: (u: {
					prompt_tokens: number;
					completion_tokens: number;
					total_tokens: number;
				}) => Promise<void>,
			) => {
				await onChunk(chunk({ content: "Hello " }));
				await onChunk(chunk({ content: "there." }));
				await onDone({
					prompt_tokens: 1,
					completion_tokens: 1,
					total_tokens: 2,
				});
			},
		} as unknown as GraphEngineService;
		const chat = createChatRouter(reg, eng);
		a.route("/", chat);
		a.route("/", createAgUiRouter(chat, {}));
		return a;
	}

	it("accepts a schema-valid RunAgentInput and streams valid events", async () => {
		const body = stockBody();
		// The request itself is what the official schema defines…
		expect(RunAgentInputSchema.safeParse(body).success).toBe(true);
		// …and the route must accept it (a stock client works unmodified).
		const res = await app().fetch(
			new Request("http://localhost/v1/ag-ui", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		const events = validateEvents(await res.text(), "route stream");
		expect(events[0]?.type).toBe("RUN_STARTED");
		expect(events[events.length - 1]?.type).toBe("RUN_FINISHED");
	});

	it("the resume extension stays inside the official input schema", () => {
		// ADR 0072 decision 4 sends approval answers as a resume run; the
		// shape must remain a valid RunAgentInput so stock clients can form
		// it (the decision itself is made only on the approval API).
		expect(
			RunAgentInputSchema.safeParse(
				stockBody({
					resume: [{ interruptId: "ap-1", status: "resolved" }],
				}),
			).success,
		).toBe(true);
	});
});

describe("official schemas are not vacuous (negative controls)", () => {
	it("rejects malformed events the adapter must never emit", () => {
		// TOOL_CALL_START without the required toolCallName.
		expect(
			EventSchema.safeParse({ type: "TOOL_CALL_START", toolCallId: "t" })
				.success,
		).toBe(false);
		// STATE_DELTA delta must be a JSON Patch array.
		expect(
			EventSchema.safeParse({ type: "STATE_DELTA", delta: "nope" }).success,
		).toBe(false);
		// Unknown event type.
		expect(EventSchema.safeParse({ type: "NOPE" }).success).toBe(false);
		// Interrupt outcome without the interrupts list.
		expect(
			EventSchema.safeParse({
				type: "RUN_FINISHED",
				threadId: "t",
				runId: "r",
				outcome: { type: "interrupt" },
			}).success,
		).toBe(false);
	});

	it("rejects an input the route would also refuse", () => {
		expect(RunAgentInputSchema.safeParse({ threadId: 1 }).success).toBe(false);
	});
});

/**
 * The streams of every scenario in this file, for the coverage check. Kept
 * in sync with the scenarios above by the coverage test itself: a new
 * emitted type without a scenario fails there.
 */
function allScenarioStreams(): string[] {
	const t = new AgUiEventTranslator("thread-1", "run-1");
	let full = t.start();
	full += t.push(
		chunkFrame({
			reasoning_content:
				'<details type="tool_calls" done="true" id="call_1" name="lookup" arguments="{}">\n<summary>lookup (1ms)</summary>ok\n</details>',
		}),
	);
	full += t.push(chunkFrame({ reasoning_content: "thinking" }));
	full += t.push(
		chunkFrame({
			tool_calls: [
				{
					index: 0,
					id: "call_2",
					type: "function",
					function: { name: "weather", arguments: "{}" },
				},
			],
		}),
	);
	full += t.push('event: atf.progress\ndata: {"phase":"planning"}\n\n');
	full += t.push('event: atf.progress\ndata: {"phase":"research"}\n\n');
	full += t.push(chunkFrame({ content: "sunny" }));
	full += t.push(
		`data: ${JSON.stringify({
			id: "c",
			choices: [],
			sources: [{ title: "Weather", url: "https://example.test/w" }],
		})}\n\n`,
	);
	full += t.push(
		`data: ${JSON.stringify({
			id: "c",
			choices: [],
			approval_progress: { approval_id: "ap-1", approved: 1, required: 2 },
		})}\n\n`,
	);
	full += t.push("data: [DONE]\n\n");
	full += t.end();

	const a = new AgUiEventTranslator("thread-1", "run-1");
	const err =
		a.start() +
		a.push(
			`data: ${JSON.stringify({ id: "c", choices: [], error: { message: "boom", type: "execution_error" } })}\n\n`,
		) +
		a.end();

	const b = new AgUiEventTranslator("thread-1", "run-1");
	const interrupt =
		b.start() +
		b.push(
			`data: ${JSON.stringify({
				id: "c",
				choices: [],
				approval_required: {
					id: "apv_1",
					execution_id: "ex_1",
					node_id: "n1",
					tool: "send_mail",
					args: {},
					requested_at: "2026-12-15T10:00:00Z",
				},
			})}\n\n`,
		) +
		b.end();

	return [full, err, interrupt];
}
