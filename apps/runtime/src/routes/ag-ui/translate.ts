// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * AG-UI `RunAgentInput` → internal Chat Completions request (ADR 0072).
 *
 * `POST /v1/ag-ui` is a transport layer: the run input becomes a Chat
 * Completions request that runs through the unchanged chat pipeline, and the
 * resulting chunk stream is turned back into AG-UI events by the stream
 * translator. This module is the request half of that translation.
 *
 * AG-UI 1.0 has no model field — the flow (or pass-through model) to execute
 * is selected through `forwardedProps.model`, which this layer therefore
 * requires (ADR 0072, decision 1). `threadId` becomes the conversation id the
 * graph checkpointer threads follow-up turns on; `runId` becomes the message
 * id, so a reconnecting client can correlate but never forge identity fields.
 *
 * Fail-closed rules mirror the Anthropic layer (ADR 0038): a field that
 * decides *what is executed* or that the client would misread is a 400 naming
 * the field; purely informational extras are carried into `metadata` or
 * dropped and named in `ignored`, which the route returns as a header.
 *
 * Pure functions, no I/O.
 */

import type {
	ChatCompletionRequest,
	ChatMessage,
	ContentBlock,
	OpenAITool,
} from "../../types/openai.js";

/** A 400 naming the offending field. */
export class AgUiRequestError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AgUiRequestError";
	}
}

export interface AgUiRunInputOut {
	/** The Chat Completions request to run through the unchanged pipeline. */
	request: ChatCompletionRequest;
	/** Fields the pipeline drops, named for `X-ATF-Ignored-Fields`. */
	ignored: string[];
}

/**
 * One entry of an AG-UI `resume[]` (ADR 0072, decision 4). The payload is an
 * UNVERIFIED hint — it never decides the approval; the approval API does,
 * under verified identity and the ADR 0060 quorum.
 */
export interface AgUiResumeEntry {
	interruptId: string;
	status: "resolved" | "cancelled";
	payload?: unknown;
}

/** A translated resume run: re-attach to a pending approval, no execution. */
export interface AgUiResumeInputOut {
	kind: "resume";
	threadId: string;
	runId: string;
	resume: AgUiResumeEntry[];
	/** Fields the resume path drops, named for `X-ATF-Ignored-Fields`. */
	ignored: string[];
}

/** A translated normal run: execute through the chat pipeline. */
export interface AgUiNormalInputOut {
	kind: "run";
	/** The Chat Completions request to run through the unchanged pipeline. */
	request: ChatCompletionRequest;
	/** Fields the pipeline drops, named for `X-ATF-Ignored-Fields`. */
	ignored: string[];
}

export type AgUiTranslatedInput = AgUiNormalInputOut | AgUiResumeInputOut;

/**
 * Validates `resume[]` (ADR 0072 decision 4). Fail-closed: a malformed entry
 * is a 400 naming the field, never a silently ignored continuation hint.
 */
function parseResume(value: unknown): AgUiResumeEntry[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new AgUiRequestError("resume must be a non-empty array.");
	}
	const seen = new Set<string>();
	return value.map((item) => {
		if (!isRecord(item)) {
			throw new AgUiRequestError("Each resume entry must be an object.");
		}
		const interruptId = nonEmptyString(item.interruptId);
		if (interruptId === undefined) {
			throw new AgUiRequestError(
				"Each resume entry needs a non-empty interruptId.",
			);
		}
		if (seen.has(interruptId)) {
			throw new AgUiRequestError(
				`Duplicate interruptId "${interruptId}" in resume.`,
			);
		}
		seen.add(interruptId);
		if (item.status !== "resolved" && item.status !== "cancelled") {
			throw new AgUiRequestError(
				'resume status must be "resolved" or "cancelled".',
			);
		}
		return {
			interruptId,
			status: item.status,
			...(item.payload !== undefined ? { payload: item.payload } : {}),
		};
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * The AG-UI protocol line this server speaks. A client declaring a different
 * MAJOR is refused (the binding has no in-band version negotiation); a newer
 * MINOR of the same line must be served (forward compatibility).
 */
const SUPPORTED_MAJOR = 1;

function checkProtocolVersion(value: unknown): void {
	if (value === undefined || value === null) return;
	if (typeof value !== "string" || !/^\d+(\.\d+)?$/.test(value)) {
		throw new AgUiRequestError(
			"protocolVersion must be a MAJOR.MINOR string when present.",
		);
	}
	const major = Number.parseInt(value.split(".")[0] ?? "0", 10);
	if (major !== SUPPORTED_MAJOR) {
		throw new AgUiRequestError(
			`Unsupported protocolVersion "${value}": this server speaks the 1.x line.`,
		);
	}
}

/** AG-UI multimodal content part → internal content block. */
function translateContentPart(part: unknown): ContentBlock {
	if (!isRecord(part) || typeof part.type !== "string") {
		throw new AgUiRequestError(
			"Every content part must be an object with a string type.",
		);
	}
	if (part.type === "text") {
		const text = typeof part.text === "string" ? part.text : undefined;
		if (text === undefined) {
			throw new AgUiRequestError('A "text" content part needs a string text.');
		}
		return { type: "text", text };
	}
	if (part.type === "image" || part.type === "audio" || part.type === "video") {
		const kind = part.type;
		if (kind !== "image") {
			// The chat pipeline accepts images inline; audio/video would need
			// media-store handling this transport does not do yet. Refusing beats
			// silently dropping input the client believes was sent.
			throw new AgUiRequestError(
				`Content part type "${kind}" is not supported on /v1/ag-ui.`,
			);
		}
		const source = isRecord(part.source) ? part.source : undefined;
		const mimeType = nonEmptyString(source?.mimeType);
		const value = nonEmptyString(source?.value);
		const srcType = source?.type;
		if (srcType === "url" && value !== undefined) {
			return { type: "image_url", image_url: { url: value } };
		}
		if (srcType === "data" && value !== undefined && mimeType !== undefined) {
			return {
				type: "image_url",
				image_url: { url: `data:${mimeType};base64,${value}` },
			};
		}
		throw new AgUiRequestError(
			'An "image" content part needs source {type:"url"|"data", value, mimeType}.',
		);
	}
	if (part.type === "document") {
		throw new AgUiRequestError(
			'Content part type "document" is not supported on /v1/ag-ui.',
		);
	}
	throw new AgUiRequestError(`Unknown content part type "${part.type}".`);
}

/** AG-UI `tools[]` (frontend tools) → OpenAI function tools for passthrough. */
function translateTools(tools: unknown[]): OpenAITool[] {
	return tools.map((tool) => {
		if (!isRecord(tool)) {
			throw new AgUiRequestError("Each tool must be an object.");
		}
		const name = nonEmptyString(tool.name);
		if (name === undefined) {
			throw new AgUiRequestError("Each tool needs a non-empty name.");
		}
		const description = nonEmptyString(tool.description);
		const parameters = isRecord(tool.parameters) ? tool.parameters : undefined;
		return {
			type: "function" as const,
			function: {
				name,
				...(description !== undefined ? { description } : {}),
				...(parameters !== undefined ? { parameters } : {}),
			},
		};
	});
}

/** One AG-UI message → one internal ChatMessage (or `undefined` to drop). */
function translateMessage(message: unknown): ChatMessage | undefined {
	if (!isRecord(message) || typeof message.role !== "string") {
		throw new AgUiRequestError("Every message needs a string role.");
	}
	const role = message.role;
	// Activity messages are client-side render state; the spec requires
	// consumers to strip them before sending, and this server strips them too.
	if (role === "activity") return undefined;

	let content: string | ContentBlock[];
	if (typeof message.content === "string") {
		content = message.content;
	} else if (Array.isArray(message.content)) {
		content = message.content.map(translateContentPart);
	} else if (message.content === undefined || message.content === null) {
		// Assistant turns may carry only tool calls; the pipeline represents
		// those with an empty string content.
		content = "";
	} else {
		throw new AgUiRequestError(
			"Message content must be a string, an array of content parts, or absent.",
		);
	}

	switch (role) {
		case "developer":
			// AG-UI's developer role is the system channel of the pipeline.
			return { role: "system", content };
		case "system":
		case "user":
			return { role, content };
		case "assistant": {
			const out: ChatMessage = { role: "assistant", content };
			if (message.toolCalls !== undefined && message.toolCalls !== null) {
				if (!Array.isArray(message.toolCalls)) {
					throw new AgUiRequestError("assistant toolCalls must be an array.");
				}
				out.tool_calls = message.toolCalls.map((call) => {
					if (!isRecord(call)) {
						throw new AgUiRequestError("Each toolCall must be an object.");
					}
					const id = nonEmptyString(call.id);
					const fn = isRecord(call.function) ? call.function : undefined;
					const name = nonEmptyString(fn?.name);
					if (id === undefined || name === undefined) {
						throw new AgUiRequestError(
							"Each toolCall needs an id and function.name.",
						);
					}
					const args = typeof fn?.arguments === "string" ? fn.arguments : "{}";
					return {
						id,
						type: "function" as const,
						function: { name, arguments: args },
					};
				});
			}
			return out;
		}
		case "tool": {
			const toolCallId = nonEmptyString(message.toolCallId);
			if (toolCallId === undefined) {
				throw new AgUiRequestError(
					"A tool message needs the toolCallId it answers.",
				);
			}
			if (typeof content !== "string") {
				throw new AgUiRequestError(
					"A tool message needs string content (the tool result).",
				);
			}
			const out: ChatMessage = {
				role: "tool",
				content,
				tool_call_id: toolCallId,
			};
			const error = nonEmptyString(message.error);
			if (error !== undefined && content === "") {
				out.content = error;
			}
			return out;
		}
		default:
			throw new AgUiRequestError(`Unknown message role "${role}".`);
	}
}

/**
 * Validates an AG-UI `RunAgentInput` and translates it into the Chat
 * Completions body. Throws `AgUiRequestError` (→ HTTP 400, before any run
 * starts) for anything the pipeline cannot honour faithfully.
 */
export function translateRunInput(body: unknown): AgUiTranslatedInput {
	if (!isRecord(body)) {
		throw new AgUiRequestError("Request body must be a JSON object.");
	}
	const threadId = nonEmptyString(body.threadId);
	if (threadId === undefined) {
		throw new AgUiRequestError("threadId is required and must be non-empty.");
	}
	const runId = nonEmptyString(body.runId);
	if (runId === undefined) {
		throw new AgUiRequestError("runId is required and must be non-empty.");
	}
	checkProtocolVersion(body.protocolVersion);
	const hasResume = body.resume !== undefined && body.resume !== null;
	if (!hasResume && !Array.isArray(body.messages)) {
		throw new AgUiRequestError("messages is required and must be an array.");
	}
	// A resume run (ADR 0072, decision 4) re-attaches to the still-pending
	// execution behind an approval interrupt instead of starting a new one.
	// It never decides the approval: the payload is recorded as an unverified
	// hint and the decision stays with the approval API, where the approver's
	// identity is verified and the ADR 0060 quorum is enforced.
	if (hasResume) {
		const ignored: string[] = [];
		if (Array.isArray(body.messages) && body.messages.length > 0) {
			ignored.push("messages");
		}
		if (body.state !== undefined && body.state !== null) ignored.push("state");
		if (body.tools !== undefined && body.tools !== null) ignored.push("tools");
		if (body.context !== undefined && body.context !== null) {
			ignored.push("context");
		}
		return {
			kind: "resume",
			threadId,
			runId,
			resume: parseResume(body.resume),
			ignored,
		};
	}

	const ignored: string[] = [];

	// forwardedProps: the extension point. `null` means absent (spec); `model`
	// is required here because AG-UI carries no model field.
	let forwarded: Record<string, unknown> = {};
	if (body.forwardedProps !== undefined && body.forwardedProps !== null) {
		if (!isRecord(body.forwardedProps)) {
			throw new AgUiRequestError(
				"forwardedProps must be an object when present.",
			);
		}
		forwarded = body.forwardedProps;
	}
	const model = nonEmptyString(forwarded.model);
	if (model === undefined) {
		throw new AgUiRequestError(
			"forwardedProps.model is required: it selects the flow or pass-through model to run.",
		);
	}

	const metadata: Record<string, unknown> = {
		conversation_id: threadId,
		message_id: runId,
	};
	const variables = isRecord(forwarded.variables)
		? forwarded.variables
		: undefined;
	if (variables !== undefined) metadata.variables = variables;
	const { model: _model, variables: _variables, ...rest } = forwarded;
	void _model;
	void _variables;
	if (Object.keys(rest).length > 0) metadata.atf_forwarded_props = rest;

	if (body.context !== undefined && body.context !== null) {
		metadata.atf_context = body.context;
	}
	if (body.state !== undefined && body.state !== null) {
		// Run state lives in the server-side checkpoint (threadId), not in the
		// request; a client-sent state object would be a routing hint at best.
		ignored.push("state");
	}

	const messages: ChatMessage[] = [];
	let droppedActivity = 0;
	// The resume branch above returned otherwise; the check at the top of this
	// function guarantees an array here, but TS cannot narrow through the
	// `hasResume` flag, so the array test repeats.
	const messageList = Array.isArray(body.messages) ? body.messages : [];
	for (const message of messageList) {
		const translated = translateMessage(message);
		if (translated === undefined) {
			droppedActivity += 1;
			continue;
		}
		messages.push(translated);
	}
	if (droppedActivity > 0) ignored.push("activity_messages");

	const request: ChatCompletionRequest = {
		model,
		messages,
		stream: true,
		metadata,
	};
	if (body.tools !== undefined && body.tools !== null) {
		if (!Array.isArray(body.tools)) {
			throw new AgUiRequestError("tools must be an array when present.");
		}
		if (body.tools.length > 0) request.tools = translateTools(body.tools);
	}

	return { kind: "run", request, ignored };
}

/** OpenAI-shaped error body for pre-run refusals (binding: HTTP status). */
export function agUiErrorEnvelope(
	status: number,
	message: string,
): Record<string, unknown> {
	const type =
		status === 400
			? "invalid_request_error"
			: status === 401
				? "authentication_error"
				: status === 403
					? "permission_error"
					: status === 404
						? "not_found_error"
						: status === 429
							? "rate_limit_error"
							: "api_error";
	return { error: { message, type } };
}
