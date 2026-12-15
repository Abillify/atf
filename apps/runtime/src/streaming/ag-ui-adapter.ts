// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * AG-UI event adapter (`src/streaming/ag-ui-adapter.ts`, ADR 0072).
 *
 * Pure translation between the Chat Completions SSE stream the engine
 * produces (post-PII-vault — the vault is a `GraphEngineService` decorator,
 * so whatever reaches this adapter is what the OpenAI streamer delivers) and
 * the AG-UI 1.0 event sequence:
 *
 *   RUN_STARTED → (TEXT_MESSAGE_* | REASONING_* | TOOL_CALL_* | CUSTOM)* →
 *   RUN_FINISHED
 *
 * with `RUN_ERROR` replacing the terminal event on failure. One event JSON
 * per SSE `data:` frame, LF endings, per the 1.0 HTTP+SSE binding; comments
 * from the upstream heartbeat pass through untouched (the binding tolerates
 * them), upstream `id:`/`event:` lines are dropped here — replay ids are the
 * route's own concern (ADR 0072, decision 7).
 *
 * The mapping (ADR 0072 decision 2):
 * - `delta.content` → `TEXT_MESSAGE_START`/`_CONTENT`/`_END`.
 * - `delta.reasoning_content` → `REASONING_START` + `REASONING_MESSAGE_*`
 *   framed by `REASONING_END`, keyed by the chunk id (one span per engine
 *   reasoning step). A reasoning step that is a tool-result details block
 *   (`<details type="tool_calls" …>`, what the engine emits when a
 *   server-side tool completes) is buffered whole and translated to
 *   `TOOL_CALL_START`/`_ARGS`/`_END`/`_RESULT` instead of reasoning text;
 *   an unparseable block falls back to reasoning content — content is never
 *   dropped.
 * - `delta.tool_calls[]` (caller-supplied tool passthrough) →
 *   `TOOL_CALL_START` (first frame carrying id + name), `TOOL_CALL_ARGS`
 *   (argument fragments), `TOOL_CALL_END` when the call is superseded or the
 *   run terminates.
 * - `sources` chunks → `CUSTOM` name `atf:citations` (value = the sources
 *   array, merged by `index` downstream like on the OpenAI stream).
 * - `event: atf.progress` frames → run state (ADR 0072 decision 2 + 6): the
 *   first frame establishes the state with `STATE_SNAPSHOT`, later ones update
 *   it with `STATE_DELTA` (RFC 6902 JSON Patch). The state carries only
 *   operational metadata — phase, task counters, coverage, ETA — never the
 *   free-text status line, which the engine already streams on the reasoning
 *   channel. That keeps `STATE_*` safe under `contentLogging: metadata-only`,
 *   where the restriction governs stored monitoring content, not delivery.
 * - `approval_required` (ADR 0060) → a synthesized `TOOL_CALL_*` sequence
 *   for the gated call plus `RUN_FINISHED` with
 *   `outcome: { type: "interrupt" }` (ADR 0072 decision 4). Capability
 *   links (`approve_url`/`deny_url`) deliberately do NOT travel in events —
 *   the decision stays with the approval API, where identity is verified.
 * - `approval_progress` → `CUSTOM` name `atf:approval_progress`
 *   (informational, never a decision).
 *
 * Holds no state beyond the event sequence and performs no I/O.
 */

/** The protocol line this server declares on RUN_STARTED (never echoed). */
export const AG_UI_PROTOCOL_VERSION = "1.0";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function frame(event: Record<string, unknown>): string {
	return `data: ${JSON.stringify(event)}\n\n`;
}

/** One RFC 6902 operation of a `STATE_DELTA` patch. */
interface JsonPatchOp {
	op: "add" | "remove" | "replace";
	path: string;
	value?: unknown;
}

/** JSON-Pointer escaping (RFC 6901). ATF state keys are plain field names, so
 *  this is a formality — applied anyway to stay a conformant patch. */
function escapePointer(key: string): string {
	return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

/**
 * A minimal RFC 6902 JSON Patch between two run-state objects (flat with at
 * most one nested record, which is what the harness progress payload is).
 * Equal values produce no operation, so a repeated progress frame stays quiet.
 */
function jsonPatch(
	prev: Record<string, unknown>,
	next: Record<string, unknown>,
): JsonPatchOp[] {
	const ops: JsonPatchOp[] = [];
	for (const [key, value] of Object.entries(next)) {
		const path = `/${escapePointer(key)}`;
		const before = prev[key];
		if (!(key in prev)) {
			ops.push({ op: "add", path, value });
		} else if (isRecord(before) && isRecord(value)) {
			for (const nested of jsonPatch(before, value)) {
				ops.push({ ...nested, path: `${path}${nested.path}` });
			}
		} else if (before !== value) {
			ops.push({ op: "replace", path, value });
		}
	}
	for (const key of Object.keys(prev)) {
		if (!(key in next))
			ops.push({ op: "remove", path: `/${escapePointer(key)}` });
	}
	return ops;
}

/** Reverse of the engine's attribute/body HTML escaping. */
function unescapeHtml(s: string): string {
	return s
		.replace(/&quot;/g, '"')
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&");
}

/**
 * Opening tag of the engine's tool-result details block
 * (`<details type="tool_calls" done="true" id="…" name="…" arguments="…">`,
 * rendered by `run-tool-callbacks.ts` when a server-side tool completes).
 */
const DETAILS_OPEN = '<details type="tool_calls"';
const DETAILS_CLOSE = "</details>";

/** One open passthrough tool call (`delta.tool_calls[]`), keyed by index. */
interface OpenToolCall {
	toolCallId: string;
}

/**
 * The `responseSchema` an AG-UI client renders for an approval interrupt
 * (ADR 0072 decision 4): approve/deny plus optional edited arguments. The
 * payload never decides the approval — the approval API does (decision 4).
 */
const APPROVAL_RESPONSE_SCHEMA = {
	type: "object",
	properties: {
		approved: { type: "boolean" },
		editedArgs: { type: "object", additionalProperties: true },
	},
	required: ["approved"],
	additionalProperties: false,
} as const;

/**
 * Stateful converter: feed it the raw SSE text of the chat pipeline, collect
 * the AG-UI SSE text that is ready to write. Terminal events (`RUN_FINISHED`,
 * `RUN_ERROR`) are emitted exactly once; everything after them is dropped.
 */
export class AgUiEventTranslator {
	private buffer = "";
	private started = false;
	private finished = false;
	/** Open text message, if a content delta stream is currently open. */
	private openTextId: string | undefined;
	/**
	 * Reasoning spans keyed by the upstream chunk id (the engine assigns one
	 * id per reasoning step). `messageId` is the open AG-UI reasoning message;
	 * `pending` is text held back as a possible details-marker prefix;
	 * `details` is a tool-result details block buffered until its close tag.
	 */
	private readonly reasoning = new Map<
		string,
		{ messageId?: string; pending?: string; details?: string }
	>();
	/** Open passthrough tool calls, keyed by the OpenAI delta index. */
	private readonly openToolCalls = new Map<number, OpenToolCall>();
	/** Tool calls already closed, so a repeat frame cannot reopen them. */
	private readonly closedToolCalls = new Set<string>();
	private usage: Record<string, unknown> | undefined;
	/**
	 * The run state the AG-UI stream has established so far (ADR 0072
	 * decision 2): operational progress only — phase, task counters,
	 * coverage, ETA — never free-text or prompt content (decision 6). The
	 * first `atf.progress` frame publishes it as a `STATE_SNAPSHOT`, later
	 * ones update it with a `STATE_DELTA` patch; an interrupt boundary
	 * re-sends the snapshot the spec requires there.
	 */
	private runState: Record<string, unknown> = {};

	constructor(
		private readonly threadId: string,
		private readonly runId: string,
	) {}

	/**
	 * The opening `RUN_STARTED` frame. The route calls this once the run was
	 * accepted (the inner pipeline answered 200 with an event stream) — errors
	 * before that point are plain HTTP status codes, never events.
	 */
	start(): string {
		if (this.started) return "";
		this.started = true;
		return frame({
			type: "RUN_STARTED",
			threadId: this.threadId,
			runId: this.runId,
			protocolVersion: AG_UI_PROTOCOL_VERSION,
		});
	}

	/**
	 * Whether a terminal event (`RUN_FINISHED`/`RUN_ERROR`) was emitted. The
	 * binding closes the response body after the terminal event; the route
	 * stops writing there but keeps the inner execution running (an approval
	 * interrupt stays pending on the approval API, ADR 0072 decision 4).
	 */
	get isFinished(): boolean {
		return this.finished;
	}

	/** Feeds raw upstream SSE text; returns the AG-UI SSE text that is ready. */
	push(text: string): string {
		// After a terminal event the run is over; the binding closes the body
		// there, so anything still arriving is dropped, never translated.
		if (this.finished) return "";
		this.buffer += text;
		let out = "";
		for (;;) {
			const end = this.buffer.indexOf("\n\n");
			if (end === -1) break;
			const raw = this.buffer.slice(0, end);
			this.buffer = this.buffer.slice(end + 2);
			out += this.handleFrame(raw);
			if (this.finished) break;
		}
		return out;
	}

	/**
	 * The upstream stream ended. A clean chat stream always terminates with
	 * `[DONE]`; reaching EOF without a terminal event means the transport died
	 * mid-run, which the binding reports as `RUN_ERROR` — a closed connection
	 * alone must never look like success.
	 */
	end(): string {
		let out = "";
		if (this.buffer.trim() !== "" && !this.finished) {
			out += this.handleFrame(this.buffer);
			this.buffer = "";
		}
		if (this.finished) return out;
		return out + this.fail("The run ended before it completed.");
	}

	/**
	 * A terminal `RUN_ERROR` (also used for upstream transport failures).
	 * Closes any open message/tool-call stream first so the sequence stays
	 * well-formed.
	 */
	fail(message: string, code?: string): string {
		if (this.finished) return "";
		this.finished = true;
		return (
			this.start() +
			this.closeAll() +
			frame({
				type: "RUN_ERROR",
				message,
				...(code !== undefined ? { code } : {}),
			})
		);
	}

	/**
	 * A `STATE_SNAPSHOT` carrying run state. The resume run of ADR 0072
	 * decision 4 uses this to report the approval state it re-attached to;
	 * the run is opened first so the sequence stays valid.
	 */
	stateSnapshot(snapshot: Record<string, unknown>): string {
		if (this.finished) return "";
		this.runState = snapshot;
		return this.start() + frame({ type: "STATE_SNAPSHOT", snapshot });
	}

	/**
	 * A `CUSTOM` event. ATF extras with no standard AG-UI event travel under
	 * the `atf:` name prefix (ADR 0072, decision 2); the resume run reports
	 * partial-quorum progress this way.
	 */
	customEvent(name: string, value: unknown): string {
		if (this.finished) return "";
		return this.start() + frame({ type: "CUSTOM", name, value });
	}

	/**
	 * A clean `RUN_FINISHED` for a run that ends without a chat stream — the
	 * resume run reports state, then finishes (ADR 0072, decision 4).
	 */
	finish(): string {
		return this.succeed();
	}

	/**
	 * Fold one harness progress payload into the run state and emit the AG-UI
	 * state event for it: `STATE_SNAPSHOT` while no state exists yet,
	 * `STATE_DELTA` (RFC 6902) afterwards. The free-text `message` is dropped
	 * (it already streams as reasoning content), and non-scalar extras are
	 * kept only when they are plain records — the state stays operational
	 * metadata (ADR 0072 decision 6). A payload that changes nothing emits
	 * nothing.
	 */
	private updateRunState(payload: Record<string, unknown>): string {
		const next: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(payload)) {
			if (key === "message") continue;
			if (
				value === null ||
				typeof value === "string" ||
				typeof value === "number" ||
				typeof value === "boolean"
			) {
				next[key] = value;
			} else if (isRecord(value)) {
				next[key] = { ...value };
			}
		}
		const hadState = Object.keys(this.runState).length > 0;
		if (!hadState) {
			this.runState = next;
			return this.start() + frame({ type: "STATE_SNAPSHOT", snapshot: next });
		}
		const patch = jsonPatch(this.runState, next);
		if (patch.length === 0) return "";
		this.runState = next;
		return this.start() + frame({ type: "STATE_DELTA", delta: patch });
	}

	private closeText(): string {
		if (this.openTextId === undefined) return "";
		const messageId = this.openTextId;
		this.openTextId = undefined;
		return frame({ type: "TEXT_MESSAGE_END", messageId });
	}

	/**
	 * Closes one reasoning span. A span that never got a message id (held-back
	 * marker text, or a details block whose close tag never arrived) is
	 * flushed as reasoning content — content is never dropped.
	 */
	private closeReasoning(chunkId: string): string {
		const state = this.reasoning.get(chunkId);
		if (state === undefined) return "";
		this.reasoning.delete(chunkId);
		const { messageId, pending, details } = state;
		if (messageId !== undefined) {
			return (
				frame({ type: "REASONING_MESSAGE_END", messageId }) +
				frame({ type: "REASONING_END", messageId })
			);
		}
		const leftover = details ?? pending;
		if (leftover === undefined || leftover === "") return "";
		const id = crypto.randomUUID();
		return (
			frame({ type: "REASONING_START", messageId: id }) +
			frame({
				type: "REASONING_MESSAGE_START",
				messageId: id,
				role: "reasoning",
			}) +
			frame({
				type: "REASONING_MESSAGE_CONTENT",
				messageId: id,
				delta: leftover,
			}) +
			frame({ type: "REASONING_MESSAGE_END", messageId: id }) +
			frame({ type: "REASONING_END", messageId: id })
		);
	}

	private closeAllReasoning(): string {
		let out = "";
		for (const chunkId of [...this.reasoning.keys()]) {
			out += this.closeReasoning(chunkId);
		}
		return out;
	}

	/** Closes one open passthrough tool call. */
	private closeToolCall(index: number): string {
		const open = this.openToolCalls.get(index);
		if (open === undefined) return "";
		this.openToolCalls.delete(index);
		this.closedToolCalls.add(open.toolCallId);
		return frame({ type: "TOOL_CALL_END", toolCallId: open.toolCallId });
	}

	private closeAllToolCalls(): string {
		let out = "";
		for (const index of [...this.openToolCalls.keys()]) {
			out += this.closeToolCall(index);
		}
		return out;
	}

	/** Closes every open stream so a terminal event follows a clean sequence. */
	private closeAll(): string {
		return (
			this.closeAllToolCalls() + this.closeAllReasoning() + this.closeText()
		);
	}

	private succeed(): string {
		if (this.finished) return "";
		this.finished = true;
		const usage = this.usage;
		return (
			this.start() +
			this.closeAll() +
			frame({
				type: "RUN_FINISHED",
				threadId: this.threadId,
				runId: this.runId,
				...(usage !== undefined ? { result: { usage } } : {}),
			})
		);
	}

	/** One upstream SSE frame (the text between `\n\n` separators). */
	private handleFrame(raw: string): string {
		// SSE comment frame (chat heartbeat `: keepalive`) — pass through as-is.
		if (raw.startsWith(":")) return `${raw}\n\n`;
		let event = "message";
		const dataLines: string[] = [];
		for (const line of raw.split("\n")) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			// `id:` lines belong to the upstream replay buffer; this transport
			// assigns its own ids when replay is wired (ADR 0072, decision 7).
			else if (line.startsWith("data:"))
				dataLines.push(line.slice(5).trimStart());
		}
		if (dataLines.length === 0) return "";
		const data = dataLines.join("\n");
		if (event === "atf.progress") {
			// Harness progress (opt-in on the chat stream) is the run state of
			// this stream (ADR 0072 decision 2): the first frame establishes it
			// as a STATE_SNAPSHOT, later ones patch it with a STATE_DELTA. Only
			// operational fields travel — the free-text `message` stays out, so
			// the state is safe under contentLogging=metadata-only (decision 6).
			let payload: unknown;
			try {
				payload = JSON.parse(data);
			} catch {
				return "";
			}
			if (!isRecord(payload)) return "";
			return this.updateRunState(payload);
		}
		if (event !== "message") return "";
		if (data === "[DONE]") return this.succeed();
		let chunk: unknown;
		try {
			chunk = JSON.parse(data);
		} catch {
			return "";
		}
		if (!isRecord(chunk)) return "";
		if (isRecord(chunk.error)) {
			const message =
				typeof chunk.error.message === "string"
					? chunk.error.message
					: "Execution failed.";
			return this.fail(message, "execution_error");
		}
		let out = "";
		if (isRecord(chunk.usage)) this.usage = chunk.usage;
		if (Array.isArray(chunk.sources) && chunk.sources.length > 0) {
			// Citations have no standard AG-UI event; they travel as CUSTOM
			// under the `atf:` prefix (ADR 0072, decision 2).
			out += this.start();
			out += frame({
				type: "CUSTOM",
				name: "atf:citations",
				value: chunk.sources,
			});
		}
		if (isRecord(chunk.approval_progress)) {
			// Quorum progress ("1 of 2", ADR 0060): informational only, never a
			// decision — the approval API decides (ADR 0072, decision 4).
			out += this.start();
			out += frame({
				type: "CUSTOM",
				name: "atf:approval_progress",
				value: chunk.approval_progress,
			});
		}
		const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
		const choice = isRecord(choices[0]) ? choices[0] : undefined;
		const delta =
			choice !== undefined && isRecord(choice.delta) ? choice.delta : {};
		if (
			typeof delta.reasoning_content === "string" &&
			delta.reasoning_content !== ""
		) {
			out += this.handleReasoning(
				typeof chunk.id === "string" ? chunk.id : "",
				delta.reasoning_content,
			);
		}
		if (Array.isArray(delta.tool_calls)) {
			for (const toolCall of delta.tool_calls) {
				if (isRecord(toolCall)) out += this.handleToolCallDelta(toolCall);
			}
		}
		if (typeof delta.content === "string" && delta.content !== "") {
			if (this.openTextId === undefined) {
				// The answer begins: the phase before it ends, so open reasoning
				// spans and passthrough tool calls close before the text starts.
				out += this.start();
				out += this.closeAllToolCalls();
				out += this.closeAllReasoning();
				this.openTextId = crypto.randomUUID();
				out += frame({
					type: "TEXT_MESSAGE_START",
					messageId: this.openTextId,
					role: "assistant",
				});
			}
			out += frame({
				type: "TEXT_MESSAGE_CONTENT",
				messageId: this.openTextId,
				delta: delta.content,
			});
		}
		if (isRecord(chunk.approval_required)) {
			out += this.handleApprovalRequired(chunk.approval_required);
		}
		return out;
	}

	/**
	 * One `delta.reasoning_content` fragment for one upstream chunk id.
	 * A span that starts with the engine's tool-result details marker is
	 * buffered whole and becomes a tool call; everything else streams as
	 * AG-UI reasoning.
	 */
	private handleReasoning(chunkId: string, text: string): string {
		const open = this.reasoning.get(chunkId);
		if (open === undefined) {
			if (text.startsWith(DETAILS_OPEN)) {
				this.reasoning.set(chunkId, { details: text });
				return this.completeDetails(chunkId);
			}
			if (DETAILS_OPEN.startsWith(text)) {
				// The whole fragment is still a possible marker prefix — hold it
				// back rather than mis-stream a tool block as thinking text.
				this.reasoning.set(chunkId, { pending: text });
				return "";
			}
			const messageId = crypto.randomUUID();
			this.reasoning.set(chunkId, { messageId });
			return (
				this.start() +
				frame({ type: "REASONING_START", messageId }) +
				frame({
					type: "REASONING_MESSAGE_START",
					messageId,
					role: "reasoning",
				}) +
				frame({ type: "REASONING_MESSAGE_CONTENT", messageId, delta: text })
			);
		}
		if (open.details !== undefined) {
			open.details += text;
			return this.completeDetails(chunkId);
		}
		if (open.pending !== undefined) {
			const combined = open.pending + text;
			open.pending = undefined;
			if (combined.startsWith(DETAILS_OPEN)) {
				open.details = combined;
				return this.completeDetails(chunkId);
			}
			if (DETAILS_OPEN.startsWith(combined)) {
				// Still a possible marker prefix — keep holding it back.
				open.pending = combined;
				return "";
			}
			const messageId = crypto.randomUUID();
			open.messageId = messageId;
			return (
				this.start() +
				frame({ type: "REASONING_START", messageId }) +
				frame({
					type: "REASONING_MESSAGE_START",
					messageId,
					role: "reasoning",
				}) +
				frame({ type: "REASONING_MESSAGE_CONTENT", messageId, delta: combined })
			);
		}
		if (open.messageId === undefined) return "";
		return frame({
			type: "REASONING_MESSAGE_CONTENT",
			messageId: open.messageId,
			delta: text,
		});
	}

	/**
	 * Emits the buffered details block as a tool call once its closing tag
	 * arrived; returns "" while the block is still incomplete.
	 */
	private completeDetails(chunkId: string): string {
		const state = this.reasoning.get(chunkId);
		const raw = state?.details;
		if (raw === undefined) return "";
		const closeIdx = raw.indexOf(DETAILS_CLOSE);
		if (closeIdx === -1) return "";
		const block = raw.slice(0, closeIdx);
		const rest = raw.slice(closeIdx + DETAILS_CLOSE.length);
		const openEnd = block.indexOf(">");
		if (openEnd === -1) {
			// Malformed opening tag: never drop content — stream the whole block
			// (and whatever followed it) as one complete reasoning span.
			this.reasoning.delete(chunkId);
			const messageId = crypto.randomUUID();
			return (
				frame({ type: "REASONING_START", messageId }) +
				frame({
					type: "REASONING_MESSAGE_START",
					messageId,
					role: "reasoning",
				}) +
				frame({
					type: "REASONING_MESSAGE_CONTENT",
					messageId,
					delta: raw,
				}) +
				frame({ type: "REASONING_MESSAGE_END", messageId }) +
				frame({ type: "REASONING_END", messageId })
			);
		}
		const attrs = block.slice(DETAILS_OPEN.length, openEnd);
		const attr = (name: string): string | undefined => {
			const m = new RegExp(`${name}="([^"]*)"`).exec(attrs);
			return m?.[1];
		};
		const toolCallId = attr("id") ?? crypto.randomUUID();
		const toolCallName = unescapeHtml(attr("name") ?? "tool");
		const args = unescapeHtml(attr("arguments") ?? "{}");
		let body = block
			.slice(openEnd + 1)
			.replace(/^\s*<summary>[\s\S]*?<\/summary>\n?/, "");
		body = unescapeHtml(body);
		if (body.endsWith("\n")) body = body.slice(0, -1);
		const out =
			this.start() +
			frame({ type: "TOOL_CALL_START", toolCallId, toolCallName }) +
			frame({ type: "TOOL_CALL_ARGS", toolCallId, delta: args }) +
			frame({ type: "TOOL_CALL_END", toolCallId }) +
			frame({
				type: "TOOL_CALL_RESULT",
				messageId: crypto.randomUUID(),
				toolCallId,
				role: "tool",
				content: body,
			});
		if (rest.trim() === "") {
			this.reasoning.delete(chunkId);
			return out;
		}
		const messageId = crypto.randomUUID();
		this.reasoning.set(chunkId, { messageId });
		return (
			out +
			frame({ type: "REASONING_START", messageId }) +
			frame({ type: "REASONING_MESSAGE_START", messageId, role: "reasoning" }) +
			frame({ type: "REASONING_MESSAGE_CONTENT", messageId, delta: rest })
		);
	}

	/**
	 * One `delta.tool_calls[]` fragment (caller-supplied tool passthrough).
	 * `TOOL_CALL_END` closes a call when a new one supersedes it at the same
	 * index or when the run terminates — the OpenAI delta format has no
	 * per-call end marker.
	 */
	private handleToolCallDelta(toolCall: Record<string, unknown>): string {
		const index = typeof toolCall.index === "number" ? toolCall.index : 0;
		const fn = isRecord(toolCall.function) ? toolCall.function : undefined;
		const name = typeof fn?.name === "string" ? fn.name : undefined;
		const args = typeof fn?.arguments === "string" ? fn.arguments : undefined;
		const id =
			typeof toolCall.id === "string" && toolCall.id !== ""
				? toolCall.id
				: undefined;
		let out = "";
		const open = this.openToolCalls.get(index);
		if (id !== undefined && id !== open?.toolCallId) {
			if (this.closedToolCalls.has(id)) return out;
			out += this.closeToolCall(index);
			if (name === undefined) return out; // TOOL_CALL_START requires the name
			out += this.start();
			out += frame({
				type: "TOOL_CALL_START",
				toolCallId: id,
				toolCallName: name,
			});
			this.openToolCalls.set(index, { toolCallId: id });
		}
		const current = this.openToolCalls.get(index);
		if (current === undefined) return out;
		if (args !== undefined && args !== "") {
			out += frame({
				type: "TOOL_CALL_ARGS",
				toolCallId: current.toolCallId,
				delta: args,
			});
		}
		return out;
	}

	/**
	 * `approval_required` (ADR 0060) ends the AG-UI run with an interrupt
	 * (ADR 0072, decision 4): the gated call is surfaced as a synthesized
	 * tool-call sequence, then the run finishes with
	 * `outcome: { type: "interrupt" }`. The interrupt id is the approval id,
	 * so a resume (ADR 0072 T04) or the approval API can reference it; the
	 * decide URLs deliberately do NOT travel in events — the decision needs
	 * the verified identity of the approval API, never an event payload.
	 */
	private handleApprovalRequired(ev: Record<string, unknown>): string {
		if (this.finished) return "";
		const id =
			typeof ev.id === "string" && ev.id !== "" ? ev.id : crypto.randomUUID();
		const tool =
			typeof ev.tool === "string" && ev.tool !== "" ? ev.tool : "tool";
		const args = isRecord(ev.args) ? ev.args : {};
		const metadata: Record<string, unknown> = {};
		if (typeof ev.execution_id === "string")
			metadata.atf_execution_id = ev.execution_id;
		if (typeof ev.node_id === "string") metadata.atf_node_id = ev.node_id;
		const usage = this.usage;
		this.finished = true;
		return (
			this.start() +
			this.closeAll() +
			frame({ type: "TOOL_CALL_START", toolCallId: id, toolCallName: tool }) +
			frame({
				type: "TOOL_CALL_ARGS",
				toolCallId: id,
				delta: JSON.stringify(args),
			}) +
			frame({ type: "TOOL_CALL_END", toolCallId: id }) +
			// The spec requires a state snapshot at an interrupt boundary: the
			// current run state (progress seen so far, ADR 0072 decision 2),
			// which is the empty object when no progress frame arrived yet.
			frame({ type: "STATE_SNAPSHOT", snapshot: this.runState }) +
			frame({
				type: "RUN_FINISHED",
				threadId: this.threadId,
				runId: this.runId,
				outcome: {
					type: "interrupt",
					interrupts: [
						{
							id,
							reason: "tool_call",
							toolCallId: id,
							message: `Approval required for tool "${tool}".`,
							responseSchema: APPROVAL_RESPONSE_SCHEMA,
							...(Object.keys(metadata).length > 0 ? { metadata } : {}),
						},
					],
				},
				...(usage !== undefined ? { result: { usage } } : {}),
			})
		);
	}
}
