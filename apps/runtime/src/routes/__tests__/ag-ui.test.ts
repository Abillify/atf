// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * AG-UI protocol endpoint (`POST /v1/ag-ui`, ADR 0072): RunAgentInput
 * translation (required fields, role mapping, fail-closed refusals), the
 * chunk-stream → AG-UI event adapter (RUN_STARTED / TEXT_MESSAGE_* /
 * RUN_FINISHED / RUN_ERROR), pre-run errors as HTTP status codes, and reuse
 * of the chat pipeline's identity and error answers.
 */
import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import type { GraphEngineService } from "../../graph/graph-engine.js";
import type { AuthContext } from "../../middleware/auth.js";
import { authMiddleware, TOKEN_KEY } from "../../middleware/auth.js";
import { AgUiEventTranslator } from "../../streaming/ag-ui-adapter.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import type { ChatCompletionChunk, ChatMessage } from "../../types/openai.js";
import {
	AgUiRequestError,
	agUiErrorEnvelope,
	translateRunInput,
} from "../ag-ui/translate.js";
import { createAgUiRouter } from "../ag-ui.js";
import { createChatRouter } from "../chat.js";

const FLOW: FlowDefinition = {
	id: "support",
	name: "Support",
	nodes: [{ id: "n1", type: "llm", label: "LLM" }],
	edges: [],
};

function registry(flows: FlowDefinition[] = [FLOW]): FlowRegistry {
	const map = new Map(flows.map((f) => [f.id, f]));
	return { get: (id) => map.get(id), list: () => [...map.values()] };
}

type OnChunk = (chunk: ChatCompletionChunk) => Promise<void>;
type OnDone = (usage: {
	prompt_tokens: number;
	completion_tokens: number;
	total_tokens: number;
}) => Promise<void>;

interface Seen {
	flowId?: string;
	messages?: ChatMessage[];
	ctx?: RequestContext;
}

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

/** One chunk as a raw SSE frame, for feeding the translator directly. */
function chunkFrame(delta: Record<string, unknown>): string {
	return `data: ${JSON.stringify(chunk(delta))}\n\n`;
}

function engine(
	seen: Seen,
	script?: (send: OnChunk, done: OnDone) => Promise<void>,
): GraphEngineService {
	return {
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
			flowId: string,
			messages: ChatMessage[],
			ctx: RequestContext,
			onChunk: OnChunk,
			onDone: OnDone,
		) => {
			seen.flowId = flowId;
			seen.messages = messages;
			seen.ctx = ctx;
			if (script !== undefined) {
				await script(onChunk, onDone);
				return;
			}
			await onChunk(chunk({ content: "Hello " }));
			await onChunk(chunk({ content: "there." }));
			await onDone({
				prompt_tokens: 11,
				completion_tokens: 4,
				total_tokens: 15,
			});
		},
	} as GraphEngineService;
}

function app(
	reg: FlowRegistry,
	eng: GraphEngineService,
	withAuth = false,
): Hono<AuthContext> {
	const a = new Hono<AuthContext>();
	if (withAuth) {
		a.use("/v1/*", authMiddleware(undefined, undefined));
	} else {
		a.use("*", async (ctx, next) => {
			ctx.set(TOKEN_KEY, "header.payload.sig");
			await next();
		});
	}
	const chat = createChatRouter(reg, eng);
	a.route("/", chat);
	a.route("/", createAgUiRouter(chat));
	return a;
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
	return new Request("http://localhost/v1/ag-ui", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

/** Minimal valid RunAgentInput for the fake flow. */
function runInput(
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		threadId: "thread-1",
		runId: "run-1",
		messages: [{ role: "user", content: "hi" }],
		forwardedProps: { model: "support" },
		...extra,
	};
}

/** Parse the AG-UI SSE body into the sequence of event JSONs. */
async function eventsOf(res: Response): Promise<Record<string, unknown>[]> {
	const text = await res.text();
	return parseEvents(text);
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

describe("translateRunInput", () => {
	it("maps threadId, runId, model and messages", () => {
		const { request, ignored } = translateRunInput(runInput());
		expect(request.model).toBe("support");
		expect(request.stream).toBe(true);
		expect(request.metadata?.conversation_id).toBe("thread-1");
		expect(request.metadata?.message_id).toBe("run-1");
		expect(request.messages).toEqual([{ role: "user", content: "hi" }]);
		expect(ignored).toEqual([]);
	});

	it("requires threadId and runId", () => {
		expect(() => translateRunInput({ ...runInput(), threadId: "" })).toThrow(
			AgUiRequestError,
		);
		expect(() => translateRunInput({ runId: "r", messages: [] })).toThrow(
			"threadId is required",
		);
		expect(() => translateRunInput({ threadId: "t", messages: [] })).toThrow(
			"runId is required",
		);
	});

	it("requires forwardedProps.model (AG-UI carries no model field)", () => {
		expect(() =>
			translateRunInput({ threadId: "t", runId: "r", messages: [] }),
		).toThrow("forwardedProps.model is required");
		expect(() =>
			translateRunInput({
				threadId: "t",
				runId: "r",
				messages: [],
				forwardedProps: null,
			}),
		).toThrow("forwardedProps.model is required");
	});

	it("requires messages as an array", () => {
		expect(() =>
			translateRunInput({
				threadId: "t",
				runId: "r",
				forwardedProps: { model: "m" },
			}),
		).toThrow("messages is required");
	});

	it("accepts the 1.x protocol line and refuses other majors", () => {
		expect(() =>
			translateRunInput(runInput({ protocolVersion: "1.0" })),
		).not.toThrow();
		expect(() =>
			translateRunInput(runInput({ protocolVersion: "1.4" })),
		).not.toThrow();
		expect(() =>
			translateRunInput(runInput({ protocolVersion: "2.0" })),
		).toThrow("Unsupported protocolVersion");
		expect(() =>
			translateRunInput(runInput({ protocolVersion: "nope" })),
		).toThrow("MAJOR.MINOR");
	});

	it("refuses resume runs until the interrupt flow exists", () => {
		expect(() =>
			translateRunInput(
				runInput({ resume: [{ interruptId: "i", status: "resolved" }] }),
			),
		).toThrow("resume runs are not supported yet");
	});

	it("maps developer to system and strips activity messages", () => {
		const { request, ignored } = translateRunInput(
			runInput({
				messages: [
					{ role: "developer", content: "Be brief." },
					{ role: "activity", content: "{}", activityType: "atf:test" },
					{ role: "user", content: "hi" },
				],
			}),
		);
		expect(request.messages).toEqual([
			{ role: "system", content: "Be brief." },
			{ role: "user", content: "hi" },
		]);
		expect(ignored).toEqual(["activity_messages"]);
	});

	it("maps assistant toolCalls and tool results", () => {
		const { request } = translateRunInput(
			runInput({
				messages: [
					{ role: "user", content: "weather?" },
					{
						role: "assistant",
						content: "",
						toolCalls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "weather", arguments: '{"city":"Berlin"}' },
							},
						],
					},
					{ role: "tool", toolCallId: "call_1", content: "12°C" },
				],
			}),
		);
		expect(request.messages[1]).toEqual({
			role: "assistant",
			content: "",
			tool_calls: [
				{
					id: "call_1",
					type: "function",
					function: { name: "weather", arguments: '{"city":"Berlin"}' },
				},
			],
		});
		expect(request.messages[2]).toEqual({
			role: "tool",
			content: "12°C",
			tool_call_id: "call_1",
		});
	});

	it("refuses a tool message without toolCallId", () => {
		expect(() =>
			translateRunInput(
				runInput({ messages: [{ role: "tool", content: "x" }] }),
			),
		).toThrow("toolCallId");
	});

	it("maps text and image content parts; refuses the rest fail-closed", () => {
		const { request } = translateRunInput(
			runInput({
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "look" },
							{
								type: "image",
								source: { type: "url", value: "https://example.test/a.png" },
							},
							{
								type: "image",
								source: { type: "data", value: "AAAA", mimeType: "image/png" },
							},
						],
					},
				],
			}),
		);
		expect(request.messages[0].content).toEqual([
			{ type: "text", text: "look" },
			{ type: "image_url", image_url: { url: "https://example.test/a.png" } },
			{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
		]);
		for (const kind of ["audio", "video", "document"]) {
			expect(() =>
				translateRunInput(
					runInput({ messages: [{ role: "user", content: [{ type: kind }] }] }),
				),
			).toThrow(kind);
		}
	});

	it("carries variables, context and extra forwardedProps; ignores state", () => {
		const { request, ignored } = translateRunInput(
			runInput({
				forwardedProps: {
					model: "support",
					variables: { tone: "formal" },
					tenant_hint: "x",
				},
				context: [{ description: "date", value: "2026-12-15" }],
				state: { anything: true },
			}),
		);
		expect(request.metadata?.variables).toEqual({ tone: "formal" });
		expect(request.metadata?.atf_context).toEqual([
			{ description: "date", value: "2026-12-15" },
		]);
		expect(request.metadata?.atf_forwarded_props).toEqual({ tenant_hint: "x" });
		expect(ignored).toEqual(["state"]);
	});

	it("maps frontend tools to OpenAI function tools", () => {
		const { request } = translateRunInput(
			runInput({
				tools: [
					{
						name: "lookup",
						description: "Find",
						parameters: { type: "object" },
					},
				],
			}),
		);
		expect(request.tools?.[0]).toEqual({
			type: "function",
			function: {
				name: "lookup",
				description: "Find",
				parameters: { type: "object" },
			},
		});
	});
});

describe("AgUiEventTranslator", () => {
	function feed(events: unknown[], done = true): string {
		const t = new AgUiEventTranslator("thread-1", "run-1");
		let out = t.start();
		for (const e of events) out += t.push(`data: ${JSON.stringify(e)}\n\n`);
		if (done) out += t.push("data: [DONE]\n\n");
		out += t.end();
		return out;
	}

	it("emits RUN_STARTED once, framing text and closing with RUN_FINISHED", () => {
		const text = feed([
			chunk({ content: "Hello " }),
			chunk({ content: "there." }),
			{
				id: "c",
				choices: [],
				usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
			},
		]);
		const events = parseEvents(text);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"RUN_FINISHED",
		]);
		expect(events[0]).toMatchObject({
			threadId: "thread-1",
			runId: "run-1",
			protocolVersion: "1.0",
		});
		expect(events[2]).toMatchObject({ delta: "Hello " });
		// The open/close pair shares one messageId; RUN_FINISHED carries usage.
		expect(events[1].messageId).toBe(events[4].messageId);
		expect(events[5]).toMatchObject({ result: { usage: { total_tokens: 5 } } });
	});

	it("turns an error chunk into RUN_ERROR and stops", () => {
		const text = feed([
			chunk({ content: "partial" }),
			{ error: { message: "boom", type: "execution_error" } },
			chunk({ content: "after" }),
		]);
		const events = parseEvents(text);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"RUN_ERROR",
		]);
		expect(events[4]).toMatchObject({
			message: "boom",
			code: "execution_error",
		});
	});

	it("reports EOF without [DONE] as RUN_ERROR — a closed stream is not success", () => {
		const text = feed([chunk({ content: "half" })], false);
		const events = parseEvents(text);
		expect(events[events.length - 1]?.type).toBe("RUN_ERROR");
	});

	it("passes heartbeat comments through and maps atf.progress to CUSTOM", () => {
		const t = new AgUiEventTranslator("t", "r");
		let out = t.start();
		out += t.push(": keepalive\n\n");
		out += t.push('event: atf.progress\ndata: {"phase":"planning"}\n\n');
		out += t.push('event: atf.other\ndata: {"x":1}\n\n');
		out += t.push("data: [DONE]\n\n");
		expect(out).toContain(": keepalive\n\n");
		const events = parseEvents(out);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"CUSTOM",
			"RUN_FINISHED",
		]);
		expect(events[1]).toMatchObject({
			name: "atf:progress",
			value: { phase: "planning" },
		});
	});

	it("drops upstream id: lines (replay ids belong to this transport)", () => {
		const t = new AgUiEventTranslator("t", "r");
		const out = t.start() + t.push("id: 7\ndata: [DONE]\n\n") + t.end();
		expect(out).not.toMatch(/^id: /m);
	});

	it("maps reasoning_content to a REASONING span framed by REASONING_END", () => {
		const text = feed([
			chunk({ reasoning_content: "thinking " }),
			chunk({ reasoning_content: "hard" }),
			chunk({ content: "answer" }),
		]);
		const events = parseEvents(text);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"REASONING_START",
			"REASONING_MESSAGE_START",
			"REASONING_MESSAGE_CONTENT",
			"REASONING_MESSAGE_CONTENT",
			"REASONING_MESSAGE_END",
			"REASONING_END",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"RUN_FINISHED",
		]);
		expect(events[2]).toMatchObject({ role: "reasoning" });
		// One span per reasoning step: all frames share one messageId.
		const ids = new Set(
			events
				.slice(1, 7)
				.map((e) => e.messageId)
				.filter((v) => typeof v === "string"),
		);
		expect(ids.size).toBe(1);
	});

	it("translates a tool-result details block into TOOL_CALL_* + RESULT", () => {
		const details =
			'<details type="tool_calls" done="true" id="call_9" name="lookup" arguments="{&quot;q&quot;:&quot;x&quot;}">\n' +
			"<summary>lookup (12ms)</summary>\nfound 3 rows\n</details>";
		const text = feed([
			chunk({ reasoning_content: details }),
			chunk({ content: "done" }),
		]);
		const events = parseEvents(text);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"TOOL_CALL_START",
			"TOOL_CALL_ARGS",
			"TOOL_CALL_END",
			"TOOL_CALL_RESULT",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"RUN_FINISHED",
		]);
		expect(events[1]).toMatchObject({
			toolCallId: "call_9",
			toolCallName: "lookup",
		});
		expect(events[2]).toMatchObject({
			toolCallId: "call_9",
			delta: '{"q":"x"}',
		});
		expect(events[4]).toMatchObject({
			toolCallId: "call_9",
			role: "tool",
			content: "found 3 rows",
		});
	});

	it("reassembles a details marker split across fragments", () => {
		const t = new AgUiEventTranslator("t", "r");
		let out = t.start();
		out += t.push(chunkFrame({ reasoning_content: '<details type="tool_' }));
		out += t.push(
			chunkFrame({
				reasoning_content:
					'calls" done="true" id="c1" name="t" arguments="{}">\n<summary>t (1ms)</summary>ok</details>',
			}),
		);
		out += t.push("data: [DONE]\n\n");
		out += t.end();
		const events = parseEvents(out);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"TOOL_CALL_START",
			"TOOL_CALL_ARGS",
			"TOOL_CALL_END",
			"TOOL_CALL_RESULT",
			"RUN_FINISHED",
		]);
	});

	it("never drops content: a details block without a close tag flushes as reasoning", () => {
		const t = new AgUiEventTranslator("t", "r");
		let out = t.start();
		out += t.push(
			chunkFrame({
				reasoning_content:
					'<details type="tool_calls" done="true" id="c1" name="t" arguments="{}">',
			}),
		);
		out += t.end();
		const events = parseEvents(out);
		const types = events.map((e) => e.type);
		expect(types).toContain("REASONING_MESSAGE_CONTENT");
		const content = events.find((e) => e.type === "REASONING_MESSAGE_CONTENT");
		expect(String(content?.delta)).toContain('<details type="tool_calls"');
	});

	it("maps delta.tool_calls passthrough to TOOL_CALL_START/ARGS/END", () => {
		const text = feed([
			chunk({
				tool_calls: [
					{
						index: 0,
						id: "call_1",
						type: "function",
						function: { name: "weather", arguments: "" },
					},
				],
			}),
			chunk({
				tool_calls: [
					{ index: 0, function: { arguments: '{"city":"Berlin"}' } },
				],
			}),
			chunk({ content: "sunny" }),
		]);
		const events = parseEvents(text);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"TOOL_CALL_START",
			"TOOL_CALL_ARGS",
			"TOOL_CALL_END",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"RUN_FINISHED",
		]);
		expect(events[1]).toMatchObject({
			toolCallId: "call_1",
			toolCallName: "weather",
		});
		expect(events[2]).toMatchObject({
			toolCallId: "call_1",
			delta: '{"city":"Berlin"}',
		});
	});

	it("maps sources chunks to CUSTOM atf:citations", () => {
		const sources = [{ index: 0, title: "Doc", url: "https://example.test/a" }];
		const text = feed([
			{ id: "c", choices: [], sources },
			chunk({ content: "x" }),
		]);
		const events = parseEvents(text);
		const custom = events.find((e) => e.type === "CUSTOM");
		expect(custom).toMatchObject({ name: "atf:citations", value: sources });
	});

	it("maps approval_progress to CUSTOM atf:approval_progress without deciding", () => {
		const progress = {
			id: "apv_1",
			execution_id: "ex_1",
			node_id: "n1",
			tool: "send_mail",
			needed: 2,
			received: 1,
			updated_at: "2026-12-15T10:00:00Z",
		};
		const text = feed([
			{ id: "c", choices: [], approval_progress: progress },
			chunk({ content: "x" }),
		]);
		const events = parseEvents(text);
		const custom = events.find((e) => e.type === "CUSTOM");
		expect(custom).toMatchObject({
			name: "atf:approval_progress",
			value: progress,
		});
		// Progress is informational: the run continues to a normal finish.
		expect(events[events.length - 1]?.type).toBe("RUN_FINISHED");
	});

	it("ends the run on approval_required with an interrupt outcome", () => {
		const required = {
			id: "apv_7",
			execution_id: "ex_1",
			node_id: "n1",
			tool: "send_mail",
			args: { to: "ops@example.test" },
			requested_at: "2026-12-15T10:00:00Z",
			approve_url: "https://atf.example.test/approvals/apv_7/approve",
		};
		const text = feed([
			chunk({ content: "waiting" }),
			{ id: "c", choices: [], approval_required: required },
			chunk({ content: "must not appear" }),
		]);
		const events = parseEvents(text);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"TOOL_CALL_START",
			"TOOL_CALL_ARGS",
			"TOOL_CALL_END",
			"STATE_SNAPSHOT",
			"RUN_FINISHED",
		]);
		expect(events[4]).toMatchObject({
			toolCallId: "apv_7",
			toolCallName: "send_mail",
		});
		expect(events[5]).toMatchObject({
			toolCallId: "apv_7",
			delta: '{"to":"ops@example.test"}',
		});
		const finished = events[8];
		expect(finished).toMatchObject({ threadId: "thread-1", runId: "run-1" });
		const outcome = finished?.outcome as Record<string, unknown>;
		expect(outcome.type).toBe("interrupt");
		const interrupts = outcome.interrupts as Record<string, unknown>[];
		expect(interrupts).toHaveLength(1);
		expect(interrupts[0]).toMatchObject({
			id: "apv_7",
			reason: "tool_call",
			toolCallId: "apv_7",
		});
		expect(JSON.stringify(interrupts[0])).not.toContain("approve_url");
		expect(JSON.stringify(interrupts[0])).not.toContain("atf.example.test");
	});

	it("isFinished stops the stream at the terminal event", () => {
		const t = new AgUiEventTranslator("t", "r");
		let out = t.start();
		out += t.push("data: [DONE]\n\n");
		expect(t.isFinished).toBe(true);
		out += t.push(chunkFrame({ content: "late" }));
		expect(out).not.toContain("late");
		expect(t.end()).toBe("");
	});
});

describe("POST /v1/ag-ui", () => {
	it("streams the AG-UI event sequence for a flow run", async () => {
		const seen: Seen = {};
		const res = await app(registry(), engine(seen)).fetch(post(runInput()));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		const events = await eventsOf(res);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_CONTENT",
			"TEXT_MESSAGE_END",
			"RUN_FINISHED",
		]);
		expect(events[0]).toMatchObject({
			type: "RUN_STARTED",
			threadId: "thread-1",
			runId: "run-1",
			protocolVersion: "1.0",
		});
		expect(events[events.length - 1]).toMatchObject({
			type: "RUN_FINISHED",
			threadId: "thread-1",
			runId: "run-1",
			result: {
				usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
			},
		});
		// The unchanged pipeline ran: flow selected via forwardedProps.model,
		// threadId threaded as the conversation id.
		expect(seen.flowId).toBe("support");
		expect(seen.ctx?.requestParams?.conversation_id).toBe("thread-1");
	});

	it("names ignored fields in a response header", async () => {
		const res = await app(registry(), engine({})).fetch(
			post(runInput({ state: { x: 1 } })),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("x-atf-ignored-fields")).toBe("state");
		await res.body?.cancel();
	});

	it("refuses a malformed RunAgentInput with 400 before any run starts", async () => {
		const seen: Seen = {};
		const res = await app(registry(), engine(seen)).fetch(
			post({ threadId: "t", runId: "r", messages: [] }),
		);
		expect(res.status).toBe(400);
		const body = (await res.json()) as {
			error: { type: string; message: string };
		};
		expect(body.error.type).toBe("invalid_request_error");
		expect(body.error.message).toContain("forwardedProps.model");
		expect(seen.flowId).toBeUndefined();
	});

	it("refuses invalid JSON with 400", async () => {
		const res = await app(registry(), engine({})).fetch(
			new Request("http://localhost/v1/ag-ui", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{",
			}),
		);
		expect(res.status).toBe(400);
	});

	it("maps a pipeline refusal to its HTTP status, not to an event", async () => {
		const res = await app(registry(), engine({})).fetch(
			post(runInput({ forwardedProps: { model: "nope" } })),
		);
		expect(res.status).toBe(404);
		const body = (await res.json()) as { error: { message: string } };
		expect(body.error.message).toContain("nope");
	});

	it("emits RUN_ERROR in-stream when the engine throws after the run started", async () => {
		const eng = engine({}, async (send) => {
			await send(chunk({ content: "par" }));
			throw new Error("engine exploded");
		});
		const res = await app(registry(), eng).fetch(post(runInput()));
		expect(res.status).toBe(200);
		const events = await eventsOf(res);
		const types = events.map((e) => e.type);
		expect(types[0]).toBe("RUN_STARTED");
		// The chat pipeline converts the throw into an error chunk; the adapter
		// must surface it as RUN_ERROR, never as RUN_FINISHED.
		expect(types).toContain("RUN_ERROR");
		expect(types).not.toContain("RUN_FINISHED");
	});

	it("authenticates through the shared /v1/* middleware", async () => {
		const res = await app(registry(), engine({}), true).fetch(post(runInput()));
		expect(res.status).toBe(401);
		const ok = await app(registry(), engine({}), true).fetch(
			post(runInput(), { authorization: "Bearer aaa.bbb.ccc" }),
		);
		expect(ok.status).toBe(200);
		await ok.body?.cancel();
	});
});

describe("agUiErrorEnvelope", () => {
	it("types refusals by status", () => {
		expect(
			(agUiErrorEnvelope(400, "x") as { error: { type: string } }).error.type,
		).toBe("invalid_request_error");
		expect(
			(agUiErrorEnvelope(429, "x") as { error: { type: string } }).error.type,
		).toBe("rate_limit_error");
		expect(
			(agUiErrorEnvelope(500, "x") as { error: { type: string } }).error.type,
		).toBe("api_error");
	});
});
