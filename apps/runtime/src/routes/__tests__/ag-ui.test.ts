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
import { emitHarnessProgress } from "../../graph/agent-harness/progress-event.js";
import type {
	ApprovalRegistry,
	PendingApproval,
	ResolvedApproval,
} from "../../graph/approval-gate.js";
import { approvalProgressBus } from "../../graph/approval-progress-bus.js";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import type { GraphEngineService } from "../../graph/graph-engine.js";
import {
	createPiiVault,
	InMemoryPiiVaultStore,
} from "../../graph/pii-vault.js";
import { withPiiVault } from "../../graph/pii-vault-engine.js";
import type { AuthContext } from "../../middleware/auth.js";
import {
	authMiddleware,
	CONTENT_LOGGING_KEY,
	TOKEN_KEY,
} from "../../middleware/auth.js";
import { AgUiEventTranslator } from "../../streaming/ag-ui-adapter.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import type { ChatCompletionChunk, ChatMessage } from "../../types/openai.js";
import type { AgUiNormalInputOut } from "../ag-ui/translate.js";
import {
	AgUiRequestError,
	agUiErrorEnvelope,
	translateRunInput,
} from "../ag-ui/translate.js";
import { createAgUiRouter } from "../ag-ui.js";
import { ownerKeyOf } from "../approvals-mine.js";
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
	approvalGate?: ApprovalRegistry,
	contentLogging?: "metadata-only",
	token = "header.payload.sig",
): Hono<AuthContext> {
	const a = new Hono<AuthContext>();
	if (withAuth) {
		a.use("/v1/*", authMiddleware(undefined, undefined));
	} else {
		a.use("*", async (ctx, next) => {
			ctx.set(TOKEN_KEY, token);
			if (contentLogging !== undefined) {
				ctx.set(CONTENT_LOGGING_KEY, contentLogging);
			}
			await next();
		});
	}
	const chat = createChatRouter(reg, eng);
	a.route("/", chat);
	a.route(
		"/",
		createAgUiRouter(chat, approvalGate !== undefined ? { approvalGate } : {}),
	);
	return a;
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
	return new Request("http://localhost/v1/ag-ui", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
}

/** Narrow a translated input to the normal (executing) run. */
function runOf(body: Record<string, unknown>): AgUiNormalInputOut {
	const out = translateRunInput(body);
	if (out.kind !== "run") throw new Error("expected a normal run");
	return out;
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

/**
 * Read the stream incrementally until one event matches `until`, then
 * disconnect (exercising the abort path). For streams that would otherwise
 * keep observing until the gate deadline.
 */
async function eventsUntil(
	res: Response,
	until: (event: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>[]> {
	const reader = res.body?.getReader();
	if (reader === undefined) throw new Error("expected a stream body");
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		text += decoder.decode(value, { stream: true });
		const events = parseEvents(text);
		if (events.some(until)) {
			await reader.cancel();
			return events;
		}
	}
	return parseEvents(text);
}

describe("translateRunInput", () => {
	it("maps threadId, runId, model and messages", () => {
		const { request, ignored } = runOf(runInput());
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

	it("translates a resume run without executing (ADR 0072 decision 4)", () => {
		const out = translateRunInput(
			runInput({
				resume: [
					{
						interruptId: "ap-1",
						status: "resolved",
						payload: { approved: true },
					},
				],
				messages: [{ role: "user", content: "ignored" }],
				tools: [{ name: "x" }],
				state: { a: 1 },
				context: [{ description: "d", value: "v" }],
			}),
		);
		expect(out.kind).toBe("resume");
		if (out.kind !== "resume") return;
		expect(out.threadId).toBe("thread-1");
		expect(out.runId).toBe("run-1");
		expect(out.resume).toEqual([
			{ interruptId: "ap-1", status: "resolved", payload: { approved: true } },
		]);
		expect(out.ignored).toEqual(["messages", "state", "tools", "context"]);
	});

	it("refuses malformed resume entries fail-closed", () => {
		expect(() => translateRunInput(runInput({ resume: [] }))).toThrow(
			"non-empty array",
		);
		expect(() =>
			translateRunInput(runInput({ resume: [{ status: "resolved" }] })),
		).toThrow("interruptId");
		expect(() =>
			translateRunInput(
				runInput({ resume: [{ interruptId: "i", status: "yep" }] }),
			),
		).toThrow("resolved");
		expect(() =>
			translateRunInput(
				runInput({
					resume: [
						{ interruptId: "i", status: "resolved" },
						{ interruptId: "i", status: "cancelled" },
					],
				}),
			),
		).toThrow("Duplicate");
	});

	it("a resume run needs no messages array", () => {
		const body = runInput({
			resume: [{ interruptId: "i", status: "cancelled" }],
		});
		delete body.messages;
		const out = translateRunInput(body);
		expect(out.kind).toBe("resume");
		expect(out.ignored).toEqual([]);
	});

	it("maps developer to system and strips activity messages", () => {
		const { request, ignored } = runOf(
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
		const { request } = runOf(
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
		const { request } = runOf(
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
		const { request, ignored } = runOf(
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
		const { request } = runOf(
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

	it("passes heartbeat comments through and maps atf.progress to state", () => {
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
			"STATE_SNAPSHOT",
			"RUN_FINISHED",
		]);
		expect(events[1]).toMatchObject({
			snapshot: { phase: "planning" },
		});
	});

	it("snapshots the first progress frame and patches later ones (T06)", () => {
		const t = new AgUiEventTranslator("t", "r");
		const out =
			t.start() +
			t.push(
				'event: atf.progress\ndata: {"phase":"planning","tasksDone":0,"tasksTotal":3,"message":"planning steps"}\n\n',
			) +
			t.push(
				'event: atf.progress\ndata: {"phase":"research","tasksDone":1,"tasksTotal":3,"coverage":{"covered":2,"total":5,"open":3}}\n\n',
			) +
			// Identical payload: no state change, no event.
			t.push(
				'event: atf.progress\ndata: {"phase":"research","tasksDone":1,"tasksTotal":3,"coverage":{"covered":2,"total":5,"open":3}}\n\n',
			) +
			t.push(
				'event: atf.progress\ndata: {"phase":"research","tasksDone":2,"tasksTotal":3,"coverage":{"covered":4,"total":5,"open":1}}\n\n',
			) +
			t.push("data: [DONE]\n\n");
		const events = parseEvents(out);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"STATE_SNAPSHOT",
			"STATE_DELTA",
			"STATE_DELTA",
			"RUN_FINISHED",
		]);
		// The free-text status line never enters the state (decision 6).
		expect(events[1]).toMatchObject({
			snapshot: { phase: "planning", tasksDone: 0, tasksTotal: 3 },
		});
		expect(JSON.stringify(events)).not.toContain("planning steps");
		const firstDelta = events[2]?.delta as Record<string, unknown>[];
		expect(firstDelta).toEqual(
			expect.arrayContaining([
				{ op: "replace", path: "/phase", value: "research" },
				{ op: "replace", path: "/tasksDone", value: 1 },
				{
					op: "add",
					path: "/coverage",
					value: { covered: 2, total: 5, open: 3 },
				},
			]),
		);
		// A nested change patches the leaf, not the whole coverage object.
		const secondDelta = events[3]?.delta as Record<string, unknown>[];
		expect(secondDelta).toEqual(
			expect.arrayContaining([
				{ op: "replace", path: "/tasksDone", value: 2 },
				{ op: "replace", path: "/coverage/covered", value: 4 },
				{ op: "replace", path: "/coverage/open", value: 1 },
			]),
		);
	});

	it("carries the run state into the interrupt-boundary snapshot", () => {
		const required = {
			id: "apv_8",
			execution_id: "ex_1",
			node_id: "n1",
			tool: "send_mail",
			args: { to: "ops@example.test" },
			requested_at: "2026-12-15T10:00:00Z",
		};
		const t = new AgUiEventTranslator("thread-1", "run-1");
		let out = t.start();
		out += t.push(
			'event: atf.progress\ndata: {"phase":"research","tasksDone":1,"tasksTotal":2}\n\n',
		);
		out += t.push(
			`data: ${JSON.stringify({ id: "c", choices: [], approval_required: required })}\n\n`,
		);
		const events = parseEvents(out);
		const snapshot = events.find((e) => e.type === "STATE_SNAPSHOT");
		// The boundary snapshot the spec requires carries the state accumulated
		// so far, not an empty object.
		expect(snapshot).toMatchObject({
			snapshot: { phase: "research", tasksDone: 1, tasksTotal: 2 },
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

	it("streams harness progress as STATE_SNAPSHOT/STATE_DELTA (T06)", async () => {
		// End to end through the chat pipeline: the engine emits structured
		// harness progress on the sink the streaming route registers for the
		// execution (opt-in via X-ATF-Progress, forwarded as a client header);
		// the adapter must surface it as run state, not as a CUSTOM event.
		const seen: Seen = {};
		const eng = engine(seen, async (send, done) => {
			const executionId = seen.ctx?.executionId;
			if (executionId === undefined) throw new Error("no execution id");
			emitHarnessProgress(executionId, {
				phase: "planning",
				tasksDone: 0,
				tasksTotal: 2,
				elapsedMs: 5,
				message: "planning the run",
			});
			await send(chunk({ content: "working" }));
			emitHarnessProgress(executionId, {
				phase: "research",
				tasksDone: 1,
				tasksTotal: 2,
				elapsedMs: 50,
			});
			await done({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
		});
		const res = await app(registry(), eng).fetch(
			post(runInput(), { "x-atf-progress": "1" }),
		);
		expect(res.status).toBe(200);
		const events = await eventsOf(res);
		const stateEvents = events.filter(
			(e) => e.type === "STATE_SNAPSHOT" || e.type === "STATE_DELTA",
		);
		expect(stateEvents.map((e) => e.type)).toEqual([
			"STATE_SNAPSHOT",
			"STATE_DELTA",
		]);
		expect(stateEvents[0]).toMatchObject({
			snapshot: { phase: "planning", tasksDone: 0, tasksTotal: 2 },
		});
		// The free-text status line stays out of the state (decision 6) even
		// though the same payload carried it.
		expect(JSON.stringify(stateEvents)).not.toContain("planning the run");
		// Progress never interrupts the answer sequence.
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"STATE_SNAPSHOT",
			"TEXT_MESSAGE_START",
			"TEXT_MESSAGE_CONTENT",
			"STATE_DELTA",
			"TEXT_MESSAGE_END",
			"RUN_FINISHED",
		]);
	});

	it("delivers answer text unchanged under contentLogging=metadata-only (T06)", async () => {
		// ADR 0072 decision 6: the mode restricts what monitoring STORES, not
		// what the authenticated client receives. The AG-UI stream must be
		// identical to the default-mode stream, including text delivery.
		const res = await app(
			registry(),
			engine({}),
			false,
			undefined,
			"metadata-only",
		).fetch(post(runInput()));
		expect(res.status).toBe(200);
		const events = await eventsOf(res);
		const text = events
			.filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
			.map((e) => String(e.delta ?? ""))
			.join("");
		expect(text).toBe("Hello there.");
		expect(events[events.length - 1]?.type).toBe("RUN_FINISHED");
	});
});

describe("PII vault placement relative to the AG-UI adapter", () => {
	// The vault decorates the engine once in bootstrap (`index.ts`), so the
	// AG-UI adapter consumes the SAME detokenized chunk stream the OpenAI SSE
	// route does — restoration happens before the adapter, never inside it.
	// These tests wire the real decorator (and a real in-memory vault) around
	// the fake engine and assert no placeholder ever reaches an AG-UI event.

	const EMAIL = "jane@example.com";

	/** The AG-UI app backed by `withPiiVault(fakeEngine, realVault)`. The fake
	 *  engine echoes the (tokenized) prompt back, optionally split at a fixed
	 *  offset so a placeholder lands across two chunks. */
	function vaultedApp(
		capture: { received?: ChatMessage[] },
		splitAt: number | null = null,
	): Hono<AuthContext> {
		const vault = createPiiVault(new InMemoryPiiVaultStore(), {
			enabled: true,
		});
		if (vault === undefined) throw new Error("expected the vault enabled");
		const inner = {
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
				_flowId: string,
				messages: ChatMessage[],
				_ctx: RequestContext,
				onChunk: OnChunk,
				onDone: OnDone,
			) => {
				capture.received = messages;
				const full = `reply: ${String(messages[0]?.content ?? "")}`;
				if (splitAt === null) {
					await onChunk(chunk({ content: full }));
				} else {
					await onChunk(chunk({ content: full.slice(0, splitAt) }));
					await onChunk(chunk({ content: full.slice(splitAt) }));
				}
				await onDone({
					prompt_tokens: 1,
					completion_tokens: 1,
					total_tokens: 2,
				});
			},
		} as unknown as GraphEngineService;
		return app(registry(), withPiiVault(inner, vault));
	}

	function textOf(events: Record<string, unknown>[]): string {
		return events
			.filter((e) => e.type === "TEXT_MESSAGE_CONTENT")
			.map((e) => String(e.delta ?? ""))
			.join("");
	}

	it("delivers restored values in AG-UI frames, never placeholders", async () => {
		const capture: { received?: ChatMessage[] } = {};
		const res = await vaultedApp(capture).fetch(
			post(
				runInput({
					messages: [{ role: "user", content: `mail ${EMAIL}` }],
				}),
			),
		);
		expect(res.status).toBe(200);
		// Ingress: the raw engine only ever sees the tokenized prompt.
		const sent = String(capture.received?.[0]?.content ?? "");
		expect(sent).not.toContain(EMAIL);
		expect(sent).toMatch(/\[\[PII:[A-Z_]+:[a-f0-9]{16}\]\]/);
		const events = await eventsOf(res);
		expect(textOf(events)).toBe(`reply: mail ${EMAIL}`);
		// No placeholder may appear in ANY event of the stream — including
		// snapshots, tool frames and the RUN_FINISHED result.
		expect(JSON.stringify(events)).not.toContain("[[PII:");
	});

	it("restores a placeholder split across two AG-UI content frames", async () => {
		const capture: { received?: ChatMessage[] } = {};
		// "reply: mail " is 12 characters; splitting at 15 cuts through the
		// `[[PII:` token, so the streaming-safe detokenizer must buffer the
		// partial token and still restore it before the adapter sees it.
		const res = await vaultedApp(capture, 15).fetch(
			post(
				runInput({
					messages: [{ role: "user", content: `mail ${EMAIL}` }],
				}),
			),
		);
		const events = await eventsOf(res);
		expect(textOf(events)).toBe(`reply: mail ${EMAIL}`);
		expect(JSON.stringify(events)).not.toContain("[[PII:");
	});

	it("matches the OpenAI SSE answer for the same vaulted engine", async () => {
		// One decorated engine behind both routes: the AG-UI text must equal
		// the OpenAI SSE delta text — the adapter sits after restoration, at
		// the same position as the OpenAI SSE serializer.
		const a = vaultedApp({});
		const aguiRes = await a.fetch(
			post(
				runInput({
					messages: [{ role: "user", content: `mail ${EMAIL}` }],
				}),
			),
		);
		const aguiText = textOf(await eventsOf(aguiRes));
		const openaiRes = await a.fetch(
			new Request("http://localhost/v1/chat/completions", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "support",
					messages: [{ role: "user", content: `mail ${EMAIL}` }],
					stream: true,
				}),
			}),
		);
		expect(openaiRes.status).toBe(200);
		const openaiText = (await openaiRes.text())
			.split("\n\n")
			.flatMap((block) =>
				block.split("\n").filter((l) => l.startsWith("data:")),
			)
			.map((l) => l.slice(5).trimStart())
			.filter((d) => d !== "" && d !== "[DONE]")
			.map((d) => {
				const parsed = JSON.parse(d) as {
					choices?: { delta?: { content?: string } }[];
				};
				return parsed.choices?.[0]?.delta?.content ?? "";
			})
			.join("");
		expect(aguiText).toBe(openaiText);
		expect(aguiText).toBe(`reply: mail ${EMAIL}`);
	});
});

/**
 * A caller-scoped approval registry stub for resume runs. Only the reads the
 * resume route performs are implemented; every deciding method is a spy that
 * must never be called (ADR 0072 decision 4).
 */
interface FakeGate {
	gate: ApprovalRegistry;
	calls: { submitDecision: number; resolve: number };
}

function fakeGate(
	pendings: PendingApproval[],
	resolved: Map<string, ResolvedApproval>,
	timeoutMs = 200,
): FakeGate {
	const calls = { submitDecision: 0, resolve: 0 };
	const gate: ApprovalRegistry = {
		enabled: true,
		globalPatterns: [],
		timeoutMs,
		requires: () => true,
		request: async () => {
			throw new Error("unused");
		},
		resolve: () => {
			calls.resolve++;
			return false;
		},
		submitDecision: async () => {
			calls.submitDecision++;
			return { status: "unknown" };
		},
		listPending: () => pendings,
		listResolved: () => [...resolved.values()],
		getResolved: (id) => resolved.get(id),
	};
	return { gate, calls };
}

function pendingApproval(
	overrides: Partial<PendingApproval> = {},
): PendingApproval {
	return {
		id: "ap-1",
		executionId: "exec-1",
		nodeId: "n1",
		tool: "crm/cancel_booking",
		args: { booking_id: "B-1" },
		requestedAt: new Date().toISOString(),
		ownerKey: ownerKeyOf("header.payload.sig"),
		...overrides,
	};
}

function resumeBody(interruptId: string, payload: unknown = undefined) {
	return runInput({
		resume: [
			{
				interruptId,
				status: "resolved",
				...(payload === undefined ? {} : { payload }),
			},
		],
	});
}

describe("POST /v1/ag-ui resume runs (ADR 0072 decision 4)", () => {
	it("refuses resume runs with 409 when the approval gate is disabled", async () => {
		const res = await app(registry(), engine({})).fetch(
			post(resumeBody("ap-1")),
		);
		expect(res.status).toBe(409);
		const body = (await res.json()) as { error: { message: string } };
		expect(body.error.message).toContain("approval gate");
	});

	it("streams the pending state and finishes without deciding", async () => {
		const p = pendingApproval();
		const { gate, calls } = fakeGate([p], new Map());
		const seen: Seen = {};
		const res = await app(registry(), engine(seen), false, gate).fetch(
			post(resumeBody("ap-1", { approved: true, note: "ok" })),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		// A still-pending approval keeps the stream observing until the gate's
		// own deadline; read the first snapshot and disconnect (which also
		// exercises the abort path). The RUN_FINISHED path is covered by the
		// settled tests below.
		const events = await eventsUntil(res, (e) => e.type === "STATE_SNAPSHOT");
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"STATE_SNAPSHOT",
		]);
		expect(events[1]).toMatchObject({
			type: "STATE_SNAPSHOT",
			snapshot: {
				atf: {
					resume: [
						{
							interrupt_id: "ap-1",
							status: "pending",
							tool: "crm/cancel_booking",
							args: { booking_id: "B-1" },
							quorum: { needed: 1, received: 0 },
						},
					],
				},
			},
		});
		// The run never touched the execution pipeline, and the payload that
		// looks like a decision decided nothing (ADR 0072 decision 4).
		expect(seen.flowId).toBeUndefined();
		expect(calls.submitDecision).toBe(0);
		expect(calls.resolve).toBe(0);
	});

	it("reports a settled approval and ends the stream", async () => {
		const resolved = new Map<string, ResolvedApproval>([
			[
				"ap-9",
				{
					id: "ap-9",
					approved: true,
					tool: "crm/cancel_booking",
					ownerKey: ownerKeyOf("header.payload.sig"),
					requestedAt: "2026-12-15T10:00:00.000Z",
					decidedAt: "2026-12-15T10:00:05.000Z",
				},
			],
		]);
		const { gate, calls } = fakeGate([], resolved);
		const res = await app(registry(), engine({}), false, gate).fetch(
			post(resumeBody("ap-9")),
		);
		expect(res.status).toBe(200);
		const events = await eventsOf(res);
		expect(events.map((e) => e.type)).toEqual([
			"RUN_STARTED",
			"STATE_SNAPSHOT",
			"RUN_FINISHED",
		]);
		expect(events[1]).toMatchObject({
			snapshot: {
				atf: {
					resume: [
						{
							interrupt_id: "ap-9",
							status: "approved",
							decided_at: "2026-12-15T10:00:05.000Z",
						},
					],
				},
			},
		});
		expect(calls.submitDecision).toBe(0);
	});

	it("re-observes a pending approval until the approval API settles it", async () => {
		const p = pendingApproval();
		const pendings = [p];
		const resolved = new Map<string, ResolvedApproval>();
		const { gate, calls } = fakeGate(pendings, resolved, 50);
		// Settle through the resolved log only — the resume stream must notice
		// by polling, exactly as a decision made on the approval API would.
		const settle = setTimeout(() => {
			pendings.length = 0;
			resolved.set("ap-1", {
				id: "ap-1",
				approved: false,
				timedOut: true,
				ownerKey: ownerKeyOf("header.payload.sig"),
				decidedAt: "2026-12-15T10:01:00.000Z",
			});
		}, 60);
		const res = await app(registry(), engine({}), false, gate).fetch(
			post(resumeBody("ap-1")),
		);
		const events = await eventsOf(res);
		clearTimeout(settle);
		const snapshots = events.filter((e) => e.type === "STATE_SNAPSHOT");
		expect(snapshots.length).toBeGreaterThan(1);
		expect(snapshots[0]).toMatchObject({
			snapshot: { atf: { resume: [{ status: "pending" }] } },
		});
		expect(snapshots[snapshots.length - 1]).toMatchObject({
			snapshot: {
				atf: {
					resume: [
						{
							interrupt_id: "ap-1",
							status: "denied",
							timed_out: true,
						},
					],
				},
			},
		});
		expect(events[events.length - 1].type).toBe("RUN_FINISHED");
		expect(calls.submitDecision).toBe(0);
	});

	it("pushes partial-quorum progress from the approval progress bus", async () => {
		const p = pendingApproval({
			rule: { approvers: { min: 2 }, scopes: [] },
			ownerSubject: "subject:requester",
		});
		const { gate } = fakeGate([p], new Map(), 400);
		const res = await app(registry(), engine({}), false, gate).fetch(
			post(resumeBody("ap-1")),
		);
		// Consume until the first snapshot: the emitter is registered before
		// that write, so the vote admitted afterwards cannot be missed.
		const reader = res.body?.getReader();
		if (reader === undefined) throw new Error("expected a stream body");
		const decoder = new TextDecoder();
		let text = "";
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
			if (text.includes("STATE_SNAPSHOT")) break;
		}
		// A vote admitted elsewhere for this execution must reach this stream.
		approvalProgressBus.emit(p, { received: 1, needed: 2 });
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
			if (text.includes("atf:approval_progress")) {
				await reader.cancel();
				break;
			}
		}
		const events = parseEvents(text);
		const progress = events.filter(
			(e) => e.type === "CUSTOM" && e.name === "atf:approval_progress",
		);
		expect(progress.length).toBe(1);
		expect(progress[0]?.value).toEqual({
			id: "ap-1",
			received: 1,
			needed: 2,
		});
	});

	it("answers 404 identically for unknown and foreign approvals", async () => {
		const foreign = pendingApproval({
			id: "ap-other",
			ownerKey: ownerKeyOf("someone.elses.token"),
		});
		const { gate } = fakeGate([foreign], new Map());
		const testApp = app(registry(), engine({}), false, gate);
		const unknown = await testApp.fetch(post(resumeBody("ap-nope")));
		const other = await testApp.fetch(post(resumeBody("ap-other")));
		expect(unknown.status).toBe(404);
		expect(other.status).toBe(404);
		// One indistinguishable answer: the resume path cannot probe.
		expect(await unknown.json()).toEqual(await other.json());
	});

	it("requires authentication before observing anything", async () => {
		const { gate } = fakeGate([pendingApproval()], new Map());
		const res = await app(registry(), engine({}), true, gate).fetch(
			post(resumeBody("ap-1")),
		);
		expect(res.status).toBe(401);
	});
});

describe("POST /v1/ag-ui stream replay (ADR 0072 decision 7)", () => {
	/** Parse SSE text into (id, event) pairs, keeping the `id:` lines. */
	function framesOf(
		text: string,
	): Array<{ id: number; event: Record<string, unknown> }> {
		const out: Array<{ id: number; event: Record<string, unknown> }> = [];
		for (const block of text.split("\n\n")) {
			if (block === "" || block.startsWith(":")) continue;
			const lines = block.split("\n");
			const idLine = lines.find((l) => l.startsWith("id:"));
			const dataLines = lines
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).trimStart());
			if (dataLines.length === 0) continue;
			out.push({
				id: Number.parseInt(idLine?.slice(3).trim() ?? "-1", 10),
				event: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
			});
		}
		return out;
	}

	/** A script engine counting executions. */
	function countingEngine(
		count: { runs: number },
		script: (send: OnChunk, done: OnDone) => Promise<void>,
	): GraphEngineService {
		return engine({}, async (send, done) => {
			count.runs += 1;
			await script(send, done);
		});
	}

	it("labels every event frame with a sequential replay id", async () => {
		const res = await app(registry(), engine({})).fetch(post(runInput()));
		expect(res.status).toBe(200);
		const frames = framesOf(await res.text());
		expect(frames.length).toBeGreaterThan(3);
		// Every data frame carries an id, strictly 1..N in order.
		expect(frames.map((f) => f.id)).toEqual(
			frames.map((_, i) => i + 1),
		);
		expect(frames[0]?.event.type).toBe("RUN_STARTED");
		expect(frames[frames.length - 1]?.event.type).toBe("RUN_FINISHED");
	});

	it("replays the tail after Last-Event-ID without re-executing", async () => {
		const count = { runs: 0 };
		const a = app(
			registry(),
			countingEngine(count, async (send, done) => {
				await send(chunk({ content: "alpha " }));
				await send(chunk({ content: "beta" }));
				await done({
					prompt_tokens: 2,
					completion_tokens: 2,
					total_tokens: 4,
				});
			}),
		);
		const first = await a.fetch(post(runInput()));
		const frames = framesOf(await first.text());
		const lastId = frames[frames.length - 1]?.id ?? 0;
		// Reconnect claiming to have seen everything but the last two frames.
		const again = await a.fetch(
			post(runInput(), { "Last-Event-ID": String(lastId - 2) }),
		);
		expect(again.status).toBe(200);
		const tail = framesOf(await again.text());
		expect(tail.map((f) => f.id)).toEqual([lastId - 1, lastId]);
		// Byte-identical payloads to what the original connection saw.
		expect(tail.map((f) => JSON.stringify(f.event))).toEqual(
			frames.slice(-2).map((f) => JSON.stringify(f.event)),
		);
		// The replay served frames — it started no second execution.
		expect(count.runs).toBe(1);
	});

	it("ends an up-to-date reconnect immediately with an empty stream", async () => {
		const count = { runs: 0 };
		const a = app(
			registry(),
			countingEngine(count, async (send, done) => {
				await send(chunk({ content: "done already" }));
				await done({
					prompt_tokens: 1,
					completion_tokens: 1,
					total_tokens: 2,
				});
			}),
		);
		const first = await a.fetch(post(runInput()));
		const frames = framesOf(await first.text());
		const lastId = frames[frames.length - 1]?.id ?? 0;
		// The client claims to have seen everything: the sealed buffer yields no
		// frames and the stream ends at once — it must not hang or re-execute.
		const again = await a.fetch(
			post(runInput(), { "Last-Event-ID": String(lastId) }),
		);
		expect(again.status).toBe(200);
		expect(framesOf(await again.text())).toEqual([]);
		expect(count.runs).toBe(1);
	});

	it("replays the whole stream from Last-Event-ID: 0", async () => {
		const count = { runs: 0 };
		const a = app(
			registry(),
			countingEngine(count, async (send, done) => {
				await send(chunk({ content: "hello" }));
				await done({
					prompt_tokens: 1,
					completion_tokens: 1,
					total_tokens: 2,
				});
			}),
		);
		const first = await a.fetch(post(runInput()));
		const frames = framesOf(await first.text());
		// The query parameter form (chat parity): it travels in the URL.
		const again = await a.fetch(
			new Request("http://localhost/v1/ag-ui?lastEventId=0", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(runInput()),
			}),
		);
		const replayed = framesOf(await again.text());
		expect(replayed.map((f) => JSON.stringify(f.event))).toEqual(
			frames.map((f) => JSON.stringify(f.event)),
		);
		expect(count.runs).toBe(1);
	});

	it("starts a fresh run when no buffer matches (stock client, expired window)", async () => {
		const count = { runs: 0 };
		const a = app(
			registry(),
			countingEngine(count, async (send, done) => {
				await send(chunk({ content: "x" }));
				await done({
					prompt_tokens: 1,
					completion_tokens: 1,
					total_tokens: 2,
				});
			}),
		);
		// A different runId → no buffer for that key → ordinary run.
		const res = await a.fetch(
			post(runInput({ runId: "never-streamed" }), {
				"Last-Event-ID": "7",
			}),
		);
		expect(res.status).toBe(200);
		const frames = framesOf(await res.text());
		expect(frames[0]?.event.type).toBe("RUN_STARTED");
		expect(frames[0]?.id).toBe(1);
		expect(count.runs).toBe(1);
	});

	it("ignores a malformed Last-Event-ID (additive extension, never a 400)", async () => {
		const count = { runs: 0 };
		const a = app(
			registry(),
			countingEngine(count, async (send, done) => {
				await send(chunk({ content: "x" }));
				await done({
					prompt_tokens: 1,
					completion_tokens: 1,
					total_tokens: 2,
				});
			}),
		);
		const res = await a.fetch(
			post(runInput(), { "Last-Event-ID": "not-a-number" }),
		);
		expect(res.status).toBe(200);
		const frames = framesOf(await res.text());
		expect(frames[0]?.event.type).toBe("RUN_STARTED");
		expect(count.runs).toBe(1);
	});

	it("never replays one caller's stream to another caller", async () => {
		const count = { runs: 0 };
		const chat = createChatRouter(
			registry(),
			countingEngine(count, async (send, done) => {
				await send(chunk({ content: "secret answer" }));
				await done({
					prompt_tokens: 1,
					completion_tokens: 1,
					total_tokens: 2,
				});
			}),
		);
		// Token comes from a test header so two different callers hit one app.
		const a = new Hono<AuthContext>();
		a.use("*", async (c, next) => {
			c.set(TOKEN_KEY, c.req.header("x-test-token") ?? "");
			await next();
		});
		a.route("/", chat);
		a.route("/", createAgUiRouter(chat));
		const first = await a.fetch(
			post(runInput(), { "x-test-token": "caller-a" }),
		);
		const frames = framesOf(await first.text());
		const lastId = frames[frames.length - 1]?.id ?? 0;
		// Caller B replays the same (threadId, runId) with a valid-looking id.
		const other = await a.fetch(
			post(runInput(), {
				"Last-Event-ID": String(Math.max(lastId - 2, 0)),
				"x-test-token": "caller-b",
			}),
		);
		expect(other.status).toBe(200);
		// B got a fresh execution of its own request, not A's recorded stream:
		// the replay key binds the verified caller.
		expect(count.runs).toBe(2);
		const bFrames = framesOf(await other.text());
		expect(bFrames[0]?.event.type).toBe("RUN_STARTED");
		expect(bFrames[0]?.id).toBe(1);
	});

	it("tails a still-running execution from the reconnect point", async () => {
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const count = { runs: 0 };
		const a = app(
			registry(),
			countingEngine(count, async (send, done) => {
				await send(chunk({ content: "one" }));
				await blocked;
				await send(chunk({ content: "two" }));
				await done({
					prompt_tokens: 2,
					completion_tokens: 2,
					total_tokens: 4,
				});
			}),
		);
		// Fire the original run and consume its body concurrently (a stream
		// without a reader would stall on backpressure); the stream callback
		// records frames into the replay buffer as the engine produces them.
		const first = await a.fetch(post(runInput()));
		const firstText = first.text();
		// Reconnect claiming only RUN_STARTED. The run is still blocked, so the
		// replay stream must wait on the buffer, not end and not re-execute.
		const res = await a.fetch(post(runInput(), { "Last-Event-ID": "1" }));
		expect(res.status).toBe(200);
		release();
		const replayed = framesOf(await res.text());
		const firstFrames = framesOf(await firstText);
		const lastId = firstFrames[firstFrames.length - 1]?.id ?? 0;
		// The reconnect received every frame after id 1, in order, exactly once,
		// including the ones produced after it connected (live tail).
		expect(replayed.map((f) => f.id)).toEqual(
			Array.from({ length: lastId - 1 }, (_, i) => i + 2),
		);
		expect(replayed.map((f) => JSON.stringify(f.event))).toEqual(
			firstFrames.slice(1).map((f) => JSON.stringify(f.event)),
		);
		expect(count.runs).toBe(1);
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
