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
 *   RUN_STARTED → (TEXT_MESSAGE_START → TEXT_MESSAGE_CONTENT* →
 *   TEXT_MESSAGE_END)* → RUN_FINISHED
 *
 * with `RUN_ERROR` replacing the terminal event on failure. One event JSON
 * per SSE `data:` frame, LF endings, per the 1.0 HTTP+SSE binding; comments
 * from the upstream heartbeat pass through untouched (the binding tolerates
 * them), upstream `id:`/`event:` lines are dropped here — replay ids are the
 * route's own concern (ADR 0072, decision 7).
 *
 * Tool-call, reasoning, citation, state and approval frames are mapped by
 * later WS-17 tasks; until then they are ignored, which the binding permits
 * (a consumer may skip events it does not handle).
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
	private usage: Record<string, unknown> | undefined;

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
	 * Closes any open text message first so the sequence stays well-formed.
	 */
	fail(message: string, code?: string): string {
		if (this.finished) return "";
		this.finished = true;
		return (
			this.start() +
			this.closeText() +
			frame({
				type: "RUN_ERROR",
				message,
				...(code !== undefined ? { code } : {}),
			})
		);
	}

	private closeText(): string {
		if (this.openTextId === undefined) return "";
		const messageId = this.openTextId;
		this.openTextId = undefined;
		return frame({ type: "TEXT_MESSAGE_END", messageId });
	}

	private succeed(): string {
		if (this.finished) return "";
		this.finished = true;
		const usage = this.usage;
		return (
			this.start() +
			this.closeText() +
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
		const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
		const choice = isRecord(choices[0]) ? choices[0] : undefined;
		const delta =
			choice !== undefined && isRecord(choice.delta) ? choice.delta : {};
		if (typeof delta.content === "string" && delta.content !== "") {
			if (this.openTextId === undefined) {
				this.openTextId = crypto.randomUUID();
				out += this.start();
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
		// reasoning_content, tool_calls, sources, approval_required and
		// approval_progress frames carry no text delta here; their AG-UI mapping
		// lands with WS-17 T03/T04. Ignoring them keeps the sequence valid.
		return out;
	}
}
