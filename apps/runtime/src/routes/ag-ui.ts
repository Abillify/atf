// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * AG-UI protocol endpoint — `POST /v1/ag-ui` (ADR 0072).
 *
 * The transport entry point for frontends that speak AG-UI (Agent–User
 * Interaction protocol, `docs.ag-ui.com`, 1.0 HTTP+SSE binding). It does not
 * run a pipeline of its own: the `RunAgentInput` is translated into a Chat
 * Completions request and handed to the chat router in-process, so guardrails,
 * routing (flows first, then `PROXY_MODELS`), authorization, compliance,
 * budgets, admission, the PII vault, metering, audit and decision receipts are
 * exactly the ones `/v1/chat/completions` applies. The chunk stream that comes
 * back is translated into the AG-UI event sequence by the pure adapter in
 * `streaming/ag-ui-adapter.ts`.
 *
 * Registered under `/v1/*`, so the standard auth, tenant isolation,
 * content-logging resolution and rate-limit middleware run first; the identity
 * they established is handed to the inner request unchanged (middleware reuse,
 * not duplication — ADR 0072, decision 1).
 *
 * Per the 1.0 binding: errors before the run starts are plain HTTP status
 * codes; once the stream is open, failures are `RUN_ERROR` events inside it.
 *
 * No `any` at module boundaries.
 */

import { Hono } from "hono";
import { stream } from "hono/streaming";
import type { AuthContext } from "../middleware/auth.js";
import {
	API_KEY_IDENTITY_KEY,
	AUTH_PRINCIPAL_KEY,
	CONTENT_LOGGING_KEY,
	TOKEN_KEY,
	TRACE_CONTEXT_KEY,
} from "../middleware/auth.js";
import { AgUiEventTranslator } from "../streaming/ag-ui-adapter.js";
import {
	AgUiRequestError,
	type AgUiRunInputOut,
	agUiErrorEnvelope,
	translateRunInput,
} from "./ag-ui/translate.js";

/** The request variables the inner chat request must see unchanged. */
type ForwardedVars = Partial<AuthContext["Variables"]>;

/** Response headers worth passing through to the AG-UI client. */
const FORWARDED_RESPONSE_HEADERS = [
	"x-execution-id",
	"x-atf-receipt",
	"x-ai-generated",
	"retry-after",
	"idempotent-replayed",
];

/**
 * Builds the router. `chat` is the mounted chat router; it is invoked
 * in-process for every request, exactly like the Anthropic Messages layer
 * (ADR 0038) does.
 */
export function createAgUiRouter(chat: Hono<AuthContext>): Hono<AuthContext> {
	// Inner app: restores the outer request's verified identity, then lets the
	// chat router handle the translated request.
	const inner = new Hono<AuthContext & { Bindings: { vars: ForwardedVars } }>();
	inner.use("*", async (c, next) => {
		const vars = c.env.vars;
		if (vars[TOKEN_KEY] !== undefined) c.set(TOKEN_KEY, vars[TOKEN_KEY]);
		if (vars[AUTH_PRINCIPAL_KEY] !== undefined) {
			c.set(AUTH_PRINCIPAL_KEY, vars[AUTH_PRINCIPAL_KEY]);
		}
		if (vars[TRACE_CONTEXT_KEY] !== undefined) {
			c.set(TRACE_CONTEXT_KEY, vars[TRACE_CONTEXT_KEY]);
		}
		if (vars[API_KEY_IDENTITY_KEY] !== undefined) {
			c.set(API_KEY_IDENTITY_KEY, vars[API_KEY_IDENTITY_KEY]);
		}
		if (vars[CONTENT_LOGGING_KEY] !== undefined) {
			c.set(CONTENT_LOGGING_KEY, vars[CONTENT_LOGGING_KEY]);
		}
		await next();
	});
	inner.route("/", chat as unknown as Hono);

	const router = new Hono<AuthContext>();

	router.post("/v1/ag-ui", async (ctx) => {
		let body: unknown;
		try {
			body = await ctx.req.json();
		} catch {
			return ctx.json(
				agUiErrorEnvelope(400, "Request body must be valid JSON."),
				400,
			);
		}
		let translated: AgUiRunInputOut;
		try {
			translated = translateRunInput(body);
		} catch (err) {
			if (err instanceof AgUiRequestError) {
				return ctx.json(agUiErrorEnvelope(400, err.message), 400);
			}
			throw err;
		}
		if (translated.ignored.length > 0) {
			ctx.header("X-ATF-Ignored-Fields", translated.ignored.join(", "));
		}

		// Same headers as the client sent (identity headers, idempotency keys,
		// tracing), but a JSON body of the Chat Completions shape.
		const headers = new Headers(ctx.req.raw.headers);
		headers.delete("content-length");
		headers.set("content-type", "application/json");
		const url = new URL(ctx.req.url);
		url.pathname = "/v1/chat/completions";
		const innerRequest = new Request(url.toString(), {
			method: "POST",
			headers,
			body: JSON.stringify(translated.request),
			signal: ctx.req.raw.signal,
		});
		const vars: ForwardedVars = {
			[TOKEN_KEY]: ctx.get(TOKEN_KEY),
			[AUTH_PRINCIPAL_KEY]: ctx.get(AUTH_PRINCIPAL_KEY),
			[TRACE_CONTEXT_KEY]: ctx.get(TRACE_CONTEXT_KEY),
			[API_KEY_IDENTITY_KEY]: ctx.get(API_KEY_IDENTITY_KEY),
			[CONTENT_LOGGING_KEY]: ctx.get(CONTENT_LOGGING_KEY),
		};
		const response = await inner.fetch(innerRequest, { vars });

		for (const name of FORWARDED_RESPONSE_HEADERS) {
			const value = response.headers.get(name);
			if (value !== null) ctx.header(name, value);
		}

		// Pre-run refusals (auth, admission, budget, unknown flow, …) stay plain
		// HTTP status codes with the pipeline's own error body — the binding
		// forbids error events before a run starts, and rewording the pipeline's
		// answer would hide why the run never began.
		if (!response.ok) {
			const status = response.status;
			let errBody: unknown;
			try {
				errBody = await response.json();
			} catch {
				errBody = undefined;
			}
			return ctx.json(
				agUiErrorEnvelope(status, extractErrorMessage(errBody, status)),
				status as Parameters<typeof ctx.json>[1],
			);
		}

		const contentType = response.headers.get("content-type") ?? "";
		if (!contentType.includes("text/event-stream")) {
			// The translation always requests `stream: true`, so a JSON answer here
			// means the pipeline answered the run without a stream (e.g. an
			// idempotent replay of a finished run). There is no faithful AG-UI
			// rendering of that; refuse rather than fabricate events.
			return ctx.json(
				agUiErrorEnvelope(
					502,
					"The pipeline answered this run without a stream; replay it through /v1/chat/completions.",
				),
				502,
			);
		}

		// The run is accepted: from here on, every failure is an event, never a
		// status code (a 200 alone is not success — the terminal event decides).
		const upstream = response.body;
		ctx.header("Content-Type", "text/event-stream");
		ctx.header("Cache-Control", "no-cache");
		return stream(ctx, async (s) => {
			const translator = new AgUiEventTranslator(
				String(translated.request.metadata?.conversation_id ?? ""),
				String(translated.request.metadata?.message_id ?? ""),
			);
			if (upstream === null) {
				await s.write(
					translator.start() + translator.fail("No upstream stream."),
				);
				return;
			}
			const reader = upstream.getReader();
			const decoder = new TextDecoder();
			// A client that goes away cancels the inner stream, which aborts the
			// execution through the chat route's own disconnect handling.
			s.onAbort(() => {
				void reader.cancel().catch(() => {});
			});
			try {
				await s.write(translator.start());
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					const out = translator.push(decoder.decode(value, { stream: true }));
					if (out !== "") await s.write(out);
					// The 1.0 binding ends the body at the terminal event. Stop
					// reading there without cancelling the inner stream: an
					// approval interrupt stays pending on the approval API.
					if (translator.isFinished) break;
				}
				if (!translator.isFinished) {
					const tail = decoder.decode();
					if (tail !== "") {
						const out = translator.push(tail);
						if (out !== "") await s.write(out);
					}
					await s.write(translator.end());
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : "Stream failed.";
				await s.write(translator.fail(message, "stream_error")).catch(() => {});
			} finally {
				reader.releaseLock();
			}
		});
	});

	return router;
}

/** Best-effort message extraction from the pipeline's error body. */
function extractErrorMessage(body: unknown, status: number): string {
	if (body !== null && typeof body === "object") {
		const record = body as Record<string, unknown>;
		const error =
			record.error !== null && typeof record.error === "object"
				? (record.error as Record<string, unknown>)
				: undefined;
		const message =
			typeof error?.message === "string"
				? error.message
				: typeof record.message === "string"
					? record.message
					: undefined;
		if (message !== undefined) return message;
	}
	return `Request failed with status ${status}.`;
}
